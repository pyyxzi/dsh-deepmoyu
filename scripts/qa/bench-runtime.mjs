/** Local backend soak. Run directly in a fresh Node process, without a real DSH profile.
 * node scripts/qa/bench-runtime.mjs --duration=8h --mode=mixed --sample=30s > soak.json
 * node scripts/qa/bench-runtime.mjs --duration=15s --poll=250ms --sample=1s --mode=active
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const millis = (str, min, max) => {
  const parsed = /^(\d+)(ms|s|m|h)$/.exec(str)
  const value = parsed && Number(parsed[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000 })[parsed[2]]
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('INVALID_INTERVAL')
  return value
}
function options() {
  const { values } = parseArgs({ options: {
    duration: { type: 'string', default: '30s' }, mode: { type: 'string', default: 'mixed' },
    sample: { type: 'string' }, poll: { type: 'string' }, help: { type: 'boolean' },
  } })
  if (values.help) return null
  const durationMs = millis(values.duration, 1000, 86400000)
  const sampleMs = millis(values.sample || (durationMs >= 600000 ? '30s' : '1s'), 250, durationMs)
  const pollMs = values.poll ? millis(values.poll, 100, 3600000) : null
  if (!['idle','active','hidden','mixed'].includes(values.mode)) throw new Error('INVALID_MODE')
  if (durationMs / sampleMs > 10000 || (pollMs && durationMs / pollMs > 20000)) throw new Error('TOO_MANY_SAMPLES')
  return { durationMs, mode: values.mode, sampleMs, pollMs }
}

const round = n => Math.round(n * 1000) / 1000
const rss = () => process.memoryUsage.rss() / 1048576
const stats = data => {
  const sorted = [...data].sort((a,b) => a - b)
  const q = p => sorted.length ? round(sorted[Math.ceil(p * sorted.length) - 1]) : null
  return { n: sorted.length, p50: q(.5), p95: q(.95), max: q(1) }
}
const cpuPercent = (base, elapsed) => {
  const { user, system } = process.cpuUsage(base)
  return round((user + system) / (10 * Math.max(elapsed, .001)))
}

// This is a standalone CLI. Install before importing the plugin so ESM named
// imports also use these guards. Attempts fail the run even if caught upstream.
function isolate(root, attempts) {
  for (const key of Object.keys(process.env)) {
    if (/^(DSH_|DEEPSEEK_|BILI_|DAFEIYU_|DEEPMOYU_)/i.test(key)) delete process.env[key]
  }
  Object.assign(process.env, { DSH_HOME: root, HOME: root, USERPROFILE: root, APPDATA: root,
    LOCALAPPDATA: root, DAFEIYU_STICKER_DIR: join(root, 'stickers') })
  process.chdir(root)
  const deny = name => () => { attempts[name]++; throw new Error('ISOLATION_GUARD') }
  const require = createRequire(import.meta.url)
  const cp = require('node:child_process')
  for (const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) cp[key] = deny('subprocess')
  cp.ChildProcess.prototype.spawn = deny('subprocess')
  globalThis.fetch = deny('network')
  require('node:net').Socket.prototype.connect = deny('network')
  // The host may create an ephemeral loopback model relay. No client connections are allowed.
  const servers = new Set(), prototype = require('node:net').Server.prototype, listen = prototype.listen
  prototype.listen = function (port, host, ...args) {
    if (port !== 0 || host !== '127.0.0.1') return deny('network')()
    servers.add(this)
    return listen.call(this, port, host, ...args)
  }
  require('node:dgram').createSocket = deny('network')
  syncBuiltinESMExports()
  return servers
}

// Also count unref'ed timers, which process.getActiveResourcesInfo() omits.
function trackTimers() {
  const open = new Map()
  for (const kind of ['Interval','Timeout','Immediate']) {
    const start = globalThis['set' + kind], stop = globalThis['clear' + kind]
    globalThis['set' + kind] = (fn, ...args) => {
      const h = start(function (...values) {
        if (kind !== 'Interval') open.delete(h)
        return fn.apply(this, values)
      }, ...args)
      open.set(h, { stop, kind })
      return h
    }
    globalThis['clear' + kind] = h => { open.delete(h); stop(h) }
  }
  return () => {
    const left = { Interval: 0, Timeout: 0, Immediate: 0 }
    for (const [h, { stop, kind }] of open) { left[kind]++; stop(h) }
    open.clear()
    return left
  }
}

function fakeHost(root, cleanup, attempts) {
  let handle
  const listeners = new Set()
  const services = { dshHomePath: (...parts) => join(root, ...parts), agents: { list: () => [] },
    llm: { listProviders: () => [], prepareCall() { attempts.model++; throw new Error('MODEL_UNEXPECTED') } } }
  const ctx = {
    get: key => services[key], logger: { info() {}, warn() {} }, settings: { describe: () => [] },
    tools: { register() { attempts.globalTool++; throw new Error('ROOT_TOOL_UNEXPECTED') } },
    on(event, fn) { listeners.add(fn); return () => listeners.delete(fn) },
    effect(install) {
      const resource = install()
      if (typeof resource === 'function') cleanup.push(resource)
      else if (resource?.dispose) cleanup.push(() => resource.dispose())
    },
    webServer: { register(route) { handle = route.handler; return { dispose() { handle = null } } } },
  }
  let rev
  const status = async () => {
    const req = Object.assign(new EventEmitter(), { method: 'GET', headers: {}, destroy() {},
      url: '/api/bili-duty/status' + (rev ? '?rev=' + encodeURIComponent(rev) : '') })
    let code, body
    const start = performance.now()
    await handle(req, { writeHead(value) { code = value }, end(value) { body = value } })
    const elapsed = performance.now() - start
    if (code !== 200) throw new Error('STATUS_FAILED')
    const row = JSON.parse(body)
    if (!row.ok || !row.rev || (row.unchanged && rev !== row.rev)) throw new Error('INVALID_STATUS')
    if (!row.unchanged && (row.health?.platform?.read !== true || row.health?.platform?.write !== true
      || row.config.autoComment || row.config.autoReplyDm || row.config.replyToComments || row.config.scheduleEnabled
      || row.health?.paused !== true || row.health?.errors?.length || row.tokensTotal !== 0)) throw new Error('UNEXPECTED_ACTIVITY')
    rev = row.rev
    return { elapsed, kind: row.unchanged ? 'unchanged' : 'full' }
  }
  return { ctx, status, listeners: () => listeners.size }
}

async function soak(cfg, result) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'deepmoyu-runtime-'))
  const cwd = process.cwd(), cleanup = []
  const abort = new AbortController(), cancel = () => abort.abort()
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel)
  let host, clearTimers, servers
  try {
    const home = join(root, 'bili-duty'); mkdirSync(home)
    writeFileSync(join(home, 'config.json'), JSON.stringify({ idleChatter: false, pvAuto: false,
      autoComment: true, replyToComments: true, autoReplyDm: true, inboxAutoReply: true, scheduleEnabled: true }))
    writeFileSync(join(home, 'state.json'), JSON.stringify({ tokensTotal: 0, padding: 'x'.repeat(1700000) }))
    servers = isolate(root, result.attempts)
    host = fakeHost(root, cleanup, result.attempts)
    const baseline = rss()
    result.preImportRssMiB = round(baseline)
    const cold = performance.now()
    const { apply } = await import('../../index.js')
    clearTimers = trackTimers()
    apply(host.ctx, {})
    result.loadMs = round(performance.now() - cold)
    const latencies = { full: [], unchanged: [], hotFull: [] }, samples = []
    const start = performance.now(), cpu = process.cpuUsage()
    let lastCpu = cpu, lastSample = 0, nextPoll = 0, nextSample = cfg.sampleMs, lastPhase
    const phases = cfg.mode === 'mixed' ? ['idle', 'active', 'hidden'] : [cfg.mode]
    const phasesMs = cfg.durationMs / phases.length
    const counts = { idle: 0, active: 0, hidden: 0 }
    for (;;) {
      const now = performance.now() - start
      const i = Math.min(phases.length - 1, Math.floor(now / phasesMs)), phase = phases[i]
      if (now >= nextSample || now >= cfg.durationMs || abort.signal.aborted) {
        samples.push({ at: round(now / 1000), phase, cpu: cpuPercent(lastCpu, now - lastSample), rss: round(rss()) })
        lastSample = now; lastCpu = process.cpuUsage(); nextSample = now + cfg.sampleMs
      }
      if (now >= cfg.durationMs || abort.signal.aborted) break
      if (phase !== lastPhase) { lastPhase = phase; nextPoll = phase === 'hidden' ? Infinity : now }
      if (now >= nextPoll) {
        const { elapsed, kind } = await host.status()
        if (kind === 'full' && latencies.full.length) latencies.hotFull.push(elapsed)
        latencies[kind].push(elapsed); counts[phase]++
        nextPoll = now + (cfg.pollMs ?? (phase === 'idle' ? 30000 : 5000))
      }
      const waitMs = Math.min(nextSample, nextPoll, phasesMs * (i + 1)) - (performance.now() - start)
      try { await delay(Math.max(1, Math.ceil(waitMs)), undefined, { signal: abort.signal }) }
      catch (err) { if (!abort.signal.aborted) throw err }
    }
    const elapsed = performance.now() - start
    const meanCpu = cpuPercent(cpu, elapsed)
    const measured = samples.map(x => x.rss), seconds = elapsed / 1000
    const early = samples.filter(x => x.at > 60 && x.at <= 3660).map(x => x.rss)
    const late = samples.filter(x => x.at > seconds - 3600).map(x => x.rss)
    Object.assign(result, { cancelled: abort.signal.aborted, seconds: round(seconds), counts,
      statusMs: { full: stats(latencies.full), hotFull: stats(latencies.hotFull), unchanged: stats(latencies.unchanged) },
      processCpuPercentOneCore: meanCpu, rssMiB: stats(measured), peakSampleIncreaseMiB: round(Math.max(...measured) - baseline),
      hourlyMedianGrowthMiB: seconds >= 7260 && early.length && late.length ? round(stats(late).p50 - stats(early).p50) : null,
      samples })
  } finally {
    for (const off of cleanup.reverse()) { try { await off() } catch { result.cleanupErrors++ } }
    await delay(30)
    result.pendingTimers = clearTimers?.()
    result.pendingListeners = host?.listeners()
    result.localRelayCount = servers?.size
    result.pendingServers = 0
    for (const server of servers || []) if (server.listening) { result.pendingServers++; server.close() }
    process.off('SIGINT', cancel); process.off('SIGTERM', cancel)
    process.chdir(cwd)
    if (dirname(root) !== realpathSync(tmpdir()) || !basename(root).startsWith('deepmoyu-runtime-')) throw new Error('TEMP_CLEANUP_REFUSED')
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 75 })
    result.cleaned = true
  }
}

const report = { synthetic: true, node: process.version, attempts: { network: 0, subprocess: 0, model: 0, globalTool: 0 }, cleanupErrors: 0 }
try {
  report.config = options()
  if (!report.config) console.log('node scripts/qa/bench-runtime.mjs [--duration=30s|8h] [--mode=idle|active|hidden|mixed] [--sample=1s] [--poll=250ms]')
  else {
    await soak(report.config, report)
    report.ok = !report.cancelled && !report.cleanupErrors && !report.pendingListeners && !report.pendingServers && !report.localRelayCount
      && !Object.values(report.pendingTimers).some(Boolean)
      && !Object.values(report.attempts).some(Boolean)
    if (!report.ok) process.exitCode = report.cancelled ? 130 : 1
  }
} catch (err) {
  report.ok = false
  report.error = /^[A-Z_]+$/.test(err.message) ? err.message : 'PROBE_FAILED'
  process.exitCode = 1
} finally {
  if (report.config || report.error) console.log(JSON.stringify(report))
}
