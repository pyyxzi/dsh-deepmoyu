import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COMMENT_EXPRESSION_GUIDE, commentExpressionCheck } from '../lib/comment-expression.mjs'
import { commentQuality } from '../lib/comment.mjs'
import { characterPrompt } from '../lib/mode.mjs'
import { DAFEIYU_REPLY_GUIDE } from '../lib/persona.mjs'
import { createInboxStore } from '../lib/inbox.mjs'
import { createSocialWorker } from '../lib/social-worker.mjs'

test('comment checks reject recognizable roleplay without changing the supplied text', () => {
  for (const body of ['同行！（尾巴打个招呼）你家主人对你好不好，鱼饲料管够吗',
    '（本鱼甩甩尾巴）收到啦', '(歪头看你)怎么说', '来啦*悄悄探头*', '【一脸认真】确实', '[叉腰]你再说一遍',
    '（小声bb）这不对吧', '（战术后仰）有点东西', '（鱼鳍挥挥）同行啊', '“（叹气）”',
    '“同行！（尾巴打个招呼）你家伙食咋样”']) {
    const checked = commentExpressionCheck(body)
    assert.equal(checked.ok, false, body)
    assert.equal(checked.reason, 'comment-stage-direction')
    assert.match(checked.hint, /重写完整正文/)
    assert.equal(Object.hasOwn(checked, 'text'), false, 'do not silently delete part of a proposed comment')
    for (const kind of ['comment', 'reply']) assert.equal(commentQuality(body, { kind }).ok, false, body)
  }
})

test('normal parentheses, actual animal descriptions, emotes, code and quoted examples remain valid', () => {
  for (const body of ['同行啊，你家伙食咋样 [doge]', '不是哥们，这也能省略？[笑哭]',
    '把间隔调到30（单位是秒）就行', '这个结论（仅供参考）还需要核实', '尾巴长是这类动物的特征',
    '这个称号叫（微笑刺客）', 'return f(x)', '`（尾巴打个招呼）` 是不合适的写法',
    '> （甩甩尾巴）\n这种旁白显得突兀', '```text\n（歪头）\n```\n这段是反例',
    '**认真看**这个参数', '(๑•̀ㅂ•́)و✧', '这个好[微笑]', '[鼓掌]', '[害羞]', '[偷笑]', '[撇嘴]', '[捂脸]', '[委屈]', '[大笑]',
    '字幕里那个“（叹气）”写得也太刻意了', '这里应当输出「（叹气）」这几个字', '普通正文', '']) {
    assert.deepEqual(commentExpressionCheck(body), { ok: true }, body)
  }
  assert.equal(commentExpressionCheck('（叉腰）').ok, false)
  assert.equal(commentExpressionCheck('普通正文').ok, true, 'regex checks must not leak state between calls')
  for (const emote of ['微笑', '鼓掌', '害羞', '偷笑', '撇嘴', '捂脸', '委屈', '大笑']) {
    assert.equal(commentQuality(`这个好[${emote}]`).ok, true, emote)
  }
})

test('current prompt applies comment format to every persona but keeps the default Bilibili voice optional', () => {
  for (const persona of ['', '只用简洁正式的语言，不卖萌。']) {
    const prompt = characterPrompt({ persona })
    assert.ok(prompt.includes(COMMENT_EXPRESSION_GUIDE))
    if (persona) {
      assert.ok(prompt.includes(persona))
      assert.doesNotMatch(prompt, /贴吧老哥|聪明、贪吃|嘴硬心软/)
    } else {
      assert.match(prompt, /贴吧老哥/)
      assert.match(prompt, /\[doge\]/)
    }
  }
  assert.ok(DAFEIYU_REPLY_GUIDE.includes(COMMENT_EXPRESSION_GUIDE))
  assert.match(DAFEIYU_REPLY_GUIDE, /最多一个.*严肃求助/)
  assert.match(DAFEIYU_REPLY_GUIDE, /角度尽量刁钻/)
  assert.match(COMMENT_EXPRESSION_GUIDE, /只约束评论区正文.*不扩展到会话闲聊、私信、动态正文或视频脚本/)
})

async function publicReplyFixture(kind, answers, run, extraConfig = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-comment-expression-'))
  const inbox = createInboxStore(dir), modelCalls = [], sent = []
  const cfg = { replyToComments: true, autoReplyDm: true, inboxAutoReply: true, ...extraConfig }
  const incoming = { bvid: 'BV1234567890', ...(kind === 'opus' ? { opus_id: '1234567890123456789' } : {}), rpid: '111', root: '111',
    uid: '123', msg_seqno: '444', sender_uid: '123', is_me: false, text: '同行！你也来看这个啊', time: 1000 }
  inbox.ingest(kind === 'video' ? 'received' : kind, { items: [incoming] }, { now: 1000000 })
  const target = kind === 'dm' ? { kind, uid: '123', msg_seqno: '444' } : kind === 'opus'
    ? { kind, opus_id: incoming.opus_id, rpid: '111' } : { kind, bvid: incoming.bvid, rpid: '111' }
  const worker = createSocialWorker({ stateDir: dir, inbox, now: () => 1000000, getConfig: () => cfg,
    getPersona: () => characterPrompt(cfg),
    complete: async request => {
      modelCalls.push(request)
      return JSON.stringify({ reply: answers[Math.min(modelCalls.length - 1, answers.length - 1)] })
    },
    invoke: async (name, args) => {
      if (['bili_reply', 'bili_reply_opus', 'bili_dm_reply'].includes(name)) {
        sent.push({ name, args }); return { success: true, rpid: '999' }
      }
      if (name === 'bili_dm_thread') return { talker_id: '123', items: [incoming], has_more: false }
      return { ok: true, items: [], has_more: false }
    },
  })
  try { await worker.tick(); await run({ modelCalls, sent, item: () => inbox.get(target) }) }
  finally { worker.dispose(); rmSync(dir, { recursive: true, force: true }) }
}

for (const kind of ['video', 'opus']) {
  test(`${kind} automatic reply rewrites a stage aside once before sending one complete answer`, () =>
    publicReplyFixture(kind, ['同行！（尾巴打个招呼）你也在啊', '同行啊，你也刷到这了 [doge]'], f => {
      assert.equal(f.modelCalls.length, 2)
      assert.match(f.modelCalls[0].system, /贴吧老哥/)
      assert.match(JSON.parse(f.modelCalls[1].prompt).rewrite.instruction, /动作、神态旁白/)
      assert.equal(f.sent.length, 1)
      assert.equal(f.sent[0].args.text, '同行啊，你也刷到这了 [doge]')
      assert.equal(f.item().state, 'sent')
    }))

  test(`${kind} repeated invalid generation stays pending with no attempted send`, () =>
    publicReplyFixture(kind, ['（歪头）同行啊'], f => {
      assert.equal(f.modelCalls.length, 2)
      assert.equal(f.sent.length, 0)
      assert.equal(f.item().state, 'retry_wait')
      assert.equal(f.item().reason, 'preflight_failed')
    }))
}

test('custom public persona retains its voice and still follows the comment-only format', () =>
  publicReplyFixture('video', ['参数（单位是秒）需要按设备来调。'], f => {
    assert.equal(f.modelCalls.length, 1)
    assert.match(f.modelCalls[0].system, /简洁正式/)
    assert.doesNotMatch(f.modelCalls[0].system, /贴吧老哥|嘴硬心软/)
    assert.equal(f.sent.length, 1)
  }, { persona: '只用简洁正式的语言。' }))

test('the new comment rewrite rule does not alter private-message behavior', () =>
  publicReplyFixture('dm', ['（歪头）同行啊'], f => {
    assert.equal(f.modelCalls.length, 1)
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].args.text, '（歪头）同行啊')
  }))
