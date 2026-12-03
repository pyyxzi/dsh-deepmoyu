/** Per-run nudges for visible conversation. Stores counters and times, never message bodies. */
const REMINDER_AFTER_MS = 60_000
const REMINDER_AFTER_TOOLS = 3
const isOwner = value => value !== null && (typeof value === 'object' || typeof value === 'function')

function hasVisibleSpeech(message) {
  return Array.isArray(message?.content) && message.content.some(block => {
    if (block?.type !== 'text' || typeof block.text !== 'string') return false
    const visible = block.text
      .replace(/<(thinking|analysis)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
      // An unfinished reasoning block is not a visible progress update either.
      .replace(/<(?:thinking|analysis)\b[^>]*>[\s\S]*$/gi, '')
      .replace(/<[^>]*>/g, '')
      .trim()
    return visible.length > 0
  })
}

export function createConversationProgress({ now = Date.now } = {}) {
  const owners = new WeakMap()
  const start = owner => {
    if (!isOwner(owner)) return false
    if (!owners.has(owner)) owners.set(owner, { startedAt: now(), lastSpokeAt: null, tools: 0 })
    return true
  }
  return {
    start,
    tool(owner) {
      if (!start(owner)) return
      owners.get(owner).tools++
    },
    spoke(owner, message) {
      if (!hasVisibleSpeech(message) || !start(owner)) return
      const state = owners.get(owner)
      state.lastSpokeAt = now()
      state.tools = 0
    },
    hint(owner, { active, custom = false } = {}) {
      if (!active || !isOwner(owner)) return ''
      const state = owners.get(owner)
      if (!state) return ''
      const opening = state.lastSpokeAt === null && state.tools === 0
      const due = state.tools >= REMINDER_AFTER_TOOLS && now() - (state.lastSpokeAt ?? state.startedAt) >= REMINDER_AFTER_MS
      if (!opening && !due) return ''
      const voice = custom ? '完全按已保存的自定义人格表达，不混入默认口吻。' : '按当前全局人格，用自然、简短的中文和使用者接话。'
      return '【可见接话提醒】' + voice
        + (opening ? '开始刷之前，先用一句普通助手消息告诉使用者现在准备做什么。' : '已经连续处理了一阵工具，请用一句普通助手消息分享眼下真实的进展或反应，再继续刷。')
        + '普通助手消息会显示在当前会话；不要只调用 bili_say 代替发言。只说已经确认的事实，不输出思考过程、分析草稿或 thinking/analysis 标签，不逐条复述工具回执。'
    },
    delete(owner) {
      return isOwner(owner) ? owners.delete(owner) : false
    },
  }
}
