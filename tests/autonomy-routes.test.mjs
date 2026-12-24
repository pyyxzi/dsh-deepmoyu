import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from './helpers/simulated-host.mjs'
import { McpClient } from '../lib/mcp.mjs'
import { createInboxStore } from '../lib/inbox.mjs'
import { createLearningPipeline } from '../lib/learning-pipeline.mjs'
import { recordRuntimeFailure, runtimeConfigurationKey } from '../lib/runtime-recovery.mjs'
import { stubMcpStart } from './helpers/mcp-start.mjs'

const root = mkdtempSync(join(tmpdir(), 'deepmoyu-autonomy-routes-'))
let sequence = 0
const flush = () => new Promise(resolve => setImmediate(resolve))
const dm = (seq, content) => ({ uid: '123', msg_seqno: String(seq), content, said: content,
  is_me: false, is_follow: true, time: Math.floor(Date.now() / 1000), days_ago: 0, name: '合成来信者' })
const messages = [dm(1, '这段纸片动画怎么拍的？'), dm(2, '每次移动多远比较好？')]
const baseConfig = { reportLevel: 'off', journalEnabled: false, learningAutoCollect: false, learnAutoReview: false,
  stickerAutoCollect: false, stickerAutoReview: false, idleChatter: false, inboxAutoReply: true, autoReplyDm: true,
  replyToComments: false, autoComment: false, autoMoment: false, dmReplyFollowedOnly: false,
  backgroundModelId: 'fixture/background', learnReviewModelId: 'fixture/learning', stickerVisionModelId: 'fixture/vision',
  sendReview: true }

async function fixture(config = {}, existingRoot = '', failOn = '') {
  const dir = existingRoot || join(root, 'case-' + ++sequence), home = join(dir, 'bili-duty')
  mkdirSync(home, { recursive: true })
  if (!existingRoot) {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ ...baseConfig, ...config }))
    writeFileSync(join(home, 'state.json'), JSON.stringify({ unrelated: { retained: true }, tokensTotal: 0 }))
  }
  const cleanups = [], tools = new Map(), calls = [], modelCalls = []
  const agent = { id: 'autonomy-fish-' + sequence, session: { header: { agentPreset: 'dafeiyu', cwd: dir } },
    ctx: { tools: { register(spec) { tools.set(spec.name, spec); return () => tools.delete(spec.name) } } } }
  const restoreStart = stubMcpStart(), previousCall = McpClient.prototype.call
  McpClient.prototype.call = async function (name, args, options) {
    options?.beforeSubmit?.()
    calls.push({ name, args })
    if (name === 'bili_dm_list') return { ok: true, items: messages, has_more: false }
    if (name === 'bili_dm_thread') return { ok: true, talker_id: '123', items: messages, has_more: false }
    if (name === 'bili_send_message') return { success: true, msg_seqno: '900' }
    return { ok: true, items: [], has_more: false }
  }
  const llm = { async prepareCall(request) {
    return { config: request, async *stream(options) {
      assert.equal(typeof options.system, 'string'); assert.equal(options.systemPrompt, undefined)
      assert.deepEqual(options.tools, [])
      modelCalls.push({ request, options })
      if (failOn && request.model === failOn) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'model_not_found', statusCode: 404, message: 'SENSITIVE_FIXTURE' } } }
        return
      }
      const text = options.system.includes('提炼') ? '{"candidates":[]}' : '{"reply":"是逐格拍摄，每次移动一点再拍；先试小幅度，看看连续播放是否自然。"}'
      yield { type: 'text-delta', text }
      yield { type: 'usage', usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } }
  let handler
  const ctx = { logger: { info() {} }, get: key => key === 'dshHomePath' ? (...parts) => join(dir, ...parts)
    : key === 'agents' ? { list: () => [agent] } : key === 'llm' ? llm : undefined,
    tools: { register() { throw new Error('GLOBAL_TOOL_REGISTRATION_FORBIDDEN') } }, settings: { describe: () => [] }, on() { return () => {} },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    webServer: { register(route) { handler = route.handler; return { dispose() {} } } } }
  apply(ctx, {}); await flush()
  const request = async (path, body) => {
    const req = new EventEmitter(); req.url = '/api/bili-duty' + path; req.method = body === undefined ? 'GET' : 'POST'; req.headers = {}; req.destroy = () => {}
    const res = { writeHead(status) { this.status = status }, end(value) { this.body = value ? JSON.parse(value) : {} } }
    const pending = handler(req, res)
    if (body !== undefined) { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') }
    await pending; return res
  }
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  return { dir, home, agent, tools, calls, modelCalls, request, state,
    inbox: createInboxStore(home), savedConfig: () => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')),
    setState(value) { writeFileSync(join(home, 'state.json'), JSON.stringify(value)) },
    close() { for (const cleanup of cleanups.reverse()) { try { cleanup() } catch {} }; McpClient.prototype.call = previousCall; restoreStart() } }
}
test.after(() => rmSync(root, { recursive: true, force: true }))

test('manual approval durably completes the primary inbox receipt and the exact combined DM group', async () => {
  const f = await fixture()
  try {
    f.inbox.ingest('dm', { ok: true, items: messages })
    const started = await f.request('/autonomy/tick', { task: 'inbox' })
    assert.equal(started.status, 200)
    const previews = (await f.request('/send-review')).body.items
    assert.equal(previews.length, 1)
    const [preview] = previews
    assert.equal(preview.tool, 'bili_dm_reply'); assert.equal(preview.args.msg_seqno, '2')
    assert.equal(f.calls.filter(row => row.name === 'bili_send_message').length, 0)
    for (const row of f.inbox.list().items) { assert.equal(row.state, 'needs_attention'); assert.equal(row.reason, 'pending_review') }
    const approved = await f.request('/send-review', { id: preview.id, decision: 'approve', expectedHash: preview.hash })
    assert.equal(approved.body.sent, true)
    assert.equal(f.calls.filter(row => row.name === 'bili_send_message').length, 1)
    const primary = f.inbox.get({ kind: 'dm', uid: '123', msg_seqno: '2' })
    assert.equal(primary.state, 'sent'); assert.ok(primary.receipt)
    assert.equal(f.inbox.get({ kind: 'dm', uid: '123', msg_seqno: '1' }).state, 'needs_attention')
    const persisted = JSON.parse(readFileSync(join(f.home, 'inbox.json'), 'utf8'))
    assert.equal(persisted.items['dm:123:2'].state, 'sent')
    await f.request('/autonomy/tick', { task: 'inbox' })
    const settled = f.inbox.list().items
    assert.ok(settled.every(row => row.state === 'sent'))
    assert.ok(settled.every(row => row.receipt === primary.receipt))
    assert.equal((await f.request('/inbox')).body.total, 0)
    assert.equal(f.calls.filter(row => row.name === 'bili_send_message').length, 1, 'group cleanup must not send twice')
    assert.equal(JSON.parse(readFileSync(join(f.home, 'social-worker.json'), 'utf8')).deliveries['dm:123:2'].state, 'sent')
    assert.deepEqual(f.state().unrelated, { retained: true })
  } finally { f.close() }
})

test('manual learning retry clears AUTH only for the selected model route and actually reaches that model', async () => {
  const f = await fixture({ learningAutoCollect: true, inboxAutoReply: false })
  try {
    const cfg = (await f.request('/status')).body.config
    const selected = recordRuntimeFailure({}, runtimeConfigurationKey(cfg, 'fixture/learning'), { code: 'AUTH', status: 401 })
    const other = recordRuntimeFailure({}, runtimeConfigurationKey(cfg, 'fixture/background'), { code: 'AUTH', status: 401 })
    f.setState({ ...f.state(), backgroundRecovery: { selected, selectedAgain: structuredClone(selected), unrelatedRoute: other } })
    const pipeline = createLearningPipeline({ stateDir: f.home, getConfig: () => cfg })
    pipeline.enqueue({ kind: 'subtitle', bvid: 'BV1234567890', text: '移动一小格纸片就拍摄一张照片，连续播放形成动画。' }); pipeline.dispose()
    const result = await f.request('/autonomy/tick', { task: 'learning' })
    assert.equal(result.status, 200); assert.equal(result.body.ok, true)
    assert.equal(result.body.extraction.ok, true)
    assert.equal(f.modelCalls.length, 1); assert.equal(f.modelCalls[0].request.model, 'learning')
    assert.deepEqual(f.state().backgroundRecovery, { unrelatedRoute: other })
    assert.equal(f.state().tokensTotal, 50)
  } finally { f.close() }
})

test('learning model switch retries the failed sources without losing budget or changing other routes', async () => {
  const f = await fixture({ learningAutoCollect: true, inboxAutoReply: false }, '', 'learning')
  try {
    const cfg = (await f.request('/status')).body.config
    const pipeline = createLearningPipeline({ stateDir: f.home, getConfig: () => cfg })
    pipeline.enqueue({ kind: 'subtitle', bvid: 'BV1234567890', text: '每移动一小格纸片，就拍摄一张照片，连续播放形成动画。' }); pipeline.dispose()
    const run = model => f.request('/autonomy/tick', { task: 'learning', model })
    const status = async () => (await f.request('/autonomy')).body.learning
    const failure = await run('fixture/learning')
    assert.equal(failure.body.ok, false)
    assert.match(failure.body.error, /404/)
    assert.doesNotMatch(JSON.stringify([failure.body, f.state(), await status()]), /SENSITIVE_FIXTURE/)
    assert.equal((await status()).blocked, true)
    assert.match((await status()).lastError, /404/)
    const original = f.state().backgroundRecovery
    for (const learnReviewModelId of [true, {}, null, 'no-provider', 'bad/model id', 'id/' + 'm'.repeat(200)]) {
      assert.equal((await f.request('/config', { learnReviewModelId })).status, 400)
    }
    assert.equal(f.savedConfig().learnReviewModelId, 'fixture/learning')
    const changed = await f.request('/config', { learnReviewModelId: 'other/new/model' })
    assert.equal(changed.body.config.learnReviewModelId, 'other/new/model')
    assert.equal(changed.body.config.backgroundModelId, 'fixture/background')
    assert.equal((await status()).lastError, '')
    assert.equal((await status()).model, 'other/new/model')
    assert.equal((await status()).blocked, false)
    assert.equal((await run('fixture/learning')).status, 409)
    assert.equal(f.modelCalls.length, 1)
    assert.equal((await run('other/new/model')).body.extraction.ok, true)
    assert.deepEqual(f.modelCalls.map(({request:r}) => r.provider + '/' + r.model), ['fixture/learning', 'other/new/model'])
    const next = await status()
    assert.equal(next.queued, 0); assert.equal(next.completed, 1); assert.equal(next.todayBudget.calls, 2)
    assert.equal(next.lastError, '')
    assert.deepEqual(f.state().backgroundRecovery, original)
    await f.request('/config', { learnReviewModelId: '' })
    assert.equal((await status()).model, 'fixture/background')
    assert.equal(f.modelCalls.length, 2)
    await f.request('/config', { learningAutoCollect: false })
    assert.equal(f.savedConfig().learningAutoCollect, false)
    assert.equal(f.savedConfig().learnReviewModelId, '')
  } finally { f.close() }
})

test('missing learning route and historic unknown errors show an action, without spending a request', async () => {
  const f = await fixture({ backgroundModelId: '', learnReviewModelId: '', learningAutoCollect: true, inboxAutoReply: false })
  try {
    const cfg = (await f.request('/status')).body.config
    assert.match((await f.request('/autonomy')).body.learning.lastError, /选择学习模型/)
    assert.equal((await f.request('/autonomy/tick', { task: 'learning' })).status, 409)
    await f.request('/config', { learnReviewModelId: 'fixture/a' })
    const record = recordRuntimeFailure({}, runtimeConfigurationKey(cfg, 'fixture/a'), { code: 'UNKNOWN' })
    record.errorDetail.message = 'SENSITIVE_FIXTURE'
    f.setState({ ...f.state(), backgroundRecovery: { selected: record } })
    const status = (await f.request('/autonomy')).body.learning
    assert.equal(status.blocked, true)
    assert.match(status.lastError, /更换学习模型/)
    assert.doesNotMatch(status.lastError, /SENSITIVE_FIXTURE/)
    assert.equal(status.todayBudget.calls, 0)
    assert.equal(f.modelCalls.length, 0)
  } finally { f.close() }
})

test('manual inbox retry clears its AUTH route while preserving the independent learning route', async () => {
  const f = await fixture({ sendReview: false })
  try {
    const cfg = (await f.request('/status')).body.config
    const selected = recordRuntimeFailure({}, runtimeConfigurationKey(cfg, 'fixture/background'), { code: 'AUTH', status: 401 })
    const other = recordRuntimeFailure({}, runtimeConfigurationKey(cfg, 'fixture/learning'), { code: 'AUTH', status: 401 })
    f.setState({ ...f.state(), backgroundRecovery: { selected, other } })
    f.inbox.ingest('dm', { ok: true, items: messages })
    const result = await f.request('/autonomy/tick', { task: 'inbox' })
    assert.equal(result.status, 200)
    assert.equal(f.modelCalls.length, 1); assert.equal(f.modelCalls[0].request.model, 'background')
    assert.deepEqual(f.state().backgroundRecovery, { other })
    assert.equal(f.calls.filter(row => row.name === 'bili_send_message').length, 1)
  } finally { f.close() }
})

test('capacity migration persists once, survives restart and preserves later deliberate settings', async () => {
  let f = await fixture({ stickerCapacity: 100, _set: ['persona'], persona: '保留的人格', untouchedPreference: 'retain' })
  const dir = f.dir
  try {
    const first = f.savedConfig()
    assert.equal(first.stickerCapacity, 150); assert.equal(first._deepmoyuAutonomyVersion, 3)
    assert.ok(first._set.includes('stickerCapacity')); assert.ok(first._set.includes('persona'))
    assert.equal(first.persona, '保留的人格'); assert.equal(first.untouchedPreference, 'retain')
    f.close(); f = await fixture({}, dir)
    assert.equal(f.savedConfig().stickerCapacity, 150)
    await f.request('/config', { stickerCapacity: 100 })
    f.close(); f = await fixture({}, dir)
    assert.equal(f.savedConfig().stickerCapacity, 100, 'a later manual choice is not migrated a second time')
    assert.equal(f.savedConfig().persona, '保留的人格')
    assert.ok(existsSync(join(f.home, 'config.json')))
  } finally { f.close() }
  const other = await fixture({ stickerCapacity: 73 })
  try { assert.equal(other.savedConfig().stickerCapacity, 73); assert.equal(other.savedConfig()._deepmoyuAutonomyVersion, 3) }
  finally { other.close() }
})
