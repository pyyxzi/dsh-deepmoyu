import { existsSync } from 'node:fs'

// Component availability only. Account and channel permissions are separate
// checks at execution and again just before submission.
const present = ['mcp_server.py', 'runtime_guard.py', 'requirements.txt'].every(name =>
  existsSync(new URL('../vendor/bilibili-mcp/' + name, import.meta.url)))
export const platform = Object.freeze({ read: present, write: present })
export const unavailable = Object.freeze({ ok: false, started: false, blocked: true, code: 'PLATFORM_UNAVAILABLE',
  error: '缺少 B 站连接组件，请检查插件安装包并完全重启 DSH。' })

// Keep old choices for reference, but never implicitly reactivate unattended
// tasks or publishing on upgrade. Called under the existing config transaction.
export function migratePlatformSettings(raw, host, defaults) {
  if (!present || raw._platformSettingsVersion === 1) return raw
  const keys = ['autoComment','replyToComments','autoReplyDm','autoMoment','dmMode',
    'scheduleEnabled','peakValley','backgroundWindowStart','backgroundWindowEnd']
  const active = keys.filter(key => (raw[key] ?? host[key]) !== defaults[key])
  const previous = Object.fromEntries(active.map(key => [key, raw[key] ?? host[key]]))
  const touched = Array.isArray(raw._set) ? raw._set : Object.keys(defaults).filter(key =>
    Object.hasOwn(raw, key) && JSON.stringify(raw[key]) !== JSON.stringify(defaults[key]))
  return { ...raw, _platformSettingsVersion: 1,
    ...(active.length ? { _previousPlatformSettings: previous } : {}),
    ...Object.fromEntries(keys.map(key => [key, defaults[key]])), _set: [...new Set([...touched, ...keys])] }
}

// Closed allow-list: newly added role tools need an explicit local review.
const local = new Set(['bili_seen', 'bili_say', 'bili_pace', 'bili_learn', 'bili_soul', 'bili_taste', 'bili_records',
  'bili_curiosity', 'bili_journal', 'bili_status', 'bili_config', 'bili_pv', 'bili_sticker'])
const outgoing = new Set(['bili_reply', 'bili_comment', 'bili_reply_opus', 'bili_dm_reply', 'bili_moment', 'bili_deliver'])
export function allowedTool(name, access) {
  return local.has(name) || (access.read && (!outgoing.has(name) || access.write))
}
const remote = new Set(['run','pet/start','pet/session-new','verify','check','login/start','login/poll','stickers/collect'])
export function requiresConnection(path) { return remote.has(path.slice('/api/bili-duty/'.length)) }
