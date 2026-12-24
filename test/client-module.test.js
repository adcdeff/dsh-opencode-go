import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createContext, runInContext } from 'node:vm'

/**
 * A minimal React stand-in. The module under test only registers components;
 * it does not render during `apply`, so hooks are present but unused.
 */
function fakeReact() {
  const noopHook = () => undefined
  return {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    Fragment: Symbol('Fragment'),
    useCallback: fn => fn,
    useEffect: noopHook,
    useId: () => 'test-id',
    useMemo: fn => fn(),
    useRef: value => ({ current: value }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, noopHook],
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
}

test('client.js loads as a lazy module and registers both slots', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let captured
  let fetchCalls = 0
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    fetch: async () => {
      fetchCalls++
      throw new Error('offline test host')
    },
    window: {
      __ModuleLoader__: {
        load(spec) {
          captured = spec
        },
      },
    },
  }
  const context = createContext(sandbox)
  runInContext(source, context, { filename: 'client.js' })

  assert.ok(captured, 'window.__ModuleLoader__.load must be called')
  assert.equal(captured.id, 'dsh-opencode-go')

  const required = []
  const require = (name) => {
    required.push(name)
    if (name === 'react') return fakeReact()
    throw new Error(`unexpected require(${name})`)
  }
  const plugin = captured.factory(require)
  assert.deepEqual(required, ['react'])
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'uiSession:sessionStatus'])
  assert.equal(typeof plugin.apply, 'function')

  const registrations = []
  const effects = []
  const ctx = {
    effect(callback, label) {
      const disposer = callback()
      effects.push({ label, disposer })
      return disposer
    },
    locale: {
      register(_ns, dictionaries) {
        assert.ok(dictionaries && typeof dictionaries === 'object')
        return () => {}
      },
      bind(_ns) {
        return (key) => key
      },
    },
    slots: {
      inject(name, register) {
        const result = register()
        return typeof result === 'function' ? result : () => {}
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)

  assert.equal(registrations.length, 2)
  const [card, overlay] = registrations
  assert.equal(card.options.name, 'sidebar.footer.action')
  assert.equal(card.options.id, 'opencode-go')
  assert.equal(card.options.order, 10)
  assert.equal(card.options.locale, 'opencode-go')
  assert.equal(typeof card.component, 'function')
  assert.equal(overlay.options.name, 'shell.overlay')
  assert.equal(overlay.options.id, 'opencode-go.detail')
  assert.equal(overlay.options.order, 40)
  assert.equal(typeof overlay.component, 'function')

  assert.ok(effects.some(entry => entry.label === 'opencode-go: dictionaries'))
  assert.ok(effects.some(entry => entry.label === 'opencode-go: status polling'))
  // The module immediately asks the same-origin route for its status. The
  // sandbox fetch fails, so the client must resolve that as an error, not throw.
  assert.ok(fetchCalls >= 1)

  for (const entry of effects) {
    if (typeof entry.disposer === 'function') entry.disposer()
  }
})
