import { createTaskControl, roomForVideo } from '../lib/task-control.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function isolated(t) {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-control-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const volume = mb => ({ bavail: mb, bsize: 1024 ** 2 })

test('disk protection survives a new host; resumption clears only the recorded hold', t => {
  const dir = isolated(t)
  let mb = 2300
  const create = () => createTaskControl(dir, { initiallyPaused: true, volume: () => volume(mb) })
  const first = create()
  first.setPaused(false)
  assert.equal(create().paused(), false)
  mb = 200
  assert.equal(first.storage(true).level,'critical')
  mb = 1400
  const after = create()
  assert.equal(after.paused(), true)
  after.setPaused(false)
  assert.equal(create().paused(), false)
  after.failure({ code: 'ENOSPC' })
  assert.equal(create().paused(), true)
  assert.equal(after.storage(true).level, 'ok')
  assert.equal(after.paused(), true)
})
test('failed resume and malformed controls never erase previous state', t => {
  const dir = isolated(t), control = createTaskControl(dir, { volume: () => volume(2048) })
  control.setPaused(true)
  const file = join(dir, 'autonomy-control.json')
  const saved = readFileSync(file)
  const second = createTaskControl(dir, { volume: () => volume(600) })
  assert.throws(() => second.setPaused(false), /空间/)
  assert.deepEqual(saved, readFileSync(file))
  writeFileSync(file, 'null')
  assert.equal(second.paused(), true)
  assert.throws(() => control.setPaused(false), /INVALID/)
  assert.equal(readFileSync(file, 'utf8'), 'null')
})
test('preflight checks working and output volumes including non-existing targets without creating folders', t => {
  const dir = isolated(t), paths = { work: join(dir,'work'), out: join(dir,'out','new') }
  const seen = new Set()
  const inspect = path => {
    seen.add(path)
    if (path === paths.out) throw Object.assign(new Error('absent'), {code:'ENOENT'})
    return volume(path === join(dir,'out') ? 300 : 3000)
  }
  assert.equal(roomForVideo(paths, 90, inspect), false)
  assert.ok(seen.has(join(dir,'out')))
  assert.equal(roomForVideo(paths, 90, () => volume(4096)), true)
  assert.equal(roomForVideo(paths, 90, p => volume(p === paths.work ? 1024 : 4096)), false)
  assert.equal(roomForVideo(paths, 90, () => { throw new Error('volume unavailable') }), false)
})

test('only learning can run after explicit opt-in, and global pause and disk holds stop it across restarts', t => {
  const dir = isolated(t)
  let mb = 1500
  const create = () => createTaskControl(dir, { initiallyPaused: true, volume: () => volume(mb) })
  const first = create()
  assert.equal(first.learningPaused(), true)
  first.setLearningPaused(false)
  assert.equal(first.paused(), true)
  assert.equal(create().learningPaused(), false)
  assert.equal(first.status().learningPaused, false)
  first.setPaused(true)
  assert.equal(create().learningPaused(), true)
  first.setPaused(false)
  assert.equal(first.learningPaused(), false)
  first.setLearningPaused(true)
  assert.equal(first.paused(), false)
  assert.equal(create().learningPaused(), true)
  first.setPaused(true)
  first.setLearningPaused(false)
  mb = 100
  first.storage(true)
  mb = 1800
  assert.equal(create().learningPaused(), true)
  assert.equal(create().paused(), true)
  first.setLearningPaused(false)
  first.failure({ code: 'ENOSPC' })
  assert.equal(create().learningPaused(), true)
  mb = 800
  assert.throws(() => first.setLearningPaused(false), /空间/)
  mb = 1400
  const file = join(dir, 'autonomy-control.json')
  const corrupt = JSON.stringify({ paused: true, learningPaused: 'false' })
  writeFileSync(file, corrupt)
  assert.throws(() => first.setLearningPaused(false), /INVALID/)
  assert.equal(first.learningPaused(), true)
  assert.equal(readFileSync(file, 'utf8'), corrupt)
})
