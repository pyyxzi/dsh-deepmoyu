/** Small local-only sticker automation. One download at a time; the model judges before anything is kept. */
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { listStickers, collectSticker, safeName, STICKER_MAX } from './sticker.mjs'
import { publicImageUrl } from './sticker-download.mjs'
import { judgeStickerCandidate, lexiconVeto } from './sticker-judge.mjs'
import { withFileLockSync, readJsonFileSync, atomicWriteFileSync } from './record-storage.mjs'

export const STICKER_DEFAULTS = Object.freeze({
  stickerAutoCollect: false, stickerCollectProbability: 35, stickerCollectCooldown: 60,
  stickerAutoSend: false, stickerSendProbability: 30, stickerSendCooldown: 180, stickerCapacity: STICKER_MAX, stickerReview: false,
  stickerJudge: true, stickerAutoReview: true, stickerVisionModelId: '',
})
export const STICKER_LIMITS = Object.freeze({
  stickerCollectProbability: [0, 100], stickerCollectCooldown: [0, 86400],
  stickerSendProbability: [0, 100], stickerSendCooldown: [0, 86400], stickerCapacity: [1, STICKER_MAX],
})
export function clampStickerSettings(patch = {}) {
  const out = { ...patch }
  for (const key of ['stickerAutoCollect', 'stickerAutoSend', 'stickerReview', 'stickerAutoReview']) if (key in out) out[key] = out[key] === true
  if ('stickerVisionModelId' in out) out.stickerVisionModelId = String(out.stickerVisionModelId || '').trim().slice(0, 200)
  // Preserve the old field when reading saved settings, but image review is mandatory.
  out.stickerJudge = true
  for (const [key, [lo, hi]] of Object.entries(STICKER_LIMITS)) if (key in out) {
    const n = Number(out[key])
    out[key] = Math.max(lo, Math.min(hi, Math.trunc(Number.isFinite(n) ? n : STICKER_DEFAULTS[key])))
  }
  return out
}
const settingsOf = cfg => {
  const clean = clampStickerSettings(cfg)
  return Object.fromEntries(Object.entries(STICKER_DEFAULTS).map(([key, value]) => [key, clean[key] ?? value]))
}
export const stickerSettings = settingsOf
const stamp = value => Number(value) || 0

const EMOTION_WORDS = Object.freeze({
  joy: ['开心', '快乐', '高兴', '好耶', '太好了', '哈哈', '笑死', '恭喜', '赞'],
  surprise: ['惊讶', '震惊', '惊呆', '意外', '没想到', '居然', '竟然', '突然', '离谱'],
  comfort: ['安慰', '心疼', '难过', '伤心', '委屈', '抱抱', '辛苦', '没关系'],
  pride: ['得意', '骄傲', '厉害', '佩服', '赢了', '拿捏', '自信'],
  doubt: ['疑惑', '好奇', '为什么', '怎么回事', '不懂', '思考', '请问'],
  awkward: ['无语', '尴尬', '沉默', '无奈', '绷不住', '算了'],
  thanks: ['感谢', '谢谢', '收到', '麻烦', '感激'],
  food: ['好吃', '干饭', '饿了', '吃饭', '美食', '馋', '碗'],
  rest: ['休息', '睡觉', '晚安', '摸鱼', '困了', '下班'],
})
const genericTerms = new Set(['表情', '图片', '评论图', '合适', '适用', '使用', '时候', '表达', '一个', '可以'])
/** Score meaning and emotional fit, never metadata popularity or a random fallback. */
export function stickerContextScore(item, text) {
  const body = String(text || '').toLowerCase()
  const labels = [item.meaning, ...(item.contexts || []), ...(item.emotions || []), ...(item.tags || [])].filter(Boolean).join(' ').toLowerCase()
  if (!body || !labels) return 0
  let score = 0
  const terms = new Set([...(item.tags || []), ...(item.emotions || []), item.name]
    .flatMap(value => String(value || '').toLowerCase().match(/[\p{Script=Han}]{2,}|[a-z]{3,}/gu) || []))
  for (const term of terms) if (!genericTerms.has(term) && !/^评论图/.test(term) && body.includes(term)) score += 3
  for (const words of Object.values(EMOTION_WORDS)) {
    if (words.some(word => body.includes(word)) && words.some(word => labels.includes(word))) score += 4
  }
  return score
}

/**
 * Only comment pictures qualify; tiny platform emotes and extremely wide/tall scans do not.
 * Preserve source context alongside the pixels used by the visual reviewer.
 */
export function commentStickerCandidates(result, bvid = '') {
  const found = [], seen = new Set()
  for (const comment of (Array.isArray(result?.comments) ? result.comments : []).slice(0, 40)) {
    for (const row of [comment, ...(Array.isArray(comment?.top_replies) ? comment.top_replies.slice(0, 2) : [])]) {
      for (const image of (Array.isArray(row?.images) ? row.images : []).slice(0, 3)) {
        const raw = typeof image === 'string' ? image : image?.url
        let url
        try { url = publicImageUrl(raw).href } catch { continue }
        const width = Number(image?.w ?? image?.width), height = Number(image?.h ?? image?.height)
        if (width && height && (width < 48 || height < 48 || width > 2048 || height > 2048 || width / height > 3 || height / width > 3)) continue
        if (seen.has(url)) continue
        seen.add(url)
        const rpid = String(row?.rpid ?? comment?.rpid ?? '').slice(0, 32)
        const suffix = rpid.replace(/\D/g, '').slice(-8) || createHash('sha256').update(url).digest('hex').slice(0, 8)
        found.push({ name: safeName(`评论图-${suffix}`), url, bvid: String(bvid).slice(0, 32), rpid,
          from: `${String(bvid).slice(0, 32)} 评论区`, description: '评论区收集的配图', tags: [], automatic: true,
          comment: String(row?.content ?? comment?.content ?? '').slice(0, 200),
          user: String(row?.user ?? comment?.user ?? '').slice(0, 40),
          like: Number(row?.like ?? comment?.like ?? 0) || 0,
          width: width || 0, height: height || 0 })
      }
    }
  }
  return found.slice(0, 30)
}

export function createStickerAutomation({ stateDir, getConfig, now = Date.now, random = Math.random, collect = collectSticker, list = listStickers, judge = null, onEvent = () => {} }) {
  const bookFile = join(stateDir, 'sticker-automation.json')
  let disposed = false, active = false, immediate = null
  const queue = [], recentUrls = new Map(), controllers = new Set()
  const book = () => readJsonFileSync(bookFile, {})
  const mutate = fn => withFileLockSync(bookFile, () => {
    const value = book()
    const result = fn(value)
    if (result?.write) atomicWriteFileSync(bookFile, JSON.stringify(value, null, 2))
    return result
  })
  const emit = (kind, value) => { try { onEvent(kind, value) } catch { /* observer cannot break collection */ } }
  const config = () => settingsOf(getConfig?.() || {})
  const chance = probability => probability > 0 && (probability >= 100 || random() * 100 < probability)
  /* 视觉审核失败一律 fail closed；必须拿到实际静态图片并取得模型通过结论才会入库。 */
  const verdictOf = async (candidate, image) => {
    const veto = lexiconVeto(candidate)
    if (veto) return { ok: true, suitable: false, score: 0, description: '', meaning: '', contexts: [], emotions: [], tags: [], reason: veto, source: 'lexicon' }
    if (typeof judge !== 'function') return { ok: false, suitable: false, score: null, description: '', meaning: '', contexts: [], emotions: [], tags: [], reason: '没有可用的视觉模型审核服务', source: 'unavailable' }
    let timer
    try {
      const work = Promise.resolve(judge({ candidate, ...image }))
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => resolve(null), 21_000)
        timer.unref?.()
      })
      const verdict = await Promise.race([work, timeout])
      if (verdict === null) return { ok: false, suitable: false, score: null, description: '', meaning: '', contexts: [], emotions: [], tags: [], reason: '视觉审核超时，未收录', source: 'timeout' }
      if (!verdict || typeof verdict !== 'object') return { ok: false, suitable: false, score: null, description: '', meaning: '', contexts: [], emotions: [], tags: [], reason: '视觉审核未返回结论', source: 'error' }
      return { ...verdict, score: Number.isFinite(Number(verdict.score)) ? Number(verdict.score) : null,
        description: String(verdict.description || '').slice(0, 100), meaning: String(verdict.meaning || '').slice(0, 100),
        contexts: Array.isArray(verdict.contexts) ? verdict.contexts.slice(0, 4).map(String) : [],
        emotions: Array.isArray(verdict.emotions) ? verdict.emotions.slice(0, 4).map(String) : [],
        tags: Array.isArray(verdict.tags) ? verdict.tags.slice(0, 6).map(String) : [],
        reason: String(verdict.reason || '').slice(0, 140), source: String(verdict.source || '') }
    } catch (error) {
      return { ok: false, suitable: false, score: null, description: '', meaning: '', contexts: [], emotions: [], tags: [], reason: String(error?.message || error).slice(0, 140), source: 'error' }
    } finally { clearTimeout(timer) }
  }
  const snapshot = () => {
    const saved = book()
    return { collectPending: queue.length + (active ? 1 : 0), lastCollectedAt: stamp(saved.lastCollectedAt), lastSentAt: stamp(saved.lastSentAt) }
  }
  const schedule = () => {
    if (disposed || active || immediate || !queue.length) return
    /* 审计 P3-12（2026-11-12）：unref 的 immediate 在事件循环只靠长 timer 空转时会被推迟。
     * 修复 = **去掉 unref**：ref 的 setImmediate 在同一轮 check 相位就执行（不引入 timer 相位的
     * 延迟，测试时序不变），并且会把事件循环拽醒——空闲进程里排队项不再被无限期搁置。
     * stop() 的 clearImmediate 取消语义不变。 */
    immediate = setImmediate(() => { immediate = null; void drain() })
  }
  const drain = async () => {
    if (active || disposed) return
    active = true
    try {
      while (!disposed && queue.length) {
        const { candidate, signal: sourceSignal } = queue.shift(), cfg = config(), at = now()
        if (sourceSignal?.aborted) continue
        if (!cfg.stickerAutoCollect || cfg.stickerCollectProbability <= 0) { queue.length = 0; break }
        // Reserve the attempt, not just a success, so broken URLs cannot cause a download burst.
        const reserved = mutate(saved => {
          if (stamp(saved.lastCollectAttemptAt) && at - stamp(saved.lastCollectAttemptAt) < cfg.stickerCollectCooldown * 1000) return { write: false }
          saved.lastCollectAttemptAt = at
          return { write: true }
        })
        if (!reserved?.write) continue
        const controller = new AbortController(); controllers.add(controller)
        const abort = () => controller.abort(sourceSignal?.reason || new Error('本轮表情采集已停止'))
        if (sourceSignal?.aborted) abort()
        else sourceSignal?.addEventListener('abort', abort, { once: true })
        try {
          controller.signal.throwIfAborted()
          const lexicalVeto = lexiconVeto(candidate)
          if (lexicalVeto) {
            if (!controller.signal.aborted) emit('collect-skipped', { error: lexicalVeto, code: 'STICKER_UNSUITABLE', judged: 'lexicon' })
            continue
          }
          const result = await collect(stateDir, { ...candidate, capacity: cfg.stickerCapacity, autoName: true, signal: controller.signal,
            automatic: true,
            review: image => verdictOf(candidate, { ...image, signal: controller.signal }),
            get stickerReview() { return config().stickerReview },
            shouldCommit: () => !disposed && !sourceSignal?.aborted && config().stickerAutoCollect && config().stickerCollectProbability > 0 })
          if (result.ok && !controller.signal.aborted) {
            mutate(saved => { saved.lastCollectedAt = now(); return { write: true } })
            emit('collected', { name: result.name, bvid: candidate.bvid, status: result.status, score: result.score ?? null, evicted: result.evicted || null })
          } else if (!result.duplicate) emit('collect-skipped', { error: String(result.error || '').slice(0, 160), code: String(result.code || ''), score: result.score ?? null })
        } catch (error) { if (!disposed && !controller.signal.aborted) emit('collect-skipped', { error: String(error?.message || error).slice(0, 160) }) }
        finally { sourceSignal?.removeEventListener('abort', abort); controllers.delete(controller) }
      }
    } catch (error) { emit('collect-skipped', { error: String(error?.message || error).slice(0, 160) }) }
    finally { active = false; schedule() }
  }
  return {
    snapshot,
    /** Fast, bounded enqueue; no DNS or download occurs in the comments tool's response path. */
    offer(result, bvid, { signal } = {}) {
      try {
        const cfg = config(), at = now()
        if (disposed || signal?.aborted || !cfg.stickerAutoCollect || queue.length + Number(active) >= 3 || !chance(cfg.stickerCollectProbability)) return { queued: 0 }
        const saved = book()
        if (stamp(saved.lastCollectAttemptAt) && at - stamp(saved.lastCollectAttemptAt) < cfg.stickerCollectCooldown * 1000) return { queued: 0 }
        for (const [url, time] of recentUrls) if (at - time > 3600_000) recentUrls.delete(url)
        const candidates = commentStickerCandidates(result, bvid).filter(item => !recentUrls.has(item.url))
        if (!candidates.length) return { queued: 0 }
        /* 挑图不再是纯随机：高赞、接近方形的更可能是"梗图"而不是随手截的屏。
           真正的"够不够有趣"由判图模块决定，这里只是把明显更像表情的排在前面。 */
        const ranked = candidates.map(item => {
          const width = Number(item.width) || 0, height = Number(item.height) || 0
          const ratio = width && height ? Math.max(width, height) / Math.min(width, height) : 1.6
          const square = ratio <= 1.25 ? 2 : ratio <= 1.6 ? 1 : 0
          const likes = Math.min(3, Math.floor(Math.log10(Number(item.like || 0) + 1) * 1.5))
          return { item, weight: 1 + square + likes }
        })
        const total = ranked.reduce((sum, row) => sum + row.weight, 0)
        let roll = random() * total, picked = ranked[ranked.length - 1].item
        for (const row of ranked) { roll -= row.weight; if (roll <= 0) { picked = row.item; break } }
        recentUrls.set(picked.url, at)
        while (recentUrls.size > 240) recentUrls.delete(recentUrls.keys().next().value)
        queue.push({ candidate: picked, signal }); schedule()
        return { queued: 1 }
      } catch (error) { emit('collect-skipped', { error: String(error?.message || error).slice(0, 160) }); return { queued: 0 } }
    },
    /** Call only after the existing new-comment authorization, quality and pace gates pass. */
    pickForSend(text) {
      const cfg = config(), at = now()
      if (disposed || !cfg.stickerAutoSend || !chance(cfg.stickerSendProbability)) return null
      try {
        /* 2026-11-07（49044 实测）：这个账号没有「评论动图」权限，gif 一旦被抽中，
         * 整条评论会被 B站 整单拒掉（49044）—— 图没发成、评论也没了。
         * 所以自动配图只从静态图里挑；显式 picture 的 gif 拦截在宿主 index.js 那层。 */
        const all = list(stateDir, { status: 'approved' })
          .filter(item => item && (item.status === undefined || item.status === 'approved')
            && item.needsVisualReview !== true && item.fmt !== 'gif' && !item.animated)
        if (!all.length) return null
        let choice
        const token = randomUUID()
        const reserved = mutate(saved => {
          if ((stamp(saved.lastSentAt) && at - stamp(saved.lastSentAt) < cfg.stickerSendCooldown * 1000) || stamp(saved.sendReservedUntil) > at) return { write: false }
          const recent = Array.isArray(saved.recentNames) ? saved.recentNames : []
          const fresh = all.filter(item => !recent.includes(item.name)), pool = fresh.length ? fresh : all
          const body = String(text || '').toLowerCase()
          const ranked = pool.map(item => {
            return { item, score: stickerContextScore(item, body) }
          })
          const highest = Math.max(...ranked.map(item => item.score)), best = ranked.filter(item => item.score === highest)
          // No semantic match is better expressed with plain text than a random image.
          if (highest <= 0) return { write: false }
          choice = best[Math.min(best.length - 1, Math.floor(random() * best.length))].item
          saved.sendReservation = token; saved.sendReservedUntil = at + 120_000
          return { write: true }
        })
        if (!reserved?.write) return null
        return { name: choice.name, file: choice.file, finish(sent) {
          try { mutate(saved => {
            if (saved.sendReservation !== token) return { write: false }
            delete saved.sendReservation; delete saved.sendReservedUntil
            if (sent) { saved.lastSentAt = now(); saved.recentNames = [choice.name, ...(saved.recentNames || []).filter(name => name !== choice.name)].slice(0, 4) }
            return { write: true }
          }) } catch (error) { emit('send-state-error', { error: String(error?.message || error).slice(0, 160) }) }
        } }
      } catch (error) { emit('send-state-error', { error: String(error?.message || error).slice(0, 160) }); return null }
    },
    stop() { disposed = true; queue.length = 0; if (immediate) clearImmediate(immediate); immediate = null; for (const controller of controllers) controller.abort(new Error('表情采集已停止')) },
  }
}
