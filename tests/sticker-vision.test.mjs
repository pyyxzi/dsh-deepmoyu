import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'deepmoyu-sticker-vision-'))
const builtin = join(root, 'builtin')
mkdirSync(builtin)
const priorBuiltin = process.env.DAFEIYU_STICKER_DIR
process.env.DAFEIYU_STICKER_DIR = builtin
const { collectSticker, uploadSticker, listStickers } = await import('../lib/sticker.mjs')
const { judgeStickerCandidate, STICKER_JUDGE_MIN_SCORE } = await import('../lib/sticker-judge.mjs')

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP8r+DAwMDAxAAGABFdAWPYSWFdAAAAAElFTkSuQmCC', 'base64')
const gif = Buffer.from('R0lGODdhAgACAIEAABQ8eAAAAAAAAAAAACwAAAAAAgACAAAIBgABCAQQEAA7', 'base64')
const lookupImpl = async () => [{ address: '8.8.8.8', family: 4 }]
let sequence = 0
const home = () => {
  const dir = join(root, 'home-' + ++sequence)
  mkdirSync(dir)
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ tokensTotal: 4321, unrelated: { retained: true } }))
  return dir
}
const approved = Object.freeze({
  ok: true, suitable: true, score: 91, source: 'model',
  meaning: '猫瞪圆眼睛表示突然被吓到', contexts: ['遇到意外时', '被突然点名时'],
  emotions: ['惊讶', '紧张'], tags: ['猫', '受惊'], reason: '画面清楚，反应鲜明',
})
const rejected = { ok: true, suitable: false, score: 0, source: 'model', reason: '图片是二维码' }
const flush = () => new Promise(resolve => setImmediate(resolve))

test.after(() => {
  if (priorBuiltin === undefined) delete process.env.DAFEIYU_STICKER_DIR
  else process.env.DAFEIYU_STICKER_DIR = priorBuiltin
  rmSync(root, { recursive: true, force: true })
})

test('vision review submits the real PNG attachment to an image-capable DSH model and requires semantic labels', async () => {
  let saved, request, routeResolved = false
  const attachments = { async saveImage(input) {
    assert.ok(Buffer.isBuffer(input.data), 'the host attachment API requires binary image bytes')
    saved = input
    return { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: input.mediaType, width: 2, height: 2 }
  } }
  const llm = {
    async resolveModelInfo(provider, model) {
      assert.deepEqual([provider, model], ['vision', 'fixture'])
      routeResolved = true
      return { inputModalities: ['text', 'image'] }
    },
    async prepareCall(config) {
      assert.equal(config.provider, 'vision'); assert.equal(config.model, 'fixture')
      return { config, async *stream(options) {
        request = options
        yield { type: 'text-delta', text: JSON.stringify(approved) }
      } }
    },
  }
  const verdict = await judgeStickerCandidate({ llm, attachments, route: 'vision/fixture', candidate: { name: '受惊猫', comment: '这张图也太突然了' }, bytes: png, fmt: 'png' })
  assert.equal(verdict.suitable, true)
  assert.equal(routeResolved, true)
  assert.equal(saved.mediaType, 'image/png')
  assert.deepEqual(saved.data, png)
  assert.ok(request.messages[0].content.some(part => part.type === 'image' && part.attachment.attachmentId.startsWith('sha256:')))
  assert.deepEqual([verdict.meaning, verdict.contexts, verdict.emotions], [approved.meaning, approved.contexts, approved.emotions])
})

test('text-only, unavailable, timed-out or malformed vision review never approves a sticker', async () => {
  let saved = 0
  const attachments = { async saveImage() { saved++; return { attachmentId: `fixture:${saved}`, mediaType: 'image/png' } } }
  const textOnly = { resolveModelInfo: async () => ({ inputModalities: ['text'] }), prepareCall: async () => assert.fail('text-only model must not be called') }
  const unsupported = await judgeStickerCandidate({ llm: textOnly, attachments, route: 'vision/text', candidate: {}, bytes: png, fmt: 'png' })
  assert.equal(unsupported.suitable, false); assert.equal(unsupported.ok, false); assert.match(unsupported.reason, /图片|视觉|image/i)
  assert.equal(saved, 0, 'do not create an attachment when the chosen route cannot see it')

  const missingService = await judgeStickerCandidate({ llm: textOnly, route: 'vision/text', candidate: {}, bytes: png, fmt: 'png' })
  assert.equal(missingService.suitable, false)
  const malformed = await judgeStickerCandidate({
    llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }), prepareCall: async config => ({ config, async *stream() { yield { type: 'text-delta', text: '{"suitable":true,"score":99,"tags":["可爱"]}' } } }) },
    attachments, route: 'vision/fixture', candidate: {}, bytes: png, fmt: 'png',
  })
  assert.equal(malformed.suitable, false, 'a positive score without meaning, context and emotion is not an approval')
  assert.equal(malformed.ok, false)
  assert.ok(saved > 0)
})

test('all upload and URL collection paths reject GIF before review or storage', async () => {
  const dir = home(); let reviews = 0
  const review = async () => { reviews++; return approved }
  const uploaded = await uploadSticker(dir, { name: '不收藏动图', dataBase64: gif.toString('base64'), review })
  assert.equal(uploaded.ok, false); assert.equal(uploaded.code, 'STICKER_GIF_UNSUPPORTED')
  const collected = await collectSticker(dir, { name: '不收动图', url: 'https://images.example.com/animated.gif', lookupImpl,
    fetchImpl: async () => new Response(gif, { headers: { 'content-type': 'image/gif' } }), review })
  assert.equal(collected.ok, false); assert.equal(collected.code, 'STICKER_GIF_UNSUPPORTED')
  assert.equal(reviews, 0, 'unsupported animated media is rejected before spending model calls')
  assert.equal(listStickers(dir, { source: 'collected', status: 'all' }).length, 0)
  assert.deepEqual(readFileSync(join(dir, 'state.json'), 'utf8'), JSON.stringify({ tokensTotal: 4321, unrelated: { retained: true } }))
})

test('upload enters the library only after a successful visual verdict and saves its labels', async () => {
  const dir = home(), calls = []
  const result = await uploadSticker(dir, { name: '受惊猫', filename: 'cat.png', dataBase64: png.toString('base64'), stickerReview: false,
    review: async input => { calls.push(input); return approved } })
  assert.equal(calls.length, 1); assert.deepEqual(calls[0].bytes, png); assert.equal(calls[0].fmt, 'png')
  assert.equal(result.ok, true); assert.equal(result.status, 'approved'); assert.equal(result.score, 91)
  const saved = listStickers(dir, { source: 'collected' })[0]
  assert.deepEqual([saved.meaning, saved.contexts, saved.emotions], [approved.meaning, approved.contexts, approved.emotions])
  assert.equal(saved.tags.includes('惊讶'), true, 'semantic labels should help select a matching image later')
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).unrelated, { retained: true })

  const noReview = await uploadSticker(home(), { name: '没有模型', dataBase64: png.toString('base64') })
  assert.equal(noReview.ok, false); assert.equal(noReview.code, 'STICKER_JUDGE_UNAVAILABLE')
  const refused = await uploadSticker(home(), { name: '模型拒绝', dataBase64: png.toString('base64'), review: async () => rejected })
  assert.equal(refused.ok, false); assert.equal(refused.code, 'STICKER_UNSUITABLE')
})

test('URL collection uses downloaded bytes for review and refuses missing, failed or unsuitable judgements', async () => {
  const bytes = Buffer.from(png), dir = home(); let seen
  const result = await collectSticker(dir, { name: '视觉审核', url: 'https://images.example.com/cat.png', lookupImpl,
    fetchImpl: async () => new Response(bytes, { headers: { 'content-type': 'image/png' } }),
    review: async input => { seen = input; return approved },
  })
  assert.equal(result.ok, true); assert.deepEqual(seen.bytes, bytes); assert.equal(seen.fmt, 'png')
  const badDir = home()
  const bad = await collectSticker(badDir, { name: '审核拒绝', url: 'https://images.example.com/no.png', lookupImpl,
    fetchImpl: async () => new Response(bytes), review: async () => rejected })
  assert.equal(bad.ok, false); assert.equal(bad.code, 'STICKER_UNSUITABLE')
  const absent = await collectSticker(home(), { name: '审核不可用', url: 'https://images.example.com/no-model.png', lookupImpl,
    fetchImpl: async () => new Response(bytes) })
  assert.equal(absent.ok, false); assert.equal(absent.code, 'STICKER_JUDGE_UNAVAILABLE')
  assert.equal(listStickers(badDir, { source: 'collected', status: 'all' }).length, 0)
})
