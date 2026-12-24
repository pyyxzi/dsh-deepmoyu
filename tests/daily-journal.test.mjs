import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDailyJournalService, journalDueDates } from '../lib/daily-journal.mjs'
import { shanghaiDay, contentEvidenceForTool, completeEvidenceTask } from '../lib/content-evidence.mjs'

const bv = 'BV1234567890'
const fixture = () => mkdtempSync(join(tmpdir(), 'deepmoyu-journal-'))
const subtitle = at => ({ tool: 'bili_subtitle', args: { bvid: bv }, at,
  result: { text: '[00:12] 纸片移动一点就拍一张，连续播放时就动起来了。', title: '纸片动画怎么拍', ok: true } })

test('only actual public reading creates evidence, with explicit Shanghai calendar dates', () => {
  const at = Date.parse('2026-12-01T16:10:00Z')
  assert.equal(shanghaiDay(at), '2026-12-02')
  assert.equal(contentEvidenceForTool({ ...subtitle(at), result: { ok: false, error: 'no subtitles' } }).length, 0)
  assert.equal(contentEvidenceForTool({ tool: 'bili_dm_thread', args: { bvid: bv }, result: { text: 'private' }, at }).length, 0)
  const [row] = contentEvidenceForTool(subtitle(at))
  assert.equal(row.excerpts[0].seconds, 12)
  assert.equal(row.day, '2026-12-02')
  assert.match(row.url, /BV1234567890$/)
})

test('journal is an idempotent cited reading diary, preserves user notes, and does not invent an unobserved video', async () => {
  const dir = fixture(), at = Date.parse('2026-12-02T02:00:00Z')
  let requests = 0
  try {
    mkdirSync(join(dir, 'out'))
    writeFileSync(join(dir, 'out', '2026-12-02.md'), '我自己补充的一段。\n')
    const service = createDailyJournalService({ stateDir: dir, now: () => at, complete: async request => {
      requests++
      assert.equal(request.task, 'daily-journal')
      const evidence = JSON.parse(request.prompt.split('\n').at(-1)).evidence[0]
      return JSON.stringify({ title: '耐心一格格长出来', opening: '今天这条小动画让我停了一会儿。',
        entries: [{ evidenceId: evidence.id, thought: '一点点移动和拍摄，原来就是这种耐心。' },
          { evidenceId: 'made-up', thought: '未看过的火箭发射。' }] })
    } })
    assert.equal(service.submitReflection({ bvid: bv, text: '没有读过不能先写' }).ok, false)
    assert.equal(service.observe(subtitle(at))[0].changed, true)
    assert.equal(service.observe(subtitle(at))[0].duplicate, true)
    const first = await service.tick()
    assert.equal(first.modelGenerated, true)
    const path = first.path, text = readFileSync(path, 'utf8')
    assert.match(text, /我自己补充的一段/)
    assert.match(text, /耐心/)
    assert.match(text, /\?t=12/)
    assert.doesNotMatch(text, /未看过|退出码|日志|最后动作|预算/)
    await service.tick()
    assert.equal(requests, 1)
    assert.equal(readFileSync(path, 'utf8'), text)
    service.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('empty days do not create automatic pages or notifications and explicit local pages still preserve handwritten text', async () => {
  const dir = fixture()
  let at = Date.parse('2026-12-01T15:29:00Z')
  try {
    const events = [], calls = []
    const options = { stateDir: dir, now: () => at, complete: async request => { calls.push(request) }, onEvent: e => events.push(e) }
    const first = createDailyJournalService(options)
    assert.equal((await first.tick()).reason, 'not-due')
    at += 60_000
    assert.equal((await first.tick()).reason, 'not-due')
    assert.deepEqual(readdirSync(dir), [])
    first.dispose()
    mkdirSync(join(dir, 'out'))
    writeFileSync(join(dir, 'out', '2026-12-01.md'), '我手写的一段观察。')
    mkdirSync(join(dir, 'journals'))
    writeFileSync(join(dir, 'journals', 'index.json'), JSON.stringify({ firstDay: '2001-01-01', days: { '2026-12-01': {} } }))
    at = Date.parse('2026-12-03T00:00:00Z')
    const restarted = createDailyJournalService(options)
    assert.equal((await restarted.tick()).reason, 'not-due')
    assert.equal(existsSync(join(dir, 'out', '2026-12-02.md')), false)
    assert.equal(readFileSync(join(dir, 'out', '2026-12-01.md'), 'utf8'), '我手写的一段观察。')
    const result = await restarted.tick({ day: '2026-12-01', force: true })
    assert.match(readFileSync(result.path, 'utf8'), /我手写的一段观察。[^]*没有留下可核实/)
    assert.equal(calls.length, 0)
    assert.deepEqual(events, [])
    const due = journalDueDates({ days: { '2026-12-01': {}, '2026-12-03': { revision: 1 } }, now: Date.parse('2026-12-03T15:30:00Z') })
    assert.deepEqual(due, ['2026-12-03'])
    restarted.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('restart skips calendar gaps and finalizes a day with evidence and no model budget while its circuit is open', async () => {
  const dir = fixture(), at = Date.parse('2026-12-02T03:00:00Z'), events = []
  const first = createDailyJournalService({ stateDir: dir, now: () => at })
  first.observe(subtitle(at)); first.dispose()
  const journal = createDailyJournalService({ stateDir: dir, now: () => at + 90 * 86400000, canProcess: () => false,
    complete: async () => { throw new Error('should not dispatch') }, onEvent: event => events.push(event) })
  try {
    const result = await journal.tick()
    assert.equal(result.day, '2026-12-02')
    assert.equal(result.finalized, true)
    assert.equal(result.fallback, true)
    assert.equal(journal.snapshot(result.day).calls, 0)
    assert.equal(journal.snapshot(result.day).reservedTokens, 0)
    assert.equal((await journal.tick()).reason, 'not-due')
    assert.deepEqual(readdirSync(join(dir, 'out')), ['2026-12-02.md'])
    assert.equal(events.length, 1)
  } finally { journal.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test('cancelling a journal cancels only the current generation and prevents late fallback or model writes', async () => {
  const dir = fixture(), at = Date.parse('2026-12-02T03:00:00Z'), events = []
  let signal, release, enabled = true
  const service = createDailyJournalService({ stateDir: dir, now: () => at, onEvent: event => events.push(event),
    getConfig: () => ({ journalEnabled: enabled }), complete: async request => {
      signal = request.signal
      if (!release) await new Promise(resolve => { release = resolve })
      const row = JSON.parse(request.prompt.split('\n').at(-1)).evidence[0]
      return JSON.stringify({ entries: [{ evidenceId: row.id, thought: '一格格记录，拼出运动的轨迹。' }] })
    } })
  try {
    enabled = false
    assert.deepEqual(service.observe(subtitle(at)), [])
    assert.deepEqual(readdirSync(dir), [])
    enabled = true
    service.observe(subtitle(at))
    const pending = service.tick()
    service.cancelCurrent()
    assert.equal(signal.aborted, true)
    assert.equal((await pending).reason, 'cancelled')
    release(); await new Promise(resolve => setImmediate(resolve))
    assert.equal(service.snapshot().exists, false)
    assert.equal(events.length, 0)
    assert.equal((await service.tick({ force: true })).modelGenerated, true)
    assert.equal(events.length, 1)
  } finally { release?.(); service.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test('model failure keeps grounded notes and cancellation promptly stops a hung model', async () => {
  const dir = fixture(), at = Date.parse('2026-12-02T03:00:00Z')
  try {
    const service = createDailyJournalService({ stateDir: dir, now: () => at, complete: async () => { throw new Error('route offline') } })
    service.observe(subtitle(at))
    service.submitReflection({ bvid: bv, text: '把纸片移动一点，拍摄就有了节奏。' })
    const result = await service.tick()
    assert.equal(result.fallback, true)
    assert.match(readFileSync(result.path, 'utf8'), /拍摄就有了节奏/)
    assert.doesNotMatch(readFileSync(result.path, 'utf8'), /route offline/)
    service.dispose()
    const controller = new AbortController()
    const pending = completeEvidenceTask(() => new Promise(() => {}), { task: 'fixture' }, { signal: controller.signal })
    controller.abort(new Error('fixture stop'))
    await assert.rejects(pending, /fixture stop/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('incremental drafts preserve earlier thoughts and new evidence arriving during generation remains dirty', async () => {
  const dir = fixture()
  let at = Date.parse('2026-12-02T15:30:00Z'), release, entered
  const started = new Promise(resolve => { entered = resolve }), wait = new Promise(resolve => { release = resolve })
  const secondEvent = () => ({ tool: 'bili_subtitle', args: { bvid: 'BV1234567891' }, at,
    result: { ok: true, title: '第二个真实视频', text: '[00:08] 新材料的纹路来自表面的不同加工方式。' } })
  let round = 0
  try {
    const service = createDailyJournalService({ stateDir: dir, now: () => at, complete: async request => {
      const input = JSON.parse(request.prompt.split('\n').at(-1))
      if (!round++) { entered(); await wait }
      const row = input.evidence.at(-1)
      return JSON.stringify({ title: '两段慢慢积累的观察', entries: [{ evidenceId: row.id,
        thought: row.bvid === bv ? '第一段让我想起耐心是一点点堆起来的。' : '第二段的纹理让我想继续看不同材料。' }] })
    } })
    service.observe(subtitle(at))
    const first = service.tick({ finalize: true })
    await started
    service.observe(secondEvent())
    release()
    const partial = await first
    assert.equal(partial.incomplete, true)
    assert.equal(partial.finalized, false)
    assert.equal(JSON.parse(readFileSync(join(dir, 'journals', 'index.json'), 'utf8')).days['2026-12-02'].dirty, true)
    at += 700000
    const final = await service.tick({ force: true })
    const text = readFileSync(final.path, 'utf8')
    assert.match(text, /第一段让我想起耐心/)
    assert.match(text, /第二段的纹理/)
    assert.equal(final.finalized, true)
    assert.equal(service.snapshot().generatedRevision, service.snapshot().revision)
    service.dispose()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('native MCP subtitle segments retain precise provenance and empty legacy arrays fall back to real text', () => {
  const native = contentEvidenceForTool({ ...subtitle(Date.now()), result: { ok: true, segments_detail: [{ s: '原始分段的真实文字', t: 63.7 }], text: '另一个显示格式' } })[0]
  assert.equal(native.excerpts[0].text, '原始分段的真实文字')
  assert.equal(native.excerpts[0].seconds, 63)
  assert.ok(contentEvidenceForTool({ ...subtitle(Date.now()), result: { body: [], text: '[00:01] 实际返回的原文依旧可以读取。' } }).length)
})

test('disabling the diary while a draft is pending prevents writing and releases the generation lease', async () => {
  const dir = fixture(), at = Date.parse('2026-12-02T15:30:00Z')
  let enabled = true, release, entered
  const began = new Promise(resolve => { entered = resolve })
  const wait = new Promise(resolve => { release = resolve })
  const service = createDailyJournalService({ stateDir: dir, now: () => at,
    getConfig: () => ({ journalEnabled: enabled, reportLevel: 'off' }),
    complete: async request => {
      const input = JSON.parse(request.prompt.split('\n').at(-1)); entered(); await wait
      return JSON.stringify({ entries: [{ evidenceId: input.evidence[0].id, thought: '逐格拍摄需要耐心。' }] })
    } })
  try {
    service.observe(subtitle(at))
    const pending = service.tick({ force: true }); await began
    enabled = false; release()
    assert.equal((await pending).reason, 'disabled')
    assert.equal(service.snapshot().exists, false)
    enabled = true
    const next = await service.tick({ force: true })
    assert.equal(next.written, true, 'old reportLevel does not override the independent diary switch')
  } finally { service.dispose(); rmSync(dir, { recursive: true, force: true }) }
})
