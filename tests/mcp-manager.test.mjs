import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpManager } from '../lib/mcp-manager.mjs'
import { McpClient } from '../lib/mcp.mjs'

const SERVER = `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const tag = process.env.MCP_TAG
appendFileSync(process.env.STARTS_FILE, tag + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.id === undefined) return
  const result = message.method === 'initialize'
    ? { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fixture', version: tag } }
    : { content: [{ type: 'text', text: JSON.stringify({ ok: true, tag }) }] }
  const respond = () => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n')
  if (message.method === 'initialize' && process.env.DELAY_INIT === '1') setTimeout(respond, 5000)
  else respond()
})
`

const lines = file => readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean)
const until = async (condition, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for fixture process')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
const waitForExit = async process => {
  if (!process || process.exitCode !== null || process.signalCode !== null) return
  await once(process, 'exit')
}

const createClient = (root, key, { delayFirst = false } = {}) => new McpClient({
  command: process.execPath,
  args: ['--input-type=module', '-e', SERVER],
  cwd: root,
  env: { STARTS_FILE: join(root, 'starts.txt'), MCP_TAG: key,
    DELAY_INIT: delayFirst && key === 'v1' ? '1' : '0' },
  log: () => {},
})
function fixture(root, getKey, options = {}) {
  return createMcpManager({ getKey, createClient: key => createClient(root, key, options) })
}

test('concurrent first tool calls share one MCP client and one child process', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-manager-single-flight-'))
  const manager = fixture(root, () => 'v1')
  let child
  try {
    const first = manager.ensure()
    const second = manager.ensure()
    assert.equal(first, second)
    const [firstClient, secondClient] = await Promise.all([first, second])
    assert.equal(firstClient, secondClient)
    child = firstClient.proc
    const [a, b] = await Promise.all([firstClient.call('ping'), secondClient.call('ping')])
    assert.deepEqual([a.tag, b.tag], ['v1', 'v1'])
    assert.deepEqual(lines(join(root, 'starts.txt')), ['v1'])
  } finally {
    manager.dispose()
    await waitForExit(child)
    rmSync(root, { recursive: true, force: true })
  }
})

test('a script-key change retires an in-flight client before the replacement starts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-manager-key-change-'))
  writeFileSync(join(root, 'starts.txt'), '', 'utf8')
  let key = 'v1'
  const created = []
  const manager = createMcpManager({
    getKey: () => key,
    createClient(value) { const client = createClient(root, value, { delayFirst: true }); created.push({ key: value, client }); return client },
  })
  let replacementChild
  try {
    const oldPromise = manager.ensure()
    // Attach a rejection handler before invalidating the generation; the old
    // handshake is intentionally cancelled by the key change.
    const oldOutcome = oldPromise.then(value => ({ value }), error => ({ error }))
    await until(() => lines(join(root, 'starts.txt')).includes('v1'))
    const old = created[0].client
    const oldChild = old.proc
    key = 'v2'
    const currentPromise = manager.ensure()
    assert.notEqual(manager.current, old)
    assert.equal(old.proc, null, 'retiring the previous generation must stop its child immediately')
    const oldResult = await oldOutcome
    assert.ok(oldResult.error instanceof Error)
    assert.match(oldResult.error.message, /已停止|exit|superseded/i)
    await waitForExit(oldChild)
    const current = await currentPromise
    replacementChild = current.proc
    assert.deepEqual(await current.call('ping'), { ok: true, tag: 'v2' })
    assert.deepEqual(lines(join(root, 'starts.txt')), ['v1', 'v2'])
  } finally {
    manager.dispose()
    await waitForExit(replacementChild)
    rmSync(root, { recursive: true, force: true })
  }
})

test('dispose retires the current client and prevents accidental resurrection', async () => {
  const retired = []
  let key = 'one'
  const manager = createMcpManager({
    getKey: () => key,
    createClient: value => ({ value, running: true, start: async () => {}, stop() { retired.push(value); this.running = false } }),
  })
  const starting = manager.ensure()
  manager.dispose()
  await assert.rejects(starting, /superseded/i)
  assert.deepEqual(retired, ['one'])
  assert.throws(() => manager.ensure(), /disposed/i)
  key = 'two'
  assert.equal(manager.current, null)
  assert.equal(manager.key, '')
  assert.equal(manager.current, null, 'disposed startup must not resolve a client')
})
