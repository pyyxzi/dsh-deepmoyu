/** Durable inbound work, separate from memories and public activity records.
 * No network calls. Store only normalized incoming content, never credentials or raw errors.
 * A failed read is retryable; only an uncertain submission requires reconciliation.
 */
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { readableId } from './ids.mjs'
import { atomicWriteFileSync, readJsonFileSync, withFileLockSync } from './record-storage.mjs'

export const INBOX_STATES = Object.freeze(['discovered', 'needs_context', 'ready', 'sending', 'retry_wait', 'sent', 'needs_attention', 'excluded'])
const SOURCES = new Set(['dm', 'received', 'video', 'opus'])
const bounded = (value, max = 4000) => typeof value === 'string' ? value.slice(0, max) : ''
const id = value => readableId(value, { allowZero: false })
const iso = value => new Date(value ?? Date.now()).toISOString()
const millis = value => typeof value === 'number' ? value : Date.parse(value) || 0
const empty = () => ({ schema: 1, revision: 0, items: {}, sources: {}, aliases: {} })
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
  const key = inboxTargetKey(normalized)
  const excluded = raw.is_me === true || raw.is_system === true || raw.is_spam === true
  const resolvable = Boolean(key && (actualKind === 'dm' || actualKind === 'opus' || normalized.bvid))
  return { id: key || `unresolved:${createHash('sha256').update(JSON.stringify([source, normalized, raw.time, content])).digest('hex')}`,
    source, sources: [source], target: normalized, uid: id(raw.uid), name: bounded(raw.user || raw.name, 100),
    content, title: bounded(raw.title, 300), messageType: Number(raw.msg_type) || 1,
    isFollow: raw.is_follow === true, occurredAt: Number(raw.time) > 0 ? Number(raw.time) : 0,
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
  const transaction = fn => withFileLockSync(file, () => {
    const book = read(), before = JSON.stringify(book), result = fn(book)
    if (JSON.stringify(book) !== before) {
      book.revision = (Number(book.revision) || 0) + 1
      atomicWriteFileSync(file, JSON.stringify(book, null, 2) + '\n')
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
  const views = (book, opts = {}) => {
    const allowed = opts.states ? new Set(opts.states) : null
    const offset = Math.max(0, Math.trunc(Number(opts.cursor) || 0))
    const limit = Math.max(1, Math.min(200, Math.trunc(Number(opts.limit) || 30)))
    const rows = Object.values(book.items).filter(row => (!allowed || allowed.has(row.state)) && (!opts.source || row.sources.includes(opts.source)))
      .sort((a, b) => a.occurredAt - b.occurredAt || a.discoveredAt.localeCompare(b.discoveredAt) || a.id.localeCompare(b.id))
    return { items: rows.slice(offset, offset + limit), total: rows.length, next_cursor: offset + limit < rows.length ? String(offset + limit) : '', revision: book.revision }
  }
  return {
    file,
    ingest(source, result, options = {}) {
      source = canonicalSource(source)
      if (!SOURCES.has(source)) throw new TypeError('INBOX_SOURCE_INVALID')
      const stamp = iso(options.now ?? now()), scope = bounded(options.scope || source, 200)
      return transaction(book => {
        let added = 0, updated = 0
        const incomingRows = Array.isArray(result?.items) ? result.items : []
        // One index per page avoids scanning the whole durable queue for every row.
        const publicById = new Map()
        for (const row of source === 'dm' || !incomingRows.length ? [] : Object.values(book.items)) if (row.target.kind !== 'dm' && row.target.rpid) {
          const rows = publicById.get(row.target.rpid) || []; rows.push(row); publicById.set(row.target.rpid, rows)
        }
        for (const raw of incomingRows) {
          const incoming = normalizeInboxItem(source, raw)
          let old = locate(book, incoming.id)
          if (!old && incoming.target.kind !== 'dm' && incoming.target.rpid) {
            old = (publicById.get(incoming.target.rpid) || []).find(row => row.target.kind !== incoming.target.kind)
            if (old) { book.aliases ||= {}; book.aliases[incoming.id] = old.id }
          }
          const policy = policyReason(incoming, options.policy || {})
          if (policy && incoming.state !== 'excluded') { incoming.state = 'needs_attention'; incoming.reason = policy }
          if (!old) {
            book.items[incoming.id] = { ...incoming, discoveredAt: stamp, updatedAt: stamp, attempts: 0, nextAttemptAt: '', history: [] }
            if (incoming.target.kind !== 'dm' && incoming.target.rpid) {
              const rows = publicById.get(incoming.target.rpid) || []; rows.push(book.items[incoming.id]); publicById.set(incoming.target.rpid, rows)
            }
            added++
          } else {
            // Rediscovery can fill missing routing/context, never undo a receipt or uncertain send.
            old.sources = [...new Set([...old.sources, source])]
            if (!old.content && incoming.content) old.content = incoming.content
            for (const [key, value] of Object.entries(incoming.target)) if (!old.target[key] || old.target[key] === '0') old.target[key] = value
            // An explicit dynamic route is more precise than its notification's
            // video-shaped fallback; keep the original queue ID as an alias.
            if (incoming.target.kind === 'opus') old.target.kind = 'opus'
            if (incoming.state === 'sent') markSent(old, stamp, raw.receipt || raw.replied_at || 'discovered-receipt')
            else if (old.state === 'needs_attention' && old.reason === 'unresolved_target' && incoming.state !== 'needs_attention') {
              old.state = incoming.state; old.reason = incoming.reason
            }
            old.lastSeenAt = stamp
            updated++
          }
        }
        // Only an acknowledged successful page advances the source checkpoint.
        if (result && typeof result === 'object' && !result.error && result.ok !== false && result.success !== false) {
          const previous = book.sources[scope] || {}
          book.sources[scope] = { ...previous, source, checkedAt: stamp, cursor: bounded(options.cursor ?? result?.next_cursor ?? '', 64000),
            hasMore: result?.has_more === true, lastError: '', added }
        } else {
          book.sources[scope] = { ...(book.sources[scope] || {}), source, attemptAt: stamp, lastError: bounded(options.errorCode || 'fetch_failed', 80) }
        }
        return { added, updated, ...views(book, { limit: options.limit || 30 }) }
      })
    },
    list: options => views(read(), options),
    get: locator => locate(read(), locator) || null,
    source: source => read().sources[source] || null,
    /** Claim one item before generating/sending; a crash never silently releases an uncertain submission. */
    claim(locator, { owner = '', leaseMs = 120000, now: at = now() } = {}) {
      return transaction(book => {
        const item = locate(book, locator)
        if (!item || !['ready', 'needs_context', 'discovered', 'retry_wait'].includes(item.state)
          || millis(item.nextAttemptAt) > at || millis(item.leaseUntil) > at) return null
        const aliases = related(book, item), sent = aliases.find(row => row.state === 'sent')
        if (sent) { markSent(item, iso(at), sent.receipt); return null }
        if (aliases.some(row => aliasBlocks(row, at))) return null
        const token = randomUUID()
        Object.assign(item, { lease: token, leaseOwner: bounded(owner, 100), leaseUntil: iso(at + leaseMs), updatedAt: iso(at) })
        return { ...item, token }
      })
    },
    /** Validate every lease and enter submission in one transaction; no partial group can escape. */
    beginSubmission(records, { now: at = now() } = {}) {
      return transaction(book => {
        const claimed = (Array.isArray(records) ? records : []).map(record => ({ record, item: locate(book, record.id) }))
        if (!claimed.length) return { ok: false, reason: 'empty_claim' }
        const members = new Set(claimed.map(row => row.item?.id))
        for (const { record, item } of claimed) {
          if (!item || !record.token || item.lease !== record.token) return { ok: false, reason: 'lease_mismatch' }
          if (!['ready', 'needs_context', 'discovered', 'retry_wait'].includes(item.state)) return { ok: false, reason: 'already_handled' }
          if (millis(item.leaseUntil) <= at) return { ok: false, reason: 'lease_expired' }
          if (related(book, item).some(row => !members.has(row.id) && (row.state === 'sent' || aliasBlocks(row, at)))) {
            return { ok: false, reason: 'alias_already_handled' }
          }
        }
        const stamp = iso(at)
        for (const { item } of claimed) {
          item.history = [...item.history, { at: stamp, event: 'submitting', from: item.state, to: 'sending' }].slice(-40)
          Object.assign(item, { state: 'sending', reason: '', attempts: item.attempts + 1, updatedAt: stamp })
        }
        return { ok: true }
      })
    },
    transition(locator, event, options = {}) {
      const at = options.now ?? now(), stamp = iso(at)
      return transaction(book => {
        const item = locate(book, locator)
        if (!item) return { ok: false, reason: 'not_found' }
        if (options.token && item.lease !== options.token) return { ok: false, reason: 'lease_mismatch' }
        if (item.state === 'sent') return { ok: event === 'sent', item }
        if (item.reason === 'send_unknown' && !['sent', 'reconciled_unsent', 'attention'].includes(event)) return { ok: false, reason: 'reconciliation_required', item }
        const previous = item.state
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
    due({ now: at = now(), limit = 30 } = {}) {
      const items = Object.values(read().items), blockedAliases = new Map()
      // Build this once per queue read. A blocked old route must not occupy the
      // worker's first slot forever and starve unrelated incoming comments.
      for (const item of items) if (item.target.kind !== 'dm' && aliasBlocks(item, at)) {
        const kinds = blockedAliases.get(item.target.rpid) || new Set()
        kinds.add(item.target.kind); blockedAliases.set(item.target.rpid, kinds)
      }
      return items.filter(item => ['discovered', 'needs_context', 'ready', 'retry_wait'].includes(item.state)
        && millis(item.nextAttemptAt) <= at && millis(item.leaseUntil) <= at
        && (item.target.kind === 'dm' || ![...(blockedAliases.get(item.target.rpid) || [])].some(kind => kind !== item.target.kind)))
        .sort((a, b) => (a.target.kind === 'dm' ? 0 : 1) - (b.target.kind === 'dm' ? 0 : 1)
          || a.occurredAt - b.occurredAt || a.id.localeCompare(b.id)).slice(0, Math.max(1, Math.min(200, Number(limit) || 30)))
    },
    summary() {
      const book = read(), counts = Object.fromEntries(INBOX_STATES.map(state => [state, 0]))
      for (const item of Object.values(book.items)) counts[item.state] = (counts[item.state] || 0) + 1
      return { revision: book.revision, total: Object.keys(book.items).length, counts,
        sources: book.sources, pending: counts.discovered + counts.needs_context + counts.ready + counts.retry_wait,
        attention: counts.needs_attention + counts.sending }
    },
  }
}
