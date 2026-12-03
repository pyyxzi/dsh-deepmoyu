/** Bounded, public evidence captured after successful scoped tools. Never accepts inbox bodies. */
import { createHash } from 'node:crypto'
import { bvidOf } from './ledger.mjs'
import { redactRecordText } from './record-privacy.mjs'

export const evidenceHash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
export const evidenceText = (value, limit = 1000) => redactRecordText(String(value ?? ''), { maxLength: limit }).replace(/\s+/g, ' ').trim()
export function shanghaiDay(value = Date.now()) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) throw new TypeError('EVIDENCE_DATE_INVALID')
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}
export function validJournalDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return false
  const date = new Date(`${value}T00:00:00+08:00`)
  return Number.isFinite(date.getTime()) && shanghaiDay(date) === value
}
export const publicVideoUrl = (bvid, seconds) => `https://www.bilibili.com/video/${bvid}`
  + (Number.isFinite(seconds) && seconds >= 0 ? `?t=${Math.floor(seconds)}` : '')

export function normalizeContentEvidence(input = {}, now = Date.now()) {
  const bvid = bvidOf(input.bvid)
  if (!bvid || !['subtitle', 'public-comment', 'observation'].includes(input.kind)) return null
  const date = new Date(input.at ?? now)
  if (!Number.isFinite(date.getTime())) return null
  const excerpts = (Array.isArray(input.excerpts) ? input.excerpts : [{ text: input.text, seconds: input.seconds }])
    .slice(0, 12).map(row => ({ text: evidenceText(row?.text, 700),
      seconds: Number.isFinite(row?.seconds) && row.seconds >= 0 && row.seconds <= 86400 ? Math.floor(row.seconds) : null }))
    .filter(row => row.text)
  if (!excerpts.length) return null
  const at = date.toISOString(), kind = input.kind
  return { id: evidenceHash([kind, bvid, excerpts]), kind, bvid, at, day: shanghaiDay(at),
    title: evidenceText(input.title, 160), url: publicVideoUrl(bvid), excerpts,
    source: evidenceText(input.source || (kind === 'subtitle' ? '实际读取的字幕片段' : '公开互动'), 100) }
}

function subtitleExcerpts(result) {
  const parts = result.segments_detail || result.body || result.subtitles || result.lines
  if (Array.isArray(parts)) {
    const rows = parts.filter(row => typeof row?.s === 'string' || typeof row?.content === 'string' || typeof row?.text === 'string')
    const selected = rows.length <= 12 ? rows : Array.from({ length: 12 }, (_, index) => rows[Math.floor(index * (rows.length - 1) / 11)])
    if (selected.length) return selected.map(row => ({ text: row.s || row.content || row.text,
      seconds: typeof row.t === 'number' ? row.t : typeof row.from === 'number' ? row.from : row.start }))
  }
  const raw = String(result.text || result.full_text || result.content || '').trim()
  if (!raw) return []
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const selected = lines.length <= 12 ? lines : Array.from({ length: 12 }, (_, index) => lines[Math.floor(index * (lines.length - 1) / 11)])
  return selected.map(line => {
    const match = line.match(/^\[?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.\d+)?\]?\s*[:：-]?\s*(.*)$/)
    return match ? { text: match[4], seconds: Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) }
      : { text: line, seconds: null }
  })
}

export function contentEvidenceForTool({ tool, args = {}, result = {}, at = Date.now() } = {}) {
  if (!result || typeof result !== 'object' || result.error || result.blocked || result.queued || result.ok === false || result.success === false) return []
  const bvid = bvidOf(args.bvid || result.bvid)
  if (!bvid) return []
  if (tool === 'bili_subtitle') {
    if (result.preference_skipped || result.guard_status === 'pending') return []
    const evidence = normalizeContentEvidence({ kind: 'subtitle', bvid, title: result.title, at,
      excerpts: subtitleExcerpts(result), source: '实际读取的字幕片段' })
    return evidence ? [evidence] : []
  }
  if (tool === 'bili_comments' && Array.isArray(result.comments)) {
    return result.comments.slice(0, 4).map(row => normalizeContentEvidence({ kind: 'public-comment', bvid, at,
      text: row.content, source: '公开评论样本（不代表已核实事实）' })).filter(Boolean)
  }
  if (['bili_comment', 'bili_reply', 'bili_moment'].includes(tool)
    && (result.ok === true || result.success === true || result.guard_status === 'sent')
    && !result.review_required && !result.queued) {
    const evidence = normalizeContentEvidence({ kind: 'observation', bvid, at, text: args.text,
      source: '自己已发布的公开感想' })
    return evidence ? [evidence] : []
  }
  if (((tool === 'bili_curiosity' && args.action === 'note') || tool === 'bili_say') && result.ok === true) {
    const evidence = normalizeContentEvidence({ kind: 'observation', bvid, at, text: args.text,
      source: '实际阅读后保存的收获' })
    return evidence ? [evidence] : []
  }
  return []
}

/** The caller supplies its normal model route. No tools, files, credentials or hidden fallback. */
export async function completeEvidenceTask(complete, request, { timeoutMs = 30000, signal } = {}) {
  if (typeof complete !== 'function') throw new Error('CONTENT_MODEL_UNAVAILABLE')
  const controller = new AbortController()
  const abort = () => controller.abort(signal?.reason || new Error('CONTENT_TASK_CANCELLED'))
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  let timer
  let abortListener
  const aborted = new Promise((_, reject) => {
    abortListener = () => reject(controller.signal.reason || new Error('CONTENT_TASK_CANCELLED'))
    controller.signal.addEventListener('abort', abortListener, { once: true })
  })
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(new Error('CONTENT_TASK_TIMEOUT')); reject(new Error('CONTENT_TASK_TIMEOUT')) }, timeoutMs)
    timer.unref?.()
  })
  try {
    controller.signal.throwIfAborted()
    const result = await Promise.race([Promise.resolve(complete({ ...request, signal: controller.signal })), timeout, aborted])
    controller.signal.throwIfAborted()
    const text = typeof result === 'string' ? result : result?.text
    if (typeof text !== 'string' || text.length > 32000) throw new Error('CONTENT_MODEL_OUTPUT_INVALID')
    const stripped = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    let data
    try { data = JSON.parse(stripped) } catch { throw new Error('CONTENT_MODEL_JSON_INVALID') }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('CONTENT_MODEL_JSON_INVALID')
    return { data, usage: typeof result === 'object' ? result?.usage : undefined }
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); controller.signal.removeEventListener('abort', abortListener) }
}
