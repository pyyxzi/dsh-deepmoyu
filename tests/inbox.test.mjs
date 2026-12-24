import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInboxStore, normalizeInboxItem } from '../lib/inbox.mjs'
import { dmSkipReason } from '../lib/dm.mjs'

const incoming = (seq = '9007199254740993') => ({ uid: '123', msg_seqno: seq, said: '你好', time: 100, days_ago: 30, is_follow: false })
const fixture = fn => {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-inbox-'))
  try { return fn(createInboxStore(dir), dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('default policy keeps old and unfamiliar human messages; explicit filters remain available', () => {
  assert.equal(dmSkipReason(incoming(), {}), '')
  assert.equal(dmSkipReason(incoming(), { dmReplyFollowedOnly: false }), '')
  assert.match(dmSkipReason(incoming(), { dmReplyFollowedOnly: true }), /没关注/)
  assert.match(dmSkipReason(incoming(), { dmReplyMaxAgeDays: 3 }), /回复范围/)
  assert.equal(dmSkipReason(incoming(), { dmReplyMaxAgeDays: 0 }), '')
})

test('discovery and checkpoints are atomic, durable and idempotent across store instances', () => fixture((store, dir) => {
  store.ingest('dm', { items: [incoming()], has_more: true, next_cursor: 'page-two' })
  createInboxStore(dir).ingest('dm', { items: [incoming()], has_more: false, next_cursor: '' })
  assert.equal(store.summary().total, 1)
  assert.equal(store.source('dm').cursor, '')
  assert.equal(store.due()[0].state, 'needs_context')
  const item = store.due()[0]
  store.transition(item.target, 'context_ready')
  store.transition(item.target, 'sent', { receipt: 'verified:10' })
  createInboxStore(dir).ingest('dm', { items: [incoming()] })
  assert.equal(store.get(item.target).state, 'sent')
  assert.equal(store.due().length, 0)
}))

test('notification/direct comment identities converge without mixing other targets', () => fixture(store => {
  store.ingest('received', { items: [{ bvid: 'BV1234567890', reply_rpid: '777', root_rpid: '0', said: '评论' }] })
  store.ingest('video', { items: [{ bvid: 'BV1234567890', rpid: '777', root: '0', said: '评论' }] })
  store.ingest('opus', { items: [{ opus_id: '9007199254740993', rpid: '778', said: '动态' }] })
  assert.equal(store.summary().total, 2)
  assert.deepEqual(store.get({ kind: 'video', rpid: '777' }).sources, ['received', 'video'])
  store.transition({ kind: 'video', rpid: '777' }, 'sent')
  assert.equal(store.get({ kind: 'opus', opus_id: '9007199254740993', rpid: '778' }).state, 'ready')
}))

test('preflight failures retry but an uncertain submission cannot be silently reopened', () => fixture(store => {
  store.ingest('dm', { items: [incoming()] })
  const target = store.due()[0].target
  store.transition(target, 'preflight_failed', { now: 1000, retryAt: 31000 })
  assert.equal(store.due({ now: 2000 }).length, 0)
  assert.equal(store.due({ now: 31000 }).length, 1)
  store.transition(target, 'submitting', { now: 31000 })
  store.transition(target, 'send_unknown', { now: 32000 })
  assert.equal(store.due({ now: 99999999 }).length, 0)
  assert.equal(store.transition(target, 'ready').reason, 'reconciliation_required')
  assert.equal(store.transition(target, 'attention', { reason: 'pending_review' }).reason, 'reconciliation_required')
  store.ingest('dm', { items: [incoming()] })
  assert.equal(store.get(target).reason, 'send_unknown')
  store.transition(target, 'sent', { receipt: 'platform-confirmed' })
  assert.equal(store.get(target).state, 'sent')
}))

test('read failures keep the previous source cursor and do not mark unseen work complete', () => fixture(store => {
  store.ingest('dm', { items: [incoming()], has_more: true, next_cursor: 'continue' })
  store.ingest('dm', { ok: false, error: 'private error text should not persist', items: [] })
  assert.equal(store.source('dm').cursor, 'continue')
  assert.equal(store.summary().pending, 1)
  assert.ok(!readFileSync(store.file, 'utf8').includes('private error text'))
}))

test('claims exclude concurrent workers; a crashed in-flight send stays visible for reconciliation', () => fixture((store, dir) => {
  store.ingest('dm', { items: [incoming()] })
  const target = store.due()[0].target
  const claim = store.claim(target, { now: 1000, leaseMs: 1000 })
  assert.ok(claim.token)
  assert.equal(createInboxStore(dir).claim(target, { now: 1001 }), null)
  assert.equal(store.transition(target, 'submitting', { token: 'wrong' }).ok, false)
  store.transition(target, 'submitting', { token: claim.token, now: 1100 })
  assert.equal(store.due({ now: 999999 }).length, 0)
  assert.equal(store.summary().attention, 1)
}))

test('self/system entries are explicitly excluded; unresolved routing is retained for attention', () => fixture(store => {
  store.ingest('dm', { items: [incoming(), { ...incoming('2'), is_me: true }, { ...incoming('3'), is_system: true }] })
  store.ingest('received', { items: [{ reply_rpid: '700', said: '找不到来源的回复' }] })
  assert.equal(store.summary().counts.excluded, 2)
  assert.equal(store.summary().counts.needs_attention, 1)
  assert.equal(store.summary().pending, 1)
  const invalid = normalizeInboxItem('dm', { uid: Number.MAX_SAFE_INTEGER + 2 })
  assert.equal(invalid.target.uid, '')
  assert.equal(invalid.state, 'needs_attention')
}))

test('corrupted inbox files fail closed and preserve the original bytes', () => fixture((store, dir) => {
  const file = join(dir, 'inbox.json')
  writeFileSync(file, '{broken')
  assert.throws(() => store.ingest('dm', { items: [incoming()] }))
  assert.equal(readFileSync(file, 'utf8'), '{broken')
}))

test('video notifications and explicit dynamic routing share one target without merging different dynamics', () => fixture(store => {
  store.ingest('received', { items: [{ bvid: 'BV1234567890', rpid: '777', said: '评论', time: 1 }] })
  store.ingest('opus', { items: [{ opus_id: '11', rpid: '777', said: '评论' }] })
  assert.equal(store.summary().total, 1)
  assert.equal(store.get({ kind: 'video', rpid: '777' }).target.kind, 'opus')
  const target = { kind: 'opus', opus_id: '11', rpid: '777' }
  const claim = store.claim(target, { now: 1000 })
  assert.ok(claim.token)
  assert.equal(store.claim({ kind: 'video', rpid: '777' }, { now: 1001 }), null)
  assert.equal(store.beginSubmission([claim], { now: 1002 }).ok, true)
  store.transition(target, 'sent', { token: claim.token, now: 1003, receipt: 'platform-1' })
  assert.equal(store.get({ kind: 'video', rpid: '777' }).state, 'sent')
  store.ingest('opus', { items: [{ opus_id: '22', rpid: '777', said: '另一条动态' }] })
  assert.equal(store.summary().total, 2)
  assert.equal(store.get({ kind: 'opus', opus_id: '22', rpid: '777' }).state, 'ready')
  assert.equal(normalizeInboxItem('received', { target: { opus_id: '33', rpid: '888' } }).target.kind, 'opus')
}))

test('rediscovered confirmed replies reconcile queued work and invalidate its older generation lease', () => fixture(store => {
  store.ingest('dm', { items: [incoming()] })
  const claim = store.claim(store.due()[0].id, { now: 1000 })
  store.ingest('dm', { items: [{ ...incoming(), already_replied: true }] }, { now: 1001 })
  assert.equal(store.get(claim.id).state, 'sent')
  assert.equal(store.get(claim.id).lease, undefined)
  assert.equal(store.beginSubmission([claim], { now: 1002 }).ok, false)
  assert.equal(store.due({ now: 9999999 }).length, 0)
}))

test('group submission validates every lease atomically and rejects expired generators', () => fixture((store, dir) => {
  store.ingest('dm', { items: [incoming('1'), incoming('2')] })
  const first = store.claim({ kind: 'dm', uid: '123', msg_seqno: '1' }, { now: 1000, leaseMs: 100 })
  const second = store.claim({ kind: 'dm', uid: '123', msg_seqno: '2' }, { now: 1000, leaseMs: 1000 })
  assert.equal(store.beginSubmission([second, first], { now: 1101 }).reason, 'lease_expired')
  assert.equal(store.get(second.id).state, 'needs_context', 'first validated member must not become partially sending')
  const replacement = createInboxStore(dir).claim(first.id, { now: 1101, leaseMs: 1000 })
  assert.equal(store.beginSubmission([first], { now: 1102 }).reason, 'lease_mismatch')
  assert.equal(store.beginSubmission([replacement, second], { now: 1102 }).ok, true)
  assert.equal(store.beginSubmission([replacement], { now: 1103 }).reason, 'already_handled')
  assert.equal(store.due({ now: 99999999 }).length, 0)
}))

test('old separately stored video/opus duplicates cannot acquire competing leases', () => fixture((store, dir) => {
  const a = normalizeInboxItem('video', { bvid: 'BV1234567890', rpid: '777', said: '评论', time: 1 })
  const b = normalizeInboxItem('opus', { opus_id: '11', rpid: '777', said: '评论', time: 1 })
  const decorate = row => ({ ...row, discoveredAt: new Date(0).toISOString(), history: [], attempts: 0 })
  writeFileSync(store.file, JSON.stringify({ schema: 1, revision: 0, sources: {}, items: { [a.id]: decorate(a), [b.id]: decorate(b) } }))
  const claim = store.claim(a.id, { now: 1000 })
  assert.equal(createInboxStore(dir).claim(b.id, { now: 1001 }), null)
  store.transition(a.id, 'sent', { token: claim.token, now: 1002, receipt: 'same-comment' })
  assert.equal(store.claim(b.id, { now: 1003 }), null)
  assert.equal(store.get(b.id).state, 'sent')
  assert.equal(store.get(b.id).receipt, 'same-comment')
}))

for (const state of ['send_unknown', 'pending_review', 'sending', 'lease', 'retry_wait']) {
  test(`an old alias blocked by ${state} never starves independent replies or bypasses its waiting period`, () => fixture(store => {
    const decorate = row => ({ ...row, discoveredAt: new Date(0).toISOString(), history: [], attempts: 0 })
    const video = decorate(normalizeInboxItem('video', { bvid: 'BV1234567890', rpid: '1', text: '旧通知', time: 1 }))
    const opus = decorate(normalizeInboxItem('opus', { opus_id: '11', rpid: '1', text: '同一评论', time: 1 }))
    const other = decorate(normalizeInboxItem('video', { bvid: 'BV1234567890', rpid: '2', text: '独立评论', time: 1 }))
    if (state === 'send_unknown' || state === 'pending_review') { opus.state = 'needs_attention'; opus.reason = state }
    else if (state === 'lease') opus.leaseUntil = new Date(2000).toISOString()
    else if (state === 'retry_wait') { opus.state = state; opus.nextAttemptAt = new Date(2000).toISOString() }
    else opus.state = state
    writeFileSync(store.file, JSON.stringify({ schema: 1, revision: 0, sources: {}, items: {
      [video.id]: video, [opus.id]: opus, [other.id]: other,
    } }))
    assert.equal(store.due({ now: 1000 })[0].id, other.id)
    assert.equal(store.claim(video.id, { now: 1000 }), null)
    assert.equal(store.due({ now: 1001 })[0].id, other.id)
    assert.ok(store.claim(other.id, { now: 1001 }))
    assert.notEqual(store.get(video.id).state, 'sent', 'an unknown outcome is never fabricated as sent')
    if (state === 'lease' || state === 'retry_wait') {
      assert.equal(store.due({ now: 2001 })[0].id, video.id, 'the old route becomes eligible only when the real wait expires')
    } else {
      store.transition(opus.id, 'reconciled_unsent', { now: 1002, retryAt: 2000 })
      assert.equal(store.due({ now: 1500 }).length, 0, 'explicit reconciliation still preserves its new retry delay')
      assert.equal(store.due({ now: 2003 })[0].id, video.id)
    }
  }))
}

test('public age uses original source seconds and rolls over without changing records or a cached summary', () => fixture((_, dir) => {
  let at = 1_800_000_000_000
  const store = createInboxStore(dir, { now: () => at }), week = 7 * 86400
  const items = [at / 1000, at / 1000 - week, at / 1000 - week - 1, undefined, 0, at / 1000 + 300, at, true]
    .map((time, i) => ({ time, rpid: String(i + 1), bvid: 'BV1234567890', said: '公开内容' }))
  store.ingest('video', { items })
  const snapshot = store.summary()
  assert.equal(snapshot.pending, 8)
  assert.equal(snapshot.recent, 2)
  assert.equal(snapshot.archived, 6)
  assert.equal(snapshot.retry, 0)
  assert.deepEqual(store.due().map(item => item.target.rpid), ['2', '1'])
  assert.equal(store.list({ view: 'archived' }).total, 6)
  assert.equal(store.list({ view: 'recent' }).total, 2)
  assert.equal(store.list().total, 8)
  assert.equal(store.claim('comment:3'), null)
  const claim = store.claim('comment:2')
  assert.ok(claim.token)
  const before = store.summary()
  at += 1
  assert.equal(store.beginSubmission([claim]).reason, 'historical')
  const after = store.summary()
  assert.equal(after.recent, 1)
  assert.equal(after.archived, 7)
  assert.equal(after.revision, before.revision)
  assert.equal(store.get('comment:2').state, 'ready')
  store.transition('comment:1', 'preflight_failed')
  assert.equal(store.summary().retry, 1)
  assert.equal(store.summary().recent, 0)
  at += 8 * 86400000
  assert.equal(store.due().length, 0)
}))

test('manually paged history is read-only even after publication of the same message on the head page', () => fixture((store, dir) => {
  const items = [{ bvid: 'BV1234567890', rpid: '5', time: Math.floor(Date.now() / 1000) }]
  store.ingest('video', { items }, { history: true })
  createInboxStore(dir).ingest('video', { items })
  assert.equal(store.summary().archived, 1)
  assert.equal(store.due().length, 0)
  assert.equal(store.claim('comment:5'), null)
  store.ingest('video', { items: [{ ...items[0], already_replied: true, receipt: 'proof' }] })
  assert.equal(store.get('comment:5').receipt, 'proof')
  assert.equal(store.summary().archived, 0)
}))

test('actual public age distribution partitions the dashboard without deleting existing rows', () => fixture((_, dir) => {
  const now = 1_800_000_000_000, store = createInboxStore(dir, { now: () => now })
  const items = Array.from({ length: 1361 }, (_, i) => ({ bvid: 'BV1234567890', rpid: String(i + 1),
    time: now / 1000 - (i < 1318 ? 31 : i < 1357 ? 8 : 2) * 86400, text: '测试评论' }))
  store.ingest('video', { items }, { preview: false })
  const summary = store.summary()
  assert.deepEqual([summary.recent, summary.archived, summary.pending], [4, 1357, 1361])
  assert.equal(store.list({ view: 'recent' }).total, 4)
  assert.equal(store.due().length, 4)
  assert.equal(store.list().items[0].target.rpid, '1358')
  assert.equal(store.get('comment:1').state, 'ready')
}))

test('repeated pages do not rewrite the durable book, alias and checkpoint updates invalidate displays', () => fixture((store, dir) => {
  const page = { items: [{ bvid: 'BV1234567890', rpid: '5', time: Math.floor(Date.now() / 1000) }], next_cursor: 'a', has_more: true }
  const first = store.ingest('video', page, { now: 1000 })
  const original = readFileSync(store.file)
  for (let i = 0; i < 10; i++) {
    const repeated = store.ingest('video', page, { now: 2000 + i, preview: false })
    assert.deepEqual(repeated, { added: 0, updated: 0, revision: first.revision })
  }
  assert.deepEqual(readFileSync(store.file), original)
  const view = store.summary()
  view.sources.video.cursor = 'poison'; view.counts.ready = 56
  assert.equal(store.summary().sources.video.cursor, 'a')
  assert.equal(store.summary().counts.ready, 1)
  const other = createInboxStore(dir)
  other.ingest('video', { ...page, next_cursor: 'b', partial_errors: [{ code: 'temporary' }] })
  assert.equal(store.summary().sources.video.cursor, 'a')
  other.ingest('video', { ...page, next_cursor: 'b' })
  assert.equal(store.summary().sources.video.cursor, 'b')
  other.transition('comment:5', 'sent', { receipt: 'verified' })
  assert.equal(store.summary().counts.sent, 1)
  assert.equal(store.summary().pending, 0)
}))

test('enabled channels are selected before limiting, invalid data cannot advance a receipt', () => fixture(store => {
  store.ingest('dm', { items: Array.from({ length: 110 }, (_, i) => incoming(i + 1)) })
  const items = [{ bvid: 'BV1234567890', rpid: '5', time: Math.floor(Date.now() / 1000) }]
  store.ingest('video', { items })
  store.ingest('video', { ok: false, items: [{ ...items[0], already_replied: true }] })
  assert.equal(store.due({ limit: 1, allow: kind => kind === 'video' })[0].id, 'comment:5')
}))

test('a displayed page cannot poison a later page, change its clock or mask another process', () => fixture((store, dir) => {
  const items = Array.from({ length: 4 }, (_, seq) => ({ time: 123, rpid: String(seq + 1), bvid: 'BV1234567890', text: 'stable' }))
  store.ingest('video', { items })
  const opts = { now: 123_000, view: 'recent', limit: 2, states: ['ready'] }
  const page = store.list(opts)
  assert.equal(page.total, 4)
  page.items[0].target.rpid = 'poison'
  page.items.length = 0
  assert.equal(store.list(opts).items[0].target.rpid, '1')
  assert.equal(store.list({ ...opts, cursor: '2' }).items[0].target.rpid, '3')
  assert.equal(store.list({ ...opts, now: 123_000 + 7 * 86400000 + 1 }).total, 0)
  assert.equal(store.list({ ...opts, now: 122_999 }).total, 0)
  assert.equal(store.list(opts).total, 4)
  const other = createInboxStore(dir)
  other.transition('comment:1', 'sent', { now: 123_000, receipt: 'confirmed' })
  assert.equal(store.list(opts).total, 3)
  assert.equal(store.list({ ...opts, states: ['sent'] }).items[0].receipt, 'confirmed')
}))

test('repeat detection includes checkpoint changes and cannot eclipse writes, corruption or confirmed replies', () => fixture((store, dir) => {
  const row = { time: 123, rpid: '77', bvid: 'BV1234567890', text: 'stable' }
  const opts = { preview: false, now: 128_000 }
  const same = () => store.ingest('video', { items: [row] }, opts)
  const first = same()
  for (let i = 0; i < 5; i++) assert.equal(same().revision, first.revision)
  createInboxStore(dir).ingest('received', { items: [row] }, opts)
  const second = same()
  assert.ok(second.revision > first.revision)
  assert.equal(same().revision, second.revision)
  row.already_replied = true
  row.receipt = 'arrived'
  assert.equal(same().updated, 1)
  assert.equal(store.get('comment:77').receipt, row.receipt)
  const changed = store.ingest('video', { items: [row], next_cursor: 'updated', has_more: true }, opts)
  assert.equal(same().revision, changed.revision + 1)
  same()
  writeFileSync(store.file, '{broken')
  assert.throws(same)
  assert.throws(() => store.list())
  assert.equal(readFileSync(store.file, 'utf8'), '{broken')
}))

test('large inbox dispatcher serializes requests, respects external writes and rejects work after disposal', async t => {
  const { createInboxDispatcher } = await import('../lib/inbox.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-inbox-worker-'))
  const store = createInboxStore(dir), io = createInboxDispatcher(store, { threshold: 0, idleMs: 30 })
  t.after(async () => { await io.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const now = 1_800_000_000_000
  const items = [1, 2, 3].map(n => ({ time: now / 1000 - n, rpid: String(n), bvid: 'BV1234567890', text: 'comment' }))
  const [first, second] = await Promise.all([io.ingest('video', { items }, { now, preview: false }), io.list({ now, view: 'recent' })])
  assert.equal(first.added, 3)
  assert.equal(second.total, 3)
  assert.equal(second.revision, first.revision)
  assert.equal((await io.due({ now, limit: 1 }))[0].id, 'comment:3')
  assert.deepEqual(await io.due({ now, allow: channel => channel === 'dm' }), [])
  store.transition('comment:3', 'sent', { receipt: 'ok', now })
  assert.equal((await io.due({ now, limit: 1 }))[0].id, 'comment:2')
  await assert.rejects(io.ingest('illegal', {}), /INBOX_SOURCE_INVALID/)
  assert.equal((await io.list({ now, states: ['sent'] })).total, 1)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal((await io.list({ now })).total, 3)
  await io.dispose()
  await assert.rejects(io.list(), /INBOX_DISPOSED/)
})
