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
  store.ingest('received', { items: [{ bvid: 'BV1234567890', rpid: '777', said: '评论' }] })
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
  const a = normalizeInboxItem('video', { bvid: 'BV1234567890', rpid: '777', said: '评论' })
  const b = normalizeInboxItem('opus', { opus_id: '11', rpid: '777', said: '评论' })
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
    const other = decorate(normalizeInboxItem('video', { bvid: 'BV1234567890', rpid: '2', text: '独立评论', time: 2 }))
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
