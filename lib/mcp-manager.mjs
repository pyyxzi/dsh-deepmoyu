const retireClient = client => client?.stop?.()
const retireEntry = entry => {
  if (!entry || entry.retired) return
  entry.retired = true
  retireClient(entry.client)
}

/** Own one MCP client per runtime-key generation and retire superseded workers. */
export function createMcpManager({ getKey, createClient }) {
  if (typeof getKey !== 'function' || typeof createClient !== 'function') throw new TypeError('MCP manager requires getKey and createClient')
  let current = null
  let disposed = false

  const stop = () => {
    const previous = current
    current = null
    retireEntry(previous)
  }

  return {
    get current() { return current?.client ?? null },
    get key() { return current?.key ?? '' },

    // Publish the client and begin its handshake synchronously. This matters
    // because a runtime-key change can happen between ensureMcp() and call();
    // the old handle must already be startable so stop() can retire that child.
    ensure() {
      if (disposed) throw Object.assign(new Error('MCP manager is disposed'), { code: 'MCP_MANAGER_DISPOSED' })
      const key = String(getKey())
      if (current?.key === key && (current.starting || current.client.running)) return current.promise

      const next = { key, client: createClient(key), promise: null, starting: true, retired: false }
      const previous = current
      current = next
      retireEntry(previous)
      let started
      try { started = next.client.start() }
      catch (error) { started = Promise.reject(error) }
      next.promise = Promise.resolve(started).then(() => {
        next.starting = false
        if (disposed || current !== next || String(getKey()) !== key) {
          retireEntry(next)
          throw Object.assign(new Error('MCP client superseded during startup'), { code: 'MCP_CLIENT_SUPERSEDED' })
        }
        return next.client
      }).catch(error => {
        next.starting = false
        if (current === next) current = null
        retireEntry(next)
        throw error
      })
      return next.promise
    },

    stop,

    dispose() {
      if (disposed) return
      disposed = true
      stop()
    },
  }
}
