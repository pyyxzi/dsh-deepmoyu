import { join } from 'node:path'
import { readStickerBook, reviewStoredSticker, safeName } from './sticker.mjs'
import { STICKER_REVIEW_VERSION } from './sticker-judge.mjs'
import { createReadSnapshot } from './read-snapshot.mjs'
import { evidenceText } from './content-evidence.mjs'
import { readJsonFileSync, atomicWriteFileSync, withFileLockSync } from './record-storage.mjs'

const MAX_ATTEMPTS = 5
const isPending = ([name, row]) => name && safeName(name) === name && row?.file
  && !(row.visualRejected === true && Number(row.reviewVersion) >= STICKER_REVIEW_VERSION)
  && (!(Number(row.reviewVersion) >= STICKER_REVIEW_VERSION) || !row.meaning || !row.contexts?.length)
const cancelled = () => ({ ok: false, skipped: true, reason: 'cancelled' })

/** Bounded legacy review: one image per tick, durable retry, no work after disposal. */
export function createStickerReviewQueue({ stateDir, getConfig, judge, canProcess = () => true, now = Date.now, onEvent = () => {} }) {
  const file = join(stateDir, 'sticker-review-state.json')
  let active = null, disposed = false, controller = null
  const read = () => readJsonFileSync(file, { items: {}, lastAttemptAt: 0 })
  // A rejected verdict is terminal for this review version. Do not open every image on each idle tick.
  const pendingNames = () => Object.entries(readStickerBook(stateDir)).filter(isPending).map(([name]) => name)
  const pendingView = createReadSnapshot(join(stateDir, 'state.json'), pendingNames)
  const statusView = createReadSnapshot(file, read)
  const save = fn => withFileLockSync(file, () => { const data = read(); fn(data); atomicWriteFileSync(file, JSON.stringify(data, null, 2)); return data })
  const snapshot = () => {
    const data = statusView().value, names = pendingView().value
    return { pending: names.length, stalled: names.filter(name => data.items?.[name]?.failures >= MAX_ATTEMPTS).length,
      running: Boolean(active), lastAttemptAt: data.lastAttemptAt, lastError: data.lastError || '' }
  }
  const cancelCurrent = () => controller?.abort(new Error('表情审核已停止'))
  return {
    snapshot, cancelCurrent,
    hasWork(at) {
      if (disposed || active) return false
      const saved = statusView().value
      return pendingView().value.some(name => {
        const row = saved.items?.[name]
        return !(row?.failures >= MAX_ATTEMPTS) && !(Number(row?.nextAttemptAt) > at)
      })
    },
    tick({ force = false } = {}) {
      if (active) return active
      if (disposed || getConfig?.()?.stickerAutoReview === false) return Promise.resolve({ skipped: true, reason: 'disabled' })
      if (canProcess() !== true) return Promise.resolve({ skipped: true, reason: 'model-blocked' })
      const at = now(), saved = statusView().value
      if (!force && saved.lastAttemptAt && at - saved.lastAttemptAt < 60_000) return Promise.resolve({ skipped: true, reason: 'throttled' })
      const name = pendingView().value.find(key => force || (Number(saved.items?.[key]?.failures || 0) < MAX_ATTEMPTS
        && Number(saved.items?.[key]?.nextAttemptAt || 0) <= at))
      if (!name) return Promise.resolve({ skipped: true, reason: 'not-due' })
      // Snapshot hints can be stale after a concurrent decision. Recheck the current metadata before dispatch.
      if (!isPending([name, readStickerBook(stateDir)[name]])) return Promise.resolve({ skipped: true, reason: 'changed' })
      controller = new AbortController()
      const { signal } = controller
      const shouldCommit = () => !disposed && !signal.aborted && getConfig?.()?.stickerAutoReview !== false
      save(data => { data.lastAttemptAt = at })
      const stopped = new Promise(resolve => signal.addEventListener('abort', () => resolve(cancelled()), { once: true }))
      const review = reviewStoredSticker(stateDir, { name, signal, review: judge, shouldCommit })
        .catch(error => ({ ok: false, error: evidenceText(error?.message || error, 160) }))
      active = Promise.race([review, stopped])
        .then(result => {
          if (!shouldCommit()) return cancelled()
          save(data => {
            data.items ||= {}
            const failures = result.ok ? 0 : Number(data.items[name]?.failures || 0) + 1
            data.items[name] = { failures, nextAttemptAt: result.ok ? 0 : now() + Math.min(3600_000, 60_000 * 2 ** Math.min(failures, 6)) }
            data.lastError = result.ok ? '' : evidenceText(result.error || '', 160)
          })
          try { onEvent('reviewed', result) } catch { /* a notification cannot turn a saved review into a failure */ }
          return result
        }).finally(() => { active = null; controller = null })
      return active
    },
    dispose() { disposed = true; cancelCurrent() },
  }
}
