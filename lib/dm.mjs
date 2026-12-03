/** Shared eligibility for genuine incoming private messages.
 * All human messages are eligible by default, including old and unfamiliar
 * conversations. Explicit user policies may constrain followers or age.
 * Empty string is the only allow signal; pacing and durable work live elsewhere.
 * No network/storage mutation; exact IDs and successful-send dedupe stay mandatory.
 */
import { normalizeId, readableId } from './ids.mjs'

// Zero means unlimited; old age policy is available only by explicit configuration.
export const DM_STALE_DAYS = 0

/**
 * 判重账本（`state.json` 的 `dmReplied`）最多记多少条。
 * 一条 = 回过的一条私信，1000 条已经远超正常人一辈子的私信量；
 * 上限存在的意义只是**防止账本无限长**（老账本里还有早期版本写进去的垃圾键）。
 * 超了按记录时间砍最早的 —— 砍掉的只是"很久以前回过的"，不影响近期判重。
 */
export const DM_LEDGER_MAX = 1000

/** 把各种可能的值收敛成一个"能当数字用"的非负数（NaN / 负数 / 字符串都在这里归零） */
const toCount = (v) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * 这一条私信该不该回。
 *
 * @param {object} it     `bili_dm_list` 的一条：
 *                        `{ uid, name, said, msg_seqno, time, time_str, days_ago, unread, is_follow }`
 * @param {object} cfg    配置（只认 `dmReplyFollowedOnly`）
 * @param {object} [was]  判重结果：账本里已经有这个 msg_seqno 时传 `{ at }`（回过的时刻，可能为空）
 * @returns {string} 空串 = 可以回；非空 = 给模型看的中文理由
 *
 * ⚠️ 2026-10-21（使用者原话）：「也不用限制他每天能回多少句」
 *    ⇒ **每人每天的条数上限整个删掉了**。这里再也没有「额度」这个概念 ——
 *      想回几条回几条，唯一拦着的是「这条回过了」「陌生人不回」「晾太久」，
 *      剩下的交给 `lib/pace.mjs` 的出手节奏（那是防风控，不是配额）。
 *
 * 判据顺序（**改动前想清楚为什么**）：
 *   ① 回过了    —— 永久事实，换一天也不会变，最先说模型才不会反复试。
 *   ② 陌生人    —— 设置里开着「只回我关注的人」而对方不在关注列表。
 *   ③ 晾太久    —— 放最后：`days_ago` 是上游算出来的，可能缺失/算错，
 *                  误判成"太旧"会让一条本来能回的消息被永久跳过 ⇒ 宁可最后才拦。
 */
export const dmSkipReason = (it, cfg, was) => {
  const item = it && typeof it === 'object' ? it : {}
  const conf = cfg && typeof cfg === 'object' ? cfg : {}
  try {
    normalizeId(item.uid, { allowZero: false })
    normalizeId(item.msg_seqno, { allowZero: false })
  } catch {
    return '这条私信的 uid/msg_seqno 缺失、无效或是不安全的 number —— 不猜测收件人或回复对象。'
  }

  /* ① 判重：同一个 `msg_seqno` 只回一次。
   * 私信判重是"一次来往回一条" —— 对方再发新的就是新的 seqno，账本不会挡。
   * 文案里必须带上 seqno：模型照着它才知道"是这条回过了"，换下一条去回。 */
  if (was && typeof was === 'object') {
    const seq = String(item.msg_seqno ?? '')
    const at = String(was.at || '')
    return `这条私信（msg_seqno=${seq}）${at ? `在 ${at} ` : ''}已经回过了 —— 不用再回一遍。`
      + '换下一条 `can_reply=true` 的。'
  }

  /* ② 仅本人显式开启时限制关注关系。
   * `is_follow` 缺失时按"没关注"处理：宁可少回一条，也不拿使用者的号去回陌生人。
   * 开关关掉（`dmReplyFollowedOnly` 为假）就整条跳过 —— 测试里"关掉 ⇒ 陌生人也放行"钉着这点。 */
  if (conf.dmReplyFollowedOnly === true && !item.is_follow) {
    return '这人你没关注（设置里开着「只回我关注的人」）—— 陌生私信一律不回，别把私信当聊天通道。'
  }

  /* ③ 年龄限制须明确配置；0 或缺省代表不限天数。 */
  const configuredDays = Number(conf.dmReplyMaxAgeDays ?? DM_STALE_DAYS)
  if (Number.isFinite(configuredDays) && configuredDays > 0 && item.days_ago !== undefined && item.days_ago !== null) {
    const days = Number(item.days_ago)
    if (Number.isFinite(days) && days > configuredDays) {
      return `这条私信距今 ${Math.floor(days)} 天，超过本人设置的 ${configuredDays} 天回复范围`
        + '；保留为待处理，不标记成已回复。'
    }
  }

  return ''
}

/**
 * 记一笔判重账本。返回**新对象**，不改入参。
 *
 * @param {Record<string, object>} ledger  `state.json` 的 `dmReplied`
 * @param {string} key   判重钥匙（宿主传 `dm:<seqno>`，老账本里是裸 seqno）
 * @param {object} rec   `{ uid, at, seqno }`
 * @returns {Record<string, object>}
 *
 * ⚠️ 钥匙是 `'0'` 或空 ⇒ **不记**。seqno=0 表示"没填"，记下去会让同一个"0"把
 *   所有没填 seqno 的私信认成同一条（要么全挡、要么账本被垃圾键填满），
 *   而且下次真的回了别人也查不出来。宁可漏记，也不写垃圾。
 */
export const dmRemember = (ledger, key, rec) => {
  const next = { ...(ledger && typeof ledger === 'object' && !Array.isArray(ledger) ? ledger : {}) }
  const k = typeof key === 'string' ? key.trim() : ''
  const match = /^dm:([0-9]+):([0-9]+)$/.exec(k)
  if (!match) return next
  const uid = readableId(match[1], { allowZero: false })
  const seq = readableId(match[2], { allowZero: false })
  if (!uid || !seq) return next
  if ((rec?.uid !== undefined && readableId(rec.uid, { allowZero: false }) !== uid)
      || (rec?.msg_seqno !== undefined && readableId(rec.msg_seqno, { allowZero: false }) !== seq)
      || (rec?.seqno !== undefined && readableId(rec.seqno, { allowZero: false }) !== seq)) return next
  next[`dm:${uid}:${seq}`] = { ...rec, uid, msg_seqno: seq }
  const keys = Object.keys(next)
  if (keys.length > DM_LEDGER_MAX) {
    // 按记录时间砍最早的。没 `at` 的排最后（`'9999'`）⇒ 它们最晚被砍，优先保住。
    keys
      .sort((a, b) => String(next[a]?.at || '9999').localeCompare(String(next[b]?.at || '9999')))
      .slice(0, keys.length - DM_LEDGER_MAX)
      .forEach((x) => delete next[x])
  }
  return next
}

/**
 * 今天回过这个人几条。**跨天自动归零** —— 这就是"每人每天"的落地点。
 *
 * @param {object} state 整份 `state.json`（只读 `dmPerUser`）
 * @param {number|string} uid 对方 UID
 * @param {string} day   今天的 key（宿主传 `dayKey()`，形如 `2026-10-20`）
 * @returns {number}
 *
 * 为什么把 `day` 当参数而不是在这里取当前日期：纯函数才能被离线测试钉住
 * （`devtools/check-dm.cjs` ⑦ 就是拿固定的两天验跨天归零）。
 */
export const dmSentToday = (state, uid, day) => {
  const book = state && typeof state === 'object' ? state.dmPerUser : null
  if (!book || typeof book !== 'object' || Array.isArray(book)) return 0
  const rec = book[String(uid)]
  if (!rec || typeof rec !== 'object') return 0
  // 记录的日期对不上 ⇒ 是昨天（或更早）的计数，今天从 0 开始
  if (String(rec.day ?? '') !== String(day ?? '')) return 0
  return toCount(rec.n)
}
