/** File-versioned projections for display only; never use these for writes or authorization. */
import { statSync } from 'node:fs'

export function fileRevision(file) {
  try {
    const s = statSync(file, { bigint: true, throwIfNoEntry: false })
    if (!s) return 'missing'
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing'
    throw error
  }
}

export function createReadSnapshot(file, read) {
  let cached
  return () => {
    const before = fileRevision(file)
    if (cached?.revision === before) return cached
    const value = read(file)
    const after = fileRevision(file)
    // A concurrent atomic replacement must not cache one version under another's key.
    const result = { revision: before === after ? after : `changed:${before}:${after}`, value }
    cached = before === after ? result : undefined
    return result
  }
}
