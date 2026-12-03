import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createVisionHost, VISION_VERDICT, VALID_PNG, pngFixture } from './helpers/vision-host.mjs'

const root = mkdtempSync(join(tmpdir(), 'fish-sticker-judge-')), builtin = join(root, 'builtin')
mkdirSync(builtin); writeFileSync(join(builtin, '贴贴.png'), VALID_PNG)
const previous = process.env.DAFEIYU_STICKER_DIR; process.env.DAFEIYU_STICKER_DIR = builtin
const { collectSticker, listStickers, evictionCandidate, stickerScoreOf, STICKER_MAX, STICKER_LEGACY_SCORE } = await import('../lib/sticker.mjs')
const { judgeStickerCandidate, lexiconVeto, parseJudgeReply, STICKER_JUDGE_MIN_SCORE } = await import('../lib/sticker-judge.mjs')
const { createStickerAutomation, STICKER_DEFAULTS } = await import('../lib/sticker-automation.mjs')
const lookupImpl = async () => [{ address: '8.8.8.8', family: 4 }]
const fetchFor = number => async () => new Response(pngFixture(String(number)), { headers: { 'content-type': 'image/png' } })
const flush = () => new Promise(resolve => setImmediate(resolve))
const drain = async auto => { for (let n = 0; n < 60 && auto.snapshot().collectPending; n++) await flush(); assert.equal(auto.snapshot().collectPending, 0) }
let sequence = 0
const home = () => { const dir = join(root, 'home-' + ++sequence); mkdirSync(dir); writeFileSync(join(dir, 'state.json'), JSON.stringify({ tokensTotal: 1234 })); return dir }
const judgeWith = (host, image = {}) => judgeStickerCandidate({ ...host, route: 'fixture/vision', candidate: {}, ...image })
const reviewFor = score => { const host = createVisionHost({ verdict: { ...VISION_VERDICT, score } }); return image => judgeWith(host, image) }
const offer = (auto, number, content = '这张猫好好笑') => auto.offer({ comments: [{ rpid: number, content, user: '合成用户', like: 88,
  images: [{ url: 'https://images.example.com/' + number + '.png', w: 256, h: 256 }] }] }, 'BV1234567890')
const config = () => ({ ...STICKER_DEFAULTS, stickerAutoCollect: true, stickerCollectProbability: 100, stickerCollectCooldown: 0, stickerCapacity: 150 })
test.after(() => { if (previous === undefined) delete process.env.DAFEIYU_STICKER_DIR; else process.env.DAFEIYU_STICKER_DIR = previous; rmSync(root, { recursive: true, force: true }) })

test('local lexical rejection precedes model calls and never approves', async () => {
  for (const [comment, reason] of [['扫码加微信领红包', 'ad'], ['裸照', 'adult'], ['血腥', 'gore'], ['身份证', 'privacy']]) assert.match(lexiconVeto({ comment }), new RegExp(reason))
  assert.equal(lexiconVeto({ comment: '这个梗真的好笑' }), '')
  const host = createVisionHost(), result = await judgeWith(host, { candidate: { comment: '加微信' }, bytes: VALID_PNG, fmt: 'png' })
  assert.equal(result.suitable, false); assert.equal(result.source, 'lexicon'); assert.equal(host.requests.length, 0)
})
test('positive JSON requires all semantic labels', () => {
  assert.deepEqual(parseJudgeReply(JSON.stringify(VISION_VERDICT)), VISION_VERDICT)
  assert.equal(parseJudgeReply('说明：' + JSON.stringify(VISION_VERDICT)).score, 91)
  for (const field of ['meaning', 'contexts', 'emotions', 'tags']) { const row = { ...VISION_VERDICT }; delete row[field]; assert.equal(parseJudgeReply(JSON.stringify(row)), null) }
  assert.equal(parseJudgeReply('{"suitable":false,"score":99}').score, 0); assert.equal(parseJudgeReply('不是JSON'), null)
})
test('unavailable, text-only, broken and malformed visual services fail closed', async () => {
  const host = createVisionHost(), image = { bytes: VALID_PNG, fmt: 'png' }
  const results = [
    await judgeStickerCandidate({ ...host, ...image, route: '' }), await judgeWith({ ...host, llm: null }, image),
    await judgeWith({ ...host, attachments: null }, image),
    await judgeWith({ ...host, llm: { ...host.llm, resolveModelInfo: async () => ({ inputModalities: ['text'] }) } }, image),
    await judgeWith({ ...host, llm: { ...host.llm, prepareCall: async () => { throw Error('offline') } } }, image),
    await judgeWith(createVisionHost({ text: '无法解析' }), image),
  ]
  assert.ok(results.every(result => !result.ok && !result.suitable && result.score === null))
})
test('80-point review uses native Buffer attachments and system instructions', async () => {
  assert.equal(STICKER_JUDGE_MIN_SCORE, 80)
  const host = createVisionHost(), good = await judgeWith(host, { bytes: VALID_PNG, fmt: 'png' })
  assert.deepEqual(host.saved[0].data, VALID_PNG); assert.equal(host.requests[0].options.systemPrompt, undefined)
  assert.match(host.requests[0].options.system, /80分/)
  assert.deepEqual([good.ok, good.suitable, good.score], [true, true, 91])
  const weak = await judgeWith(createVisionHost({ verdict: { ...VISION_VERDICT, score: 79 } }), { bytes: VALID_PNG, fmt: 'png' })
  assert.deepEqual([weak.ok, weak.suitable, weak.score], [true, false, 79])
})
test('eviction requires a higher score and excludes pending pictures', () => {
  const book = { A: { file: 'a.png', score: 90 }, B: { file: 'b.png', score: 81 }, C: { file: 'c.png', score: 40, status: 'pending' } }
  const all = Object.entries(book).map(([name, row]) => ({ name, source: 'collected', file: row.file }))
  assert.equal(evictionCandidate(all, book, 95).name, 'B'); assert.equal(evictionCandidate(all, book, 81), null)
  assert.equal(evictionCandidate(all, book, null), null); assert.equal(stickerScoreOf({}), STICKER_LEGACY_SCORE)
})
test('capacity is 150 and only better automatic arrivals replace a full library', async () => {
  assert.equal(STICKER_MAX, 150)
  const dir = home(), options = { lookupImpl, capacity: 1, automatic: true }
  assert.equal((await collectSticker(dir, { ...options, name: '旧的', url: 'https://images.example.com/a.png', fetchImpl: fetchFor(1), review: reviewFor(85) })).ok, true)
  const better = await collectSticker(dir, { ...options, name: '新的', url: 'https://images.example.com/b.png', fetchImpl: fetchFor(2), review: reviewFor(95) })
  assert.deepEqual(better.evicted, { name: '旧的', score: 85 }); assert.equal(existsSync(join(dir, 'stickers', '旧的.png')), false)
  for (const score of [95, 84]) assert.equal((await collectSticker(dir, { ...options, name: '候选' + score, url: 'https://images.example.com/' + score + '.png', fetchImpl: fetchFor(score), review: reviewFor(score) })).code, 'STICKER_CAPACITY')
  assert.deepEqual(listStickers(dir, { source: 'collected' }).map(row => row.name), ['新的'])
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).tokensTotal, 1234)
})
test('manual and pending-review arrivals never evict approved bytes', async () => {
  for (const enabled of [false, true]) {
    const dir = home(), options = { lookupImpl, capacity: 1 }
    await collectSticker(dir, { ...options, name: '保留', url: 'https://images.example.com/a.png', fetchImpl: fetchFor(1), review: reviewFor(85) })
    const next = await collectSticker(dir, { ...options, name: '新增', url: 'https://images.example.com/b.png', fetchImpl: fetchFor(2), automatic: enabled, stickerReview: enabled, review: reviewFor(99) })
    assert.equal(next.code, 'STICKER_CAPACITY'); assert.deepEqual(listStickers(dir, { source: 'collected' }).map(row => row.name), ['保留'])
  }
})
test('automation downloads pixels before review and keeps semantic labels', async () => {
  const dir = home(), order = [], host = createVisionHost({ onRequest: () => order.push('judge') })
  const auto = createStickerAutomation({ stateDir: dir, getConfig: config, random: () => 0.99, judge: image => judgeWith(host, image),
    collect: (stateDir, opts) => collectSticker(stateDir, { ...opts, lookupImpl, fetchImpl: async () => { order.push('download'); return new Response(pngFixture('automatic collection'), { headers: { 'content-type': 'image/png' } }) } }) })
  try { offer(auto, '1'); await drain(auto); assert.deepEqual(order, ['download', 'judge']); assert.match(host.requests[0].options.messages[0].content[0].text, /这张猫好好笑/)
    const [row] = listStickers(dir, { source: 'collected' }); assert.equal(row.score, 91); assert.equal(row.meaning, VISION_VERDICT.meaning); assert.deepEqual(row.contexts, VISION_VERDICT.contexts)
  } finally { auto.stop() }
})
test('rejected downloaded pixels never commit and the next candidate can proceed', async () => {
  const dir = home(), host = createVisionHost({ verdict: () => host.requests.length === 1 ? { suitable: false, reason: '长截图' } : VISION_VERDICT })
  let downloads = 0
  const auto = createStickerAutomation({ stateDir: dir, getConfig: config, random: () => 0.99, judge: image => judgeWith(host, image),
    collect: (stateDir, opts) => collectSticker(stateDir, { ...opts, lookupImpl, fetchImpl: async () => new Response(pngFixture(String(++downloads)), { headers: { 'content-type': 'image/png' } }) }) })
  try { offer(auto, '1'); await drain(auto); assert.equal(downloads, 1); assert.equal(listStickers(dir, { source: 'collected' }).length, 0)
    offer(auto, '2'); await drain(auto); assert.equal(downloads, 2); assert.equal(listStickers(dir, { source: 'collected' }).length, 1)
  } finally { auto.stop() }
})
test('a broken visual service never stores unreviewed images', async () => {
  const dir = home(), order = []
  const auto = createStickerAutomation({ stateDir: dir, getConfig: config, random: () => 0.99, judge: async () => { order.push('judge'); throw Error('offline') },
    collect: (stateDir, opts) => collectSticker(stateDir, { ...opts, lookupImpl, fetchImpl: async () => { order.push('download'); return new Response(VALID_PNG, { headers: { 'content-type': 'image/png' } }) } }) })
  try { offer(auto, '1'); await drain(auto); assert.deepEqual(order, ['download', 'judge']); assert.equal(listStickers(dir, { source: 'collected' }).length, 0) }
  finally { auto.stop() }
})
test('legacy stickerJudge=false cannot disable mandatory visual review', async () => {
  const dir = home(), host = createVisionHost()
  const auto = createStickerAutomation({ stateDir: dir, getConfig: () => ({ ...config(), stickerJudge: false }), random: () => 0.99, judge: image => judgeWith(host, image),
    collect: (stateDir, opts) => collectSticker(stateDir, { ...opts, lookupImpl, fetchImpl: fetchFor(1) }) })
  try { offer(auto, '1'); await drain(auto); assert.equal(host.requests.length, 1); assert.equal(listStickers(dir, { source: 'collected' }).length, 1) }
  finally { auto.stop() }
})
test('lexical rejection blocks download even with a legacy disabled judge flag', async () => {
  const dir = home(); let calls = 0
  const auto = createStickerAutomation({ stateDir: dir, getConfig: () => ({ ...config(), stickerJudge: false }), random: () => 0.99,
    judge: async () => { calls++; return VISION_VERDICT }, collect: async () => { calls++; return { ok: true } } })
  try { offer(auto, '1', '扫码加微信领红包'); await drain(auto); assert.equal(calls, 0); assert.equal(listStickers(dir, { source: 'collected' }).length, 0) }
  finally { auto.stop() }
})
