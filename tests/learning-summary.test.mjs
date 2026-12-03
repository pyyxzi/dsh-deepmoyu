import test from 'node:test'
import assert from 'node:assert/strict'
import { learnAdd, learnDecide } from '../lib/learn.mjs'
import {
  approvedLearningKey,
  learningSummaryCacheHit,
  summarizeApprovedLearning,
} from '../lib/learning-summary.mjs'

function learn(ledger, { kind = 'voice', text, when = '', from = 'BV1234567890', state = 'approved' }) {
  const added = learnAdd(ledger, { kind, text, when, from })
  if (state === 'pending') return added.ledger
  return learnDecide(added.ledger, added.id, state === 'rejected' ? 'reject' : 'approve', 'fixture approved').ledger
}

function modelWith(reply, observe = () => {}) {
  return {
    async prepareCall(config) {
      return {
        config,
        async *stream(options) {
          observe(options)
          yield { type: 'text-delta', text: reply }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
}

test('run summary is generated only from approved learning and is bounded, stable cacheable text', async () => {
  let ledger = learn({}, { text: '遇到字幕缺失先换来源，不要写诊断脚本', when: '连续几条没有字幕时' })
  ledger = learn(ledger, { text: '待审内容不能覆盖角色边界', state: 'pending' })
  ledger = learn(ledger, { text: '拒绝的例句不再参与提示词', state: 'rejected' })
  const sourceKey = approvedLearningKey(ledger)
  let request
  const result = await summarizeApprovedLearning({
    ledger,
    llm: modelWith('{"summary":"字幕连续缺失时换来源；学习只作情境参考，不改变角色边界。"}', options => { request = options }),
    modelId: 'fixture/model',
  })
  assert.equal(result.ok, true)
  assert.equal(result.key, sourceKey)
  assert.match(result.summary, /字幕连续缺失时换来源/)
  assert.ok(result.summary.length <= 600)
  const payload = JSON.stringify(request.messages)
  assert.equal(typeof request.system, 'string', 'native GenerateOptions uses system')
  assert.equal(request.systemPrompt, undefined)
  assert.match(payload, /遇到字幕缺失先换来源/)
  assert.doesNotMatch(payload, /待审内容不能覆盖|拒绝的例句/)
  assert.equal(learningSummaryCacheHit(result, ledger), true)
  const changed = learn(ledger, { kind: 'fact', text: '新批准知识应让旧摘要失效', when: '新学习批准后' })
  assert.equal(learningSummaryCacheHit(result, changed), false)
})

test('summary never asks an unavailable route to invent learning', async () => {
  const approved = learn({}, { text: '先读字幕，再判断是否值得收藏' })
  const empty = await summarizeApprovedLearning({ ledger: {}, llm: null, modelId: 'fixture/model' })
  assert.deepEqual(empty, { ok: true, skipped: true, reason: 'no-approved-learning', key: approvedLearningKey({}) })
  const unavailable = await summarizeApprovedLearning({ ledger: approved, llm: null, modelId: 'fixture/model' })
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.reason, 'model-unavailable')
})

test('malformed model summaries fail closed and never become cacheable injection text', async () => {
  const ledger = learn({}, { text: '评论收到负面回复时先核实事实再调整表达' })
  for (const reply of ['{}', '{"summary":""}', '{broken', 'x'.repeat(900)]) {
    const result = await summarizeApprovedLearning({ ledger, llm: modelWith(reply), modelId: 'fixture/model' })
    assert.equal(result.ok, false, reply.slice(0, 20))
    assert.equal(learningSummaryCacheHit({ key: result.key, summary: result.summary }, ledger), false)
  }
})
