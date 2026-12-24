import { splitModelRoute, usageTokens } from './model-relay.mjs'
import { runtimeFailure } from './runtime-recovery.mjs'
import { tokenTaskStart, tokenTaskEnd } from './tokens.mjs'

/** Small background tasks share the configured host model without starting another DSH. */
export function createContentModel({ stateDir, getLlm, getRoute, onUsage = () => {}, canRun = () => true,
  beforeRequest = () => {}, onError = () => {}, onSuccess = () => {} }) {
  let disposed = false
  const lanes = new Map()
  const controllers = new Set()
  const interruptible = (promise, signal) => new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason || new Error('CONTENT_CANCELLED')) }
    const cleanup = () => signal.removeEventListener('abort', abort)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
  const complete = request => {
    const run = async () => {
      request.signal?.throwIfAborted()
      if (disposed || !canRun(request.task)) throw Object.assign(new Error('后台内容任务已暂停或达到预算'), { code: 'CONTENT_PAUSED' })
      const route = getRoute(request.task), { provider, model } = splitModelRoute(route)
      if (request.expectedRoute && request.expectedRoute !== route) throw new Error('LEARNING_MODEL_CHANGED')
      await beforeRequest({ task: request.task, route })
      // A lease/budget check may yield. Do not miss a cancellation that arrived
      // before this request's AbortController listener was installed.
      request.signal?.throwIfAborted()
      if (disposed || !canRun(request.task)) throw Object.assign(new Error('后台内容任务已暂停或达到预算'), { code: 'CONTENT_PAUSED' })
      const llm = getLlm()
      if (typeof llm?.prepareCall !== 'function') throw new Error('DSH 模型服务未就绪')
      const controller = new AbortController(), abort = () => controller.abort(request.signal?.reason || new Error('CONTENT_CANCELLED'))
      controllers.add(controller); request.signal?.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => controller.abort(Object.assign(new Error('内容模型请求超时'), { code: 'TIMEOUT' })), 45_000)
      timer.unref?.()
      let ledger, text = '', usage = null, error = null, finished = false, iterator = null
      try {
        ledger = tokenTaskStart(stateDir, { kind: 'background', label: ({ reading: '原句共读', 'social-reply': '回复来信', 'daily-journal': '每日手记', 'learning-review': '学习审核', 'learning-extract': '学习提炼' })[request.task] || '内容整理',
          model: route, budget: request.maxTokens, why: request.task })
        const prepared = await interruptible(llm.prepareCall({ provider, model, maxTokens: request.maxTokens || 1200, temperature: request.task === 'social-reply' ? 0.75 : 0.3 }, controller.signal), controller.signal)
        controller.signal.throwIfAborted()
        if (disposed || !canRun(request.task)) throw new Error('CONTENT_PAUSED')
        iterator = prepared.stream({ ...prepared.config, system: request.system,
          messages: [{ role: 'user', content: [{ type: 'text', text: request.prompt }] }], tools: [], signal: controller.signal })[Symbol.asyncIterator]()
        for (;;) {
          const next = await interruptible(iterator.next(), controller.signal)
          if (next.done) break
          const chunk = next.value
          controller.signal.throwIfAborted()
          if (chunk?.type === 'text-delta') text += String(chunk.text || '')
          if (chunk?.type === 'usage') usage = usageTokens(chunk.usage)
          if (chunk?.type === 'finish' && ['error', 'aborted'].includes(chunk.reason?.kind)) {
            const failure = chunk.reason?.failure || {}
            throw Object.assign(new Error(String(failure.message || '模型任务失败')), { code: failure.code, status: failure.status ?? failure.statusCode })
          }
          if (chunk?.type === 'finish') {
            if (chunk.reason?.kind === 'max-tokens') throw Object.assign(new Error('内容生成被长度限制截断'), { code: 'CONTENT_TRUNCATED' })
            finished = true
          }
          if (text.length > 32000) throw Object.assign(new Error('模型返回超出内容长度限制'), { code: 'CONTENT_TOO_LONG' })
        }
        if (!finished) throw Object.assign(new Error('模型流在完成前断开'), { code: 'RELAY_STREAM_CLOSED' })
        if (!text.trim()) throw Object.assign(new Error('模型没有返回内容'), { code: 'CONTENT_EMPTY' })
        await onSuccess({ task: request.task, route })
        return { text, usage }
      } catch (failure) {
        error = runtimeFailure(failure, request.task)
        const cancelled = controller.signal.aborted && controller.signal.reason?.code !== 'TIMEOUT'
        if (!disposed && !request.signal?.aborted && !cancelled) await onError(error, { task: request.task, route })
        throw Object.assign(new Error(error.message), error)
      } finally {
        clearTimeout(timer); request.signal?.removeEventListener('abort', abort); controllers.delete(controller)
        if (iterator && (error || controller.signal.aborted)) {
          // An adapter which ignores AbortSignal must not hold the lane open
          // through a hanging return(), but cooperative generators can clean up.
          try { Promise.resolve(iterator.return?.()).catch(() => {}) } catch { /* preserve the request failure */ }
        }
        try { if (usage) await onUsage(usage) } finally {
          if (ledger) tokenTaskEnd(stateDir, ledger.id, { stopReason: error ? 'error' : 'complete', code: error ? 1 : 0,
            ...(usage ? { tokens: usage } : { unknownRequests: 1 }) })
        }
      }
    }
    // Learning, journal and incoming replies have separate bounded lanes. A slow
    // diary never consumes the reply task's timeout while it waits in a shared queue.
    const lane = request.task.startsWith('learning-') ? 'learning' : request.task === 'daily-journal' ? 'journal' : 'social'
    const result = (lanes.get(lane) || Promise.resolve()).then(run, run)
    lanes.set(lane, result.catch(() => {}))
    return result
  }
  const cancelActive = () => { for (const controller of controllers) controller.abort(Object.assign(new Error('CONTENT_STOPPED'), { code: 'ABORTED' })) }
  return { complete, cancelActive, dispose() { disposed = true; cancelActive() } }
}
