/** Durable automatic-run recovery. Contains metadata only, never provider messages or credentials. */
import { randomUUID } from 'node:crypto'
import { atomicWriteFileSync, readJsonFileSync, withFileLockSync } from './record-storage.mjs'

const PERMANENT = new Set(['AUTH', 'FORBIDDEN', 'UNAUTHORIZED', 'ACCOUNT_SIGN_IN_REQUIRED', 'NO_ADAPTER', 'ENOENT',
  'EACCES', 'EPERM', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'INVALID_MODEL_ROUTE', 'BACKGROUND_TOOLS_DISABLED'])
const TRANSIENT = new Set(['TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH',
  'EHOSTUNREACH', 'RATE_LIMITED', 'RATE_LIMIT', 'RELAY_BUSY', 'RELAY_NOT_READY', 'RELAY_NO_LLM', 'RELAY_STREAM_CLOSED'])
// Never include provider messages in the public diagnostic or the recovery record.
const MODEL_HINTS = new Map([
  ['CONTENT_TRUNCATED', '模型回答被截断，请选用能在输出限制内完成任务的模型'],
  ['CONTENT_EMPTY', '模型没有返回正文，请检查线路是否支持文本输出'],
  ['CONTENT_TOO_LONG', '模型返回的正文过长，请检查模型输出设置'],
  ['INVALID_MODEL_ROUTE', '模型线路无效，请选择模型或填写 provider/model'],
  ['MODEL_NOT_FOUND', '找不到模型或接口，请检查模型名称与服务地址'],
  ['NO_ADAPTER', '未找到对应的模型服务，请检查 DSH 模型设置'],
  ['INVALID_REQUEST', '模型服务拒绝了请求参数，请检查接口和模型是否兼容'],
  ['CONTEXT_LENGTH_EXCEEDED', '输入超过模型的上下文长度，请选择上下文更长的模型'],
  ['INSUFFICIENT_QUOTA', '模型额度不足，请检查服务商余额和使用上限'],
])
const STATUS_CODES = new Map([[400, 'INVALID_REQUEST'], [401, 'AUTH'], [403, 'FORBIDDEN'], [404, 'MODEL_NOT_FOUND'],
  [408, 'TIMEOUT'], [422, 'INVALID_REQUEST'], [429, 'RATE_LIMITED']])
const KNOWN = new Set([...PERMANENT, ...TRANSIENT, ...MODEL_HINTS.keys(), 'ABORTED', 'LEASE_LOST'])
export const RETRY_LIMIT = 5
export const LEASE_TTL_MS = 120_000
export const LEASE_HEARTBEAT_MS = 30_000

export function runtimeConfigurationKey(config = {}, model = '') {
  return JSON.stringify([String(model || config.backgroundModelId || config.modelId || ''), String(config.pythonPath || 'python'),
    String(config.dshBin || ''), String(config.headlessProfile || 'headless'), config.overlayMcp !== false])
}

export function runtimeFailure(value = {}, stage = 'runtime') {
  const text = typeof value === 'string' ? value : String(value.text || value.message || '')
  const candidate = String(value.code || (Array.isArray(value.codes) && value.codes.find(code => KNOWN.has(code))) || '').toUpperCase()
  const statusValue = Number(value.status ?? value.statusCode ?? /(?:status[=:]\s*)(\d{3})\b/i.exec(text)?.[1])
  const status = Number.isInteger(statusValue) && statusValue >= 100 && statusValue <= 599 ? statusValue : null
  const code = KNOWN.has(candidate) ? candidate : [...KNOWN].find(item => new RegExp(`\\b${item}\\b`).test(text)) || STATUS_CODES.get(status)
    || (value.name === 'TimeoutError' || /signal timed out|operation timed out|CONTENT_TASK_TIMEOUT/i.test(text) ? 'TIMEOUT' : 'UNKNOWN')
  const blocked = PERMANENT.has(code) || status === 401 || status === 403
  const retryable = !blocked && (TRANSIENT.has(code) || status === 408 || status === 429 || status >= 500)
  const reason = status === 401 || status === 403 || ['AUTH', 'FORBIDDEN', 'UNAUTHORIZED', 'ACCOUNT_SIGN_IN_REQUIRED'].includes(code)
    ? '模型线路鉴权或访问权限失败，请检查原线路后手动重试'
    : MODEL_HINTS.get(code) || (retryable ? '模型或网络暂时不可用，将按退避时间重试'
      : code === 'BACKGROUND_TOOLS_DISABLED' ? '后台的 B站工具未启用，请开启后台工具后重试'
        : '后台运行失败，请检查模型、依赖和运行环境后重试')
  return { code, status, stage: String(value.stage || stage).replace(/[^\w-]/g, '').slice(0, 40) || 'runtime',
    retryable, message: `${reason}（${code}${status ? ` / HTTP ${status}` : ''}）` }
}

const LEARNING_HINTS = new Map([
  ['CONTENT_MODEL_JSON_INVALID', '模型没有按要求返回 JSON，请更换支持结构化输出的学习模型。'],
  ['CONTENT_MODEL_OUTPUT_INVALID', '模型输出无效或超长，请更换学习模型。'],
  ['LEARNING_CANDIDATES_REQUIRED', '模型返回的 JSON 缺少候选经验列表，请更换支持结构化输出的学习模型。'],
  ['LEARNING_DECISIONS_REQUIRED', '模型返回的 JSON 缺少审核结果，请更换支持结构化输出的学习模型。'],
  ['LEARNING_MODEL_CHANGED', '学习模型已变更，请确认新模型后再处理。'],
  ['CONTENT_TASK_TIMEOUT', '学习模型超过 45 秒未完成，请检查网络或更换响应更快的模型。'],
])

/** Interpret only safe model error categories, including legacy records and local parsing failures. */
export function learningFailureHint(value) {
  const problem = LEARNING_HINTS.get(typeof value === 'string' ? value : value?.message)
  if (problem) return problem
  const detail = runtimeFailure(value || {})
  if (['TIMEOUT', 'ETIMEDOUT'].includes(detail.code)) return '学习模型请求超时，请检查网络和模型响应速度。建议刷新状态后再处理。'
  if (detail.code === 'UNKNOWN') return (detail.status ? '模型服务返回 HTTP ' + detail.status + '。' : '未收到可识别的错误信息。')
    + '请检查 DSH 模型设置或更换学习模型，再点“处理学习队列”。'
  return detail.message
}

export function recoveryGate(record, configKey, now = Date.now()) {
  if (!record || record.configKey !== configKey) return { allowed: true, blocked: false, retryAt: 0 }
  const blocked = Boolean(record.blocked)
  const retryAt = Number(record.retryAt) || 0
  return { allowed: !blocked && now >= retryAt, blocked, retryAt, errorDetail: record.errorDetail || null,
    lastError: record.errorDetail?.message || '', failures: Number(record.failures) || 0 }
}

export function recordRuntimeFailure(previous, configKey, error, now = Date.now()) {
  const errorDetail = runtimeFailure(error)
  const failures = (previous?.configKey === configKey ? Number(previous.failures) || 0 : 0) + 1
  const blocked = !errorDetail.retryable || failures > RETRY_LIMIT
  return { configKey, failures, blocked, retryAt: blocked ? 0 : now + Math.min(900_000, 30_000 * 2 ** (failures - 1)),
    failedAt: now, errorDetail, exhausted: errorDetail.retryable && blocked }
}

/** Separate lock avoids nesting the state.json lock when a scheduler starts a worker. */
export function createRuntimeLease(file, { ownerPid = process.pid, ownerId = randomUUID(), now = Date.now, ttlMs = LEASE_TTL_MS } = {}) {
  const read = () => {
    const row = readJsonFileSync(file, null, { maxBytes: 16 * 1024 })
    if (row !== null && (!row || Array.isArray(row) || typeof row.ownerId !== 'string' || typeof row.jobId !== 'string'
      || !Number.isSafeInteger(row.ownerPid) || !Number.isFinite(row.expiresAt))) throw new Error('BACKGROUND_LEASE_INVALID')
    return row
  }
  const owns = (row, jobId) => row?.ownerId === ownerId && row?.jobId === jobId
  const update = fn => withFileLockSync(file, () => {
    const next = fn(read())
    if (next.write !== undefined) atomicWriteFileSync(file, JSON.stringify(next.write))
    return next.result
  })
  return {
    read,
    acquire(jobId) {
      return update(row => {
        if (row && Number(row.expiresAt) > now() && !owns(row, jobId)) return { result: false }
        return { write: { ownerPid, ownerId, jobId, expiresAt: now() + ttlMs }, result: true }
      })
    },
    renew(jobId) {
      return update(row => owns(row, jobId) ? { write: { ...row, expiresAt: now() + ttlMs }, result: true } : { result: false })
    },
    owns(jobId) { const row = read(); return owns(row, jobId) && Number(row.expiresAt) > now() },
    release(jobId) { return update(row => owns(row, jobId) ? { write: null, result: true } : { result: false }) },
  }
}
