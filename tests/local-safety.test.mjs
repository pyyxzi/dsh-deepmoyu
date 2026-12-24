import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function host(t, goals, llm) {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-local-')), home = join(dir, 'bili-duty')
  mkdirSync(home)
  const config = { sessionModelId: 'test/reader', autoComment: true, autoReplyDm: true, autoMoment: true, replyToComments: true,
    inboxAutoReply: true, scheduleEnabled: true, peakValley: true, dmMode: 'both', dmUid: '123', backgroundWindowStart: '03:00', backgroundWindowEnd: '07:00', platform: { read: true, write: true }, idleChatter: false }
  writeFileSync(join(home, 'config.json'), JSON.stringify(config))
  const cleanups = [], tools = new Map()
  let handle
  const agent = { id: 'local', session: { header: { agentPreset: 'dafeiyu', cwd: dir } },
    ctx: { tools: { register(spec) { tools.set(spec.name, spec); return () => tools.delete(spec.name) } } } }
  apply({ get: key => key === 'llm' ? llm : key === 'goals' ? goals : key === 'dshHomePath' ? (...parts) => join(dir, ...parts) : key === 'agents' ? { list: () => [agent] } : undefined,
    settings: { describe: () => [] }, logger: { info() {} }, on() { return () => {} },
    webServer: { register(route) { handle = route.handler; return { dispose() {} } } },
    effect(fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off) } }, {})
  t.after(() => { for (const fn of cleanups.reverse()) fn(); rmSync(dir, { recursive: true, force: true }) })
  async function request(path, body) {
    const req = Object.assign(new EventEmitter(), { url: '/api/bili-duty' + path, method: body === undefined ? 'GET' : 'POST', headers: {}, destroy() {} })
    let json
    const result = handle(req, { writeHead() {}, end(text) { json = JSON.parse(text) } })
    if (body !== undefined) { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') }
    await result
    return json
  }
  return { home, tools, request }
}

test('the packaged connector works with per-channel opt-in, old preferences alone do not resume sending', async t => {
  const { request, tools, home } = host(t)
  const status = await request('/status')
  assert.equal(status.health.platform.read, true)
  assert.equal(status.health.platform.write, true)
  for (const key of ['autoReplyDm', 'autoComment', 'autoMoment', 'replyToComments', 'scheduleEnabled', 'peakValley']) assert.equal(status.config[key], false, key)
  assert.equal(status.config.dmMode, 'off')
  assert.equal(status.config.backgroundWindowStart, '')
  assert.equal(status.config.backgroundWindowEnd, '')
  for (const name of ['mcp_server.py', 'runtime_guard.py', 'asr.py', 'favops.py']) assert.ok(existsSync(join(home, name)), name)
  for (const name of ['bili_search','bili_comment','bili_login_start','bili_run','bili_inbox','bili_deliver','bili_reply','bili_dm_reply','bili_moment']) assert.ok(tools.has(name), name)
  assert.equal((await request('/learn/review', {action:'start'})).code, 'AUTONOMY_PAUSED')
  const file = join(home, 'config.json')
  assert.equal(JSON.parse(readFileSync(file))._previousPlatformSettings.autoComment, true)
  const change = await request('/config', { autoComment: true, sendReview: true, inboxAutoReply: false, journalEnabled: false })
  assert.equal(change.ok, true)
  const updated = (await request('/status')).config
  assert.equal(updated.autoComment,true)
  assert.equal(updated.inboxAutoReply,false)
  assert.equal(updated.journalEnabled,false)
  assert.equal(updated.sendReview,true)
  assert.equal(updated.replyToComments,false)
  assert.equal((await request('/config', { autoComment:'false' })).ok,false)
  assert.equal((await request('/config', { dmMode:'bad' })).ok,false)
  assert.equal((await request('/config', { autoComment:false })).config.autoComment,false)
})

test('pause survives refresh, rejects malformed input and never releases queued work', async t => {
  const { request, home } = host(t)
  const first = await request('/status')
  assert.equal(first.health.paused, true)
  assert.equal((await request('/autonomy/pause', { paused: false })).paused, false)
  const running = await request('/status')
  assert.equal((await request('/autonomy/pause', { paused: 'false' })).ok, false)
  assert.equal((await request('/autonomy/pause', { paused: true })).paused, true)
  const next = await request('/status?rev=' + running.rev)
  assert.equal(next.health.paused, true)
  assert.equal((await request('/autonomy/tick', { task: 'learning' })).code, 'AUTONOMY_PAUSED')
  assert.equal((await request('/journal/generate', {})).code, 'AUTONOMY_PAUSED')
  assert.equal((await request('/autonomy/pause', { paused: false })).paused, false)
  writeFileSync(join(home, 'autonomy-control.json'), '{')
  assert.equal((await request('/status')).health.paused, true)
  assert.equal((await request('/autonomy/pause', { paused: false })).ok, false)
  assert.equal(readFileSync(join(home, 'autonomy-control.json'), 'utf8'), '{')
})

test('storage stops new work at low space and requires deliberate recovery after ENOSPC', async t => {
  const { createTaskControl } = await import('../lib/task-control.mjs')
  const { home } = host(t)
  let free = 500
  const control = createTaskControl(home, { volume: () => ({ bavail: free, bsize: 1024 * 1024 }) })
  assert.equal(control.storage(true).level, 'critical')
  assert.equal(control.paused(), true)
  free = 800
  assert.throws(() => control.setPaused(false), /空间/)
  free = 1400
  assert.equal(control.storage(true).level, 'ok')
  assert.equal(control.paused(), true)
  control.setPaused(false)
  assert.equal(control.paused(), false)
  control.failure({ code: 'ENOSPC' })
  assert.equal(control.paused(), true)
})

test('status revision includes independent queue changes without disclosing incoming content', async t => {
  const { request, home } = host(t)
  const first = await request('/status')
  const { createInboxStore } = await import('../lib/inbox.mjs')
  const q = createInboxStore(home)
  q.ingest('video', { ok: true, items: [1, 2].map(i => ({ bvid: 'BV1234567890', rpid: String(i), uid: '42', text: 'PRIVATE_SENTINEL', time: Math.floor(Date.now()/1000) - (i===1?4:45)*86400 })) })
  const next = await request('/status?rev=' + first.rev)
  assert.equal(next.health.inbox.recent, 1)
  assert.equal(next.health.inbox.archived, 1)
  assert.ok(!JSON.stringify(next.health).includes('PRIVATE_SENTINEL'))
  assert.equal((await request('/status?rev=' + next.rev)).unchanged, true)
})

test('a persisted fish browsing goal is stopped when migrating past platform preferences, ordinary goals stay untouched', t => {
  for (const [objective, expected] of [['🐟 鲸鱼摸鱼模式：旧浏览任务', 1], ['普通用户目标', 0]]) {
    let count = 0
    const goal = { objective, id: 'goal', revision: 8, activation: 'armed', phase: 'active', roundsStarted: 0 }
    host(t, { get: () => goal, pause(agent, ref) {
      assert.equal(agent.id, 'local'); assert.deepEqual(ref, { id: goal.id, revision: 8 })
      count++; goal.phase = 'paused'; return goal
    } })
    assert.equal(count, expected)
  }
})

test('optional reading requires express consent, no tools, and sends only this excerpt to the chosen model', async t => {
  const calls = []
  const llm = { prepareCall: async config => ({ config, async *stream(opts) {
    calls.push(opts)
    yield { type: 'text-delta', text: '潮位还需要多观察几天。' }
    yield { type: 'usage', usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }) }
  const { request, home } = host(t, null, llm)
  const body = { quote: '石尖露出来了。', question: '明天呢？', model: 'test/reader', confirm: true }
  for (const fields of [{ confirm: 'true' }, { quote: '' }, { quote: 'A'.repeat(201) }, { model: 'unselected/model' }, { note: 'PRIVATE' }]) {
    assert.equal((await request('/reading/ask', { ...body, ...fields })).ok, false)
  }
  assert.equal(calls.length, 0)
  const result = await request('/reading/ask', body)
  assert.equal(result.answer, '潮位还需要多观察几天。')
  assert.equal(result.tokens, 50)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].tools, [])
  assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text), { quote: body.quote, question: body.question })
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'))).tokensTotal, 50)
  assert.ok(!readFileSync(join(home, 'token-ledger.json'), 'utf8').includes(body.quote))
})

test('no independent work means no lease writes or paid dispatch while idle', async t => {
  const timers = new Map(), old = globalThis.setTimeout, clear = globalThis.clearTimeout
  const model = { prepareCall: () => { throw new Error('unexpected dispatch') } }
  let home, request
  try {
    globalThis.setTimeout = (fn, ms) => { const task = {fn, ms, unref() {}}; timers.set(task,task); return task }
    globalThis.clearTimeout = task => timers.delete(task)
    ;({home,request} = host(t,null,model))
    assert.equal((await request('/autonomy/pause',{paused:false})).ok, true)
    const wakeup = [...timers.values()].find(timer => timer.ms === 1000)
    assert.ok(wakeup)
    wakeup.fn()
    assert.equal(existsSync(join(home,'autonomy-worker.json')), false)
    assert.equal(existsSync(join(home,'token-ledger.json')), false)
    assert.equal((await request('/autonomy/pause',{paused:true})).ok,true)
  } finally { globalThis.setTimeout = old; globalThis.clearTimeout = clear }
})

test('large archived inbox can be read through its host route without using platform transport', async t => {
  const { request, home } = host(t)
  const { createInboxStore } = await import('../lib/inbox.mjs')
  const q = createInboxStore(home)
  q.ingest('video',{ok:true,items: Array.from({length:1500},(_, i) => ({time: Math.floor(Date.now()/1000) - 45*86400, text:'x'.repeat(400), bvid:'BV1234567890', uid:'41',rpid:String(i+1)}))},{preview:false})
  const list = await request('/inbox?view=archived&limit=5')
  assert.equal(list.total,1500); assert.equal(list.items.length,5)
  assert.equal((await request('/inbox?view=recent')).total,0)
  assert.equal((await request('/status')).health.inbox.archived,1500)
})

test('status refresh notices cross-instance config changes and never authorizes a previously selected model', async t => {
  const { request, home } = host(t)
  const previous = await request('/status')
  const file = join(home, 'config.json'), saved = JSON.parse(readFileSync(file, 'utf8'))
  saved.sessionModelId = 'test/second'
  writeFileSync(file, JSON.stringify(saved))
  const current = await request('/status?rev=' + previous.rev)
  assert.equal(current.readingModel, 'test/second')
  assert.notEqual(current.rev, previous.rev)
  const reply = await request('/reading/ask', { question: '', quote: 'x', confirm: true, model: 'test/reader' })
  assert.equal(reply.ok, false)
  assert.equal(existsSync(join(home, 'token-ledger.json')), false)
})

test('learning-only resume drains a full queue without releasing other workers, resetting stalls or spending on confirmation', async t => {
  const calls = []
  const llm = { prepareCall: async config => ({ config, async *stream() {
    calls.push(config.model)
    yield { type: 'text-delta', text: '{"candidates":[]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }) }
  const { home, request } = host(t, null, llm)
  const { normalizeContentEvidence } = await import('../lib/content-evidence.mjs')
  const jobs = {}
  for (let i = 0; i < 200; i++) {
    const evidence = normalizeContentEvidence({ kind: 'subtitle', bvid: 'BV1234567890', text: '第' + i + '次观察海面时发现水位变化。' })
    jobs[evidence.id] = { evidence, nextAt: 0, attempts: i < 10 ? 5 : 0, addedAt: i }
  }
  writeFileSync(join(home, 'learning-pipeline.json'), JSON.stringify({ schema: 1, jobs, completed: {}, budgets: {} }))
  const model = 'fixture/learner', learning = async () => (await request('/autonomy')).learning
  await request('/config', { learnReviewModelId: model, backgroundModelId: 'fixture/other', learningAutoCollect: true, learnAutoReview: true })
  const before = await learning()
  assert.equal(before.paused, true)
  assert.equal(before.pauseReason, 'initial')
  assert.equal(before.full, true)
  assert.equal(before.ready, 190)
  assert.equal(before.dailyLimit, 16000)
  assert.equal(before.dailyCallsLimit, 16)
  const start = { paused: false, model }
  for (const bad of [{ paused: 'false' }, { paused: false }, { ...start, model: 'stale/selection' }, { ...start, inbox: true }]) {
    assert.equal((await request('/learning/pause', bad)).ok, false)
  }
  assert.equal((await learning()).paused, true)
  const resumed = await request('/learning/pause', start)
  assert.equal(resumed.ok, true)
  assert.equal(resumed.learning.paused, false)
  const health = (await request('/status')).health
  assert.equal(health.paused, true)
  assert.equal(health.learning.paused, false)
  assert.equal((await request('/journal/generate', {})).code, 'AUTONOMY_PAUSED')
  assert.equal((await request('/autonomy/tick', { task: 'inbox' })).code, 'AUTONOMY_PAUSED')
  assert.equal((await request('/autonomy/tick', { task: 'stickers' })).code, 'AUTONOMY_PAUSED')
  assert.deepEqual(calls, [])
  const run = await request('/autonomy/tick', { task: 'learning', model })
  assert.equal(run.ok, true, JSON.stringify(run))
  const after = await learning()
  assert.equal(after.queued, 198)
  assert.equal(after.stalled, 10)
  assert.equal(after.full, false)
  assert.equal(after.todayBudget.calls, 1)
  assert.deepEqual(calls, ['learner'])
  assert.equal((await request('/learning/retry-stalled', { confirm: true })).requeued, 10)
  assert.equal((await learning()).queued, 198)
  assert.equal((await request('/learning/pause', { paused: true })).paused, true)
  assert.equal((await request('/autonomy/tick', { task: 'learning', model })).code, 'AUTONOMY_PAUSED')
  assert.deepEqual(calls, ['learner'])
})

test('a learning-only scheduled tick progresses, cancellation preserves evidence and no other worker is enabled', async t => {
  const { createLearningPipeline } = await import('../lib/learning-pipeline.mjs')
  const model = 'fixture/scheduled', dispatches = []
  let start, aborted = false
  const dispatched = new Promise(resolve => { start = resolve })
  const llm = { prepareCall: async config => ({ config, async *stream({ signal }) {
    dispatches.push(config.model)
    start()
    await new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true }))
  } }) }
  const { home, request } = host(t, null, llm)
  const q = createLearningPipeline({ stateDir: home })
  q.enqueue({ kind: 'subtitle', bvid: 'BV1234567890', text: '每移动一格，拍一帧，随后连续播放。' })
  await request('/config', { learnReviewModelId: model, learningAutoCollect: true, journalEnabled: true, autoReplyDm: true, inboxAutoReply: true })
  const active = await request('/learning/pause', { paused: false, model })
  assert.equal(active.ok, true)
  await Promise.race([dispatched, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('learning was not scheduled')), 5000)
    dispatched.then(() => clearTimeout(timer))
  })])
  assert.equal((await request('/autonomy')).learning.running, true)
  assert.equal((await request('/learning/pause', { paused: true })).paused, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(aborted, true)
  assert.deepEqual(dispatches, ['scheduled'])
  const result = await request('/autonomy')
  assert.equal(result.paused, true)
  assert.equal(result.learning.queued, 1)
  assert.equal(result.learning.running, false)
  assert.equal(result.learning.todayBudget.calls, 1)
  assert.equal(result.learning.stalled, 0)
  q.dispose()
})
