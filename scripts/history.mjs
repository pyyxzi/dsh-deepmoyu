/** Offline, one-day activity snapshots. Explicit paths only. No in-place restore. */
import { readFileSync, mkdirSync, writeFileSync, lstatSync, linkSync, unlinkSync, renameSync, mkdtempSync, rmSync, existsSync, statfsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync, gunzipSync } from 'node:zlib'
import { createHash, randomUUID } from 'node:crypto'
import { readJsonFileSync } from '../lib/record-storage.mjs'

const limit = 64 * 1024 * 1024
const format = 'deepmoyu-activity-v1'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
function check(ok, reason) { if (!ok) throw new Error(reason) }
function checkDay(day) {
  check(typeof day === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day)
    && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day, 'INVALID_DAY')
}
function regular(file, bound = limit) {
  const stat = lstatSync(file)
  check(stat.isFile() && stat.size > 0 && stat.size <= bound, 'INVALID_FILE_OR_SIZE')
  return stat
}
function folder(dir) { check(lstatSync(dir).isDirectory(), 'EXPECTED_DIRECTORY'); return dir }
function validId(id) { check(typeof id === 'string' && /^[0-9a-f]{64}$/.test(id), 'INVALID_EVENT_ID') }
function activity(row) {
  validId(row?.eventId)
  check(row.schema === 1 && row.type === 'activity' && row.data?.eventId === row.eventId
    && typeof row.data.text === 'string' && typeof row.data.kind === 'string'
    && Number.isFinite(Date.parse(row.at || row.recordedAt)), 'INVALID_ACTIVITY')
}
function space(dir, required) {
  const info = statfsSync(dir)
  check(Number(info.bavail) * Number(info.bsize) > required + 512 * 1024 ** 2, 'INSUFFICIENT_SPACE')
}
function unpack(file) {
  regular(file, limit + 1024 * 1024)
  const bytes = gunzipSync(readFileSync(file), { maxOutputLength: limit })
  const split = bytes.indexOf(10)
  check(split > 0 && split < 1024, 'INVALID_HEADER')
  const header = JSON.parse(bytes.subarray(0, split).toString('utf8'))
  checkDay(header.day)
  const body = bytes.subarray(split + 1)
  check(header.format === format && sha(Buffer.concat([Buffer.from(header.day),body])) === header.sha256, 'CHECKSUM_MISMATCH')
  check(Number.isSafeInteger(header.count) && header.count > 0 && header.count <= 50000, 'INVALID_COUNT')
  const rows = [], seen = new Set()
  let pos = 0
  while (pos < body.length) {
    const end = body.indexOf(10, pos)
    check(end > pos && end - pos <= 1024 * 1024 && rows.length < header.count, 'INVALID_ROW')
    const event = JSON.parse(body.subarray(pos, end).toString('utf8'))
    activity(event)
    check(!seen.has(event.eventId), 'DUPLICATE_EVENT')
    seen.add(event.eventId); rows.push(event); pos = end + 1
  }
  check(rows.length === header.count, 'COUNT_MISMATCH')
  return { rows, report: { day: header.day, count: rows.length, sha256: header.sha256, compressedBytes: lstatSync(file).size, originalBytes: bytes.length } }
}
export async function archiveDay(home, day, file) {
  checkDay(day)
  const root = realpathSync(folder(home)), parent = realpathSync(folder(dirname(resolve(file))))
  const rel = relative(root, parent)
  check(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + (process.platform === 'win32' ? String.fromCharCode(92) : '/')), 'CHOOSE_SEPARATE_DESTINATION')
  check(!existsSync(file), 'DESTINATION_EXISTS')
  const records = folder(join(root,'records'))
  const index = join(folder(join(records,'days')),day + '.jsonl')
  const before = regular(index, 16 * 1024 * 1024)
  const events = folder(join(records,'events')), ids = new Set(), lines = []
  let bytes = 0
  for (const line of readFileSync(index,'utf8').split('\n')) {
    if (!line.trim()) continue
    const id = JSON.parse(line).eventId
    validId(id)
    if (ids.has(id)) continue
    ids.add(id)
    const path = join(folder(join(events,id.slice(0,2))),id+'.json')
    regular(path, 1024 * 1024)
    const row = readJsonFileSync(path, null, { maxBytes: 1024 * 1024 })
    check(row?.eventId === id, 'EVENT_MISMATCH')
    if (row.type !== 'activity') continue
    activity(row)
    const json = JSON.stringify(row) + '\n'
    bytes += Buffer.byteLength(json)
    check(bytes < limit - 1024 && lines.length < 50000, 'DAY_TOO_LARGE')
    lines.push(json)
  }
  check(lines.length, 'NO_ACTIVITY')
  const after = regular(index, 16 * 1024 * 1024)
  check(before.size === after.size && before.mtimeMs === after.mtimeMs && before.ino === after.ino, 'INDEX_CHANGED')
  const body = Buffer.from(lines.join(''))
  const header = { format, day, count: lines.length, sha256: sha(Buffer.concat([Buffer.from(day), body])) }
  space(parent, bytes + 1024 * 1024)
  const temp = join(parent, '.deepmoyu-' + randomUUID() + '.tmp')
  try {
    writeFileSync(temp, gzipSync(Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), body])), { flag: 'wx', mode: 0o600, flush: true })
    const { report } = unpack(temp)
    linkSync(temp, file)
    return report
  } finally { try { unlinkSync(temp) } catch (err) { if (err.code !== 'ENOENT') throw err } }
}
export async function verifyDay(file) { return unpack(file).report }
export async function restoreDay(file, target) {
  const dest = resolve(target), parent = folder(dirname(dest))
  check(!existsSync(dest), 'RESTORE_REQUIRES_NEW_FOLDER')
  const { rows, report } = unpack(file)
  space(parent, report.originalBytes + rows.length * 16384)
  const staging = mkdtempSync(join(parent,'.deepmoyu-recovery-'))
  let published = false
  try {
    const index = [], options = { mode: 0o600, flag: 'wx', flush: true }
    const records = join(staging,'records')
    mkdirSync(join(records,'days'), { recursive:true })
    for (const event of rows) {
      const id = event.eventId, directory = join(records,'events',id.slice(0,2))
      mkdirSync(directory, { recursive:true })
      const output = join(directory,id+'.json')
      writeFileSync(output,JSON.stringify(event)+'\n',options)
      writeFileSync(output+'.indexed',JSON.stringify({ eventId:id }),options)
      index.push(JSON.stringify({ eventId:id, at:event.at || event.recordedAt }))
    }
    writeFileSync(join(records,'days',report.day+'.jsonl'),index.join('\n')+'\n',options)
    check(!existsSync(dest), 'RESTORE_REQUIRES_NEW_FOLDER')
    renameSync(staging,dest); published = true
    return report
  } finally { if (!published && dirname(staging) === parent) rmSync(staging,{recursive:true,force:true}) }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action,...args] = process.argv.slice(2)
  try {
    const fn = { pack: archiveDay, verify: verifyDay, restore: restoreDay }[action]
    if (!['pack','verify','restore'].includes(action) || args.length !== fn.length) throw new Error('USAGE')
    console.log(JSON.stringify(await fn(...args),null,2))
  } catch (err) {
    console.error('历史记录操作失败。请检查日期、文件完整性、磁盘和目标目录。', err.code || (/^[A-Z_]+$/.test(err.message) ? err.message : 'INVALID_ARCHIVE'))
    process.exitCode = 1
  }
}
