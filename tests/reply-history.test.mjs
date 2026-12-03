import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReplyHistory } from '../lib/reply-history.mjs'
import { replyDuplicateCheck } from '../lib/comment.mjs'

const video = { kind: 'video', bvid: 'BV1234567890', uid: '123', rpid: '1' }
const body = '这段反转来得太突然了我完全没有反应过来'
function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-reply-history-'))
  let at = 100000000
  try { return run({ dir, history: createReplyHistory(dir, { now: () => at }), advance: ms => { at += ms } }) }
  finally { rmSync(dir, { recursive: true, force: true }) }
}

test('public repeated-body check ignores punctuation and common emote changes without banning brief courtesies', () => {
  assert.equal(replyDuplicateCheck(body + '[doge]', [body + '！[笑哭]']).ok, false)
  assert.equal(replyDuplicateCheck('谢谢提醒', ['谢谢提醒']).ok, true)
  assert.equal(replyDuplicateCheck('谢谢提醒这就去看看', ['谢谢提醒这就去看看']).ok, true)
  assert.equal(replyDuplicateCheck('谢谢提醒这就去看看', ['谢谢提醒这就去看看'], { minLength: 6 }).ok, false)
  assert.equal(replyDuplicateCheck('这次终于明白怎么调参数了', [body]).ok, true)
})

test('reply history survives recreation, scopes public context and records each target once', () => fixture(f => {
  assert.equal(f.history.remember({ ...video, text: body }).ok, true)
  const next = createReplyHistory(f.dir, { now: () => 100000000 })
  assert.equal(next.check({ ...video, rpid: '2', text: body + '！[doge]' }).ok, false)
  assert.equal(next.check({ ...video, uid: '456', rpid: '2', text: body }).ok, false)
  assert.equal(next.check({ ...video, bvid: 'BV0987654321', text: body }).ok, true)
  assert.equal(next.check({ kind: 'dm', uid: '123', text: body }).ok, true)
  assert.equal(next.remember({ ...video, text: 'different' }).duplicate, true)
  assert.deepEqual(next.recent(video), [body])
  assert.deepEqual(next.recent(video, { limit: 0 }), [])
  assert.equal(next.remember({ ...video, rpid: '', text: body }).skipped, true)
}))

test('short repeated text is checked for the same participant while different participants keep normal short replies', () => fixture(f => {
  const text = '谢谢提醒这就去看看'
  f.history.remember({ ...video, text })
  assert.equal(f.history.check({ ...video, text }).ok, false)
  assert.equal(f.history.check({ ...video, uid: '456', text }).ok, true)
  assert.equal(f.history.check({ ...video, uid: '', text }).ok, true)
}))

test('different dynamic IDs keep independent history and old bodies expire without touching permanent receipts', () => fixture(f => {
  const opus = { kind: 'opus', opus_id: '12', rpid: '1', uid: '123' }
  f.history.remember({ ...opus, text: body })
  assert.equal(f.history.check({ ...opus, text: body }).ok, false)
  assert.equal(f.history.check({ ...opus, opus_id: '13', text: body }).ok, true)
  f.advance(24 * 60 * 60 * 1000 + 1)
  assert.equal(f.history.check({ ...opus, text: body }).ok, true)
  assert.deepEqual(f.history.recent(opus), [])
}))

test('public history stays bounded and corrupt storage fails closed without overwriting', () => fixture(f => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ key: `video:${video.bvid}:${i}`, container: `video:${video.bvid}`,
    uid: '123', text: 'test' + i, at: 100000000 }))
  writeFileSync(f.history.file, JSON.stringify({ schema: 1, rows }))
  f.history.remember({ ...video, rpid: '999', text: body })
  assert.equal(JSON.parse(readFileSync(f.history.file, 'utf8')).rows.length, 256)
  writeFileSync(f.history.file, '{broken')
  assert.throws(() => f.history.check({ ...video, text: body }))
  assert.throws(() => f.history.remember({ ...video, text: body }))
  assert.equal(readFileSync(f.history.file, 'utf8'), '{broken')
}))
