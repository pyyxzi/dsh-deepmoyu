import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRelationshipMemory } from '../lib/relationship-memory.mjs'

test('private shared context survives reopening and stays out of public or other-person replies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-relationship-'))
  try {
    const memory = createRelationshipMemory(dir)
    assert.equal(memory.remember({ channel: 'dm', uid: '123', incomingId: 'a', incoming: '上次那道番茄面我做好啦', reply: '快让我看看你的成品' }).ok, true)
    assert.equal(memory.remember({ channel: 'dm', uid: '123', incomingId: 'a', incoming: 'duplicate', reply: 'duplicate' }).duplicate, true)
    const reopened = createRelationshipMemory(dir)
    assert.match(reopened.recall({ channel: 'dm', uid: '123' }), /番茄面/)
    assert.equal(reopened.recall({ channel: 'video', uid: '123' }), '')
    assert.equal(reopened.recall({ channel: 'dm', uid: '456' }), '')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
