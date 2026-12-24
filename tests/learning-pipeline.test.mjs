import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createLearningPipeline, groundedLearningCandidates } from '../lib/learning-pipeline.mjs'
import { normalizeContentEvidence } from '../lib/content-evidence.mjs'
import { learnAdd, learnDecide } from '../lib/learn.mjs'
import { buildLearningContext } from '../lib/learning-summary.mjs'

const bv = 'BV1234567890'
const at = Date.parse('2026-12-02T01:00:00Z')
const evidence = () => normalizeContentEvidence({ kind: 'subtitle', bvid: bv, at,
  text: '每移动一次纸片就拍摄一张照片，逐格播放会形成动画。' })
const proposal = source => ({ evidenceId: source.id, kind: 'fact', text: '纸片动画用逐格拍摄表现运动', when: '讨论纸片动画拍摄时',
  quote: '每移动一次纸片就拍摄一张照片', confidence: 0.9, topicKey: '纸片动画拍摄方法' })
const fixture = () => mkdtempSync(join(tmpdir(), 'deepmoyu-learning-pipeline-'))

test('a full queue surfaces refusals, manually requeues only stalled items and never silently approves or drops evidence', async () => {
  const dir = fixture(), file = join(dir, 'learning-pipeline.json'), events = []
  let available = false, calls = 0
  const pipeline = createLearningPipeline({ stateDir: dir, now: () => at, canProcess: () => available,
    complete: async () => { calls++; return '{"candidates":[]}' }, onEvent: e => events.push(e) })
  try {
    const jobs = {}
    for (let index = 0; index < 200; index++) {
      const source = normalizeContentEvidence({ kind: 'subtitle', bvid: bv, at, text: '同一观察点的潮位记录 ' + index })
      jobs[source.id] = { evidence: source, attempts: index < 10 ? 5 : 2, error: 'fixture', nextAt: at + 60000, addedAt: at }
    }
    const queue = { schema: 1, jobs, completed: { old: 123 }, budgets: { '2026-12-02': { calls: 1, reservedTokens: 1400 } } }
    writeFileSync(file, JSON.stringify(queue))
    assert.equal(pipeline.snapshot().full, true)
    assert.equal(pipeline.snapshot().stalled, 10)
    assert.equal(pipeline.enqueue(evidence()).reason, 'queue-full')
    assert.equal(pipeline.enqueue(evidence()).reason, 'queue-full')
    assert.equal(pipeline.snapshot().refusedSinceStart, 2)
    assert.deepEqual(events.map(e => e.type), ['learning-full'])
    assert.equal((await pipeline.tick({ force: true })).reason, 'model-blocked')
    assert.equal(pipeline.retryStalled().reason, 'model-blocked')
    assert.equal(readFileSync(file, 'utf8'), JSON.stringify(queue))
    available = true
    assert.equal(pipeline.retryStalled().requeued, 10)
    assert.equal(pipeline.retryStalled().requeued, 0)
    assert.equal(calls, 0)
    const after = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(after.budgets, queue.budgets)
    assert.deepEqual(after.completed, queue.completed)
    for (const [key, before] of Object.entries(jobs)) {
      const row = after.jobs[key]
      if (before.attempts < 5) assert.deepEqual(row, before)
      else {
        assert.equal(row.attempts, 0)
        assert.equal(row.nextAt, 0)
        assert.deepEqual(row.evidence, before.evidence)
        assert.equal(row.lastRetry.attempts, 5)
      }
    }
    await pipeline.tick()
    assert.equal(pipeline.snapshot().queued, 198)
    assert.equal(pipeline.snapshot().full, false)
    assert.equal(calls, 1)
  } finally { pipeline.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test('cancelled extraction releases only its own lease, keeps evidence and blocks late replies until explicitly restarted', async () => {
  const dir = fixture(), source = evidence(), stateFile = join(dir, 'state.json'), queueFile = join(dir, 'learning-pipeline.json')
  const calls = []
  let release
  const pipeline = createLearningPipeline({ stateDir: dir, now: () => at, complete: async request => {
    calls.push(request)
    if (!release) await new Promise(resolve => { release = resolve })
    return JSON.stringify({ candidates: [proposal(source)] })
  } })
  try {
    writeFileSync(stateFile, '{}')
    pipeline.enqueue(source)
    const current = pipeline.tick()
    assert.equal(pipeline.retryStalled().reason, 'busy')
    pipeline.cancelCurrent()
    assert.equal(calls[0].signal.aborted, true)
    assert.equal((await current).reason, 'cancelled')
    const after = readFileSync(queueFile, 'utf8')
    assert.equal(JSON.parse(after).lease, undefined)
    assert.equal(JSON.parse(after).jobs[source.id].attempts, 0)
    release(); await new Promise(resolve => setImmediate(resolve))
    assert.equal(readFileSync(stateFile, 'utf8'), '{}')
    assert.equal(readFileSync(queueFile, 'utf8'), after)
    assert.equal((await pipeline.tick({ force: true })).extraction.added, 1)
    assert.equal(calls.length, 2)
  } finally { release?.(); pipeline.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test('opening the model circuit after extraction leaves review pending and reserves no review budget', async () => {
  const dir = fixture(), source = evidence(), calls = []
  let ready = true
  const pipeline = createLearningPipeline({ stateDir: dir, now: () => at, getConfig: () => ({ learnAutoReview: true }),
    canProcess: () => ready, complete: async request => {
      ready = false; calls.push(request.task)
      return JSON.stringify({ candidates: [proposal(source)] })
    } })
  try {
    pipeline.enqueue(source)
    assert.equal((await pipeline.tick()).review.reason, 'model-blocked')
    assert.deepEqual(calls, ['learning-extract'])
    assert.deepEqual(pipeline.snapshot().todayBudget, { calls: 1, reservedTokens: 1400 })
    assert.equal(Object.values(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).learn.items)[0].state, 'pending')
  } finally { pipeline.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test('automatic extraction is grounded, deduplicated and independently reviewed without a browsing child', async () => {
  const dir = fixture(), source = evidence(), tasks = []
  try {
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ untouched: 'keep' }))
    const pipeline = createLearningPipeline({ stateDir: dir, now: () => at, getConfig: () => ({ learnAutoReview: true }),
      complete: async request => {
        tasks.push(request.task)
        if (request.task === 'learning-extract') return JSON.stringify({ candidates: [proposal(source)] })
        const rows = JSON.parse(request.prompt.split('\n').at(-1))
        assert.equal(rows[0].evidence[0].quote, proposal(source).quote)
        return JSON.stringify({ decisions: [{ id: rows[0].id, action: 'approve', why: '原文直接支持逐格拍摄，适用情境明确' }] })
      } })
    assert.equal(pipeline.enqueue(source).queued, true)
    assert.equal(pipeline.enqueue(source).duplicate, true)
    const result = await pipeline.tick()
    assert.equal(result.extraction.added, 1)
    assert.equal(result.review.approved, 1)
    assert.deepEqual(tasks, ['learning-extract', 'learning-review'])
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
    assert.equal(state.untouched, 'keep')
    const row = Object.values(state.learn.items)[0]
    assert.equal(row.state, 'approved')
    assert.equal(row.quality.sourceVerified, true)
    assert.equal(row.when, proposal(source).when)
    assert.equal(row.evidence[0].bvid, bv)
    assert.equal(pipeline.enqueue(source).duplicate, true)
    assert.equal(pipeline.snapshot().queued, 0)
    pipeline.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('fabricated quotes and facts inferred from comments never enter the queue of learned candidates', () => {
  const source = evidence(), comment = normalizeContentEvidence({ kind: 'public-comment', bvid: bv, at, text: source.excerpts[0].text })
  const result = groundedLearningCandidates({ candidates: [
    { ...proposal(source), quote: '这里没有这句话' },
    { ...proposal(comment) },
    { ...proposal(source), when: '' },
    { ...proposal(source), confidence: 0.1 },
  ] }, [source, comment])
  assert.equal(result.accepted.length, 0)
  assert.equal(result.rejected.length, 4)
})

test('automatic review stays off when disabled and respects an intervening human decision', async () => {
  const dir = fixture(), source = evidence()
  let reviewEnabled = false, tasks = []
  try {
    const pipeline = createLearningPipeline({ stateDir: dir, now: () => at,
      getConfig: () => ({ learnAutoReview: reviewEnabled }), complete: async request => {
        tasks.push(request.task)
        if (request.task === 'learning-extract') return JSON.stringify({ candidates: [proposal(source)] })
        const rows = JSON.parse(request.prompt.split('\n').at(-1))
        const stateFile = join(dir, 'state.json'), state = JSON.parse(readFileSync(stateFile, 'utf8'))
        state.learn = learnDecide(state.learn, rows[0].id, 'reject', '人工先作出决定').ledger
        writeFileSync(stateFile, JSON.stringify(state))
        return JSON.stringify({ decisions: [{ id: rows[0].id, action: 'approve', why: '试图覆盖人工决定' }] })
      } })
    pipeline.enqueue(source)
    const first = await pipeline.tick()
    assert.equal(first.review.reason, 'disabled')
    assert.deepEqual(tasks, ['learning-extract'])
    reviewEnabled = true
    const next = await pipeline.tick({ force: true })
    assert.equal(next.review.approved, 0)
    assert.equal(Object.values(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).learn.items)[0].state, 'rejected')
    pipeline.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('failed extraction is durable, backs off, and respects the separate model budget', async () => {
  const dir = fixture()
  let clock = at, calls = 0
  try {
    const options = { stateDir: dir, now: () => clock, getConfig: () => ({ learnAutoReview: false, learningDailyBudget: 1400 }),
      complete: async () => { calls++; throw new Error('fixture model unavailable') } }
    const pipeline = createLearningPipeline(options)
    pipeline.enqueue(evidence())
    assert.equal((await pipeline.tick()).extraction.ok, false)
    assert.equal(calls, 1)
    pipeline.dispose()
    const restarted = createLearningPipeline(options)
    assert.equal(restarted.snapshot().queued, 1)
    assert.equal((await restarted.tick()).extraction.reason, 'empty')
    clock += 70000
    assert.equal((await restarted.tick()).extraction.reason, 'daily-budget')
    assert.equal(calls, 1)
    restarted.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('topical recall always participates even when a cached summary exists', () => {
  const added = learnAdd({}, { kind: 'fact', text: '纸片动画用逐格拍摄表现运动', when: '讨论纸片动画', from: bv })
  const ledger = learnDecide(added.ledger, added.id, 'approve').ledger
  const result = buildLearningContext(ledger, { mode: 'dafeiyu', context: '纸片动画', budget: 1000 }, '交流时说具体细节。')
  assert.ok(result.selectedIds.includes(added.id))
  assert.match(result.text, /纸片动画/)
  assert.match(result.text, /交流时说具体细节/)
  assert.equal(result.used, result.text.length)
  assert.equal(buildLearningContext(ledger, {}, '不能跨模式注入').text, '')
})

test('a conflicting fact remains pending even if the reviewing model attempts to approve it', async () => {
  const dir = fixture()
  const source = normalizeContentEvidence({ kind: 'subtitle', bvid: bv, at,
    text: '纸片动画不能使用逐格拍摄，这个说法需要进一步核实。' })
  try {
    const old = learnAdd({}, { kind: 'fact', text: '纸片动画使用逐格拍摄', when: '讨论纸片动画', from: bv,
      evidence: [{ id: 'old', kind: 'subtitle', bvid: bv, quote: '纸片动画使用逐格拍摄' }],
      quality: { topicKey: '纸片动画拍摄方法', sourceVerified: true } })
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ learn: learnDecide(old.ledger, old.id, 'approve').ledger }))
    const pipeline = createLearningPipeline({ stateDir: dir, now: () => at, getConfig: () => ({ learnAutoReview: true }), complete: async request => {
      if (request.task === 'learning-extract') return JSON.stringify({ candidates: [{ ...proposal(source), text: '纸片动画不能使用逐格拍摄', quote: '纸片动画不能使用逐格拍摄' }] })
      const rows = JSON.parse(request.prompt.split('\n').at(-1))
      return JSON.stringify({ decisions: rows.map(row => ({ id: row.id, action: 'approve', why: '模型尝试忽略冲突' })) })
    } })
    pipeline.enqueue(source)
    const result = await pipeline.tick()
    assert.equal(result.review.approved, 0)
    const rows = Object.values(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).learn.items)
    assert.equal(rows.find(row => row.id !== old.id).state, 'pending')
    assert.deepEqual(rows.find(row => row.id !== old.id).quality.conflicts, [old.id])
    assert.equal(rows.find(row => row.id === old.id).state, 'approved')
    pipeline.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('cross-instance leases prevent duplicate model requests and a zero budget disables requests', async () => {
  const dir = fixture(), source = evidence()
  try {
    let release, entered
    const started = new Promise(resolve => { entered = resolve })
    const wait = new Promise(resolve => { release = resolve })
    let calls = 0
    const options = { stateDir: dir, now: () => at, getConfig: () => ({ learnAutoReview: false }), complete: async () => {
      calls++; entered(); await wait; return '{"candidates":[]}'
    } }
    const first = createLearningPipeline(options), second = createLearningPipeline(options)
    first.enqueue(source)
    const pending = first.tick()
    await started
    assert.equal((await second.tick()).extraction.reason, 'busy')
    release(); await pending
    assert.equal(calls, 1)
    first.dispose(); second.dispose()
    const disabled = createLearningPipeline({ ...options, getConfig: () => ({ learnAutoReview: false, learningDailyBudget: 0 }) })
    disabled.enqueue(normalizeContentEvidence({ ...source, text: '不同的公开字幕证据，留待预算恢复后再提炼。', excerpts: undefined }))
    assert.equal((await disabled.tick({ force: true })).extraction.reason, 'daily-budget')
    assert.equal(calls, 1)
    disabled.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('structurally invalid model JSON never silently consumes pending evidence', async () => {
  const dir = fixture()
  try {
    const pipeline = createLearningPipeline({ stateDir: dir, now: () => at, getConfig: () => ({ learnAutoReview: false }), complete: async () => '{}' })
    pipeline.enqueue(evidence())
    assert.equal((await pipeline.tick()).extraction.error, 'LEARNING_CANDIDATES_REQUIRED')
    assert.equal(pipeline.snapshot().queued, 1)
    assert.equal(pipeline.snapshot().completed, 0)
    pipeline.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('disabling collection during extraction releases its lease and preserves unconsumed evidence for re-enabling', async () => {
  const dir = fixture(), source = evidence(), cfg = { learningAutoCollect: true, learnAutoReview: false }
  let release, entered, calls = 0
  const started = new Promise(resolve => { entered = resolve })
  const delayed = new Promise(resolve => { release = resolve })
  const pipeline = createLearningPipeline({ stateDir: dir, now: () => at, getConfig: () => cfg,
    complete: async () => {
      if (++calls === 1) { entered(); await delayed }
      return JSON.stringify({ candidates: [proposal(source)] })
    } })
  try {
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ untouched: 'keep' }))
    pipeline.enqueue(source)
    const pending = pipeline.tick()
    await started
    cfg.learningAutoCollect = false
    release()
    const result = await pending
    assert.equal(result.extraction.ok, true)
    assert.equal(result.extraction.reason, 'disabled')
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
    assert.deepEqual(saved, { untouched: 'keep' })
    const queue = JSON.parse(readFileSync(join(dir, 'learning-pipeline.json'), 'utf8'))
    assert.equal(queue.lease, undefined)
    assert.equal(queue.completed[source.id], undefined)
    assert.equal(queue.jobs[source.id].attempts, 0)
    assert.equal(queue.jobs[source.id].error, undefined)
    assert.equal(pipeline.snapshot().lastError, '')
    cfg.learningAutoCollect = true
    const resumed = await pipeline.tick({ force: true })
    assert.equal(resumed.extraction.added, 1)
    assert.equal(calls, 2)
    assert.equal(pipeline.snapshot().queued, 0)
  } finally { release(); pipeline.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test('disabling automatic review while its model is pending cannot approve or reject stored candidates', async () => {
  const dir = fixture(), source = evidence(), cfg = { learningAutoCollect: false, learnAutoReview: true }
  let release, entered, calls = 0
  const started = new Promise(resolve => { entered = resolve })
  const delayed = new Promise(resolve => { release = resolve })
  const row = learnAdd({}, { ...proposal(source), from: bv,
    evidence: [{ id: source.id, bvid: bv, kind: 'subtitle', quote: proposal(source).quote }],
    quality: { sourceVerified: true, confidence: 0.9, conflicts: [] } })
  const original = JSON.stringify({ untouched: 'keep', learn: row.ledger })
  writeFileSync(join(dir, 'state.json'), original)
  const pipeline = createLearningPipeline({ stateDir: dir, now: () => at, getConfig: () => cfg,
    complete: async request => {
      assert.equal(request.task, 'learning-review')
      if (++calls === 1) { entered(); await delayed }
      return JSON.stringify({ decisions: [{ id: row.id, action: 'approve', why: '原文支持该具体结论' }] })
    } })
  try {
    const pending = pipeline.tick()
    await started
    cfg.learnAutoReview = false
    release()
    const result = await pending
    assert.equal(result.review.ok, true)
    assert.equal(result.review.reason, 'disabled')
    assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), original)
    const queue = JSON.parse(readFileSync(join(dir, 'learning-pipeline.json'), 'utf8'))
    assert.equal(queue.lease, undefined)
    assert.equal(queue.lastReviewError, undefined)
    assert.equal(queue.lastReviewResult, undefined)
    assert.equal(pipeline.snapshot().lastError, '')
    cfg.learnAutoReview = true
    const resumed = await pipeline.tick({ force: true })
    assert.equal(resumed.review.approved, 1)
    assert.equal(calls, 2)
    assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).learn.items[row.id].state, 'approved')
  } finally { release(); pipeline.dispose(); rmSync(dir, { recursive: true, force: true }) }
})
