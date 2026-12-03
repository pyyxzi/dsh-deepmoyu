import { join } from 'node:path'
import { listStickers, reviewStoredSticker } from './sticker.mjs'
import { readJsonFileSync, atomicWriteFileSync, withFileLockSync } from './record-storage.mjs'

/** Bounded legacy review: one image per tick, durable retry, no work after disposal. */
export function createStickerReviewQueue({ stateDir, getConfig, judge, now = Date.now, onEvent = () => {} }) {
  const file = join(stateDir, 'sticker-review-state.json')
  let active = null, disposed = false, controller = null
  const read = () => readJsonFileSync(file, { items: {}, lastAttemptAt: 0 })
  const save = fn => withFileLockSync(file, () => { const data = read(); fn(data); atomicWriteFileSync(file, JSON.stringify(data, null, 2)); return data })
  const snapshot = () => {
    const data = read(), pending = listStickers(stateDir, { source: 'collected', status: 'all' }).filter(item => item.needsVisualReview)
    return { pending: pending.length, running: Boolean(active), lastAttemptAt: data.lastAttemptAt, lastError: data.lastError || '' }
  }
  return {
    snapshot,
    tick({ force = false } = {}) {
      if (active) return active
      const cfg = getConfig?.() || {}, at = now(), saved = read()
      if (disposed || cfg.stickerAutoReview === false || (!force && at - Number(saved.lastAttemptAt || 0) < 60_000)) return Promise.resolve({ skipped: true })
      const item = listStickers(stateDir, { source: 'collected', status: 'all' })
        .find(row => row.needsVisualReview && (force || Number(saved.items?.[row.name]?.nextAttemptAt || 0) <= at))
      if (!item) return Promise.resolve({ skipped: true })
      controller = new AbortController()
      save(data => { data.lastAttemptAt = at })
      active = reviewStoredSticker(stateDir, { name: item.name, signal: controller.signal,
        review: image => judge({ candidate: item, ...image }), shouldCommit: () => !disposed && getConfig?.()?.stickerAutoReview !== false })
        .then(result => {
          if (disposed) return result
          save(data => {
            data.items ||= {}
            const failures = result.ok ? 0 : Number(data.items[item.name]?.failures || 0) + 1
            data.items[item.name] = { failures, nextAttemptAt: result.ok ? 0 : now() + Math.min(3600_000, 60_000 * 2 ** Math.min(failures, 6)) }
            data.lastError = result.ok ? '' : String(result.error || '').slice(0, 240)
          })
          onEvent('reviewed', result)
          return result
        }).catch(error => {
          if (!disposed) save(data => { data.lastError = String(error?.message || error).slice(0, 240) })
          return { ok: false, error: String(error?.message || error) }
        }).finally(() => { active = null; controller = null })
      return active
    },
    dispose() { disposed = true; controller?.abort(new Error('表情审核已停止')) },
  }
}
