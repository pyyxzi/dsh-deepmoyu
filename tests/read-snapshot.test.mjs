import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, renameSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReadSnapshot } from '../lib/read-snapshot.mjs'
import { tokenLedgerSnapshot } from '../lib/tokens.mjs'

test('display snapshot reuses unchanged data and sees same-length atomic replacements', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fish-snapshot-')), file = join(dir, 'state.json')
  try {
    writeFileSync(file, '{"count":1}')
    const pinned = new Date('2026-01-01'); utimesSync(file, pinned, pinned)
    let reads = 0
    const snapshot = createReadSnapshot(file, path => { reads++; return JSON.parse(readFileSync(path, 'utf8')) })
    const first = snapshot()
    assert.strictEqual(snapshot(), first)
    assert.equal(reads, 1)
    const other = join(dir, 'other.json'); writeFileSync(other, '{"count":2}'); utimesSync(other, pinned, pinned); renameSync(other, file)
    assert.equal(snapshot().value.count, 2)
    assert.equal(reads, 2)
    rmSync(file)
    assert.throws(snapshot, /ENOENT/)
    writeFileSync(file, '{"count":3}')
    assert.equal(snapshot().value.count, 3)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('concurrent file replacement cannot associate old data with a new revision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fish-snapshot-race-')), file = join(dir, 'state.json')
  try {
    writeFileSync(file, '{"count":1}')
    let reads = 0
    const snapshot = createReadSnapshot(file, path => {
      const data = JSON.parse(readFileSync(path, 'utf8'))
      if (++reads === 1) { const other = join(dir, 'other.json'); writeFileSync(other, '{"count":2}'); renameSync(other, file) }
      return data
    })
    assert.equal(snapshot().value.count, 1)
    assert.equal(snapshot().value.count, 2)
    assert.equal(reads, 2)
    assert.equal(snapshot().value.count, 2)
    assert.equal(reads, 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a transient read failure is retried without requiring a file modification', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fish-snapshot-error-')), file = join(dir, 'state.json')
  try {
    writeFileSync(file, '{"count":4}')
    let reads = 0
    const snapshot = createReadSnapshot(file, path => {
      if (++reads === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return JSON.parse(readFileSync(path, 'utf8'))
    })
    assert.throws(snapshot, /busy/)
    assert.equal(snapshot().value.count, 4)
    assert.equal(snapshot().value.count, 4)
    assert.equal(reads, 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('strict token snapshots do not cache corrupt history as a valid empty ledger', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fish-token-snapshot-')), file = join(dir, 'token-ledger.json')
  try {
    const snapshot = createReadSnapshot(file, () => tokenLedgerSnapshot(dir, { strict: true }))
    assert.deepEqual(snapshot().value.entries, [])
    writeFileSync(file, '{broken')
    assert.throws(snapshot)
    assert.deepEqual(tokenLedgerSnapshot(dir).entries, [], 'legacy callers keep their existing fallback')
    writeFileSync(file, '{"entries":[{"id":"preserved","startedAt":"2026-12-02T00:00:00Z"}]}')
    assert.equal(snapshot().value.entries[0].id, 'preserved')
    writeFileSync(file, 'null')
    assert.throws(snapshot, /TOKEN_LEDGER_INVALID/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
