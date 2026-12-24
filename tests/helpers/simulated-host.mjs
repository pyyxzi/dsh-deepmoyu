// Already configured synthetic profiles. Production entry point and guards,
// with the network/model boundary stubbed by individual test fixtures.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { apply as mount } from '../../index.js'

export function apply(ctx, config) {
  const dir = ctx.get('dshHomePath')('bili-duty')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'config.json'), control = join(dir, 'autonomy-control.json')
  const cfg = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  if (!cfg._platformSettingsVersion) writeFileSync(file, JSON.stringify({ ...cfg, _platformSettingsVersion: 1 }))
  if (!existsSync(control)) writeFileSync(control, JSON.stringify({ paused: false }))
  return mount(ctx, config)
}
