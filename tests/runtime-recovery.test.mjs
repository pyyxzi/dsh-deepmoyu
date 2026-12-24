import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRuntimeLease, runtimeFailure, recordRuntimeFailure, recoveryGate, RETRY_LIMIT } from '../lib/runtime-recovery.mjs'

test('recovery retains safe code/status and blocks authentication until configuration changes', () => {
  for (const failure of [{ code: 'AUTH', status: 401 }, { code: 'FORBIDDEN', status: 403 }, { code: 'OTHER', status: 403 }]) {
    const detail = runtimeFailure({ ...failure, stage: 'model-error', message: 'private message and token secret' })
    assert.equal(detail.retryable, false)
    assert.equal(detail.status, failure.status)
    assert.equal(detail.stage, 'model-error')
    assert.doesNotMatch(JSON.stringify(detail), /private|secret/)
    const state = recordRuntimeFailure(null, 'model-a', detail, 10)
    assert.equal(recoveryGate(state, 'model-a', 1e12).allowed, false)
    assert.equal(recoveryGate(state, 'model-b', 11).allowed, true)
  }
})

test('temporary failures back off exponentially and stop after a bounded retry budget', () => {
  let state
  for (let attempt = 1; attempt <= RETRY_LIMIT; attempt++) {
    state = recordRuntimeFailure(state, 'route', { code: 'TIMEOUT', status: 504 }, 1000)
    assert.equal(state.blocked, false)
    assert.equal(state.retryAt, 1000 + 30_000 * 2 ** (attempt - 1))
    assert.equal(recoveryGate(state, 'route', state.retryAt - 1).allowed, false)
    assert.equal(recoveryGate(state, 'route', state.retryAt).allowed, true)
  }
  state = recordRuntimeFailure(state, 'route', { code: 'ECONNRESET' }, 1000)
  assert.equal(state.blocked, true)
  assert.equal(state.exhausted, true)
})

test('leases renew across long runs and stale owners cannot release or renew a replacement', () => {
  const root = mkdtempSync(join(tmpdir(), 'fish-runtime-lease-'))
  let now = 0
  const file = join(root, 'worker.json')
  const a = createRuntimeLease(file, { ownerId: 'a', ownerPid: 1, now: () => now, ttlMs: 100 })
  const b = createRuntimeLease(file, { ownerId: 'b', ownerPid: 2, now: () => now, ttlMs: 100 })
  try {
    assert.equal(a.acquire('job-a'), true)
    for (let i = 0; i < 20; i++) { now += 50; assert.equal(a.renew('job-a'), true); assert.equal(b.acquire('job-b'), false) }
    now += 101
    assert.equal(b.acquire('job-b'), true)
    assert.equal(a.renew('job-a'), false)
    assert.equal(a.release('job-a'), false)
    assert.equal(b.owns('job-b'), true)
    assert.equal(b.release('job-b'), true)
    assert.equal(a.acquire('job-c'), true)
    writeFileSync(file, '{broken')
    assert.throws(() => b.acquire('job-d'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('learning timeout is identifiable without rendering provider details', async () => {
  const { runtimeFailure, learningFailureHint } = await import('../lib/runtime-recovery.mjs')
  for (const error of [new Error('signal timed out'), new Error('CONTENT_TASK_TIMEOUT'), new DOMException('fixture_private', 'TimeoutError')]) {
    assert.equal(runtimeFailure(error).code, 'TIMEOUT')
    assert.match(learningFailureHint(error), /超时|45 秒/)
    assert.doesNotMatch(learningFailureHint(error), /fixture_private|UNKNOWN/)
  }
})
