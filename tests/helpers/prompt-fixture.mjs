/** Model the host's separate stable sections and append-only runtime-context contributions. */
export function createPromptFixture() {
  const sections = new Map(), contexts = new Map()
  const register = map => spec => { map.set(spec.name, spec); return () => map.delete(spec.name) }
  const textOf = (map, name, context) => {
    const spec = map.get(name)
    return String(typeof spec?.text === 'function' ? spec.text(context) ?? '' : spec?.text ?? '')
  }
  const stable = context => textOf(sections, 'bili:dafeiyu', context)
  const live = context => textOf(contexts, 'bili:dafeiyu-live', context)
  return { sections, contexts, stable, live,
    render: context => [stable(context), live(context)].filter(Boolean).join('\n\n'),
    service: { getSectionOrder: () => 600, getContextOrder: () => 600,
      section: register(sections), context: register(contexts) },
  }
}
