import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gzipSync, gunzipSync } from 'node:zlib'
import { appendActivityRecord, readRecordEvents } from '../lib/records.mjs'
import { archiveDay, verifyDay, restoreDay } from '../scripts/history.mjs'

const day = '2025-12-03'
function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'deepmoyu-archive-'))
  const home = join(root, 'bili-duty'), file = join(root, 'events.gz'), target = join(root, 'restore')
  mkdirSync(home)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const row = (uid, text, tool = 'bili_say') => appendActivityRecord(home, {
    t: new Date(day + 'T09:00:00').getTime(), uid, text, kind: 'note', tool })
  row('a', '原记录'); row('b', 'PRIVATE-SENTINEL', 'bili_dm_thread'); row('a','原记录')
  writeFileSync(join(home, 'config.json'), 'EXCLUDED-CONFIG')
  writeFileSync(join(home, 'inbox.json'), 'EXCLUDED-INBOX')
  return { home, file, target, root }
}

test('archive verifies the selected day only, restores the same events, and never modifies the live log', async t => {
  const { home, file, target } = sandbox(t)
  const before = readFileSync(join(home, 'activity.jsonl'))
  const expected = readRecordEvents(home,{ date:day, type:'activity', limit:20 })
  const result = await archiveDay(home, day, file)
  assert.equal(result.count, 2)
  assert.equal((await verifyDay(file)).count, 2)
  assert.doesNotMatch(gunzipSync(readFileSync(file)).toString(), /EXCLUDED|PRIVATE-SENTINEL/)
  assert.equal((await restoreDay(file, target)).day, day)
  assert.deepEqual(readRecordEvents(target,{ date:day, type:'activity', limit:20 }),expected)
  assert.deepEqual(before,readFileSync(join(home,'activity.jsonl')))
  assert.equal(existsSync(join(target,'config.json')),false)
  await assert.rejects(restoreDay(file, home))
  await assert.rejects(restoreDay(file, target))
  await assert.rejects(archiveDay(home,day,file))
})
test('no partial restore and no overwrite on truncated or altered archives', async t => {
  const {home, file, target, root} = sandbox(t)
  await archiveDay(home,day,file)
  const raw = readFileSync(file)
  for (const corrupted of [raw.subarray(0,raw.length-6),gzipSync(gunzipSync(raw).toString().replace('原记录','已修改'))]) {
    writeFileSync(file,corrupted)
    await assert.rejects(verifyDay(file))
    await assert.rejects(restoreDay(file,target))
    assert.equal(existsSync(target),false)
    assert.deepEqual(readdirSync(root).sort(),['bili-duty','events.gz'])
  }
})
test('rejects invalid dates, missing daily indexes and damaged references', async t => {
  const {home,file} = sandbox(t)
  for (const invalid of ['2025-02-30', '../data','2025-12-25']) await assert.rejects(archiveDay(home,invalid,file))
  writeFileSync(join(home,'records','days',day+'.jsonl'),JSON.stringify({eventId:'../x',at:day}))
  await assert.rejects(archiveDay(home,day,file))
  assert.equal(existsSync(file),false)
})
