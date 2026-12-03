/** Local daily windows and bounded automation settings; no timers or I/O here. */
export const AUTOMATION_DEFAULTS = Object.freeze({
  scheduleEnabled: false, scheduleAllDay: false, scheduleStart: '18:00', scheduleEnd: '09:00',
  learnAutoReview: true, learnReviewModelId: '', learnReviewBatchSize: 20,
  learnReviewMinutes: 10, learnReviewTokenBudget: 12000,
})
export const AUTOMATION_LIMITS = Object.freeze({
  learnReviewBatchSize: [1, 50], learnReviewMinutes: [1, 60], learnReviewTokenBudget: [0, 5_000_000],
})
const own = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k)
export function localDay(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}
export function clampClock(value, fallback = '18:00') {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim())
  return m && Number(m[1]) <= 23 && Number(m[2]) <= 59
    ? `${m[1].padStart(2, '0')}:${m[2]}` : fallback
}
export function clampAutomationSettings(patch = {}) {
  const out = { ...patch }
  for (const key of ['scheduleEnabled', 'scheduleAllDay', 'learnAutoReview']) {
    if (own(out, key)) out[key] = typeof out[key] === 'boolean' ? out[key] : AUTOMATION_DEFAULTS[key]
  }
  for (const key of ['scheduleStart', 'scheduleEnd']) if (own(out, key)) out[key] = clampClock(out[key], AUTOMATION_DEFAULTS[key])
  if (own(out, 'learnReviewModelId')) out.learnReviewModelId = String(out.learnReviewModelId ?? '').trim().slice(0, 200)
  for (const [key, [lo, hi]] of Object.entries(AUTOMATION_LIMITS)) if (own(out, key)) {
    const n = Number(out[key])
    out[key] = Math.max(lo, Math.min(hi, Number.isFinite(n) ? Math.floor(n) : AUTOMATION_DEFAULTS[key]))
  }
  return out
}
const atMinute = (date, minute, delta = 0) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta, Math.floor(minute / 60), minute % 60)
const minuteOf = clock => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))

/** Cross-midnight windows belong to the day they start; [start,end), equal means empty. */
export function dailyScheduleStatus(config = {}, record = {}, now = new Date()) {
  const cfg = { ...AUTOMATION_DEFAULTS, ...clampAutomationSettings(config) }
  const enabled = cfg.scheduleEnabled, allDay = cfg.scheduleAllDay
  const start = cfg.scheduleStart, end = cfg.scheduleEnd
  const minute = now.getHours() * 60 + now.getMinutes(), from = minuteOf(start), to = minuteOf(end)
  const inWindow = allDay || (from !== to && (from < to ? minute >= from && minute < to : minute >= from || minute < to))
  const windowStart = allDay ? atMinute(now, 0) : atMinute(now, from, from > to && minute < to ? -1 : 0)
  const windowDay = localDay(windowStart)
  // Legacy records did not distinguish starting from completing. Preserve their
  // consumed days until a new attempt creates a v2 record; never replay history.
  const days = record.schema === 2 ? (record.completedDays || []) : (record.startedDays || [])
  const ran = days.includes(windowDay) || (record.schema !== 2 && record.lastStartedDay === windowDay)
  const running = record.activeAttempt?.windowDay === windowDay && Number(record.activeAttempt?.expiresAt) > now.getTime()
  const stopped = (record.cancelledDays || []).includes(windowDay)
  const due = enabled && inWindow && !ran && !running && !stopped
  let nextRunAt = null
  if (enabled && (allDay || from !== to)) {
    let candidate = due ? new Date(now) : allDay ? atMinute(now, 0, 1) : atMinute(now, from, minute < from ? 0 : 1)
    // Clock rollback and restarts must not re-run an already consumed window.
    for (let i = 0; !due && i < 366 && (days.includes(localDay(candidate)) || record.lastStartedDay === localDay(candidate)); i++) candidate = atMinute(candidate, allDay ? 0 : from, 1)
    nextRunAt = candidate.toISOString()
  }
  return { enabled, allDay, start, end, inWindow, windowDay, due, ran, running, stopped, nextRunAt,
    lastStartedAt: record.lastStartedAt || null, lastStartedDay: record.lastStartedDay || null,
    lastError: record.lastError || '', lastAttemptAt: record.lastAttemptAt || null }
}

export function markDailyStarted(record = {}, windowDay, at = new Date(), runId = '', expiresAt = at.getTime() + 120_000) {
  const completedDays = record.schema === 2 ? record.completedDays || [] : record.startedDays || []
  return { ...record, schema: 2, completedDays,
    lastStartedDay: windowDay, lastStartedAt: at.toISOString(), lastRunId: runId,
    activeAttempt: { runId, windowDay, expiresAt }, lastError: '' }
}

/** A failed spawn releases only its own attempt, never a later successful run. */
export function releaseDailyStart(record = {}, runId, error) {
  if (!runId || record.activeAttempt?.runId !== runId) return record
  return { ...record, activeAttempt: null, lastError: String(error || 'spawn failed').slice(0, 300) }
}

export function finishDailyRun(record = {}, runId, { success = false, stopped = false, error = '', at = new Date() } = {}) {
  if (!runId || record.activeAttempt?.runId !== runId) return record
  const day = record.activeAttempt.windowDay
  const append = values => [...new Set([...(values || []), day])].sort().slice(-366)
  return { ...record, activeAttempt: null, lastFinishedAt: at.toISOString(), lastError: String(error).slice(0, 300),
    completedDays: success ? append(record.completedDays) : record.completedDays || [],
    cancelledDays: stopped ? append(record.cancelledDays) : record.cancelledDays || [] }
}

export function renewDailyRun(record = {}, runId, expiresAt) {
  if (record.activeAttempt?.runId !== runId) return record
  return { ...record, activeAttempt: { ...record.activeAttempt, expiresAt } }
}
