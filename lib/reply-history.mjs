/** Short-lived public reply context. Permanent target receipts remain in the send guard. */
import { join } from 'node:path'
import { readableId } from './ids.mjs'
import { replyDuplicateCheck } from './comment.mjs'
import { readJsonFileSync, atomicWriteFileSync, withFileLockSync } from './record-storage.mjs'

const MAX_ROWS = 256
const MAX_AGE = 24 * 60 * 60 * 1000
const decimal = value => readableId(value, { allowZero: false })
const containerOf = target => target?.kind === 'opus' && decimal(target.opus_id)
  ? `opus:${decimal(target.opus_id)}` : target?.kind === 'video' && /^BV[0-9A-Za-z]{10}$/.test(target.bvid || '')
    ? `video:${target.bvid}` : ''

export function createReplyHistory(stateDir, { now = Date.now } = {}) {
  const file = join(stateDir, 'reply-history.json')
  const read = () => {
    const data = readJsonFileSync(file, { schema: 1, rows: [] }, { maxBytes: 1024 * 1024 })
    if (data?.schema !== 1 || !Array.isArray(data.rows)) throw new Error('REPLY_HISTORY_CORRUPT')
    return data
  }
  const current = at => read().rows.filter(row => Number(row.at) > at - MAX_AGE && Number(row.at) <= at)
    .slice(-MAX_ROWS)
  const scoped = (target, at) => {
    const container = containerOf(target)
    return container ? current(at).filter(row => row.container === container) : []
  }
  return {
    file,
    check(target) {
      const uid = decimal(target?.uid)
      for (const row of scoped(target, now())) {
        const checked = replyDuplicateCheck(target.text, [row.text], { minLength: uid && row.uid === uid ? 6 : 12 })
        if (!checked.ok) return checked
      }
      return { ok: true }
    },
    recent(target, { limit = 4 } = {}) {
      const count = Math.max(0, Math.min(12, Math.trunc(Number(limit) || 0)))
      return count ? scoped(target, now()).slice(-count).reverse().map(row => row.text) : []
    },
    remember(target) {
      const container = containerOf(target), rpid = decimal(target?.rpid)
      const text = typeof target?.text === 'string' ? target.text.trim().slice(0, 300) : ''
      if (!container || !rpid || !text) return { skipped: true }
      return withFileLockSync(file, () => {
        const at = now(), rows = current(at), key = `${container}:${rpid}`
        if (rows.some(row => row.key === key)) return { duplicate: true }
        rows.push({ key, container, uid: decimal(target.uid), text, at })
        atomicWriteFileSync(file, JSON.stringify({ schema: 1, rows: rows.slice(-MAX_ROWS) }) + '\n')
        return { ok: true }
      })
    },
  }
}
