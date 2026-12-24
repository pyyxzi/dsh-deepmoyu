import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSocialWorker } from '../lib/social-worker.mjs'

async function fixture(fn, { config = {}, invoke } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-social-poll-'))
  let at = 100000
  const calls = [], ingested = []
  const setup = () => createSocialWorker({ stateDir: dir,
    inbox: { summary: () => ({}), ingest: (...args) => ingested.push(args), due: () => [] },
    getConfig: () => ({ autoReplyDm: true, inboxPollSeconds: 60, ...config }), now: () => at,
    invoke: async (name, args) => { calls.push({ name, args, at }); return invoke ? invoke(name, args) : { ok: true, items: [], has_more: false } },
    complete: async () => { throw Error('poll tests must never generate replies') } })
  let worker = setup()
  try {
    await fn({ calls, ingested, tick: () => worker.tick(), advance: value => { at += value }, cancel: () => worker.cancelCurrent(),
      saved: () => JSON.parse(readFileSync(join(dir, 'social-worker.json'), 'utf8')), snapshot: summary => worker.snapshot(summary),
      seed: data => writeFileSync(join(dir, 'social-worker.json'), JSON.stringify(data)),
      restart: () => { worker.dispose(); worker = setup() } })
  } finally { worker.dispose(); rmSync(dir, { recursive: true, force: true }) }
}

test('worker restart polls only new heads, leaving archived cursors untouched', () => fixture(async f => {
  f.seed({ schema: 1, polls: { dm: { cursor: 'legacy', nextAt: 0 } }, dynamics: {} })
  await f.tick()
  const saved = f.saved()
  assert.equal(f.snapshot({ recent: 5 }).recent, 5)
  assert.equal(f.snapshot().lastSuccessAt, 100000)
  f.advance(15000)
  f.restart()
  await f.tick()
  assert.deepEqual(f.saved(), saved)
  f.advance(45000)
  await f.tick()
  assert.deepEqual(f.calls.map(row => row.args.cursor), ['', ''])
  assert.equal(f.saved().polls.dm.cursor, 'legacy')
  assert.equal(f.ingested.length, 2)
}, { invoke: async (_, args) => ({ ok: true, items: [], has_more: args.cursor !== 'older-2',
  next_cursor: args.cursor === 'older-1' ? 'older-2' : args.cursor === 'older-2' ? '' : 'older-1' }) }))

test('failed and throwing sources back off independently without suppressing other inboxes', () => fixture(async f => {
  await f.tick()
  f.advance(15000); await f.tick()
  assert.equal(f.calls.filter(row => row.name === 'bili_dm_inbox').length, 1)
  f.advance(15000); await f.tick()
  assert.equal(f.calls.filter(row => row.name === 'bili_dm_inbox').length, 2)
  f.advance(30000); await f.tick()
  assert.equal(f.calls.filter(row => row.name === 'bili_dm_inbox').length, 2)
  assert.ok(f.calls.filter(row => row.name === 'bili_received_replies').length >= 2)
  assert.equal(f.saved().polls['dm:head'].failures, 2)
  assert.equal(f.snapshot().pollErrors.find(row => row.source === 'dm:head').code, 'fetch_failed')
  assert.ok(f.snapshot().nextRetryAt > 0)
}, { config: { replyToComments: true }, invoke: async name => {
  if (name === 'bili_dm_inbox') throw Error('synthetic read failure')
  return { ok: true, items: [], has_more: false }
} }))

test('old dynamic inventory, legacy cursors and nested historical pages do not trigger polling', () => fixture(async f => {
  f.seed({ schema: 1, polls: { 'opus:77': { cursor: 'legacy', nextAt: 0 } }, dynamics: { '77': { lastAt: 0 } } })
  await f.tick()
  f.advance(15000); await f.tick()
  f.advance(15000); await f.tick()
  const inventory = f.calls.filter(row => row.name === 'bili_my_dynamics')
  assert.deepEqual(inventory.map(row => row.args.cursor), [''])
  assert.deepEqual(Object.keys(f.saved().dynamics).sort(), ['10', '77'])
  const comments = f.calls.filter(row => row.name === 'bili_opus_comments')
  assert.deepEqual(comments.map(row => [row.args.opus_id, row.args.cursor]), [['10', '']])
}, { config: { autoReplyDm: false, replyToComments: true }, invoke: async (name, args) => {
  if (name === 'bili_my_dynamics') return args.cursor
    ? { ok: true, items: [{ opus_id: '20' }], has_more: false }
    : { ok: true, items: [{ opus_id: '10', time: 95 }, { opus_id: '11' }, { opus_id: '12', time: 98, has_comments: false }], has_more: true, next_cursor: 'old-dynamics' }
  if (name === 'bili_opus_comments' && !args.cursor) return { ok: true, items: [], has_more: true, next_cursor: 'nested-' + args.opus_id }
  return { ok: true, items: [], has_more: false }
} }))

test('partial page failures do not update the success time or seed a historical sweep', () => fixture(async f => {
  await f.tick()
  f.advance(15000); await f.tick()
  assert.deepEqual(f.calls.map(row => row.args.cursor), [''])
  f.advance(15000); await f.tick()
  assert.equal(f.calls.length, 2)
  assert.equal(f.saved().polls['dm:head'].lastError, 'fetch_failed')
  assert.equal(f.saved().polls.dm, undefined)
  assert.equal(f.snapshot().lastSuccessAt, 0)
}, { invoke: async () => ({ ok: true, items: [], has_more: true, next_cursor: 'next', partial_errors: [{ code: 'fetch_failed' }] }) }))

test('cancelled read cannot commit a late response or continue to other channels', () => {
  let release
  return fixture(async f => {
    const tick = f.tick()
    f.cancel()
    release({ ok: true, items: [] })
    assert.equal((await tick).reason, 'cancelled')
    assert.equal(f.calls.length, 1)
    assert.equal(f.ingested.length, 0)
  }, { config: { replyToComments: true }, invoke: () => new Promise(resolve => { release = resolve }) })
})
