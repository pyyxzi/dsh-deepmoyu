/** Durable inbound work, separate from memories and public activity records.
 * No network calls. Store only normalized incoming content, never credentials or raw errors.
 * A failed read is retryable; only an uncertain submission requires reconciliation.
 */
import { dirname, join } from 'node:path'
import { statSync } from 'node:fs'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { createHash, randomUUID } from 'node:crypto'
import { readableId } from './ids.mjs'
import { atomicWriteFileSync, readJsonFileSync, withFileLockSync } from './record-storage.mjs'
import { createReadSnapshot, fileRevision } from './read-snapshot.mjs'

export const INBOX_STATES = Object.freeze(['discovered', 'needs_context', 'ready', 'sending', 'retry_wait', 'sent', 'needs_attention', 'excluded'])
const SOURCES = new Set(['dm', 'received', 'video', 'opus'])
const bounded = (value, max = 4000) => typeof value === 'string' ? value.slice(0, max) : ''
const id = value => readableId(value, { allowZero: false })
const iso = value => new Date(value ?? Date.now()).toISOString()
const millis = value => typeof value === 'number' ? value : Date.parse(value) || 0
const empty = () => ({ schema: 1, revision: 0, items: {}, sources: {}, aliases: {} })
const PENDING = new Set(['discovered', 'needs_context', 'ready', 'retry_wait'])
const WEEK = 7 * 24 * 60 * 60 * 1000
// Public comments are dated by the source (Unix seconds). Discovery time can
// be months later. Never substitute it, or days_ago, for a missing timestamp.
const historical = (item, at) => item.historyOnly === true || (item.target.kind !== 'dm'
  && (!Number.isSafeInteger(item.occurredAt) || item.occurredAt <= 0 || item.occurredAt * 1000 > at || at - item.occurredAt * 1000 > WEEK))
const canonicalSource = source => ({ bili_dm_list: 'dm', bili_dm_inbox: 'dm', bili_received_replies: 'received',
  bili_my_video_comments: 'video', bili_opus_comments: 'opus' })[source] || source

/** Shared stable identity across notification and direct-comment discovery. */
export function inboxTargetKey(target = {}) {
  const kind = target.kind || target.source
  if (kind === 'dm') return id(target.uid) && id(target.msg_seqno) ? `dm:${id(target.uid)}:${id(target.msg_seqno)}` : ''
  if (kind === 'opus') return id(target.opus_id) && id(target.rpid) ? `opus:${id(target.opus_id)}:${id(target.rpid)}` : ''
  // Bilibili rpid identifies one comment globally; notifications/direct polling converge here.
  if (kind === 'video' || kind === 'received') return id(target.rpid) ? `comment:${id(target.rpid)}` : ''
  return ''
}

export function normalizeInboxItem(source, raw = {}) {
  source = canonicalSource(source)
  if (!SOURCES.has(source)) throw new TypeError('INBOX_SOURCE_INVALID')
  const target = raw.target && typeof raw.target === 'object' ? raw.target : raw
  const actualKind = source === 'received' && (target.kind === 'opus' || id(target.opus_id || raw.opus_id)) ? 'opus' : source === 'received' ? 'video' : source
  const normalized = actualKind === 'dm'
    ? { kind: 'dm', uid: id(target.uid || raw.uid), msg_seqno: id(target.msg_seqno || raw.msg_seqno) }
    : { kind: actualKind, rpid: id(target.rpid || raw.rpid || raw.reply_rpid || raw.root_rpid),
        root: readableId(target.root ?? raw.root ?? raw.root_rpid ?? '0') || '0',
        ...(actualKind === 'opus' ? { opus_id: id(target.opus_id || raw.opus_id) }
          : { bvid: /^BV[0-9A-Za-z]{10}$/.test(target.bvid || raw.bvid || '') ? target.bvid || raw.bvid : '', aid: id(target.aid || raw.aid || raw.oid) }) }
  const content = bounded(raw.said || raw.text || raw.content)
  const timestamp = typeof raw.time === 'number' || (typeof raw.time === 'string' && /^[0-9]+$/.test(raw.time)) ? Number(raw.time) : 0
  const key = inboxTargetKey(normalized)
  const excluded = raw.is_me === true || raw.is_system === true || raw.is_spam === true
  const resolvable = Boolean(key && (actualKind === 'dm' || actualKind === 'opus' || normalized.bvid))
  return { id: key || `unresolved:${createHash('sha256').update(JSON.stringify([source, normalized, raw.time, content])).digest('hex')}`,
    source, sources: [source], target: normalized, uid: id(raw.uid), name: bounded(raw.user || raw.name, 100),
    content, title: bounded(raw.title, 300), messageType: Number(raw.msg_type) || 1,
    isFollow: raw.is_follow === true, occurredAt: Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : 0,
    daysAgo: Number.isFinite(Number(raw.days_ago)) ? Math.max(0, Number(raw.days_ago)) : null,
    state: raw.already_replied === true ? 'sent' : excluded ? 'excluded' : !resolvable ? 'needs_attention' : raw.requires_context || actualKind === 'dm' ? 'needs_context' : 'ready',
    reason: excluded ? raw.is_me ? 'self' : raw.is_system ? 'system' : 'spam' : !resolvable ? 'unresolved_target' : '',
    // Do not persist arbitrary platform objects or signed image URLs here.
    media: (Array.isArray(raw.media) ? raw.media : []).slice(0, 10).map(row => ({ kind: bounded(row.kind, 30), label: bounded(row.label, 200) })) }
}

function policyReason(item, policy) {
  if (item.target.kind !== 'dm') return ''
  if (policy.dmReplyFollowedOnly === true && !item.isFollow) return 'followed_only'
  const days = Number(policy.dmReplyMaxAgeDays ?? 0)
  if (Number.isFinite(days) && days > 0 && item.daysAgo !== null && item.daysAgo > days) return 'age_policy'
  return ''
}

/** All mutations are synchronous transactions; corrupted files are never replaced by an empty queue. */
export function createInboxStore(stateDir, { filename = 'inbox.json', now = () => Date.now() } = {}) {
  if (filename !== 'inbox.json') throw new TypeError('INBOX_FILENAME_FIXED')
  const file = join(stateDir, filename)
  const read = () => {
    const book = readJsonFileSync(file, empty(), { maxBytes: 64 * 1024 * 1024 })
    if (book?.schema !== 1 || !book.items || Array.isArray(book.items) || !book.sources || Array.isArray(book.sources)) throw new Error('INBOX_CORRUPT')
    return book
  }
  // Display cache stores at most two bounded public pages. Never reuse display
  // data for due(), get(), claim(), writes, leases or receipt verification.
  const pages = new Map()
  let duplicate
  const transaction = (fn, repeat) => withFileLockSync(file, () => {
    let dirty = false
    const stamp = repeat && fileRevision(file)
    // Only skip an already proven no-op for exactly the same normalized public
    // page, checkpoint and file version. Any mutation always starts with read().
    if (repeat && duplicate?.stamp === stamp && duplicate.key === repeat.key) {
      if (!repeat.preview) return { added: 0, updated: 0, revision: duplicate.revision }
      const result = display(repeat.preview, stamp)
      if (result) return { ...result, added: 0, updated: 0 }
    }
    const book = read(), result = fn(book, () => { dirty = true })
    if (dirty) {
      book.revision = (Number(book.revision) || 0) + 1
      atomicWriteFileSync(file, JSON.stringify(book) + '\n')
      if (result && Object.hasOwn(result, 'revision')) result.revision = book.revision
      pages.clear()
      duplicate = undefined
    } else if (repeat && stamp !== 'missing' && fileRevision(file) === stamp) {
      duplicate = { stamp, key: repeat.key, revision: book.revision }
      if (repeat.preview) remember(repeat.preview, stamp, result)
    }
    return result
  })
  const locate = (book, locator) => {
    const key = typeof locator === 'string' ? locator : inboxTargetKey(locator?.target || locator)
    return book.items[key] || book.items[book.aliases?.[key]]
  }
  // Mirror the send guard's video/opus alias without merging equal IDs from
  // two different dynamics. Old queues may already contain both route keys.
  const related = (book, item) => item.target.kind === 'dm' ? [] : Object.values(book.items).filter(row => row.id !== item.id
    && row.target.rpid === item.target.rpid && row.target.kind !== item.target.kind && row.target.kind !== 'dm')
  const aliasBlocks = (row, at) => row.state === 'sending' || row.reason === 'send_unknown' || row.reason === 'pending_review'
    || millis(row.leaseUntil) > at || (row.state === 'retry_wait' && millis(row.nextAttemptAt) > at)
  const markSent = (item, stamp, receipt = '') => {
    Object.assign(item, { state: 'sent', reason: '', updatedAt: stamp, sentAt: item.sentAt || stamp,
      receipt: item.receipt || bounded(receipt, 200), retryFailures: 0 })
    delete item.lease; delete item.leaseOwner; delete item.leaseUntil
  }
  // Keep only display data, never cached message bodies, leases or send decisions.
  // Evaluate the moving seven-day window even when the file revision is unchanged.
  const projection = createReadSnapshot(file, () => {
    const book = read(), counts = Object.fromEntries(INBOX_STATES.map(state => [state, 0]))
    const dated = []
    let total = 0, direct = 0
    for (const item of Object.values(book.items)) {
      total++
      counts[item.state] = (counts[item.state] || 0) + 1
      if (!PENDING.has(item.state) || item.state === 'retry_wait' || item.historyOnly) continue
      if (item.target.kind === 'dm') direct++
      else if (Number.isSafeInteger(item.occurredAt) && item.occurredAt > 0) dated.push(item.occurredAt * 1000)
    }
    return { revision: book.revision, counts, total, direct, dated, sources: book.sources }
  })
  const pageKey = opts => JSON.stringify([opts.states ? [...opts.states] : null, opts.source, opts.view, opts.limit, opts.cursor])
  const display = (opts, stamp) => {
    const page = pages.get(pageKey(opts))
    if (!page || page.stamp !== stamp || opts.now >= page.changesAt || opts.now < page.at) return null
    return structuredClone(page.result)
  }
  const remember = (opts, stamp, data) => {
    if (data.items.length > 50 || data.items.some(row => row.target.kind === 'dm' || row.lease)) return
    const { items, total, next_cursor, revision } = data
    const key = pageKey(opts)
    if (pages.size >= 2 && !pages.has(key)) pages.delete(pages.keys().next().value)
    pages.set(key, { stamp, at: opts.now, changesAt: data.changesAt,
      result: structuredClone({ items, total, next_cursor, revision }) })
  }
  const views = (book, opts = {}) => {
    const at = opts.now ?? now()
    const allowed = opts.states ? new Set(opts.states) : null
    const offset = Math.max(0, Math.trunc(Number(opts.cursor) || 0))
    const limit = Math.max(1, Math.min(200, Math.trunc(Number(opts.limit) || 30)))
    const current = [], past = []
    let changesAt = Infinity
    for (const row of Object.values(book.items)) {
      if ((allowed && !allowed.has(row.state)) || (opts.source && !row.sources.includes(opts.source))) continue
      if (!row.historyOnly && row.target.kind !== 'dm' && Number.isSafeInteger(row.occurredAt) && row.occurredAt > 0) {
        const start = row.occurredAt * 1000, end = start + WEEK + 1
        if (start > at) changesAt = Math.min(changesAt, start)
        else if (end > at) changesAt = Math.min(changesAt, end)
      }
      if (historical(row, at)) {
        if (opts.view !== 'recent') past.push(row)
      } else if (opts.view !== 'archived') current.push(row)
    }
    const compare = (a, b) => a.occurredAt - b.occurredAt || a.discoveredAt.localeCompare(b.discoveredAt) || a.id.localeCompare(b.id)
    const total = current.length + past.length, end = offset + limit
    const items = []
    if (offset < current.length) items.push(...current.sort(compare).slice(offset, end))
    if (end > current.length) items.push(...past.sort(compare).slice(Math.max(0, offset - current.length), end - current.length))
    const result = { items, total, next_cursor: end < total ? String(end) : '', revision: book.revision }
    Object.defineProperty(result, 'changesAt', { value: changesAt })
    return result
  }
  return {
    file,
    ingest(source, result, options = {}) {
      source = canonicalSource(source)
      if (!SOURCES.has(source)) throw new TypeError('INBOX_SOURCE_INVALID')
      const at = options.now ?? now(), stamp = iso(at), scope = bounded(options.scope || source, 200)
      const success = Array.isArray(result?.items) && !result.blocked && !result.error && result.ok !== false && result.success !== false
      const incomingRows = success ? result.items : []
      const preview = options.preview === false ? null : { limit: options.limit, now: at }
      const repeated = source !== 'dm' && success && !result.partial_errors?.length && !options.errorCode && incomingRows.length <= 100
        ? { preview, key: createHash('sha256').update(JSON.stringify([source, scope, options.history === true, result.has_more === true,
            bounded(options.cursor ?? result.next_cursor ?? '', 64000), incomingRows])).digest('hex') } : null
      return transaction((book, changed) => {
        let added = 0, updated = 0
        // A repeat of a page with known IDs needs no global alias index.
        let publicById
        const index = row => {
          if (row.target.kind === 'dm' || !row.target.rpid) return
          const rows = publicById.get(row.target.rpid) || []
          rows.push(row); publicById.set(row.target.rpid, rows)
        }
        for (const raw of incomingRows) {
          const incoming = normalizeInboxItem(source, raw)
          let old = locate(book, incoming.id)
          if (!old && incoming.target.kind !== 'dm' && incoming.target.rpid) {
            if (!publicById) { publicById = new Map(); Object.values(book.items).forEach(index) }
            old = (publicById.get(incoming.target.rpid) || []).find(row => row.target.kind !== incoming.target.kind)
            if (old) { book.aliases ||= {}; book.aliases[incoming.id] = old.id; changed() }
          }
          const policy = policyReason(incoming, options.policy || {})
          if (policy && PENDING.has(incoming.state)) { incoming.state = 'needs_attention'; incoming.reason = policy }
          if (!old) {
            if (options.history === true) incoming.historyOnly = true
            book.items[incoming.id] = { ...incoming, discoveredAt: stamp, updatedAt: stamp, attempts: 0, nextAttemptAt: '', history: [] }
            if (publicById) index(book.items[incoming.id])
            added++; changed()
          } else {
            // Rediscovery can fill missing routing/context, never undo a receipt or uncertain send.
            let altered = false
            if (!old.sources.includes(source)) { old.sources.push(source); altered = true }
            if (!old.content && incoming.content) { old.content = incoming.content; altered = true }
            for (const [key, value] of Object.entries(incoming.target)) {
              if (value && (!old.target[key] || old.target[key] === '0') && value !== old.target[key]) {
                old.target[key] = value; altered = true
              }
            }
            // An explicit dynamic route is more precise than its notification's
            // video-shaped fallback; keep the original queue ID as an alias.
            if (incoming.target.kind === 'opus' && old.target.kind !== 'opus') { old.target.kind = 'opus'; altered = true }
            if (incoming.state === 'sent' && old.state !== 'sent') {
              markSent(old, stamp, raw.receipt || raw.replied_at || 'discovered-receipt'); altered = true
            }
            else if (old.state === 'needs_attention' && old.reason === 'unresolved_target' && incoming.state !== 'needs_attention') {
              old.state = incoming.state; old.reason = incoming.reason; altered = true
            }
            if (altered) { old.lastSeenAt = stamp; updated++; changed() }
          }
        }
        // Only an acknowledged successful page advances the source checkpoint.
        // The lightweight worker file tracks each poll. Here checkedAt marks
        // the last material checkpoint so a no-op poll leaves the book intact.
        const previous = book.sources[scope] || {}
        if (success && !result.partial_errors?.length && !options.errorCode) {
          const cursor = bounded(options.cursor ?? result.next_cursor ?? '', 64000), hasMore = result.has_more === true
          if (added || updated || previous.lastError || previous.source !== source || previous.cursor !== cursor || previous.hasMore !== hasMore) {
            book.sources[scope] = { ...previous, source, checkedAt: stamp, cursor, hasMore, lastError: '', added }
            changed()
          }
        } else {
          const lastError = bounded(options.errorCode || 'fetch_failed', 80)
          if (previous.source !== source || previous.lastError !== lastError) {
            book.sources[scope] = { ...previous, source, attemptAt: stamp, lastError }; changed()
          }
        }
        return Object.assign(preview ? views(book, preview) : { revision: book.revision }, { added, updated })
      }, repeated)
    },
    list(options = {}) {
      const opts = { ...options, now: options.now ?? now() }, stamp = fileRevision(file)
      const cached = display(opts, stamp)
      if (cached) return cached
      const result = views(read(), opts)
      if (fileRevision(file) === stamp) remember(opts, stamp, result)
      return result
    },
    get: locator => locate(read(), locator) || null,
    source: source => read().sources[source] || null,
    /** Claim one item before generating/sending; a crash never silently releases an uncertain submission. */
    claim(locator, { owner = '', leaseMs = 120000, now: at = now() } = {}) {
      return transaction((book, changed) => {
        const item = locate(book, locator)
        if (!item || !PENDING.has(item.state) || historical(item, at)
          || millis(item.nextAttemptAt) > at || millis(item.leaseUntil) > at) return null
        const aliases = related(book, item), sent = aliases.find(row => row.state === 'sent')
        if (sent) { markSent(item, iso(at), sent.receipt); changed(); return null }
        if (aliases.some(row => aliasBlocks(row, at))) return null
        const token = randomUUID()
        changed()
        Object.assign(item, { lease: token, leaseOwner: bounded(owner, 100), leaseUntil: iso(at + leaseMs), updatedAt: iso(at) })
        return { ...item, token }
      })
    },
    /** Validate every lease and enter submission in one transaction; no partial group can escape. */
    beginSubmission(records, { now: at = now() } = {}) {
      return transaction((book, changed) => {
        const claimed = (Array.isArray(records) ? records : []).map(record => ({ record, item: locate(book, record.id) }))
        if (!claimed.length) return { ok: false, reason: 'empty_claim' }
        const members = new Set(claimed.map(row => row.item?.id))
        for (const { record, item } of claimed) {
          if (!item || !record.token || item.lease !== record.token) return { ok: false, reason: 'lease_mismatch' }
          if (!PENDING.has(item.state)) return { ok: false, reason: 'already_handled' }
          if (historical(item, at)) return { ok: false, reason: 'historical' }
          if (millis(item.leaseUntil) <= at) return { ok: false, reason: 'lease_expired' }
          if (related(book, item).some(row => !members.has(row.id) && (row.state === 'sent' || aliasBlocks(row, at)))) {
            return { ok: false, reason: 'alias_already_handled' }
          }
        }
        const stamp = iso(at)
        changed()
        for (const { item } of claimed) {
          item.history = [...item.history, { at: stamp, event: 'submitting', from: item.state, to: 'sending' }].slice(-40)
          Object.assign(item, { state: 'sending', reason: '', attempts: item.attempts + 1, updatedAt: stamp })
        }
        return { ok: true }
      })
    },
    transition(locator, event, options = {}) {
      const at = options.now ?? now(), stamp = iso(at)
      return transaction((book, changed) => {
        const item = locate(book, locator)
        if (!item) return { ok: false, reason: 'not_found' }
        if (options.token && item.lease !== options.token) return { ok: false, reason: 'lease_mismatch' }
        if (item.state === 'sent') return { ok: event === 'sent', item }
        if (item.reason === 'send_unknown' && !['sent', 'reconciled_unsent'].includes(event)) return { ok: false, reason: 'reconciliation_required', item }
        const previous = item.state
        changed()
        if (event === 'context_ready' || event === 'ready') { item.state = 'ready'; item.reason = '' }
        else if (event === 'context_needed') { item.state = 'needs_context'; item.reason = 'context_needed' }
        else if (event === 'submitting') { item.state = 'sending'; item.reason = ''; item.attempts++ }
        else if (event === 'sent') { item.state = 'sent'; item.reason = ''; item.sentAt = stamp; item.retryFailures = 0; item.receipt = bounded(options.receipt, 200) }
        else if (event === 'send_unknown') { item.state = 'needs_attention'; item.reason = 'send_unknown' }
        else if (['preflight_failed', 'fetch_failed', 'rejected_retryable', 'rate_limited', 'reconciled_unsent'].includes(event)) {
          item.state = 'retry_wait'; item.reason = event
          item.retryFailures = (Number(item.retryFailures) || 0) + 1
          const delay = Math.min(3600000, 30000 * 2 ** Math.min(7, item.retryFailures - 1))
          item.nextAttemptAt = iso(Math.max(at + 1000, millis(options.retryAt) || at + delay))
        } else if (event === 'attention') { item.state = 'needs_attention'; item.reason = bounded(options.reason || 'manual_review', 80) }
        else if (event === 'exclude') { item.state = 'excluded'; item.reason = bounded(options.reason || 'manual_exclusion', 80) }
        else throw new TypeError('INBOX_EVENT_INVALID')
        item.updatedAt = stamp
        // Do not store model replies, private error strings, or unbounded event histories.
        item.history = [...item.history, { at: stamp, event, from: previous, to: item.state }].slice(-40)
        if (event !== 'submitting') { delete item.lease; delete item.leaseOwner; delete item.leaseUntil }
        return { ok: true, item }
      })
    },
    due({ now: at = now(), limit = 30, allow = () => true, kinds } = {}) {
      const items = Object.values(read().items), blockedAliases = new Map()
      // Build this once per queue read. A blocked old route must not occupy the
      // worker's first slot forever and starve unrelated incoming comments.
      for (const item of items) if (item.target.kind !== 'dm' && aliasBlocks(item, at)) {
        const kinds = blockedAliases.get(item.target.rpid) || new Set()
        kinds.add(item.target.kind); blockedAliases.set(item.target.rpid, kinds)
      }
      return items.filter(item => PENDING.has(item.state) && !historical(item, at) && (!kinds || kinds.includes(item.target.kind)) && allow(item.target.kind)
        && millis(item.nextAttemptAt) <= at && millis(item.leaseUntil) <= at
        && (item.target.kind === 'dm' || ![...(blockedAliases.get(item.target.rpid) || [])].some(kind => kind !== item.target.kind)))
        .sort((a, b) => (a.target.kind === 'dm' ? 0 : 1) - (b.target.kind === 'dm' ? 0 : 1)
          || a.occurredAt - b.occurredAt || a.id.localeCompare(b.id)).slice(0, Math.max(1, Math.min(200, Number(limit) || 30)))
    },
    summary({ includeSources = true } = {}) {
      const { revision, total, counts, sources, direct, dated } = projection().value, at = now()
      const candidates = counts.discovered + counts.needs_context + counts.ready
      let recent = direct
      for (const stamp of dated) if (stamp <= at && at - stamp <= WEEK) recent++
      return { revision, total, counts: { ...counts }, ...(includeSources ? { sources: structuredClone(sources) } : {}),
        recent, archived: candidates - recent, retry: counts.retry_wait, pending: candidates + counts.retry_wait,
        attention: counts.needs_attention + counts.sending }
    },
  }
}

// Only the large, serializable operations use a worker. Claims, leases and
// receipt verification retain their existing cross-process transactions.
// A worker operates on the very same file. Never kill it mid-transaction.
const inboxJobs = new Set(['ingest', 'list', 'due'])
if (!isMainThread && workerData?.deepmoyuInboxWorker === import.meta.url) {
  const store = createInboxStore(workerData.directory)
  parentPort.on('message', ({ method, args }) => {
    try {
      if (!inboxJobs.has(method)) throw new Error('INBOX_JOB_INVALID')
      parentPort.postMessage({ value: store[method](...args) })
    } catch (error) {
      // JSON parse messages may contain fragments of private conversations.
      const code = /^INBOX_[A-Z_]+$/.test(error.message) ? error.message : error.code || 'INBOX_UNREADABLE'
      parentPort.postMessage({ error: code })
    }
  })
}

export function createInboxDispatcher(store, { threshold = 1024 * 1024, idleMs = 30_000 } = {}) {
  let worker, active, timer, disposed = false, closing, finish
  const queue = []
  const closeWorker = () => {
    clearTimeout(timer)
    const retiring = worker
    worker = undefined
    if (retiring) retiring.terminate().then(finish, finish)
    else finish?.()
  }
  const pump = () => {
    if (active) return
    if (disposed) { closeWorker(); return }
    if (!queue.length) {
      worker.unref()
      timer = setTimeout(closeWorker, idleMs)
      timer.unref?.()
      return
    }
    worker.ref()
    active = queue.shift()
    try { worker.postMessage({ method: active.method, args: active.args }) }
    catch (error) { active.reject(error); active = null; pump() }
  }
  const launch = () => {
    const thread = new Worker(new URL(import.meta.url), { execArgv: [],
      workerData: { deepmoyuInboxWorker: import.meta.url, directory: dirname(store.file) } })
    worker = thread
    thread.on('message', ({ value, error }) => {
      if (worker !== thread || !active) return
      if (error) active.reject(Object.assign(new Error(error), { code: error }))
      else active.resolve(value)
      active = null
      pump()
    })
    const failed = () => {
      if (worker !== thread) return
      worker = undefined
      clearTimeout(timer)
      const error = new Error('INBOX_WORKER_STOPPED')
      active?.reject(error)
      active = null
      for (const job of queue.splice(0)) job.reject(error)
      finish?.()
    }
    thread.once('error', failed)
    thread.once('exit', failed)
  }
  const dispatch = async (method, args) => {
    if (disposed) throw new Error('INBOX_DISPOSED')
    if (!worker) {
      const size = statSync(store.file, { throwIfNoEntry: false })?.size || 0
      if (size < threshold && (method !== 'ingest' || (args[1]?.items?.length || 0) <= 100)) return store[method](...args)
      launch()
    }
    if (queue.length >= 16) throw new Error('INBOX_BUSY')
    clearTimeout(timer)
    return new Promise((resolve, reject) => {
      // A queued request must see the values supplied at dispatch time.
      queue.push({ method, args: active ? structuredClone(args) : args, resolve, reject })
      pump()
    })
  }
  return {
    ingest: (...args) => dispatch('ingest', args),
    list: (...args) => dispatch('list', args),
    due: ({ allow, ...options } = {}) => {
      if (!allow) return dispatch('due', [options])
      const kinds = ['video', 'opus', 'dm'].filter(allow)
      return dispatch('due', [{ ...options, kinds }])
    },
    dispose() {
      if (closing) return closing
      disposed = true
      closing = new Promise(resolve => { finish = resolve })
      for (const job of queue.splice(0)) job.reject(new Error('INBOX_DISPOSED'))
      pump()
      return closing
    },
  }
}
