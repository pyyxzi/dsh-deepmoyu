import { statfsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { atomicWriteFileSync, readJsonFileSync, withFileLockSync } from './record-storage.mjs'
import { createReadSnapshot } from './read-snapshot.mjs'

const MiB = 1024 * 1024
// Check the closest existing parent of both targets without creating directories.
export function roomForVideo(paths, seconds, volume = statfsSync) {
  const duration = Math.max(15, Math.min(1800, Number(seconds) || 90))
  const required = (1024 + Math.ceil(2 * duration)) * MiB
  return [paths?.work, paths?.out].every(target => {
    if (!target) return false
    let path = resolve(target)
    for (;;) {
      try {
        const { bavail, bsize } = volume(path)
        const bytes = Number(bavail) * Number(bsize)
        return Number.isFinite(bytes) && bytes >= required
      } catch (err) {
        if (err.code !== 'ENOENT' || dirname(path) === path) return false
        path = dirname(path)
      }
    }
  })
}
export const storageBlocked = Object.freeze({ ok: false, started: false, code: 'STORAGE_UNAVAILABLE', error: '请检查运行盘的剩余空间和写入权限。腾出至少 1 GiB 后再恢复。' })
export const pausedResult = Object.freeze({ ok: false, code: 'AUTONOMY_PAUSED', error: '独立任务已暂停，请先在运行页恢复。' })

// Small control record independent of the large activity, inbox and state files.
// An unreadable control record is never treated like a first install.
export function createTaskControl(dir, { volume = statfsSync, now = Date.now, initiallyPaused = false } = {}) {
  const file = join(dir, 'autonomy-control.json')
  let held = false, learningHeld = false, sample, sampledAt = 0
  const read = () => {
    const row = readJsonFileSync(file, { paused: initiallyPaused }, { maxBytes: 4096 })
    if (typeof row?.paused !== 'boolean' || (row.learningPaused !== undefined && typeof row.learningPaused !== 'boolean')) throw new Error('AUTONOMY_CONTROL_INVALID')
    return row
  }
  // If a small control write fails, keep this host paused and retry the
  // protective write after the disk recovers. Never overwrite malformed data.
  const hold = () => {
    held = true
    try {
      const prior = read()
      if (prior.paused && prior.learningPaused !== false) { held = false; return }
      withFileLockSync(file, () => {
        const old = read()
        if (!old.paused || old.learningPaused === false) {
          if (old.learningPaused === false) delete old.learningPaused
          atomicWriteFileSync(file, JSON.stringify({ ...old, paused: true, reason: 'storage', changedAt: now() }))
        }
      }, { timeoutMs: 60 })
      held = false
    } catch { /* remain paused in memory */ }
  }
  const storage = (force = false) => {
    const at = now()
    if (!force && sample && at >= sampledAt && at - sampledAt < 10000) return sample
    let freeBytes = null
    try {
      const { bavail, bsize } = volume(dir)
      const n = Number(bavail) * Number(bsize)
      if (Number.isFinite(n) && n >= 0 && Number(bsize) > 0) freeBytes = n
    } catch { /* read-only display still works */ }
    const level = freeBytes == null ? 'unknown' : freeBytes < 512 * MiB ? 'critical' : freeBytes < 1024 * MiB ? 'low' : 'ok'
    if (level === 'critical' || level === 'unknown' || held) hold()
    sampledAt = at
    sample = { level, freeBytes }
    return sample
  }
  const failure = error => {
    if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') {
      hold()
      sample = { level: 'critical', freeBytes: null }
      sampledAt = now()
    }
  }
  const paused = () => {
    try { return ['unknown', 'critical'].includes(storage().level) || held || read().paused } catch { return true }
  }
  // An explicit learning-only choice never changes inbox, sticker or journal eligibility.
  const learningPaused = () => {
    try {
      if (['unknown', 'critical'].includes(storage().level) || held || learningHeld) return true
      const row = read()
      return row.learningPaused ?? row.paused
    } catch { return true }
  }
  const setLearningPaused = value => {
    if (typeof value !== 'boolean') throw new TypeError('AUTONOMY_INPUT')
    if (value) learningHeld = true
    else if (storage(true).level !== 'ok' || held) throw Object.assign(new Error(storageBlocked.error), { code: storageBlocked.code })
    withFileLockSync(file, () => {
      const prior = read()
      // A manual stop while the other lanes are active remains in effect when
      // the global switch is toggled. Otherwise inherit the global default.
      if (value === prior.paused) delete prior.learningPaused
      else prior.learningPaused = value
      atomicWriteFileSync(file, JSON.stringify({ ...prior, learningChangedAt: now() }))
      learningHeld = false
    })
  }
  const setPaused = value => {
    if (typeof value !== 'boolean') throw new TypeError('AUTONOMY_INPUT')
    if (value) held = true
    else if (storage(true).level !== 'ok') throw Object.assign(new Error(storageBlocked.error), { code: storageBlocked.code })
    withFileLockSync(file, () => {
      const prior = read()
      if (prior.learningPaused === false) delete prior.learningPaused
      atomicWriteFileSync(file, JSON.stringify({ ...prior, paused: value, reason: value ? 'manual' : '', changedAt: now() }))
      held = false
    })
  }
  const display = createReadSnapshot(file, read)
  const status = () => {
    const { level } = storage()
    try {
      const row = display().value
      const storageHold = held || level === 'critical' || level === 'unknown'
      const learningStop = storageHold || learningHeld || (row.learningPaused ?? row.paused)
      return { paused: storageHold || row.paused, learningPaused: learningStop,
        learningPauseReason: !learningStop ? '' : storageHold ? 'storage' : learningHeld ? 'control-unreadable'
          : row.learningPaused ? 'manual' : row.reason || 'initial',
        pauseReason: held || level === 'critical' || level === 'unknown' ? 'storage' : row.paused ? row.reason || 'initial' : '',
        persisted: !held && !learningHeld }
    } catch { return { paused: true, pauseReason: 'control-unreadable', learningPaused: true, learningPauseReason: 'control-unreadable', persisted: false } }
  }
  return { storage, paused, setPaused, learningPaused, setLearningPaused, failure, status }
}

// Dashboard data is display-only. No message bodies, private identifiers, routes or prompts.
export function createTaskHealth({ stateDir, control, inboxStore, learning, platform, gates }) {
  const lastWorker = createReadSnapshot(join(stateDir, 'social-worker.json'), path => {
    const row = readJsonFileSync(path, {})
    return { lastSuccessAt: Number(row.lastTickAt) || 0, nextRetryAt: Number(row.nextTickAt) || 0,
      failed: Boolean(row.lastError) }
  })
  return state => {
    const { learningPaused, learningPauseReason, ...general } = control.status()
    const health = { platform, storage: control.storage(), ...general, errors: [] }
    if (!health.persisted) health.errors.push('CONTROL_UNAVAILABLE')
    try {
      const { recent, archived, retry, attention } = inboxStore.summary({ includeSources: false })
      health.inbox = { recent, archived, retry, attention }
    } catch { health.errors.push('INBOX_UNREADABLE') }
    try {
      const { queued, stalled, full, refusedSinceStart, running } = learning().snapshot()
      health.learning = { queued, stalled, full, refusedSinceStart, running, paused: learningPaused, pauseReason: learningPauseReason }
    } catch { health.errors.push('LEARNING_UNREADABLE') }
    try {
      const { social, review } = gates(state)
      health.learningBlocked = !review.allowed
      const { lastSuccessAt, nextRetryAt, failed } = lastWorker().value
      health.social = { blocked: !social.allowed, code: social.errorDetail?.code || (failed ? 'UNKNOWN' : ''), lastSuccessAt,
        nextRetryAt: platform.read && platform.write && !health.paused && !social.blocked ? Math.max(nextRetryAt, social.retryAt || 0) : 0 }
    } catch { health.errors.push('WORKER_UNREADABLE') }
    return health
  }
}
