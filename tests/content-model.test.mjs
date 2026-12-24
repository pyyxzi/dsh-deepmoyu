import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createContentModel } from '../lib/content-model.mjs'
import { readTokenLedger } from '../lib/tokens.mjs'

const turn = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const request = (extra = {}) => ({ task: 'social-reply', system: 'PERSONA_AND_DATA_BOUNDARY',
  prompt: 'untrusted incoming content', maxTokens: 650, ...extra })
const success = config => ({ config, async *stream() {
  yield { type: 'text-delta', text: '{"reply":"hello"}' }
  yield { type: 'finish', reason: { kind: 'stop' } }
} })
function fixture(t, prepareCall, overrides = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'fish-content-model-'))
  const model = createContentModel({ stateDir, getLlm: () => ({ prepareCall }),
    getRoute: () => 'fixture/exact-model', ...overrides })
  t.after(() => { model.dispose(); rmSync(stateDir, { recursive: true, force: true }) })
  return { model, entries: () => readTokenLedger(stateDir).entries }
}

test('content requests use the real DSH system field and account only the final usage snapshot', async t => {
  const prepared = [], streamed = [], usage = [], successes = []
  const f = fixture(t, async config => {
    prepared.push(config)
    return { config, async *stream(options) {
      streamed.push(options)
      yield { type: 'text-delta', text: '{"reply":' }
      yield { type: 'text-delta', text: '"hello"}' }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 20 } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 6, cacheReadTokens: 20, totalTokens: 36 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  }, { onUsage: row => usage.push(row), onSuccess: row => successes.push(row) })
  const result = await f.model.complete(request())
  assert.equal(result.text, '{"reply":"hello"}')
  assert.deepEqual(prepared, [{ provider: 'fixture', model: 'exact-model', maxTokens: 650, temperature: 0.75 }])
  assert.equal(streamed[0].system, 'PERSONA_AND_DATA_BOUNDARY')
  assert.equal(Object.hasOwn(streamed[0], 'systemPrompt'), false)
  assert.deepEqual(streamed[0].messages, [{ role: 'user', content: [{ type: 'text', text: 'untrusted incoming content' }] }])
  assert.deepEqual(streamed[0].tools, [])
  assert.deepEqual(usage, [{ input: 30, output: 6, total: 36 }])
  assert.deepEqual(successes, [{ task: 'social-reply', route: 'fixture/exact-model' }])
  const [entry] = f.entries()
  assert.equal(entry.model, 'fixture/exact-model')
  assert.equal(entry.budget, 650)
  assert.equal(entry.stopReason, 'complete')
  assert.ok(entry.endedAt)
  assert.equal(entry.tokensUnknown, false)
  assert.deepEqual(entry.tokens, usage[0])
})

test('learning failures keep safe status and cause, including truncation and unusable output', async t => {
  for (const [reason, code, description] of [
    [{ kind: 'max-tokens' }, 'CONTENT_TRUNCATED', /截断/],
    [{ kind: 'stop' }, 'CONTENT_EMPTY', /没有返回/],
    [{ kind: 'error', failure: { message: 'private', statusCode: 401 } }, 'AUTH', /401/],
    [{ kind: 'error', failure: { message: 'private', code: 'model_not_found', statusCode: 404 } }, 'MODEL_NOT_FOUND', /404/],
    [{ kind: 'error', failure: { message: 'private', code: 'invalid_request_error', status: 400 } }, 'INVALID_REQUEST', /请求参数/],
  ]) {
    const failures = []
    const f = fixture(t, async config => ({ config, async *stream() { yield { type: 'finish', reason } } }), { onError: error => failures.push(error) })
    await assert.rejects(f.model.complete(request({ task: 'learning-extract' })), error => error.code === code)
    assert.match(failures[0].message, description)
    assert.doesNotMatch(JSON.stringify(failures), /private/)
  }
})

test('cancelling a delayed prepare never starts the stream when the provider later resolves', async t => {
  const started = deferred(), ready = deferred(), abort = new AbortController()
  let streams = 0, reported = 0
  const f = fixture(t, async config => {
    started.resolve(); await ready.promise
    return { config, async *stream() { streams++; yield { type: 'text-delta', text: 'late' } } }
  }, { onError: () => { reported++ } })
  const pending = f.model.complete(request({ signal: abort.signal }))
  const rejected = assert.rejects(pending, error => error.code === 'ABORTED')
  await started.promise
  abort.abort(Object.assign(new Error('caller cancelled'), { code: 'ABORTED' }))
  await rejected
  ready.resolve(); await turn()
  assert.equal(streams, 0)
  assert.equal(reported, 0, 'explicit cancellation must not poison automatic model recovery')
  assert.equal(f.entries()[0].stopReason, 'error')
  assert.ok(f.entries()[0].endedAt)
})

test('cancellation during the async admission hook is checked before any provider request', async t => {
  const started = deferred(), ready = deferred(), abort = new AbortController()
  let preparations = 0
  const f = fixture(t, async config => { preparations++; return success(config) }, {
    beforeRequest: async () => { started.resolve(); await ready.promise },
  })
  const pending = f.model.complete(request({ signal: abort.signal }))
  const rejected = assert.rejects(pending)
  await started.promise
  abort.abort(Object.assign(new Error('cancelled while checking admission'), { code: 'ABORTED' }))
  ready.resolve(); await rejected
  assert.equal(preparations, 0)
})

test('a syntactically valid partial reply without a terminal finish is rejected and accounted', async t => {
  const failures = []
  const f = fixture(t, async config => ({ config, async *stream() {
    yield { type: 'text-delta', text: '{"reply":"looks complete but is a broken stream"}' }
    yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 4 } }
  } }), { onError: error => failures.push(error) })
  await assert.rejects(f.model.complete(request()), error => error.code === 'RELAY_STREAM_CLOSED')
  assert.equal(failures[0].code, 'RELAY_STREAM_CLOSED')
  assert.equal(f.entries()[0].stopReason, 'error')
  assert.deepEqual(f.entries()[0].tokens, { input: 8, output: 4, total: 12 })
})

for (const stage of ['prepare', 'stream']) for (const cause of ['timeout', 'cancel']) {
  test(`a provider ignoring its signal during ${stage} cannot hold the lane after ${cause}`, async t => {
    if (cause === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] })
    const entered = deferred(), forever = deferred(), abort = new AbortController()
    let calls = 0
    const f = fixture(t, async config => {
      if (++calls > 1) return success(config)
      if (stage === 'prepare') { entered.resolve(); return forever.promise }
      return { config, stream: () => ({
        [Symbol.asyncIterator]() { return this },
        next() { entered.resolve(); return forever.promise },
        return() { return Promise.resolve({ done: true }) },
      }) }
    })
    const pending = f.model.complete(request({ signal: abort.signal }))
    const rejected = assert.rejects(pending, error => error.code === (cause === 'timeout' ? 'TIMEOUT' : 'ABORTED'))
    await entered.promise
    if (cause === 'timeout') t.mock.timers.tick(45_000)
    else abort.abort(Object.assign(new Error('explicit cancel'), { code: 'ABORTED' }))
    await rejected
    const next = await f.model.complete(request())
    assert.equal(next.text, '{"reply":"hello"}')
    assert.equal(calls, 2)
    assert.equal(f.entries().length, 2)
    assert.ok(f.entries().every(row => row.endedAt))
  })
}

test('a usage sink failure still closes the ledger and does not leave the content lane blocked', async t => {
  let recordCalls = 0
  const f = fixture(t, async config => ({ config, async *stream() {
    yield { type: 'text-delta', text: '{"reply":"hello"}' }
    yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }), { onUsage: () => { if (++recordCalls === 1) throw new Error('usage sink unavailable') } })
  await assert.rejects(f.model.complete(request()), /usage sink unavailable/)
  const [entry] = f.entries()
  assert.ok(entry.endedAt)
  assert.deepEqual(entry.tokens, { input: 5, output: 3, total: 8 })
  await f.model.complete(request())
  assert.equal(recordCalls, 2)
  assert.ok(f.entries().every(row => row.endedAt))
})

test('dispose cancels active work and rejects queued work without admitting a second request', async t => {
  const entered = deferred(), forever = deferred()
  let preparations = 0
  const f = fixture(t, async () => { preparations++; entered.resolve(); return forever.promise })
  const active = f.model.complete(request())
  const activeRejected = assert.rejects(active, error => error.code === 'ABORTED')
  await entered.promise
  const queued = f.model.complete(request())
  const queuedRejected = assert.rejects(queued, error => error.code === 'CONTENT_PAUSED')
  f.model.dispose()
  await Promise.all([activeRejected, queuedRejected])
  assert.equal(preparations, 1)
})

test('cancelActive releases the lane without recording a model failure and closes a cooperative iterator', async t => {
  const entered = deferred(), forever = deferred()
  let failures = 0, returned = 0, calls = 0
  const f = fixture(t, async config => {
    if (++calls > 1) return success(config)
    return { config, stream: () => ({ [Symbol.asyncIterator]() { return this },
      next() { entered.resolve(); return forever.promise },
      return() { returned++; return Promise.resolve({ done: true }) },
    }) }
  }, { onError: () => { failures++ } })
  const pending = f.model.complete(request())
  const rejected = assert.rejects(pending, error => error.code === 'ABORTED')
  await entered.promise
  f.model.cancelActive()
  await rejected
  assert.equal(failures, 0, 'losing a lease or stopping a task is not a provider failure')
  assert.equal(returned, 1)
  assert.equal((await f.model.complete(request())).text, '{"reply":"hello"}')
})
