import test from 'node:test'
import assert from 'node:assert/strict'
import { createConversationProgress } from '../lib/conversation-progress.mjs'

function fixture() {
  let time = 0
  const progress = createConversationProgress({ now: () => time })
  const owner = {}
  progress.start(owner)
  return { progress, owner, tick: value => { time = value }, hint: (options = {}) => progress.hint(owner, { active: true, ...options }) }
}

test('a new active run asks for ordinary visible speech before its first tool', () => {
  const { progress, owner, hint } = fixture()
  assert.match(hint(), /开始刷之前/)
  assert.match(hint(), /普通助手消息/)
  assert.match(hint(), /不要只调用 bili_say/)
  assert.match(hint(), /不输出思考过程/)
  assert.equal(progress.hint(owner, { active: false }), '')
  assert.equal(progress.hint(owner), '')
  assert.equal(progress.hint({}, { active: true }), '')
  assert.equal(progress.hint(null, { active: true }), '')
})

test('reminders require both three completed tools and one minute without visible speech', () => {
  const { progress, owner, tick, hint } = fixture()
  progress.tool(owner)
  tick(120_000)
  assert.equal(hint(), '', 'one tool is not enough even after a long wait')
  progress.tool(owner)
  assert.equal(hint(), '')
  progress.tool(owner)
  tick(59_999)
  assert.equal(hint(), '', 'three tools before one minute are not enough')
  tick(60_000)
  assert.match(hint(), /眼下真实的进展或反应/)
})

test('reading a hint is side effect free and does not silently consume a reminder', () => {
  const { progress, owner, tick, hint } = fixture()
  const opening = hint()
  assert.equal(hint(), opening)
  for (let i = 0; i < 3; i++) progress.tool(owner)
  tick(60_000)
  const reminder = hint()
  assert.ok(reminder)
  assert.equal(hint(), reminder)
  assert.equal(progress.hint(owner, { active: false }), '')
  assert.equal(hint(), reminder)
})

test('reasoning blocks, tagged analysis and empty markup do not count as speech', () => {
  const cases = [
    { content: [{ type: 'thought', text: '思考内容' }] },
    { content: [{ type: 'reasoning', text: '思考内容' }] },
    { content: [{ type: 'text', text: '  ' }] },
    { content: [{ type: 'text', text: '<thinking>Next: tool call</thinking>' }] },
    { content: [{ type: 'text', text: '<ANALYSIS mode="private">Next step</ANALYSIS>' }] },
    { content: [{ type: 'text', text: '<thinking>unfinished internal notes' }] },
    { content: [{ type: 'text', text: '<thinking>nested <analysis>notes</analysis></thinking>' }] },
    { content: [{ type: 'text', text: '<analysis></analysis><br/><p></p>' }] },
    { content: [{ type: 'tool-call', text: '工具内容' }] },
    { content: [{ type: 'text', text: { private: 'not a string' } }] },
    {},
  ]
  for (const message of cases) {
    const { progress, owner, hint } = fixture()
    progress.spoke(owner, message)
    assert.match(hint(), /开始刷之前/, JSON.stringify(message))
  }
})

test('ordinary text, including text after analysis, resets time and completed-tool count', () => {
  for (const text of ['我先去找几条有意思的视频。', '<thinking>private notes</thinking>这条的转折挺有意思。']) {
    const { progress, owner, tick, hint } = fixture()
    for (let i = 0; i < 3; i++) progress.tool(owner)
    tick(60_000)
    assert.ok(hint())
    progress.spoke(owner, { content: [{ type: 'thought', text: 'private' }, { type: 'text', text }] })
    assert.equal(hint(), '')
    tick(120_000)
    assert.equal(hint(), '', 'the previous tools were cleared by actual speech')
    for (let i = 0; i < 3; i++) progress.tool(owner)
    tick(119_999)
    assert.equal(hint(), '')
    tick(120_000)
    assert.ok(hint())
  }
})

test('restarting the same owner preserves progress while other owners remain isolated', () => {
  const { progress, owner, tick, hint } = fixture()
  for (let i = 0; i < 3; i++) progress.tool(owner)
  tick(60_000)
  progress.start(owner)
  assert.match(hint(), /连续处理/)
  const other = {}
  progress.start(other)
  assert.match(progress.hint(other, { active: true }), /开始刷之前/)
  progress.spoke(other, { content: [{ type: 'text', text: '开始了。' }] })
  assert.match(hint(), /连续处理/)
  assert.equal(progress.hint(other, { active: true }), '')
  assert.equal(progress.delete(owner), true)
  assert.equal(hint(), '')
  progress.start(owner)
  assert.match(hint(), /开始刷之前/)
})

test('custom persona reminders contain no default fish voice or catchphrase', () => {
  const { hint } = fixture()
  const custom = hint({ custom: true })
  assert.match(custom, /已保存的自定义人格/)
  assert.match(custom, /不混入默认口吻/)
  assert.doesNotMatch(custom, /咕噜|大肥鱼|可可爱爱|鲸鱼|嘴硬|卖萌|软萌/)
})

test('invalid owners and malformed messages are safe no-ops', () => {
  const { progress } = fixture()
  for (const owner of [null, undefined, 1, 'owner', false]) {
    assert.equal(progress.start(owner), false)
    progress.tool(owner)
    progress.spoke(owner, { content: [{ type: 'text', text: 'hello' }] })
    assert.equal(progress.hint(owner, { active: true }), '')
    assert.equal(progress.delete(owner), false)
  }
})
