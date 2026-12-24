import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInboxStore } from '../lib/inbox.mjs'
import { createSocialWorker } from '../lib/social-worker.mjs'

const dm = (seq, text = `消息${seq}`) => ({ uid: '123', msg_seqno: String(seq), text, said: text, is_me: false,
  sender_uid: '123', is_follow: true, time: Number(seq), days_ago: 0 })
async function fixture(run, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-social-processing-'))
  const inbox = createInboxStore(dir)
  let at = 1000000, cfg = { autoReplyDm: true, inboxAutoReply: true, inboxPollSeconds: 60, ...options.config }
  let send = options.send || (async () => ({ ok: true, success: true, rpid: '444' }))
  let reply = options.reply || (async () => '{"reply":"看到了，这两个想法确实能接起来。"}')
  let thread = options.thread || (() => ({ ok: true, talker_id: '123', items: options.items || [dm(3)], has_more: false }))
  const calls = [], modelCalls = [], initial = options.items || [dm(3)]
  inbox.ingest('dm', { items: initial }, { now: at })
  let worker
  const context = { inbox, calls, modelCalls, advance: ms => { at += ms }, setConfig: patch => { cfg = { ...cfg, ...patch } },
    setSend: fn => { send = fn }, setReply: fn => { reply = fn }, setThread: fn => { thread = fn },
    tick: options => worker.tick(options), snapshot: () => worker.snapshot(), dispose: () => worker.dispose(), cancelCurrent: () => worker.cancelCurrent(),
    state: () => JSON.parse(readFileSync(join(dir, 'social-worker.json'), 'utf8')) }
  worker = createSocialWorker({ stateDir: dir, inbox, now: () => at, getConfig: () => cfg,
    invoke: async (name, args, signal) => {
      calls.push({ name, args })
      if (name === 'bili_dm_thread') return thread(args, context)
      if (name === 'bili_dm_reply') return send(args, context, signal)
      return { ok: true, items: [], has_more: false }
    }, complete: async request => { modelCalls.push(request); return reply(request, context) } })
  try { await run(context) } finally { worker.dispose(); rmSync(dir, { recursive: true, force: true }) }
}
const sends = ctx => ctx.calls.filter(row => row.name === 'bili_dm_reply')
const target = seq => ({ kind: 'dm', uid: '123', msg_seqno: String(seq) })

test('continuous incoming messages produce one reply to the newest message and one shared receipt', () => fixture(async f => {
  await f.tick()
  assert.equal(sends(f).length, 1)
  assert.equal(sends(f)[0].args.msg_seqno, '3')
  assert.deepEqual(JSON.parse(f.modelCalls[0].prompt).messages.map(row => row.id), ['dm:123:1', 'dm:123:2', 'dm:123:3'])
  for (const seq of [1, 2, 3]) {
    assert.equal(f.inbox.get(target(seq)).state, 'sent')
    assert.equal(f.inbox.get(target(seq)).receipt, '444')
  }
  f.advance(15000); await f.tick()
  assert.equal(sends(f).length, 1)
}, { items: [dm(1), dm(2), dm(3)] }))

test('the host may record the primary receipt and release its lease before returning', () => fixture(async f => {
  f.setSend(async args => {
    f.inbox.transition(target(args.msg_seqno), 'sent', { receipt: 'host-confirmed' })
    return { ok: true, success: true, rpid: 'host-confirmed', guard_status: 'sent' }
  })
  await f.tick()
  assert.equal(f.inbox.get(target(1)).state, 'sent')
  assert.equal(f.inbox.get(target(3)).receipt, 'host-confirmed')
}, { items: [dm(1), dm(3)] }))

test('only the latest continuous exchange is covered; older pending messages are not falsely sent', () => fixture(async f => {
  f.setThread(() => ({ ok: true, talker_id: '123', items: [dm(1), { ...dm(2), sender_uid: '999', is_me: true }, dm(3)] }))
  await f.tick()
  assert.equal(sends(f)[0].args.msg_seqno, '3')
  assert.equal(f.inbox.get(target(1)).state, 'needs_attention')
  assert.equal(f.inbox.get(target(1)).reason, 'outside_current_exchange')
  assert.equal(f.inbox.get(target(3)).state, 'sent')
  assert.deepEqual(JSON.parse(f.modelCalls[0].prompt).messages.map(row => row.id), ['dm:123:3'])
}, { items: [dm(1), dm(3)] }))

test('newer messages discovered in the directed thread become the reply target without losing older context', () => fixture(async f => {
  f.setThread(() => ({ ok: true, talker_id: '123', items: [dm(1), dm(3), dm(4)] }))
  await f.tick()
  assert.equal(sends(f)[0].args.msg_seqno, '4')
  assert.equal(f.inbox.get(target(4)).state, 'sent')
  assert.equal(f.inbox.get(target(1)).state, 'sent')
}, { items: [dm(1), dm(3)] }))

test('unknown send outcomes retain all covered messages for reconciliation and never auto-resend', () => fixture(async f => {
  f.setSend(async () => ({ ok: false, unknown: true }))
  await f.tick()
  for (const seq of [1, 3]) assert.equal(f.inbox.get(target(seq)).reason, 'send_unknown')
  f.advance(60000); await f.tick()
  assert.equal(sends(f).length, 1)
  assert.equal(f.state().deliveries['dm:123:3'].state, 'unknown')
}, { items: [dm(1), dm(3)] }))

test('typed preflight failure is retryable even if a legacy result also says unknown', () => fixture(async f => {
  f.setSend(async () => ({ ok: false, unknown: true, code: 'DM_PREFLIGHT_FAILED', retryable: true }))
  await f.tick()
  assert.equal(f.inbox.get(target(3)).state, 'retry_wait')
  assert.equal(f.inbox.get(target(3)).reason, 'preflight_failed')
  f.advance(15000); await f.tick()
  assert.equal(sends(f).length, 1)
}))

test('a host-recorded preflight failure releases the lease without becoming an uncertain send', () => fixture(async f => {
  f.setSend(async args => {
    f.inbox.transition(target(args.msg_seqno), 'preflight_failed')
    return { ok: false, code: 'DM_PREFLIGHT_FAILED', retryable: true }
  })
  await f.tick()
  assert.equal(f.inbox.get(target(3)).reason, 'preflight_failed')
  assert.equal(f.inbox.get(target(3)).retryFailures, 1)
}))

for (const code of ['SEND_PERMISSION_REVOKED', 'AUTONOMY_LEASE_LOST', 'CONTENT_PAUSED', 'MODE_REQUIRED']) {
  test(`submit guard ${code} stays retryable without a false unknown outcome`, () => fixture(async f => {
    f.setSend(async () => { throw Object.assign(new Error('stopped before wire submission'), { code }) })
    await f.tick()
    assert.equal(f.inbox.get(target(3)).state, 'retry_wait')
    assert.equal(f.inbox.get(target(3)).reason, 'preflight_failed')
  }))
}

test('queued manual review does not count as success; its later primary receipt settles the exact group', () => fixture(async f => {
  f.setSend(async () => ({ ok: true, queued: true, duplicate: true, reviewId: 'review-1' }))
  await f.tick()
  for (const seq of [1, 3]) {
    assert.equal(f.inbox.get(target(seq)).state, 'needs_attention')
    assert.equal(f.inbox.get(target(seq)).reason, 'pending_review')
  }
  f.advance(15000); await f.tick()
  assert.equal(sends(f).length, 1)
  f.inbox.transition(target(3), 'sent', { receipt: 'approved-444' })
  f.advance(15000); await f.tick()
  assert.equal(f.inbox.get(target(1)).state, 'sent')
  assert.equal(f.inbox.get(target(1)).receipt, 'approved-444')
  assert.equal(sends(f).length, 1)
}, { items: [dm(1), dm(3)] }))

test('alreadyReplied camelCase reconciles that target without pretending a new grouped reply was delivered', () => fixture(async f => {
  f.setSend(async () => ({ ok: false, blocked: true, alreadyReplied: true }))
  await f.tick()
  assert.equal(f.inbox.get(target(3)).state, 'sent')
  assert.equal(f.inbox.get(target(1)).reason, 'coverage_not_verified')
}, { items: [dm(1), dm(3)] }))

test('transport throws after submission are uncertain, while generation errors stay retryable', () => fixture(async f => {
  f.setSend(async () => { throw Error('synthetic post-send transport failure') })
  await f.tick()
  assert.equal(f.inbox.get(target(3)).reason, 'send_unknown')
}))

for (const [label, receipt] of [['missing', undefined], ['malformed', {}], ['unclassified', { ok: false, error: 'timeout' }]]) {
  test(label + ' post-dispatch receipt requires reconciliation, including after a forced tick', () => fixture(async f => {
    f.setSend(async () => receipt)
    await f.tick()
    assert.equal(f.inbox.get(target(3)).reason, 'send_unknown')
    assert.equal(f.inbox.summary().attention, 1)
    f.advance(3600000)
    await f.tick({ force: true })
    assert.equal(sends(f).length, 1)
  }))
}

test('generation errors release leases and retry without sending', () => fixture(async f => {
  f.setReply(async () => { throw Error('synthetic generation failure') })
  await f.tick()
  assert.equal(f.inbox.get(target(3)).reason, 'preflight_failed')
  assert.equal(f.inbox.get(target(3)).lease, undefined)
  assert.equal(sends(f).length, 0)
}))

test('stopping during generation prevents send and leaves an explicit retryable state', () => fixture(async f => {
  f.setReply(async () => { f.dispose(); return '{"reply":"这条不会发出。"}' })
  await f.tick()
  assert.equal(sends(f).length, 0)
  assert.equal(f.inbox.get(target(3)).state, 'retry_wait')
}))

test('cancelCurrent stops only the current work and permits a later tick', () => fixture(async f => {
  f.setReply(async () => { f.cancelCurrent(); return '{"reply":"这次取消。"}' })
  await f.tick()
  assert.equal(sends(f).length, 0)
  assert.equal(f.inbox.get(target(3)).reason, 'preflight_failed')
  f.setReply(async () => '{"reply":"下一次正常接话。"}')
  f.advance(60000)
  await f.tick()
  assert.equal(sends(f).length, 1)
  assert.equal(f.inbox.get(target(3)).state, 'sent')
}))

test('stopping after a confirmed send still records the receipt', () => fixture(async f => {
  f.setSend(async () => { f.dispose(); return { ok: true, success: true, rpid: 'stop-444' } })
  await f.tick()
  assert.equal(f.inbox.get(target(3)).state, 'sent')
  assert.equal(f.inbox.get(target(3)).receipt, 'stop-444')
}))

test('cancelling an in-flight send without confirmation retains uncertainty', () => fixture(async f => {
  f.setSend(async () => { f.dispose(); throw Object.assign(Error('cancelled after dispatch'), { name: 'AbortError' }) })
  await f.tick()
  assert.equal(f.inbox.get(target(3)).reason, 'send_unknown')
  assert.equal(f.inbox.get(target(3)).state, 'needs_attention')
}))

test('overlong private replies are rewritten as complete text instead of sliced', () => fixture(async f => {
  let attempt = 0
  f.setReply(async request => {
    attempt++
    assert.match(request.system, /最多200字/)
    return JSON.stringify({ reply: attempt === 1 ? '很长'.repeat(110) : '完整短句，不会从中间截断。' })
  })
  await f.tick()
  assert.equal(f.modelCalls.length, 2)
  assert.equal(sends(f)[0].args.text, '完整短句，不会从中间截断。')
}))

test('a second overlong answer remains queued and sends nothing', () => fixture(async f => {
  f.setReply(async () => JSON.stringify({ reply: '过长'.repeat(110) }))
  await f.tick()
  assert.equal(f.modelCalls.length, 2)
  assert.equal(sends(f).length, 0)
  assert.equal(f.inbox.get(target(3)).reason, 'preflight_failed')
}))

test('revoking the master switch during generation prevents sending', () => fixture(async f => {
  f.setReply(async () => { f.setConfig({ inboxAutoReply: false }); return '{"reply":"不会发送。"}' })
  await f.tick()
  assert.equal(sends(f).length, 0)
  assert.equal(f.inbox.get(target(3)).state, 'retry_wait')
}))

test('an unknown generation error pauses polling until explicit retry', () => fixture(async f => {
  f.setReply(async () => { throw Object.assign(new Error('sensitive detail'), { code: 'UNKNOWN' }) })
  assert.equal((await f.tick()).blocked, true)
  const calls = f.calls.length
  assert.equal(f.snapshot().blocked, true)
  assert.ok(!JSON.stringify(f.state()).includes('sensitive detail'))
  f.advance(3600000)
  assert.equal((await f.tick()).reason, 'blocked')
  assert.equal(f.calls.length, calls)
  f.setReply(async () => '{"reply":"已恢复。"}')
  await f.tick({ force: true })
  assert.equal(f.snapshot().blocked, false)
  assert.equal(sends(f).length, 1)
}))

test('known timeouts back off at most three times and release each failed attempt', () => fixture(async f => {
  f.setReply(async () => { throw Object.assign(new Error('synthetic'), { code: 'TIMEOUT' }) })
  for (const delay of [30000, 120000, 600000]) {
    assert.equal((await f.tick()).blocked, false)
    assert.equal(f.inbox.get(target(3)).lease, undefined)
    assert.equal((await f.tick()).reason, 'backoff')
    f.advance(delay)
  }
  assert.equal((await f.tick()).blocked, true)
  f.advance(3600000)
  assert.equal((await f.tick()).reason, 'blocked')
  assert.equal(f.modelCalls.length, 4)
  assert.equal(f.inbox.get(target(3)).retryFailures, 4)
}))
