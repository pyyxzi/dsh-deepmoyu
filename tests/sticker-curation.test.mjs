import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STICKER_MAX, reviewStoredSticker, listStickers, approveSticker } from '../lib/sticker.mjs'
import { STICKER_LIMITS, stickerContextScore, createStickerAutomation } from '../lib/sticker-automation.mjs'
import { createStickerReviewQueue } from '../lib/sticker-review-queue.mjs'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP8r+DAwMDAxAAGABFdAWPYSWFdAAAAAElFTkSuQmCC', 'base64')
const verdict = { ok: true, source: 'model', suitable: true, score: 91, meaning: '惊讶的表情', contexts: ['意外发现'], emotions: ['惊讶'], tags: ['震惊'] }
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-curation-'))
  mkdirSync(join(dir, 'stickers'))
  writeFileSync(join(dir, 'stickers', 'legacy.png'), png)
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ unrelated: 42, stickers: { 旧图: { file: 'legacy.png', status: 'approved' } } }))
  return dir
}
test('collection capacity is 150 and semantic matching does not choose unrelated images', () => {
  assert.equal(STICKER_MAX, 150)
  assert.deepEqual(STICKER_LIMITS.stickerCapacity, [1, 150])
  assert.ok(stickerContextScore({ ...verdict, name: '惊讶' }, '居然还能这样，震惊了') > 0)
  assert.equal(stickerContextScore({ ...verdict, name: '惊讶' }, '谢谢你的耐心讲解'), 0)
  const dir = fixture()
  try {
    const auto = createStickerAutomation({ stateDir: dir, getConfig: () => ({ stickerAutoSend: true, stickerSendProbability: 100 }),
      list: () => [{ ...verdict, name: '惊讶', status: 'approved', fmt: 'png' }] })
    assert.equal(auto.pickForSend('谢谢你的耐心讲解'), null)
    auto.stop()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('legacy re-review saves visual meaning without deleting the asset or overwriting unrelated data', async () => {
  const dir = fixture()
  try {
    const result = await reviewStoredSticker(dir, { name: '旧图', review: async ({ bytes }) => { assert.deepEqual(bytes, png); return verdict } })
    assert.equal(result.accepted, true)
    const data = JSON.parse(readFileSync(join(dir, 'state.json')))
    assert.equal(data.unrelated, 42)
    assert.equal(data.stickers.旧图.reviewVersion, 2)
    assert.equal(listStickers(dir, { source: 'collected' })[0].needsVisualReview, false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('failed visual verdict quarantines old image; an unavailable reviewer keeps data and retries durably', async () => {
  const dir = fixture()
  try {
    let calls = 0, at = 1000000
    const queue = createStickerReviewQueue({ stateDir: dir, getConfig: () => ({}), now: () => at,
      judge: async () => { calls++; return { ok: false, source: 'unavailable', reason: 'no model' } } })
    assert.equal((await queue.tick()).ok, false)
    at += 61000; await queue.tick()
    assert.equal(calls, 1, 'failed reviewer waits for persisted backoff')
    queue.dispose()
    const result = await reviewStoredSticker(dir, { name: '旧图', review: async () => ({ ok: true, source: 'model', suitable: false, reason: 'long screenshot' }) })
    assert.equal(result.accepted, false)
    assert.equal(listStickers(dir, { source: 'collected' }).length, 0)
    assert.equal(approveSticker(dir, '旧图').code, 'STICKER_VISUAL_REJECTED')
    const restarted = createStickerReviewQueue({ stateDir: dir, judge: async () => { calls++; return verdict } })
    assert.equal(restarted.snapshot().pending, 0)
    assert.equal((await restarted.tick({ force: true })).reason, 'not-due')
    assert.equal(calls, 1, 'an explicit visual rejection does not cause indefinite re-review')
    restarted.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('sticker retries stop after five failures, manual recheck can recover and a blocked circuit does not spend attempts', async () => {
  const dir = fixture()
  let clock = 1000000, ready = false, attempts = 0
  const queue = createStickerReviewQueue({ stateDir: dir, now: () => clock, canProcess: () => ready,
    judge: async () => ++attempts > 5 ? verdict : { ok: false, source: 'unavailable', reason: 'no model' } })
  try {
    assert.equal((await queue.tick({ force: true })).reason, 'model-blocked')
    assert.equal(attempts, 0)
    ready = true
    for (let n = 0; n < 6; n++) { await queue.tick(); clock += 4000000 }
    assert.equal(attempts, 5)
    assert.equal(queue.snapshot().stalled, 1)
    assert.equal((await queue.tick({ force: true })).accepted, true)
    assert.equal(queue.snapshot().pending, 0)
  } finally { queue.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test('stopping a pending legacy image review prevents late image and queue writes even after a new request starts', async () => {
  const dir = fixture(), events = []
  let release, signal
  const queue = createStickerReviewQueue({ stateDir: dir, onEvent: (type, result) => events.push(result),
    judge: async request => {
      if (!release) {
        signal = request.signal
        await new Promise(resolve => { release = resolve })
        return { ok: true, source: 'model', suitable: false, reason: 'stale' }
      }
      return verdict
    } })
  try {
    const old = queue.tick()
    queue.cancelCurrent()
    assert.equal(signal.aborted, true)
    assert.equal((await old).reason, 'cancelled')
    assert.equal((await queue.tick({ force: true })).accepted, true)
    const before = readFileSync(join(dir, 'sticker-review-state.json'), 'utf8')
    release(); await new Promise(resolve => setImmediate(resolve))
    assert.equal(events.length, 1)
    assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'))).stickers.旧图.visualRejected, false)
    assert.equal(readFileSync(join(dir, 'sticker-review-state.json'), 'utf8'), before)
  } finally { release?.(); queue.dispose(); rmSync(dir, { recursive: true, force: true }) }
})
