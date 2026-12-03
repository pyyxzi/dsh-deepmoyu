import { McpClient } from '../../lib/mcp.mjs'

/** Keep transport-only fixtures offline now that ensureMcp starts the handshake eagerly. */
export function stubMcpStart() {
  const original = McpClient.prototype.start
  McpClient.prototype.start = async function () {
    this.proc ||= { stdin: { end() {} }, kill() {} }
  }
  return () => { McpClient.prototype.start = original }
}

/** File-wide guard for suites whose individual cases already replace call(). */
export function offlineMcpStarts(test) {
  let restore
  test.before(() => { restore = stubMcpStart() })
  test.after(() => { restore?.() })
}
