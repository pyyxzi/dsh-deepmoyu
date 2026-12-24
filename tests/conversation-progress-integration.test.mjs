import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from './helpers/simulated-host.mjs'
import { McpClient } from '../lib/mcp.mjs'
import { stubMcpStart } from './helpers/mcp-start.mjs'
import { createPromptFixture } from './helpers/prompt-fixture.mjs'

test('native context reminds a silent browsing session, observes real assistant speech, and preserves its system prefix', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fish-conversation-')), home = join(root, 'bili-duty')
  mkdirSync(home)
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    idleChatter: false, learnAutoReview: false, learnAutoCollect: false, journalEnabled: false,
    reportLevel: 'off', pvAuto: false, autoComment: false, replyToComments: false,
    autoMoment: false, autoReplyDm: false, sessionModelId: '', sessionMinutes: 0,
    browseMinViews: 0, browseRecentDays: 7, browseMinMinutes: 0, browseMaxMinutes: 0,
  }))
  const prompts = createPromptFixture(), events = new Map(), cleanups = [], goals = new Map(), tools = new Map()
  const fish = { id: 'conversation-fish', status: 'idle',
    session: { id: 'conversation-fish', header: { agentPreset: 'dafeiyu', cwd: root }, log: [] }, tools,
    ctx: { tools: { register(spec) { tools.set(spec.name, spec); return () => tools.delete(spec.name) } } },
    cancel() {},
  }
  let handler, sequence = 0
  const ctx = { logger: { info() {} }, settings: { describe: () => [] },
    get(key) {
      if (key === 'dshHomePath') return (...parts) => join(root, ...parts)
      if (key === 'agents') return { list: () => [fish], get: id => id === fish.id ? fish : undefined }
      if (key === 'systemPrompt') return prompts.service
      if (key === 'goals') return {
        get: row => goals.get(row.id),
        create(row, spec) { const goal = { ...spec, id: `goal-${++sequence}`, revision: 1, phase: 'active', activation: 'armed', roundsStarted: 1 }; goals.set(row.id, goal); return goal },
        pause(row) { const goal = goals.get(row.id); Object.assign(goal, { phase: 'paused', activation: 'disarmed', revision: goal.revision + 1 }); return goal },
        clear: row => goals.delete(row.id),
      }
    },
    tools: { register() { throw new Error('GLOBAL_TOOL_REGISTRATION_FORBIDDEN') } },
    on(name, fn) { const list = events.get(name) || []; list.push(fn); events.set(name, list); return () => events.set(name, list.filter(item => item !== fn)) },
    effect(fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off); return off },
    webServer: { register(route) { handler = route.handler; return { dispose() {} } } },
  }
  const originalCall = McpClient.prototype.call, originalNow = Date.now, baseTime = originalNow()
  const restoreStart = stubMcpStart()
  let now = baseTime
  Date.now = () => now
  const bvids = ['BV1234567890', 'BV1234567891', 'BV1234567892']
  McpClient.prototype.call = async (name, args) => {
    if (name === 'bili_search') return { videos: bvids.map((bvid, i) => ({ bvid, title: `合成科技视频${i}`, duration: 600, pubdate: Math.floor(baseTime / 1000) - 3600, play: 60000 })), total: 3 }
    if (name === 'bili_guard_status') return { ok: true, seenVideos: {} }
    if (name === 'bili_subtitle') return { bvid: args.bvid, text: '这是隔离测试的合成字幕，不涉及真实平台。', segments: 1 }
    throw new Error('UNEXPECTED_PLATFORM_TOOL: ' + name)
  }
  const emit = async (name, ...args) => { for (const fn of events.get(name) || []) await fn(...args) }
  const stable = () => prompts.stable({ agent: fish })
  const live = () => prompts.live({ agent: fish })
  const execute = (name, args) => tools.get(name).execute(args, { agent: fish })
  const speak = content => emit('session/event', fish.session, { type: 'assistant/message', data: { turn: 1, step: 1,
    message: { role: 'assistant', content }, stream: [] } })
  try {
    apply(ctx, {})
    await new Promise(resolve => setImmediate(resolve))
    assert.doesNotMatch(live(), /【可见接话提醒】/, 'merely selecting the fish preset does not start browsing')
    const req = new EventEmitter()
    Object.assign(req, { url: '/api/bili-duty/pet/start', method: 'POST', headers: {}, destroy() {} })
    const res = { writeHead(status) { this.status = status }, end(text) { this.body = JSON.parse(text) } }
    const pending = handler(req, res)
    req.emit('data', Buffer.from(JSON.stringify({ mode: 'session', sessionId: fish.id, durationMinutes: 0, model: '', tokenBudget: 0 })))
    req.emit('end')
    await pending
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    const prefix = stable()
    assert.ok(prefix)
    assert.match(live(), /开始刷之前/)
    assert.equal(stable(), prefix)

    await execute('bili_search', { keyword: '科技' })
    await execute('bili_subtitle', { bvid: bvids[0] })
    await execute('bili_subtitle', { bvid: bvids[1] })
    now = baseTime + 59_999
    assert.doesNotMatch(live(), /【可见接话提醒】/)
    now = baseTime + 60_000
    assert.match(live(), /眼下真实的进展或反应/)
    assert.equal(stable(), prefix, 'tool activity and clock movement leave the system prefix byte-identical')
    await speak([{ type: 'thought', text: 'private planning' }, { type: 'text', text: '<thinking>more private planning</thinking>' }])
    assert.match(live(), /【可见接话提醒】/, 'reasoning cannot satisfy visible conversation')

    await speak([{ type: 'text', text: '这几条的点子挺有意思，我再接着看看。' }])
    assert.doesNotMatch(live(), /【可见接话提醒】/, 'the native assistant/message payload resets the reminder')
    now = baseTime + 120_000
    await execute('bili_subtitle', { bvid: bvids[2] })
    await execute('bili_subtitle', { bvid: bvids[0] })
    assert.doesNotMatch(live(), /【可见接话提醒】/, 'a recent response clears the previous tool count')
    await execute('bili_subtitle', { bvid: bvids[1] })
    assert.match(live(), /【可见接话提醒】/)
    assert.equal(stable(), prefix)

    fish.session.log.push({ type: 'agent-preset/selected', data: { agentPreset: 'standard' } })
    await emit('agent-preset/selected', fish.id, 'standard')
    assert.equal(live(), '')
    assert.equal(stable(), '')
    assert.equal(goals.get(fish.id).phase, 'paused')
  } finally {
    for (const off of cleanups.reverse()) { try { await off() } catch {} }
    Date.now = originalNow
    McpClient.prototype.call = originalCall
    restoreStart()
    rmSync(root, { recursive: true, force: true })
  }
})
