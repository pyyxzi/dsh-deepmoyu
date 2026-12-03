/** Exercise the installed host's unchanged runtime-context projection with in-memory sessions.
 * This loads no host services and makes no provider, account or network calls.
 * Run: node scripts/qa/check-prompt-context.cjs
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { discoverHostArchive } = require('./host-archive.cjs')
const archiveFS = (() => { try { return require('original-fs') } catch { return fs } })()

const archive = discoverHostArchive()
if (!archive) {
  console.log('SKIP prompt-context: installed DSH archive was not found; set DSH_HOST_ASAR to run the real-host projection gate.')
  process.exit(0)
}

function readHostSource(modulePath) {
  const fd = archiveFS.openSync(archive, 'r')
  try {
    const prefix = Buffer.alloc(16)
    assert.equal(archiveFS.readSync(fd, prefix, 0, 16, 0), 16, 'read the complete archive prefix')
    const jsonSize = prefix.readUInt32LE(12)
    assert.ok(jsonSize > 0 && jsonSize <= 32 * 1024 * 1024, 'bounded archive header')
    const packed = Buffer.alloc(jsonSize)
    assert.equal(archiveFS.readSync(fd, packed, 0, jsonSize, 16), jsonSize, 'read the complete archive header')
    let entry = JSON.parse(packed.toString('utf8'))
    for (const part of modulePath.split('/')) {
      entry = entry.files?.[part]
      assert.ok(entry, `installed host contains ${modulePath}`)
    }
    if (entry.unpacked) return archiveFS.readFileSync(path.join(archive + '.unpacked', ...modulePath.split('/')), 'utf8')
    assert.ok(Number.isSafeInteger(entry.size) && entry.size > 0 && entry.size <= 8 * 1024 * 1024, 'bounded source size')
    assert.match(String(entry.offset), /^\d+$/, 'packed source has a byte offset')
    const bytes = Buffer.alloc(entry.size)
    assert.equal(archiveFS.readSync(fd, bytes, 0, bytes.length, 8 + prefix.readUInt32LE(4) + Number(entry.offset)), bytes.length, 'read the complete host module')
    return bytes.toString('utf8')
  } finally { archiveFS.closeSync(fd) }
}

const loopSource = readHostSource('node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js')
const regionStart = loopSource.indexOf('//#region lib/types/runtime-context.js')
assert.ok(regionStart >= 0, 'installed host exposes its runtime-context implementation')
const regionEnd = loopSource.indexOf('//#endregion', regionStart)
assert.ok(regionEnd > regionStart, 'runtime-context region is complete')
const region = loopSource.slice(regionStart, regionEnd)
const classStart = region.indexOf('var RuntimeContextProjection = class {')
assert.ok(classStart >= 0, 'installed host has RuntimeContextProjection')
const classEnd = region.indexOf('\n};', classStart)
assert.ok(classEnd > classStart, 'runtime-context class is complete')
const classSource = region.slice(classStart, classEnd + '\n};'.length)
const constant = name => {
  const match = region.match(new RegExp(`^const ${name} = (.+);$`, 'm'))
  assert.ok(match, `installed host defines ${name}`)
  return JSON.parse(match[1])
}
const SOURCE = constant('SOURCE'), CLEARED = constant('CLEARED')

let messageId = 0, checks = 0
const ok = (condition, label) => { assert.ok(condition, label); checks++ }
const equal = (actual, expected, label) => { assert.strictEqual(actual, expected, label); checks++ }
const deepFreeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}
// The class body is the exact installed source. Only its dependency bindings are synthetic.
const RuntimeContextProjection = new Function('SOURCE', 'CLEARED', 'eventsNewestFirst', 'isOwned', 'textOf',
  'isReplacementSurfaceEvent', 'createUserMessage', `${classSource}\nreturn RuntimeContextProjection;`)(
  SOURCE, CLEARED,
  session => [...session.events].reverse(),
  message => message.source.kind === SOURCE,
  message => message.content.length === 1 && message.content[0]?.type === 'text' ? message.content[0].text : undefined,
  event => event.surfaceOp?.op === 'replace',
  input => deepFreeze({ id: `context-fixture-${++messageId}`, role: 'user', ...input }),
)

const listeners = new Set()
const ctx = { on(name, fn) { equal(name, 'session/event', 'projection subscribes only to session events'); listeners.add(fn); return () => listeners.delete(fn) } }
function session(id) {
  const events = [], surface = { nodes: [] }
  return { id, events, surface,
    snapshotEvents: () => [...events],
    // This is only a synthetic append harness. The host class itself never commits messages.
    append(type, data) {
      const event = deepFreeze({ seq: events.length, type, data, surfaceOp: 'append' })
      events.push(event); surface.nodes.push(event.seq)
      for (const fn of listeners) fn(this, event)
      return event
    },
  }
}
const first = session('first'), second = session('second')
const message = (id, role, text) => deepFreeze({ id, role, content: [{ type: 'text', text }], source: { kind: role === 'system' ? 'system-prompt' : role === 'assistant' ? 'model' : 'tool' } })
const prefixMessages = [message('system', 'system', 'Stable system prompt.'), message('assistant', 'assistant', 'A previously visible reply.'), message('tool', 'tool', 'A previous tool result.')]
first.append('system/message', { message: prefixMessages[0] })
first.append('assistant/message', { turn: 1, step: 1, message: prefixMessages[1], stream: [] })
first.append('tool/result', { message: prefixMessages[2] })
const prefixEvents = [...first.events], prefixBytes = prefixEvents.map(event => JSON.stringify(event))
const projection = new RuntimeContextProjection(ctx, first), other = new RuntimeContextProjection(ctx, second)
const sections = [{ name: 'bili:dafeiyu-live', text: 'Live data one.' }]
const unchangedPrefix = () => {
  for (const [index, event] of prefixEvents.entries()) {
    equal(first.events[index], event, `prefix event ${index} keeps its identity`)
    equal(first.events[index].data.message, prefixMessages[index], `prefix message ${index} keeps its identity`)
    equal(JSON.stringify(first.events[index]), prefixBytes[index], `prefix event ${index} keeps its bytes`)
  }
}
equal(projection.project('', []), undefined, 'an initially empty runtime context adds nothing')
const initial = projection.project('Live data one.', sections)
equal(initial.role, 'user', 'runtime snapshot is a user message')
equal(initial.source.kind, SOURCE, 'runtime snapshot carries the host source kind')
equal(initial.source.form, 'snapshot', 'named contexts are preserved as a snapshot')
equal(initial.source.sections, sections, 'host retains the supplied named contributions')
equal(first.events.length, prefixEvents.length, 'project creates a candidate without changing history')
unchangedPrefix()
first.append('user/message', initial)
equal(projection.project('Live data one.', sections), undefined, 'same committed context creates no additional snapshot')
equal(projection.project('Live data one.', [{ ...sections[0] }]), undefined, 'equal text remains cached across equivalent section objects')
const changed = projection.project('Live data two.', [{ name: sections[0].name, text: 'Live data two.' }])
equal(changed.role, 'user', 'changed context stays at user-message position')
equal(changed.content[0].text, 'Live data two.', 'new snapshot contains the changed context')
equal(first.events.length, prefixEvents.length + 1, 'a changed projection alone cannot mutate prior history')
first.append('user/message', changed)
equal(first.events.at(-1).data, changed, 'the changed snapshot is appended after existing nodes')
equal(first.events.at(-2).data, initial, 'the previous snapshot remains present and unchanged')
unchangedPrefix()
equal(projection.project('Live data two.', sections), undefined, 'committing the change updates the retained context')

const cleared = projection.project('', [])
equal(cleared.role, 'user', 'clearing is an appended user notice')
equal(cleared.content[0].text, CLEARED, 'clearing uses the host canonical notice')
first.append('user/message', cleared)
equal(projection.project('', []), undefined, 'the clear notice appears only once after commit')
unchangedPrefix()
const restored = new RuntimeContextProjection(ctx, first)
equal(restored.project('', []), undefined, 'restoring a projection does not repeat the committed clear notice')

equal(other.project('', []), undefined, 'another session remains initially empty')
const independent = other.project('Live data one.', sections)
ok(independent && independent !== initial, 'another session receives its own independent snapshot')
second.append('user/message', independent)
equal(other.project('Live data one.', sections), undefined, 'the second session tracks its own commit')
equal(projection.project('', []), undefined, 'second-session events cannot change the first session state')
equal(restored.project('', []), undefined, 'restored first-session state is also isolated')
unchangedPrefix()

// Source presence is checked separately; this does not claim to run the complete host service.
const promptSource = readHostSource('node_modules/@deepseek-ai/dsh-system-prompt/lib/index.js')
ok(/\bcontext\(context\)\s*\{/.test(promptSource) && /layer\.contexts\.insert\(context\.name, context\)/.test(promptSource), 'installed SystemPrompt source has the native context registration API')
ok(/\brefreshContext\(assembly, context/.test(promptSource), 'installed SystemPrompt source has native context refresh')
console.log(`PASS prompt-context: ${checks} assertions against the installed RuntimeContextProjection; synthetic in-memory sessions only.`)
console.log('SystemPrompt.context/refreshContext source presence verified separately; no full host service or provider was started.')
