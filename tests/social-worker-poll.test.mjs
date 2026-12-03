import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
    await fn({ calls, ingested, tick: () => worker.tick(), advance: value => { at += value },
      saved: () => JSON.parse(readFileSync(join(dir, 'social-worker.json'), 'utf8')), snapshot: () => worker.snapshot(),
      restart: () => { worker.dispose(); worker = setup() } })
  } finally { worker.dispose(); rmSync(dir, { recursive: true, force: true }) }
}

test('new inbox heads keep polling while historical pages resume across worker restart', () => fixture(async f => {
  await f.tick()
  f.advance(15000)
  f.restart()
  await f.tick()
  f.advance(45000)
  await f.tick()
  assert.deepEqual(f.calls.map(row => row.args.cursor), ['', 'older-1', '', 'older-2'])
  assert.equal(f.saved().polls.dm.cursor, '')
  assert.equal(f.ingested.length, 4)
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

test('older dynamic inventory and each comment continuation run between slow inventory head polls', () => fixture(async f => {
  await f.tick()
  f.advance(15000); await f.tick()
  f.advance(15000); await f.tick()
  const inventory = f.calls.filter(row => row.name === 'bili_my_dynamics')
  assert.deepEqual(inventory.map(row => row.args.cursor), ['', 'old-dynamics'])
  assert.deepEqual(Object.keys(f.saved().dynamics).sort(), ['10', '20'])
  const comments = f.calls.filter(row => row.name === 'bili_opus_comments')
  assert.ok(comments.some(row => row.args.opus_id === '10' && row.args.cursor === 'nested-10'))
  assert.ok(comments.some(row => row.args.opus_id === '20'))
}, { config: { autoReplyDm: false, replyToComments: true }, invoke: async (name, args) => {
  if (name === 'bili_my_dynamics') return args.cursor
    ? { ok: true, items: [{ opus_id: '20' }], has_more: false }
    : { ok: true, items: [{ opus_id: '10' }], has_more: true, next_cursor: 'old-dynamics' }
  if (name === 'bili_opus_comments' && !args.cursor) return { ok: true, items: [], has_more: true, next_cursor: 'nested-' + args.opus_id }
  return { ok: true, items: [], has_more: false }
} }))

test('partial page failures retain their continuation and exponentially back off', () => fixture(async f => {
  await f.tick()
  f.advance(15000); await f.tick()
  assert.deepEqual(f.calls.map(row => row.args.cursor), ['', 'next'])
  f.advance(15000); await f.tick()
  assert.equal(f.calls.length, 2)
  assert.equal(f.saved().polls.dm.lastError, 'fetch_failed')
  assert.equal(f.saved().polls.dm.cursor, 'next')
}, { invoke: async (_, args) => args.cursor
  ? { ok: true, items: [], has_more: true, next_cursor: 'next', partial_errors: [{ code: 'fetch_failed' }] }
  : { ok: true, items: [], has_more: true, next_cursor: 'next' } }))
