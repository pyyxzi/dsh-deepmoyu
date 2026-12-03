/** Privacy-bounded per-video history and a deterministic daily journal from durable activity events. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync, withFileLockSync } from './record-storage.mjs'
import { redactRecordText } from './record-privacy.mjs'
import { bvidOf } from './ledger.mjs'

const clean = (value, limit = 180) => redactRecordText(String(value ?? '').replace(/\s+/g, ' ').trim(), { maxLength: limit })
const iso = value => { const date = new Date(value); return value && Number.isFinite(date.getTime()) ? date.toISOString() : '' }
const localDay = value => {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}` : ''
}
const rowsOf = result => Array.isArray(result?.fresh) ? result.fresh
  : Array.isArray(result?.videos) ? result.videos : Array.isArray(result?.items) ? result.items
    : Array.isArray(result?.list) ? result.list : []
const sourceLabel = (tool, args = {}) => {
  if (tool === 'bili_search') return `搜索：${clean(args.keyword || '关键词未记录', 100)}${Number(args.page) > 1 ? `（第${Math.floor(Number(args.page))}页）` : ''}`
  if (tool === 'bili_hot_videos') return '全站热门'
  if (tool === 'bili_rank') return `分区榜：${clean(args.category || '全站', 60)}`
  if (tool === 'bili_user_videos') return 'UP 主投稿'
  return clean(tool, 60) || '来源未记录'
}

/** Build one persisted fact from a completed host tool call. Never retain raw subtitle text or private messages. */
export function videoHistoryEventForTool({ tool, args = {}, result = {}, at = Date.now(), progress } = {}) {
  const when = iso(at) || new Date().toISOString()
  const out = result && typeof result === 'object' && !Array.isArray(result) ? result : {}
  if (['bili_search', 'bili_rank', 'bili_hot_videos', 'bili_user_videos'].includes(tool)) {
    const source = sourceLabel(tool, args)
    const videos = rowsOf(out).map(row => {
      const bvid = bvidOf(row)
      if (!bvid) return null
      const author = row?.owner?.name || row?.author?.name || row?.author || row?.up_name || ''
      return { bvid, title: clean(row?.title || row?.name, 160), author: clean(author, 100) }
    }).filter(Boolean).slice(0, 50)
    return videos.length ? { kind: 'discover', source, videos } : null
  }
  if (tool === 'bili_subtitle') {
    const bvid = bvidOf(args.bvid || out.bvid)
    if (!bvid) return null
    const title = clean(out.title, 160)
    const text = String(out.text || out.full_text || out.content || '').trim()
    const hasText = !out.error && out.ok !== false && out.success !== false && Boolean(text)
    const noSubtitle = !hasText && !out.error && out.ok !== false && out.success !== false
      && (out.preference_skipped === true || /没有字幕|无字幕|no (?:available )?subtitles?/i.test(String(out.message || ''))
        || (Number(out.segments) === 0 && typeof out.text === 'string' && !out.text.trim()))
    const source = progress?.lastDiscovery ? sourceLabel(progress.lastDiscovery.tool, { keyword: progress.topic, page: progress.lastDiscovery.page }) : '来源未记录'
    const segments = Number.isSafeInteger(Number(out.segments)) ? Math.max(0, Math.min(100_000, Number(out.segments))) : null
    const duration = Number.isFinite(Number(out.duration)) && Number(out.duration) >= 0 ? Math.min(86400, Number(out.duration)) : null
    return { kind: 'subtitle', bvid, ...(title ? { title } : {}), source,
      status: hasText ? 'read' : noSubtitle ? 'skipped' : 'deferred',
      ...(!hasText ? { reason: clean(out.message || out.error || (out.guard_status === 'pending' ? '其他读取任务占用中' : '字幕暂时未能读取'), 180) } : {}),
      ...(segments !== null ? { segments } : {}), ...(duration !== null ? { duration } : {}),
      ...(out.retryAt || out.retry_at ? { retryAt: iso(out.retryAt || out.retry_at) } : {}) }
  }
  if (tool === 'bili_seen' && args.action === 'mark' && out.ok === true) {
    const bvids = String(args.bvid || '').split(/[,，\s]+/).map(bvidOf).filter(Boolean)
    return bvids.length ? { kind: 'skip', bvids, reason: clean(args.note || '手动标记为跳过', 140) } : null
  }
  if (tool === 'bili_say' && out.ok === true) {
    const bvid = bvidOf(args.bvid || out.bvid)
    return bvid ? { kind: 'observation', bvid, source: 'say', text: clean(out.said || args.text, 240) } : null
  }
  if (tool === 'bili_curiosity' && args.action === 'note' && out.ok === true) {
    const bvid = bvidOf(args.bvid)
    return bvid ? { kind: 'observation', bvid, source: 'curiosity', text: clean(args.text, 240) } : null
  }
  const bvid = bvidOf(args.bvid)
  const actions = {
    bili_comment: '视频评论', bili_reply: '视频回复', bili_reply_opus: '动态评论', bili_moment: '发布动态',
  }
  if (!actions[tool] || !(out.ok === true || out.success === true || out.guard_status === 'sent') || !bvid) return null
  return { kind: 'action', bvid, action: actions[tool] }
}

/** Fold newest-first or chronological event rows into stable per-video cards. */
export function projectVideoHistory(events = [], { date = '' } = {}) {
  const cards = new Map()
  const ordered = [...events].filter(event => event && (!date || localDay(event.at || event.recordedAt) === date))
    .sort((a, b) => String(a.at || a.recordedAt || '').localeCompare(String(b.at || b.recordedAt || '')))
  const cardFor = bvid => {
    if (!cards.has(bvid)) cards.set(bvid, { bvid, title: '', author: '', source: '来源未记录', subtitleStatus: 'unread',
      subtitleReason: '', subtitleAt: '', segments: null, lastAction: '', lastActionAt: '', observations: [],
      url: `https://www.bilibili.com/video/${bvid}` })
    return cards.get(bvid)
  }
  for (const event of ordered) {
    const at = iso(event.at || event.recordedAt)
    const data = event.data && typeof event.data === 'object' ? event.data : event
    const video = data.videoHistory
    if (!video || typeof video !== 'object') continue
    if (video.kind === 'discover' && Array.isArray(video.videos)) for (const row of video.videos) {
      const bvid = bvidOf(row?.bvid)
      if (!bvid) continue
      const card = cardFor(bvid)
      card.title ||= clean(row.title, 160); card.author ||= clean(row.author, 100)
      card.source = clean(video.source || card.source, 120)
      card.lastAction = '发现视频'; card.lastActionAt = at
    }
    if (video.kind === 'skip' && Array.isArray(video.bvids)) for (const candidate of video.bvids) {
      const bvid = bvidOf(candidate); if (!bvid) continue
      const card = cardFor(bvid); card.subtitleStatus = 'skipped'; card.subtitleReason = clean(video.reason, 180); card.subtitleAt = at
      card.lastAction = '标记跳过'; card.lastActionAt = at
    }
    const bvid = bvidOf(video.bvid)
    if (!bvid) continue
    const card = cardFor(bvid)
    if (video.title) card.title = clean(video.title, 160)
    if (video.source && video.kind !== 'observation') card.source = clean(video.source, 120)
    if (video.kind === 'subtitle') {
      card.subtitleStatus = ['read', 'skipped', 'deferred'].includes(video.status) ? video.status : 'deferred'
      card.subtitleReason = clean(video.reason, 180)
      card.subtitleAt = at
      card.segments = Number.isSafeInteger(Number(video.segments)) ? Number(video.segments) : null
      if (card.subtitleStatus === 'deferred' && video.retryAt) card.subtitleReason += `；建议重试 ${iso(video.retryAt) || clean(video.retryAt, 40)}`
      card.lastAction = ({ read: '读取字幕', skipped: '跳过无字幕视频', deferred: '延后读取字幕' })[card.subtitleStatus]
      card.lastActionAt = at
    } else if (video.kind === 'action') {
      card.lastAction = clean(video.action, 80); card.lastActionAt = at
    } else if (video.kind === 'observation' && video.text) {
      card.observations.push({ source: clean(video.source, 40), text: clean(video.text, 240), at })
      card.lastAction = '记录观察'; card.lastActionAt = at
    }
  }
  return { date, items: [...cards.values()].filter(card => card.title || card.subtitleStatus !== 'unread' || card.lastAction || card.observations.length)
    .map(card => ({ ...card, observations: card.observations.slice(-5) })).sort((a, b) => (b.lastActionAt || b.subtitleAt).localeCompare(a.lastActionAt || a.subtitleAt) || a.bvid.localeCompare(b.bvid)) }
}

const statusLabel = status => ({ read: '读过字幕', skipped: '跳过', deferred: '稍后再试', unread: '尚未读字幕' })[status] || '状态未知'
export function renderDailyJournal(date, projection) {
  const items = Array.isArray(projection?.items) ? projection.items : []
  const lines = [`# 今日冲浪简记 · ${date}`, '', '> 根据本地已记录的工具结果生成；只列事实和已保存的观察，不补写未记录的感想。', '']
  if (!items.length) return lines.concat(['今天还没有可回看的视频记录。', '']).join('\n')
  lines.push(`今天记录了 ${items.length} 个视频。`, '')
  for (const item of items) {
    lines.push(`## ${item.title || item.bvid}`, '', `- 视频：${item.url}`, `- UP：${item.author || '未记录'}`,
      `- 来源：${item.source}`, `- 字幕：${statusLabel(item.subtitleStatus)}${item.subtitleReason ? `；${item.subtitleReason}` : ''}${item.subtitleAt ? `（${item.subtitleAt.slice(11, 16)}）` : ''}`)
    if (item.lastAction) lines.push(`- 最后动作：${item.lastAction}（${item.lastActionAt.slice(11, 16)}）`)
    for (const note of item.observations || []) lines.push(`- 已保存观察：${note.text}（${note.at.slice(11, 16)}）`)
    lines.push('')
  }
  return lines.join('\n')
}

/** Keep a bounded, replaceable generated section; user-authored text outside it is preserved. */
export function writeDailyJournal(stateDir, date, events = []) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new TypeError('VIDEO_HISTORY_DATE_INVALID')
  const projection = projectVideoHistory(events, { date })
  const file = join(stateDir, 'journal', `${date}.md`)
  if (!projection.items.length) return { ok: true, written: false, path: file, projection, text: '' }
  const start = '<!-- DeepMoYu generated journal:start -->'
  const end = '<!-- DeepMoYu generated journal:end -->'
  const generated = `${start}\n${renderDailyJournal(date, projection)}${end}`
  return withFileLockSync(file, () => {
    let previous = ''
    try { previous = readFileSync(file, 'utf8') } catch (error) { if (error?.code !== 'ENOENT') throw error }
    let next
    const left = previous.indexOf(start), right = previous.indexOf(end, left + start.length)
    if (left >= 0 && right >= left) next = previous.slice(0, left) + generated + previous.slice(right + end.length)
    else next = previous ? `${previous.trimEnd()}\n\n${generated}\n` : `${generated}\n`
    if (next === previous) return { ok: true, written: false, path: file, projection, text: renderDailyJournal(date, projection) }
    atomicWriteFileSync(file, next)
    return { ok: true, written: true, path: file, projection, text: renderDailyJournal(date, projection) }
  })
}
