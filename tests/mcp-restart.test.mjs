import { test } from 'node:test'
import assert from 'node:assert/strict'
import { McpClient } from '../lib/mcp.mjs'

test('stop() clears the pending handshake so the client does not reuse a dead start', () => {
  const client = new McpClient({ command: process.execPath, args: ['-e', '0'], cwd: process.cwd(), log: () => {} })
  client.starting = Promise.resolve() // model a prior start promise left behind by a stopped process
  client.proc = { kill() {} }
  client.stop()
  assert.equal(client.starting, null)
  assert.equal(client.running, false)
})
