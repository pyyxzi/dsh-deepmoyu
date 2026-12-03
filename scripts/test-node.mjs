import { readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const files = readdirSync(resolve(root, 'tests')).filter(name => name.endsWith('.test.mjs')).sort()
if (!files.length) throw new Error('No Node regression tests found')
const options = process.argv.slice(2)
const supplied = flag => options.some(option => option === flag || option.startsWith(flag + '='))
const defaults = [
  ...(!supplied('--test-concurrency') ? ['--test-concurrency=4'] : []),
  ...(!supplied('--test-timeout') ? ['--test-timeout=60000'] : []),
]
const result = spawnSync(process.execPath, ['--test', ...defaults, ...options, ...files.map(name => 'tests/' + name)], { cwd: root, stdio: 'inherit' })
if (result.error) throw result.error
process.exit(result.status ?? 1)
