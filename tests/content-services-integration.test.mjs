import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContentModel } from '../lib/content-model.mjs'
import { createDailyJournalService } from '../lib/daily-journal.mjs'
import { createLearningPipeline } from '../lib/learning-pipeline.mjs'

test('journal and learning use the native model contract, independent lanes and exactly one usage receipt per request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-content-integration-'))
  const usage = [], requests = []
  let active = 0, maximum = 0
  const llm = { async prepareCall(config) { return { config, async *stream(options) {
    assert.equal(typeof options.system, 'string')
    assert.equal(options.systemPrompt, undefined)
    assert.deepEqual(options.tools, [])
    requests.push({ system: options.system, maxTokens: config.maxTokens })
    active++; maximum = Math.max(maximum, active)
    try {
      await new Promise(resolve => setImmediate(resolve))
      const prompt = options.messages[0].content[0].text, input = JSON.parse(prompt.split('\n').at(-1))
      let data
      if (options.system.includes('提炼')) data = { candidates: [{ evidenceId: input[0].id, kind: 'fact', text: '纸片动画逐格拍摄',
        when: '讨论纸片动画拍摄时', quote: '每移动一次纸片就拍摄一张照片', confidence: 0.9 }] }
      else if (options.system.includes('审核者')) data = { decisions: [{ id: input[0].id, action: 'approve', why: '原文确实支持结论' }] }
      else data = { title: '纸片慢慢动了起来', entries: [{ evidenceId: input.evidence[0].id, thought: '耐心一点点变成了动作。' }] }
      yield { type: 'text-delta', text: JSON.stringify(data) }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally { active-- }
  } } } }
  const adapter = createContentModel({ stateDir: dir, getLlm: () => llm, getRoute: () => 'fixture/model', onUsage: value => usage.push(value) })
  const options = { stateDir: dir, complete: adapter.complete, getConfig: () => ({ learnAutoReview: true }), now: () => Date.parse('2026-12-02T02:00:00Z') }
  const journal = createDailyJournalService(options), learning = createLearningPipeline(options)
  try {
    const event = { tool: 'bili_subtitle', args: { bvid: 'BV1234567890' }, at: options.now(),
      result: { ok: true, title: '纸片动画', text: '[00:12] 每移动一次纸片就拍摄一张照片，连续播放就形成了动画。' } }
    journal.observe(event); learning.observe(event)
    const [written, learned] = await Promise.all([journal.tick(), learning.tick()])
    assert.equal(written.modelGenerated, true)
    assert.equal(learned.review.approved, 1)
    assert.equal(requests.length, 3)
    assert.equal(usage.length, 3)
    assert.equal(usage.reduce((sum, row) => sum + row.total, 0), 330)
    assert.equal(maximum, 2, 'journal and extraction have separate lanes; review follows extraction')
  } finally { journal.dispose(); learning.dispose(); adapter.dispose(); rmSync(dir, { recursive: true, force: true }) }
})
