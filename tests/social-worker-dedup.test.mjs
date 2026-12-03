import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInboxStore } from '../lib/inbox.mjs'
import { createReplyHistory } from '../lib/reply-history.mjs'
import { createSocialWorker } from '../lib/social-worker.mjs'

const target = { kind: 'video', bvid: 'BV1234567890', rpid: '101', uid: '123' }
const repeated = '这段反转来得太突然了我完全没有反应过来'
async function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-worker-dedup-'))
  let at = 100000000
  const inbox = createInboxStore(dir), calls = [], models = [], workers = []
  inbox.ingest('video', { items: [{ ...target, text: '这个结局你猜到了吗', time: 1 }] }, { now: at })
  const f = { dir, inbox, calls, models, advance: ms => { at += ms },
    history: createReplyHistory(dir, { now: () => at }),
    worker(complete, name = 'worker') {
      const worker = createSocialWorker({ stateDir: dir, inbox: createInboxStore(dir), now: () => at,
        getConfig: () => ({ inboxAutoReply: true, replyToComments: true }),
        complete: async request => { models.push({ name, request }); return complete(request, f) },
        invoke: async (tool, args) => {
          if (tool === 'bili_reply') { calls.push({ name, tool, args }); return { ok: true, success: true, rpid: '999' } }
          return { ok: true, items: [], has_more: false }
        } })
      workers.push(worker); return worker
    } }
  try { await run(f) } finally { for (const worker of workers) worker.dispose(); rmSync(dir, { recursive: true, force: true }) }
}

test('public auto replies see recent wording and rewrite repeated bodies only once', () => fixture(async f => {
  f.history.remember({ ...target, rpid: '100', text: repeated })
  let attempts = 0
  const worker = f.worker(async request => {
    attempts++
    assert.deepEqual(JSON.parse(request.prompt).previousReplies, [repeated])
    return JSON.stringify({ reply: attempts === 1 ? repeated + '[doge]' : '没猜到，前面那句原来是在挖坑啊 [笑哭]' })
  })
  await worker.tick()
  assert.equal(attempts, 2)
  assert.equal(f.calls.length, 1)
  assert.match(f.calls[0].args.text, /没猜到/)
  assert.equal(f.inbox.get(target).state, 'sent')
  assert.equal(f.history.recent(target).length, 2)
}))

test('a repeatedly copied public answer remains retryable without sending or claiming success', () => fixture(async f => {
  f.history.remember({ ...target, rpid: '100', text: repeated })
  const worker = f.worker(async () => JSON.stringify({ reply: repeated }))
  await worker.tick()
  assert.equal(f.models.length, 2)
  assert.equal(f.calls.length, 0)
  assert.equal(f.inbox.get(target).state, 'retry_wait')
}))

test('an expired slow generation cannot send after another worker has already handled its target', () => fixture(async f => {
  let started, release
  const ready = new Promise(resolve => { started = resolve })
  const slow = new Promise(resolve => { release = resolve })
  const first = f.worker(async () => { started(); await slow; return JSON.stringify({ reply: '这结尾我真没有猜到，伏笔藏得也太深了' }) }, 'slow')
  const second = f.worker(async () => JSON.stringify({ reply: '前面那个镜头一下就对上了，原来早有提示' }), 'fast')
  const pending = first.tick()
  await ready
  f.advance(180001)
  await second.tick()
  release()
  await pending
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].name, 'fast')
  assert.equal(f.inbox.get(target).state, 'sent')
}))

test('a lease expiring during generation prevents submission even before another worker takes over', () => fixture(async f => {
  const worker = f.worker(async () => {
    f.advance(180001)
    return JSON.stringify({ reply: '没猜到，回头再看前面几句就能对上了' })
  })
  await worker.tick()
  assert.equal(f.calls.length, 0)
  assert.equal(f.inbox.get(target).state, 'retry_wait')
}))

test('a confirmed receipt discovered during generation suppresses the stale reply before dispatch', () => fixture(async f => {
  const worker = f.worker(async () => {
    f.inbox.ingest('video', { items: [{ ...target, text: '这个结局你猜到了吗', already_replied: true }] })
    return JSON.stringify({ reply: '没猜到，回头再看前面几句就能对上了' })
  })
  await worker.tick()
  assert.equal(f.calls.length, 0)
  assert.equal(f.inbox.get(target).state, 'sent')
}))
