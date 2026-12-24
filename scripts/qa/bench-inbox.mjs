/** Run with node scripts/qa/bench-inbox.mjs, optionally --samples=100.
 * Synthetic data only. The measured operations include all synchronous I/O,
 * locking and validation, excluding setup and post-operation assertions.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createInboxStore, createInboxDispatcher } from '../../lib/inbox.mjs'

const samples = Number(process.argv.slice(2).find(arg => arg.startsWith('--samples='))?.slice(10) ?? 20)
assert.ok(Number.isInteger(samples) && samples >= 5 && samples <= 500, '--samples must be between 5 and 500')
const warmups = 3
const now = 1_800_000_000_000
const row = seq => ({ bvid: 'BV1234567890', rpid: String(seq), uid: String(2000 + seq),
  text: 'Z'.repeat(300), time: now / 1000 - ((seq % 10 ? 31 : 0) * 86400 + seq % 3600) })
const measure = (fn, check) => {
  const timings = []
  for (let i = 0; i < samples + warmups; i++) {
    const start = performance.now()
    const result = fn(i)
    const elapsed = performance.now() - start
    check(result, i)
    if (i >= warmups) timings.push(elapsed)
  }
  timings.sort((a, b) => a - b)
  const nearestRank = q => Number(timings[Math.ceil(q * samples) - 1].toFixed(3))
  return { p50: nearestRank(.5), p95: nearestRank(.95), max: nearestRank(1), over50ms: timings.filter(ms => ms > 50).length }
}
// Observe event-loop stalls independently from total write latency. Asynchronous
// serialization in a worker can still take more than one frame end to end.
const measureWorker = async (store, afterSync) => {
  const io = createInboxDispatcher(store)
  const wall = [], stalls = []
  let tick = performance.now()
  const heartbeat = setInterval(() => {
    const current = performance.now()
    stalls.push(Math.max(0, current - tick - 5))
    tick = current
  }, 5)
  try {
    for (let i = 0; i < samples + warmups; i++) {
      const start = performance.now()
      const write = await io.ingest('video', { items: [row(afterSync + i + 1)] }, { preview: false })
      if (i >= warmups) wall.push(performance.now() - start)
      assert.equal(write.added, 1)
    }
    await new Promise(resolve => setTimeout(resolve, 12))
    const percentile = (numbers, q) => Number(numbers.sort((a, b) => a - b)[Math.ceil(numbers.length * q) - 1].toFixed(3))
    return { wallP95: percentile(wall, .95), heartbeatIntervalMs: 5, mainLoopMaxDelay: percentile(stalls, 1),
      over50ms: stalls.filter(ms => ms > 50).length, heartbeats: stalls.length }
  } finally {
    clearInterval(heartbeat)
    await io.dispose()
  }
}
const run = async size => {
  const parent = resolve(tmpdir())
  const root = mkdtempSync(join(parent, 'deepmoyu-bench-inbox-'))
  try {
    const store = createInboxStore(root, { now: () => now })
    const initial = store.ingest('video', { items: Array.from({ length: size }, (_, i) => row(i + 1)) }, { preview: false })
    assert.equal(initial.added, size)
    const recent = Math.floor(size / 10)
    const bytes = statSync(store.file).size
    const page = { items: Array.from({ length: 20 }, (_, i) => row(i + 1)) }
    const checkPage = result => {
      assert.equal(result.revision, initial.revision)
      assert.equal(result.updated, 0)
      assert.equal(result.added, 0)
    }
    const stats = {
      summary: measure(() => store.summary(), summary => { assert.equal(summary.recent, recent); assert.equal(summary.archived, size - recent) }),
      recentPage: measure(() => store.list({ view: 'recent', limit: 30 }), data => assert.equal(data.total, recent)),
      historyPage: measure(() => store.list({ view: 'archived', limit: 30 }), data => assert.equal(data.total, size - recent)),
      due: measure(() => store.due({ limit: 100 }), items => { assert.equal(items.length, 100); assert.ok(items.every(r => +r.target.rpid % 10 === 0)) }),
      repeatedPage: measure(() => store.ingest('video', page), data => { checkPage(data); assert.equal(data.total, size) }),
      repeatedWithoutPreview: measure(() => store.ingest('video', page, { preview: false }), checkPage),
      oneNew: measure(i => store.ingest('video', { items: [row(size + i + 1)] }, { preview: false }), (data, i) => {
        assert.equal(data.added, 1)
        assert.equal(data.revision, initial.revision + i + 1)
      }),
    }
    stats.dispatchedOneNew = await measureWorker(store, size + samples + warmups)
    assert.equal(createInboxStore(root).summary().total, size + 2 * (samples + warmups))
    return { size, bytes, recent, archived: size - recent, stats }
  } finally {
    assert.equal(dirname(root), parent)
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}
console.log(JSON.stringify({ synthetic: true, node: process.version, platform: process.platform,
  samples, warmups, unit: 'ms', results: [await run(2244), await run(10000)] }, null, 2))
