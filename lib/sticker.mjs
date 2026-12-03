/** Local sticker library: read-only builtins and bounded, provenance-preserving collected images. */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, lstatSync, realpathSync, unlinkSync, writeFileSync, openSync, closeSync, readSync, mkdtempSync, rmSync } from 'node:fs'
import { join, dirname, resolve, relative, isAbsolute, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { withFileLockSync, atomicWriteFileSync, readJsonFileSync } from './record-storage.mjs'
import { downloadStickerImage } from './sticker-download.mjs'
import { validateStickerImage } from './sticker-image.mjs'
import { STICKER_JUDGE_MIN_SCORE, STICKER_REVIEW_VERSION } from './sticker-judge.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const STICKER_DIR_CANDIDATES = [
  join(MODULE_DIR, '..', '..', '..', '大肥鱼形象图', '大肥鱼表情'),
  join(MODULE_DIR, '..', '..', '大肥鱼形象图', '大肥鱼表情'),
]
const findStickerDir = () => STICKER_DIR_CANDIDATES.find(dir => {
  try { return statSync(dir).isDirectory() } catch { return false }
}) || STICKER_DIR_CANDIDATES[0]
export const BUILTIN_DIR = resolve(process.env.DAFEIYU_STICKER_DIR || findStickerDir())
export const collectedDirOf = stateDir => join(stateDir, 'stickers')
/* 🐟 2026-11-02（使用者 m00938）：收集区上限 60 → 100。这是**硬上限**，
 *   同时制约 `book` 的条目数与 `capacity`（配置项 stickerCapacity，钳制在 [1, STICKER_MAX]）。
 *   ⚠️ 改这里时别忘了 sticker-automation.mjs 的 STICKER_LIMITS 与 client.js 的输入框上限。 */
export const STICKER_MAX = 150
export const NAME_MAX = 40
/* 淘汰机制：老图当初没经过判分（本轮才加的），把它们按"刚够格"看待 ——
 * 新图必须**明显更好**（分数严格大于 50）才顶得掉它，免得第一次升级就把老图全换一遍。 */
export const STICKER_LEGACY_SCORE = 50
export const STICKER_BYTES_MAX = 5 * 1024 * 1024
export const STICKER_MIME = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' }
const STATIC_FORMATS = new Set(['jpg', 'png', 'webp'])

function animatedWebp(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 30) return false
  let at = 12
  while (at + 8 <= bytes.length) {
    const kind = bytes.toString('ascii', at, at + 4), length = bytes.readUInt32LE(at + 4), end = at + 8 + length
    if (end > bytes.length) return false
    if (kind === 'VP8X') return length >= 1 && Boolean(bytes[at + 8] & 0x02)
    at = end + (length & 1)
  }
  return false
}

export function sniffImageFormat(bytes) {
  if (!bytes || bytes.length < 12) return ''
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png'
  if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'gif'
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp'
  return ''
}

export function safeName(name) {
  const clean = String(name || '').normalize('NFC').replace(/\.[a-z0-9]{1,5}$/i, '')
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '').replace(/\s+/g, '-').trim()
    .replace(/^[.\-]+|[.\-]+$/g, '').slice(0, NAME_MAX)
  if (!clean || /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|__proto__|constructor|prototype)(\.|$)/i.test(clean)) return ''
  return clean
}
const textOf = (value, max = 160) => String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max)
export const stickerTags = value => (Array.isArray(value) ? value : String(value || '').split(/[,，、\s]+/))
  .map(tag => textOf(tag, 24)).filter(Boolean).slice(0, 8)
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const withinDir = (path, dir) => { const rel = relative(dir, path); return Boolean(rel) && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') }
const validFileName = name => typeof name === 'string' && name === basename(name) && !/[\\/\x00-\x1f:]/.test(name) && !/^\./.test(name)
const nameKey = name => process.platform === 'win32' ? name.toLowerCase() : name
const pathKey = file => nameKey(resolve(file))

function readState(stateDir) {
  let state
  try { state = readJsonFileSync(join(stateDir, 'state.json'), {}) } catch (error) {
    throw new Error(`state.json 读不出来（${error?.message ?? error}）——先修好它再收表情`)
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('state.json 内容不是对象——不能拿 {stickers} 把账本盖掉')
  return state
}
const failure = (code, error) => ({ ok: false, code, error })

/** Every new library entry must carry a positive visual-model decision and all three labels. */
async function reviewImage(options, bytes, fmt, candidate) {
  if (!STATIC_FORMATS.has(fmt)) return failure(fmt === 'gif' ? 'STICKER_GIF_UNSUPPORTED' : 'STICKER_IMAGE_INVALID',
    fmt === 'gif' ? '不收藏 GIF 动图；请使用静态 PNG、JPEG 或 WebP 图片' : '仅支持静态 PNG、JPEG、WebP 图片')
  if (typeof options.review !== 'function') return failure('STICKER_JUDGE_UNAVAILABLE', '没有可用的视觉模型审核服务，图片未保存')
  let verdict
  try { verdict = await options.review({ bytes, fmt, mime: STICKER_MIME[fmt], candidate, signal: options.signal }) }
  catch (error) { return failure('STICKER_JUDGE_FAILED', `视觉模型审核失败，图片未保存：${String(error?.message || error).slice(0, 100)}`) }
  if (!verdict || verdict.ok !== true || verdict.source !== 'model') {
    return failure('STICKER_JUDGE_FAILED', verdict?.reason || '视觉审核没有成功完成，图片未保存')
  }
  if (verdict.suitable !== true) return failure('STICKER_UNSUITABLE', verdict.reason || '视觉模型拒绝收录这张图片')
  const score = Number(verdict.score)
  const meaning = textOf(verdict.meaning, 100)
  const contexts = stickerTags(verdict.contexts).slice(0, 4)
  const emotions = stickerTags(verdict.emotions).slice(0, 4)
  const tags = stickerTags([...(verdict.tags || []), ...contexts, ...emotions, ...(candidate.tags || [])])
  if (!Number.isFinite(score) || score < STICKER_JUDGE_MIN_SCORE || score > 100 || !meaning || !contexts.length || !emotions.length || !tags.length) {
    return failure('STICKER_JUDGE_INVALID', '视觉审核没有返回完整的图意、适用情境、情绪和合格评分，图片未保存')
  }
  return { ok: true, suitable: true, source: 'model', score: Math.round(score), meaning, contexts, emotions, tags,
    reason: textOf(verdict.reason, 120) }
}
const bookOf = state => state.stickers && typeof state.stickers === 'object' && !Array.isArray(state.stickers) ? state.stickers : {}
export function readStickerBook(stateDir) { return bookOf(readState(stateDir)) }
export function writeStickerBook(stateDir, book) {
  const file = join(stateDir, 'state.json')
  withFileLockSync(file, () => {
    const state = readState(stateDir)
    state.stickers = book
    atomicWriteFileSync(file, JSON.stringify(state, null, 2))
  })
}

/** Reject links and ledger traversal. Only first-level, bounded, header-checked library files qualify. */
function safeLibraryFile(dir, fileName) {
  if (!validFileName(fileName)) return null
  try {
    if (lstatSync(dir).isSymbolicLink()) return null
    const file = resolve(dir, fileName), stat = lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 12 || stat.size > STICKER_BYTES_MAX) return null
    if (!withinDir(realpathSync(file), realpathSync(dir))) return null
    let fd
    const head = Buffer.alloc(30)
    let length = 0
    try { fd = openSync(file, 'r'); length = readSync(fd, head, 0, head.length, 0) } finally { if (fd !== undefined) closeSync(fd) }
    const fmt = sniffImageFormat(head.subarray(0, Math.min(12, length)))
    const animated = fmt === 'gif' || (fmt === 'webp' && length >= 21 && head.toString('ascii', 12, 16) === 'VP8X' && Boolean(head[20] & 0x02))
    return fmt ? { file, bytes: stat.size, fmt, mime: STICKER_MIME[fmt], animated } : null
  } catch { return null }
}

// Entries installed before review existed remain usable. Unknown explicit states fail closed.
const statusOf = meta => !Object.hasOwn(meta, 'status') || meta.status === 'approved' ? 'approved' : 'pending'
export const stickerStatusOf = statusOf

function listFromBook(stateDir, book, { source, shadow = true, status = 'approved' } = {}) {
  if (!['approved', 'pending', 'all'].includes(status)) return []
  const out = [], seen = new Set(), pendingNames = new Set(), pendingFiles = new Set()
  const entries = Object.entries(book)
  // A pending alias must never expose the same path through an approved alias or builtin fallback.
  for (const [name, meta] of entries) if (meta && typeof meta === 'object' && statusOf(meta) === 'pending') {
    pendingNames.add(nameKey(name))
    if (validFileName(meta.file)) pendingFiles.add(pathKey(resolve(collectedDirOf(stateDir), meta.file)))
  }
  if (source !== 'builtin') for (const [name, meta] of entries.slice(0, STICKER_MAX * 4)) {
    if (!meta || typeof meta !== 'object' || !safeName(name) || safeName(name) !== name) continue
    const info = safeLibraryFile(collectedDirOf(stateDir), meta.file)
    if (!info) continue
    seen.add(name)
    const itemStatus = statusOf(meta)
    if (status !== 'all' && status !== itemStatus) continue
    out.push({ name, source: 'collected', status: itemStatus, ...info, addedAt: textOf(meta.addedAt, 40), from: textOf(meta.from, 2048),
      sourceUrl: textOf(meta.sourceUrl || (/^https?:\/\//i.test(meta.from || '') ? meta.from : ''), 2048),
      bvid: textOf(meta.bvid, 32), rpid: textOf(meta.rpid, 32), description: textOf(meta.description),
      meaning: textOf(meta.meaning, 100), contexts: stickerTags(meta.contexts).slice(0, 4), emotions: stickerTags(meta.emotions).slice(0, 4),
      tags: stickerTags(meta.tags), hash: textOf(meta.hash, 64),
      reviewedAt: textOf(meta.reviewedAt, 40), reviewVersion: Number(meta.reviewVersion) || 0,
      needsVisualReview: Number(meta.reviewVersion) < STICKER_REVIEW_VERSION || !meta.meaning || !meta.contexts?.length,
      reviewReason: textOf(meta.reviewReason, 160),
      // 没判过分的（老图、手工上传）给 null —— 界面上不显示分数，淘汰时按"刚够格"算。
      score: scoreOf(meta.score), judged: textOf(meta.judged, 16) })
  }
  if (source !== 'collected' && status !== 'pending') {
    let builtins = []
    try { builtins = readdirSync(BUILTIN_DIR).slice(0, 500) } catch { /* no builtins */ }
    for (const entry of builtins) {
      const info = safeLibraryFile(BUILTIN_DIR, entry)
      const name = entry.replace(/\.[^.]+$/, '')
      if (!info || !safeName(name) || (shadow && seen.has(name))) continue
      out.push({ name, source: 'builtin', status: 'approved', ...info, addedAt: '', from: '使用者的表情文件夹', sourceUrl: '', bvid: '', rpid: '', description: '', meaning: '', contexts: [], emotions: [], tags: [], hash: '', reviewedAt: '' })
    }
  }
  return status === 'approved' ? out.filter(item => !pendingNames.has(nameKey(item.name)) && !pendingFiles.has(pathKey(item.file))) : out
}

/** Sendable by default. Management/preview callers must explicitly request status:'pending' or 'all'. */
export function listStickers(stateDir, options = {}) { return listFromBook(stateDir, readStickerBook(stateDir), options) }

/** Explicit paths qualify only if already approved and enumerated. Listing options cannot bypass review. */
export function resolveSticker(stateDir, input, options = {}) {
  const raw = String(input || '').trim()
  if (!raw) return ''
      const all = listStickers(stateDir, { ...options, status: 'approved' }).filter(item => STATIC_FORMATS.has(item.fmt) && !item.animated)
  const found = all.find(item => item.name === raw || item.file === raw)
    || (!/[\\/]/.test(raw) ? all.find(item => safeName(raw) === item.name) : null)
  return found?.file || ''
}

/** Manual gallery previews may opt into pending; sending must always use resolveSticker. */
export function readStickerImage(stateDir, name, source, options = {}) {
  if (source && !['builtin', 'collected'].includes(source)) return null
  const item = listStickers(stateDir, { ...options, source }).find(item => item.name === String(name || ''))
  if (!item) return null
  const bytes = readFileSync(item.file)
  if (bytes.length > STICKER_BYTES_MAX || !sniffImageFormat(bytes)) return null
  return { ...item, bytes, etag: '"' + sha256(bytes) + '"' }
}

/**
 * Bind a send to the exact approved bytes, not to a reusable library path.
 * The returned temp file is private and removed by cleanup(); a forget + same-name
 * pending upload during the send can no longer swap the image under the MCP call.
 */
export function snapshotStickerForSend(stateDir, input) {
  const raw = String(input || '').trim()
  if (!raw) return null
  try {
    return withFileLockSync(join(stateDir, 'state.json'), () => {
      const book = readStickerBook(stateDir)
      const entries = Object.entries(book)
      let found = entries.find(([name, meta]) => meta && typeof meta === 'object' && statusOf(meta) === 'approved'
        && (name === raw || (validFileName(meta.file) && resolve(collectedDirOf(stateDir), meta.file) === raw)))
      if (!found && !/[\\/]/.test(raw)) {
        const clean = safeName(raw)
        found = entries.find(([name, meta]) => name === clean && meta && typeof meta === 'object' && statusOf(meta) === 'approved')
      }
      if (found) {
        const [name, meta] = found
        const info = safeLibraryFile(collectedDirOf(stateDir), meta.file)
        if (!info || !STATIC_FORMATS.has(info.fmt) || info.animated) return null
        const bytes = readFileSync(info.file)
        const hash = sha256(bytes)
        // A stale ledger hash fails closed; never send bytes that changed after review.
        // 审计 P3-5（2026-11-12）：缺 hash 的历史条目以前 fail-open（同名换字节发现不了）——
        // 现在 fail-closed，与「发送绑定已批准字节快照」一致。恢复路径：重新 collect + 过审
        //（decideSticker 落库时必写 hash）。
        if (meta.hash !== hash) return null
        return { name, source: 'collected', bytes: bytes.length, hash, ...makeSendSnapshot(bytes, info.fmt) }
      }
      // Builtins are read-only and always approved.
      const clean = safeName(raw)
      if (!clean) return null
      let builtinName = ''
      try {
        builtinName = readdirSync(BUILTIN_DIR, { withFileTypes: true })
          .find(entry => entry.isFile() && entry.name.replace(/\.[^.]+$/, '') === clean)?.name || ''
      } catch { return null }
      const info = safeLibraryFile(BUILTIN_DIR, builtinName)
      if (!info || !STATIC_FORMATS.has(info.fmt) || info.animated) return null
      const bytes = readFileSync(info.file)
      return { name: clean, source: 'builtin', bytes: bytes.length, hash: '', ...makeSendSnapshot(bytes, info.fmt) }
    })
  } catch { return null }
}

function makeSendSnapshot(bytes, fmt) {
  const dir = mkdtempSync(join(tmpdir(), 'deepmoyu-sticker-'))
  const file = join(dir, 'image.' + (fmt || sniffImageFormat(bytes) || 'png'))
  writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
  return { file, cleanup() { try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } } }
}

/** 存进账本的趣味分：0–100 的整数；没有判定就是 null（老图与手工上传都属于这种）。
 *  ⚠️ 必须先挡掉 null/''/false —— `Number(null)` 是 0，会让"没判过分"的图看起来像 0 分，
 *     一上来就被当成库里的最差一张顶掉。 */
const scoreOf = value => {
  if (value === null || value === undefined || value === '' || value === false) return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.max(0, Math.min(100, Math.round(n))) : null
}
/** 没判过分的图按"刚够格"看待，新图必须明显更好才顶得掉它。 */
export const stickerScoreOf = meta => scoreOf(meta?.score) ?? STICKER_LEGACY_SCORE

/**
 * 淘汰谁：候选池里**分数最低**的那张，同分取最早收的。
 * 只有新图分数**严格更高**才有资格顶掉它 —— "一样好"不算更好，别来回换。
 * 待审核的图不参与淘汰（还没决定用不用，删了等于替人拒了）。
 */
export function evictionCandidate(all, book, score) {
  const incoming = scoreOf(score)
  if (incoming === null) return null
  const pool = (Array.isArray(all) ? all : [])
    .filter(item => item && item.source === 'collected' && statusOf(book?.[item.name] || {}) !== 'pending')
    .map(item => ({ item, score: stickerScoreOf(book?.[item.name]), addedAt: String(book?.[item.name]?.addedAt || '') }))
  if (!pool.length) return null
  pool.sort((left, right) => left.score - right.score || left.addedAt.localeCompare(right.addedAt))
  const worst = pool[0]
  return incoming > worst.score ? { name: worst.item.name, score: worst.score, file: worst.item.file } : null
}

/** Both remote collection and uploads commit under the same state transaction. */
function commitStickerBytes(stateDir, bytes, options, { clean, capacity, fmt, sourceUrl = '', from = '', allowCopy = false, autoName = false }) {
  if (!STATIC_FORMATS.has(fmt)) throw Object.assign(new Error('不收藏 GIF 动图；只收静态 PNG、JPEG、WebP 图片'), { code: fmt === 'gif' ? 'STICKER_GIF_UNSUPPORTED' : 'STICKER_IMAGE_INVALID' })
  const verdict = options.reviewVerdict
  if (!verdict || verdict.source !== 'model' || verdict.suitable !== true || !verdict.meaning || !verdict.contexts?.length || !verdict.emotions?.length) {
    throw Object.assign(new Error('图片没有通过视觉模型审核，不能写入图库'), { code: 'STICKER_JUDGE_REQUIRED' })
  }
  const hash = sha256(bytes), dir = collectedDirOf(stateDir), stateFile = join(stateDir, 'state.json')
  return withFileLockSync(stateFile, () => {
    options.signal?.throwIfAborted()
    if (options.shouldCommit && !options.shouldCommit()) return { ok: false, code: 'STICKER_CANCELED', error: '自动收集已关闭或停止' }
    const state = readState(stateDir)
    const book = { ...bookOf(state) }
    let all = listFromBook(stateDir, book, { shadow: false, status: 'all' })
    const prior = all.find(item => (item.hash || sha256(readFileSync(item.file))) === hash)
    if (prior && !allowCopy) return { ok: false, code: 'STICKER_DUPLICATE', duplicate: true, name: prior.name, error: `这张图已经在库里了（${prior.name}）` }
    const score = scoreOf(verdict.score)
    /* 🐟 2026-11-02（使用者 m00938 第 3 条）：**关掉人工审核的自动收集**才淘汰 ——
     *   满了不再直接放弃，而是"比一比"：新图分数严格高于库里最差的那张，就顶掉它。
     *   为什么只给自动收集开：手工上传是人自己挑的，机器不该替人删。
     *   为什么要求 stickerReview 关着：开着审核时新图先落 pending，把它顶掉的已审图删了
     *   等于替使用者做了决定，而且 pending 图本身还占容量，越换越乱。 */
    const mayEvict = options.automatic === true && options.stickerReview !== true
    let evicted = null
    if (all.filter(item => item.source === 'collected').length >= capacity || Object.keys(book).length >= STICKER_MAX) {
      const target = mayEvict ? evictionCandidate(all, book, score) : null
      if (!target) {
        return { ok: false, code: 'STICKER_CAPACITY', error: `收集区满了（上限 ${capacity} 张）——先 forget 一张再收`,
          ...(mayEvict && score !== null ? { score } : {}) }
      }
      // 只在没有别的账本条目还指着同一个文件时才真删（畸形账本可能有别名）。
      const doomed = book[target.name]
      const stillUsed = Object.entries(book).some(([key, value]) => key !== target.name && validFileName(value?.file)
        && pathKey(resolve(dir, value.file)) === pathKey(resolve(dir, doomed.file)))
      if (validFileName(doomed.file) && withinDir(resolve(dir, doomed.file), resolve(dir)) && !stillUsed) {
        const doomedFile = resolve(dir, doomed.file)
        if (existsSync(doomedFile) && safeLibraryFile(dir, doomed.file)) unlinkSync(doomedFile)
      }
      delete book[target.name]
      all = all.filter(item => item.name !== target.name)
      evicted = { name: target.name, score: target.score }
    }
    if (autoName) {
      const base = clean
      for (let n = 2; all.some(item => item.name === clean) || Object.hasOwn(book, clean); n++) clean = base.slice(0, NAME_MAX - String(n).length - 1) + '-' + n
    } else if (all.some(item => item.name === clean) || Object.hasOwn(book, clean)) return { ok: false, code: 'STICKER_NAME_EXISTS', error: `「${clean}」已经在库里了，想换图先 forget（内置区只读）` }
    // Read the gate inside the transaction; automation may expose a getter for live config.
    const status = options.stickerReview === true ? 'pending' : 'approved'
    mkdirSync(dir, { recursive: true })
    if (lstatSync(dir).isSymbolicLink()) throw new Error('收集目录不能是符号链接')
    const fileName = `${clean}.${fmt}`, file = join(dir, fileName)
    if (existsSync(file)) return { ok: false, code: 'STICKER_NAME_EXISTS', error: `「${clean}」的文件已经存在，拒绝覆盖` }
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
    const meta = { file: fileName, from: textOf(options.from || from, 2048), sourceUrl: textOf(sourceUrl, 2048),
      addedAt: new Date().toISOString(), bytes: bytes.length, mime: STICKER_MIME[fmt], hash,
      status,
      bvid: textOf(options.bvid, 32), rpid: textOf(options.rpid, 32), description: textOf(options.description),
      meaning: verdict.meaning, contexts: stickerTags(verdict.contexts).slice(0, 4), emotions: stickerTags(verdict.emotions).slice(0, 4),
      tags: stickerTags(verdict.tags), automatic: Boolean(options.automatic), score, judged: 'model',
      reviewedAt: new Date().toISOString(), reviewVersion: STICKER_REVIEW_VERSION }
    book[clean] = meta; state.stickers = book
    try { atomicWriteFileSync(stateFile, JSON.stringify(state, null, 2)) } catch (error) { try { unlinkSync(file) } catch { /* original error */ }; throw error }
    return { ok: true, name: clean, ...meta, file, bytes: bytes.length, fmt, ...(evicted ? { evicted } : {}) }
  })
}

/** Download outside the state lock; recheck names, capacity and content under the shared atomic transaction. */
export async function collectSticker(stateDir, options = {}) {
  const { name, url, path, fetchImpl, lookupImpl, signal, autoName = false } = options
  let clean = safeName(name)
  if (!clean || /[\\/]/.test(String(name || ''))) return { ok: false, error: 'name 必须是普通文件名字符（别带路径、扩展名或怪符号）' }
  const capacity = Math.max(1, Math.min(STICKER_MAX, Math.trunc(Number(options.capacity) || STICKER_MAX)))
  /* 关掉审核的自动收集走淘汰：满了也要先把图下下来，比过分数才知道该顶掉谁。
   * 手工收集、开着审核的自动收集仍然在下载前就早退 —— 省一次下载也省得白判一次。
   * （真正的"顶不顶得掉"在同一把锁里由 commitStickerBytes 再判一次，这里只是不早退。） */
  const mayEvict = options.automatic === true && options.stickerReview !== true
  try {
    const initial = listStickers(stateDir, { shadow: false, status: 'all' })
    if (!autoName && initial.some(item => item.name === clean)) return { ok: false, error: `「${clean}」已经在库里了，想换图先 forget（内置区只读）` }
    if (!mayEvict && initial.filter(item => item.source === 'collected').length >= capacity) return { ok: false, code: 'STICKER_CAPACITY', error: `收集区满了（上限 ${capacity} 张）——先 forget 一张再收` }
    let bytes, sourceUrl = '', from = '', allowCopy = false
    if (url) {
      // URL equality avoids a repeat download; content equality below covers changed URLs.
      const prior = initial.find(item => item.sourceUrl === String(url))
      if (prior) return { ok: false, duplicate: true, name: prior.name, error: `这张来源图已经收过了（${prior.name}）` }
      const downloaded = await downloadStickerImage(url, { fetchImpl, lookupImpl, signal })
      bytes = downloaded.bytes; sourceUrl = String(url); from = sourceUrl
    } else if (path) {
      const file = resolveSticker(stateDir, path)
      if (!file) return { ok: false, error: 'path 必须是库内已有的图（内置区或收集区），不接受任意路径' }
      bytes = readFileSync(file); from = 'library copy'; allowCopy = true
    } else return { ok: false, error: 'collect 要给 url 或 path 之一' }
    signal?.throwIfAborted()
    if (bytes.length > STICKER_BYTES_MAX) return { ok: false, error: '图片超过 5MB，太大了' }
    const fmt = sniffImageFormat(bytes)
    if (!fmt) return failure('STICKER_IMAGE_INVALID', '内容不是认识的图片格式（PNG、JPEG、WebP）')
    if (!STATIC_FORMATS.has(fmt)) return failure('STICKER_GIF_UNSUPPORTED', '不收藏 GIF 动图；请使用静态 PNG、JPEG 或 WebP 图片')
    try { validateStickerImage(bytes, fmt) } catch (error) { return failure('STICKER_IMAGE_INVALID', `图片结构无效：${error.message}`) }
    if (fmt === 'webp' && animatedWebp(bytes)) return failure('STICKER_GIF_UNSUPPORTED', '不收藏动画 WebP；请使用静态 PNG、JPEG 或 WebP 图片')
    const reviewed = await reviewImage(options, bytes, fmt, {
      name: clean, description: options.description, tags: options.tags, from, bvid: options.bvid, rpid: options.rpid,
      comment: options.comment, user: options.user, like: options.like,
    })
    if (!reviewed.ok) return reviewed
    // Preserve a live setting getter until commitStickerBytes reads it inside
    // the state lock; spreading it here would snapshot the pre-download value.
    const commitOptions = { ...options, reviewVerdict: reviewed }
    Object.defineProperty(commitOptions, 'stickerReview', { configurable: true, enumerable: true,
      get: () => options.stickerReview === true })
    return commitStickerBytes(stateDir, bytes, commitOptions, { clean, capacity, fmt, sourceUrl, from, allowCopy, autoName })
  } catch (error) { return failure(error?.code || 'STICKER_STORAGE', String(error?.message || error)) }
}

/** Accept only uploaded bytes encoded as canonical base64; never interpret filename/path as a file to read. */
export async function uploadSticker(stateDir, options = {}) {
  const failure = (code, error) => ({ ok: false, code, error })
  if (!options || typeof options !== 'object' || Array.isArray(options)) return failure('STICKER_INPUT', '上传请求必须是 JSON 对象')
  const { name, filename, dataBase64, description, tags } = options
  if (typeof name !== 'string' || !safeName(name) || /[\\/]/.test(name)) return failure('STICKER_INPUT', 'name 必须是普通文件名字符（别带路径、扩展名或怪符号）')
  if (filename !== undefined && (typeof filename !== 'string' || filename.length > 255 || /[\\/\x00-\x1f\x7f]/.test(filename))) return failure('STICKER_INPUT', 'filename 只能是原文件名，不能带路径')
  if ((description !== undefined && typeof description !== 'string') || (tags !== undefined && typeof tags !== 'string' && (!Array.isArray(tags) || tags.some(tag => typeof tag !== 'string')))) return failure('STICKER_INPUT', 'description 必须是文字，tags 必须是文字或文字数组')
  if (typeof dataBase64 !== 'string' || !dataBase64) return failure('STICKER_INPUT', 'dataBase64 必须是图片字节的标准 base64（不带 data: 前缀）')
  if (dataBase64.length > Math.ceil(STICKER_BYTES_MAX / 3) * 4) return failure('STICKER_TOO_LARGE', '图片超过 5MB，太大了')
  if (dataBase64.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64)) return failure('STICKER_INPUT', 'dataBase64 不是合法的标准 base64')
  const bytes = Buffer.from(dataBase64, 'base64')
  if (bytes.length > STICKER_BYTES_MAX) return failure('STICKER_TOO_LARGE', '图片超过 5MB，太大了')
  if (!bytes.length || bytes.toString('base64') !== dataBase64) return failure('STICKER_INPUT', 'dataBase64 不是合法的标准 base64')
  const fmt = sniffImageFormat(bytes)
  if (!fmt) return failure('STICKER_IMAGE_INVALID', '无法识别或图片结构损坏，仅支持 PNG / JPEG / WebP')
  if (!STATIC_FORMATS.has(fmt)) return failure('STICKER_GIF_UNSUPPORTED', '不收藏 GIF 动图；请使用静态 PNG、JPEG 或 WebP 图片')
  try { validateStickerImage(bytes, fmt) } catch (error) { return failure('STICKER_IMAGE_INVALID', `无法识别或图片结构损坏：${error.message}`) }
  if (fmt === 'webp' && animatedWebp(bytes)) return failure('STICKER_GIF_UNSUPPORTED', '不收藏动画 WebP；请使用静态 PNG、JPEG 或 WebP 图片')
  const capacity = Math.max(1, Math.min(STICKER_MAX, Math.trunc(Number(options.capacity) || STICKER_MAX)))
  try {
    const reviewed = await reviewImage(options, bytes, fmt, { name, filename, description, tags, from: filename ? `local upload: ${textOf(filename, 255)}` : 'local upload' })
    if (!reviewed.ok) return reviewed
    // Trusted callers supply stickerReview from config, never from an unfiltered upload body.
    // Client-supplied path/url/from/automatic cannot affect storage.
    return commitStickerBytes(stateDir, bytes, { ...options, reviewVerdict: reviewed, description, tags, get stickerReview() { return options.stickerReview === true } }, { clean: safeName(name), capacity, fmt,
      from: filename ? `local upload: ${textOf(filename, 255)}` : 'local upload' })
  } catch (error) { return failure(error?.code || 'STICKER_STORAGE', String(error?.message || error)) }
}

/** Manual-only review. Re-read the entry under the shared state lock; optional hash binds the UI decision. */
function decideSticker(stateDir, name, approved, options = {}) {
  const failure = (code, error) => ({ ok: false, code, error })
  const clean = safeName(name)
  if (typeof name !== 'string' || !clean || /[\\/]/.test(name)) return failure('STICKER_INPUT', 'name 必须是普通文件名字符')
  if (!options || typeof options !== 'object' || Array.isArray(options)) return failure('STICKER_INPUT', '审核选项必须是对象')
  const { expectedHash } = options
  if (expectedHash !== undefined && (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash))) return failure('STICKER_INPUT', 'expectedHash 必须是图片的 SHA-256')
  try {
    return withFileLockSync(join(stateDir, 'state.json'), () => {
      const state = readState(stateDir), book = { ...bookOf(state) }, meta = Object.hasOwn(book, clean) ? book[clean] : null
      if (!meta || typeof meta !== 'object') return failure('STICKER_NOT_FOUND', `「${clean}」不在收集区（内置区只读）`)
      if (statusOf(meta) !== 'pending') return failure('STICKER_NOT_PENDING', `「${clean}」不在待审核队列`)
      if (approved && meta.visualRejected) return failure('STICKER_VISUAL_REJECTED', '这张图未通过视觉质量审核，请重新审核或移除')
      const info = safeLibraryFile(collectedDirOf(stateDir), meta.file)
      if (!info) return failure('STICKER_IMAGE_INVALID', '待审核图片不存在或不是收集区的有效图片')
      const hash = sha256(readFileSync(info.file))
      if ((meta.hash && meta.hash !== hash) || (expectedHash !== undefined && expectedHash !== hash)) return failure('STICKER_REVIEW_CHANGED', '待审核图片已变化，请重新查看后再决定')
      if (approved) {
        book[clean] = { ...meta, hash, status: 'approved', reviewedAt: new Date().toISOString() }
      } else {
        // A malformed alias must not delete a file still referenced by another entry.
        if (!Object.entries(book).some(([key, value]) => key !== clean && validFileName(value?.file)
          && pathKey(resolve(collectedDirOf(stateDir), value.file)) === pathKey(info.file))) unlinkSync(info.file)
        delete book[clean]
      }
      state.stickers = book
      atomicWriteFileSync(join(stateDir, 'state.json'), JSON.stringify(state, null, 2))
      return approved ? { ok: true, approved: clean, status: 'approved', hash, reviewedAt: book[clean].reviewedAt }
        : { ok: true, rejected: clean, hash }
    })
  } catch (error) { return failure('STICKER_STORAGE', String(error?.message || error)) }
}

/** Call from manual settings/API actions, never expose approval to automatic browsing tools. */
export function approveSticker(stateDir, name, options = {}) { return decideSticker(stateDir, name, true, options) }
export function rejectSticker(stateDir, name, options = {}) { return decideSticker(stateDir, name, false, options) }

/** Re-review legacy bytes without deleting files or silently approving human-pending images. */
export async function reviewStoredSticker(stateDir, { name, review, signal, shouldCommit } = {}) {
  const item = listStickers(stateDir, { source: 'collected', status: 'all' }).find(row => row.name === name)
  if (!item) return failure('STICKER_NOT_FOUND', '表情不在收集区')
  const bytes = readFileSync(item.file), hash = sha256(bytes)
  signal?.throwIfAborted()
  const verdict = await reviewImage({ review, signal }, bytes, item.fmt, item)
  if (!verdict.ok && verdict.code !== 'STICKER_UNSUITABLE' && verdict.code !== 'STICKER_JUDGE_INVALID') return verdict
  signal?.throwIfAborted()
  return withFileLockSync(join(stateDir, 'state.json'), () => {
    if (shouldCommit && !shouldCommit()) return failure('STICKER_CANCELED', '审核已停止')
    const state = readState(stateDir), book = bookOf(state), current = book[name]
    const info = current && safeLibraryFile(collectedDirOf(stateDir), current.file)
    if (!info || current.file !== basename(item.file) || sha256(readFileSync(info.file)) !== hash) return failure('STICKER_REVIEW_CHANGED', '图片在审核期间已变化')
    book[name] = { ...current, hash, reviewedAt: new Date().toISOString(), reviewVersion: STICKER_REVIEW_VERSION,
      reviewReason: verdict.reason || verdict.error || '', visualRejected: !verdict.ok,
      ...(verdict.ok ? { meaning: verdict.meaning, contexts: verdict.contexts, emotions: verdict.emotions, tags: verdict.tags,
        score: verdict.score, judged: 'model' } : { status: 'pending' }) }
    state.stickers = book
    atomicWriteFileSync(join(stateDir, 'state.json'), JSON.stringify(state, null, 2))
    return { ok: true, name, accepted: verdict.ok, status: book[name].status || 'approved', reason: book[name].reviewReason }
  })
}

/** Only the collected area's validated regular file may be removed; malformed ledgers fail closed. */
export function forgetSticker(stateDir, name) {
  const clean = safeName(name)
  if (!clean) return { ok: false, error: 'name 必须是普通文件名字符' }
  try {
    return withFileLockSync(join(stateDir, 'state.json'), () => {
      const state = readState(stateDir), book = { ...bookOf(state) }, meta = book[clean]
      if (!meta) return { ok: false, error: `「${clean}」不在收集区（内置区的图归使用者管）` }
      if (!validFileName(meta.file)) return { ok: false, error: '账本里这张图的文件名不正常（指向收集区外），拒绝删除' }
      const dir = collectedDirOf(stateDir), target = resolve(dir, meta.file)
      if (!withinDir(target, resolve(dir)) || (existsSync(dir) && lstatSync(dir).isSymbolicLink())) return { ok: false, error: '收集目录不正常，拒绝删除' }
      if (existsSync(target)) {
        if (!safeLibraryFile(dir, meta.file)) return { ok: false, error: '这不是收集区的有效图片，拒绝删除' }
        unlinkSync(target)
      }
      delete book[clean]; state.stickers = book
      atomicWriteFileSync(join(stateDir, 'state.json'), JSON.stringify(state, null, 2))
      return { ok: true, forgot: clean }
    })
  } catch (error) { return { ok: false, error: String(error?.message || error) } }
}
