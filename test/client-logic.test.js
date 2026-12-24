/**
 * Client-half logic tests.
 *
 * The module is loaded into a node:vm sandbox with a minimal React stand-in and
 * a recursive element walker, so pure helpers, dictionary parity and the main
 * components can be exercised without a browser.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'

/**
 * Minimal React stand-in: hooks return stable values and elements are plain
 * objects. `useMemo` evaluates immediately so rendering stays synchronous.
 */
function fakeReact() {
  const noop = () => undefined
  return {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    Fragment: Symbol('Fragment'),
    useCallback: fn => fn,
    useEffect: noop,
    useId: () => 'test-id',
    useMemo: fn => fn(),
    useRef: value => ({ current: value }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, noop],
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
}

/**
 * @returns {Promise<{ plugin: object, source: string }>} loaded module.
 */
async function loadClient() {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let captured
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    Date,
    Math,
    Set,
    Map,
    Promise,
    JSON,
    Number,
    String,
    Array,
    Object,
    Error,
    Intl,
    URL,
    __DSH_OPENCODE_GO_TEST__: true,
    fetch: async () => { throw new Error('offline test host') },
    window: {
      __ModuleLoader__: {
        load(spec) { captured = spec },
      },
    },
  }
  runInContext(source, createContext(sandbox), { filename: 'client.js' })
  assert.ok(captured, 'window.__ModuleLoader__.load must be called')
  const React = fakeReact()
  const plugin = captured.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require(${name})`)
  })
  return { plugin, source }
}

/**
 * Expand a component tree into text nodes and host elements.
 * @param {unknown} root - element tree.
 * @param {(key: string, params?: object) => string} t - translate stub.
 * @returns {{ text: string, elements: object[] }} render result.
 */
function render(root, t = key => key) {
  const text = []
  const elements = []
  const visit = (node) => {
    if (node === null || node === undefined || node === true || node === false) return
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    if (typeof node === 'string' || typeof node === 'number') {
      text.push(String(node))
      return
    }
    if (typeof node !== 'object') return
    if (typeof node.type === 'function') {
      visit(node.type({ ...(node.props || {}), t }))
      return
    }
    elements.push(node)
    visit(node.children)
  }
  visit(root)
  return { text: text.join(' '), elements }
}

/**
 * @param {object} model - catalog model row.
 * @param {object} [overrides] - extra fields.
 * @returns {object} UI row.
 */
function uiModel(model, overrides = {}) {
  return {
    id: model.id,
    name: model.name,
    description: '',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    input: ['text'],
    reasoning: ['low', 'high'],
    tools: true,
    monthlyLimitUsd: 15,
    price: { input: 1, output: 2, cacheRead: null, cacheWrite: null },
    free: false,
    featured: false,
    releaseDate: null,
    status: null,
    new: false,
    firstSeenAt: null,
    discount: null,
    peakFactor: null,
    peak: null,
    ...model,
    ...overrides,
  }
}

/**
 * @param {object[]} models - UI rows.
 * @param {object} [prefs] - preferences overrides.
 * @returns {object} detail payload.
 */
function detailPayload(models, prefs = {}) {
  return {
    models,
    prefs: {
      selected: [],
      columns: ['cost', 'context', 'maxOutput', 'input', 'reasoning'],
      catalogExpanded: false,
      ...prefs,
    },
    ledger: { byModel: {} },
  }
}

/**
 * @param {object} [overrides] - status overrides.
 * @returns {object} status payload.
 */
function statusPayload(overrides = {}) {
  return {
    ok: true,
    configured: true,
    plan: 'go',
    usage: {
      rolling: { status: 'ok', percent: 10, resetsAt: '2026-12-14T00:00:00.000Z' },
      weekly: { status: 'ok', percent: 20, resetsAt: '2026-12-15T00:00:00.000Z' },
      monthly: { status: 'ok', percent: 30, resetsAt: '2027-01-01T00:00:00.000Z' },
    },
    usageFetchedAt: Date.parse('2026-12-13T10:00:00.000Z'),
    failure: null,
    provider: { configured: true, modelCount: 2, endpointOfficial: true },
    catalog: { count: 3, fetchedAt: '2026-12-13T10:00:00.000Z' },
    newModels: [],
    newModelCount: 0,
    account: null,
    alerts: [],
    intervals: { activeMs: 30_000, idleMs: 30_000 },
    inflight: 0,
    catalogSettings: { autoRefresh: true, intervalMs: 3_600_000, newWindowDays: 7, alertSound: true },
    ...overrides,
  }
}

test('en and zh dictionaries carry the same key set', async () => {
  const { plugin } = await loadClient()
  const { en, zh } = plugin.__test.dictionaries
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  for (const value of Object.values(en)) assert.equal(typeof value, 'string')
  for (const value of Object.values(zh)) assert.equal(typeof value, 'string')
  // The manual-setup copy is gone with the panel.
  assert.equal('manual.title' in en, false)
  assert.equal('diag.settingsNs' in en, false)
})

test('sortCatalogRows puts selected first, then new, then the rest; folded shows only selected', async () => {
  const { plugin } = await loadClient()
  const rows = [
    uiModel({ id: 'zeta', name: 'zeta' }),
    uiModel({ id: 'alpha', name: 'Alpha' }),
    uiModel({ id: 'new-b', name: 'Beta', new: true }),
    uiModel({ id: 'new-a', name: 'alpha-new', new: true }),
    uiModel({ id: 'sel-b', name: 'beta-selected' }),
    uiModel({ id: 'sel-a', name: 'Alpha-selected' }),
  ]
  const sorted = plugin.__test.sortCatalogRows(rows, new Set(['sel-a', 'sel-b']))
  assert.deepEqual(Array.from(sorted, row => row.id), ['sel-a', 'sel-b', 'new-a', 'new-b', 'alpha', 'zeta'])
  const collapsed = plugin.__test.collapseCatalogRows(sorted, new Set(['sel-a', 'sel-b']))
  assert.deepEqual(Array.from(collapsed, row => row.id), ['sel-a', 'sel-b'])
})

test('pollIntervalMs follows the Host active/idle settings and clamps to 5-600s', async () => {
  const { plugin } = await loadClient()
  const interval = plugin.__test.pollIntervalMs
  assert.equal(interval(statusPayload()), 30_000)
  assert.equal(interval(statusPayload({
    intervals: { activeMs: 5_000, idleMs: 600_000 },
    inflight: 2,
  })), 5_000)
  assert.equal(interval(statusPayload({
    intervals: { activeMs: 5_000, idleMs: 600_000 },
    inflight: 0,
  })), 600_000)
  assert.equal(interval(statusPayload({ intervals: { activeMs: 1, idleMs: 0 }, inflight: 0 })), 5_000)
  assert.equal(interval(statusPayload({ intervals: { activeMs: 999_999, idleMs: 999_999 }, inflight: 1 })), 600_000)
  assert.equal(interval(null), 30_000)
})

test('endedSessionIds detects the running-to-finished transition used by the event watcher', async () => {
  const { plugin } = await loadClient()
  const ended = plugin.__test.endedSessionIds
  const running = new Map([['a', { running: true }], ['b', { running: false }]])
  assert.equal(ended(null, running), false)
  assert.equal(ended(running, running), false)
  assert.equal(ended(running, new Map([['a', { running: true }], ['b', { running: false }]])), false)
  assert.equal(ended(running, new Map([['a', { running: false }], ['b', { running: false }]])), true)
  assert.equal(ended(running, new Map([['b', { running: false }]])), true)
  assert.equal(ended(new Map([['a', { running: false }]]), running), false)
})

test('selectionScopeIds uses visible folded rows but all models when expanded', async () => {
  const { plugin } = await loadClient()
  const scope = plugin.__test.selectionScopeIds
  const models = [
    uiModel({ id: 'alpha', name: 'Alpha' }),
    uiModel({ id: 'beta', name: 'Beta' }),
    uiModel({ id: 'gamma', name: 'Gamma' }),
  ]
  const visibleRows = [models[2]]
  assert.deepEqual(Array.from(scope({ expanded: false, models, visibleRows })), ['gamma'])
  assert.deepEqual(Array.from(scope({ expanded: true, models, visibleRows })), ['alpha', 'beta', 'gamma'])
  assert.deepEqual(Array.from(scope({ expanded: false, models, visibleRows: [] })), [])
})

test('normalizeColumns migrates the legacy price column and preserves a custom order', async () => {
  const { plugin } = await loadClient()
  const normalize = value => Array.from(plugin.__test.normalizeColumns(value))
  // Legacy order: price is replaced by cost and moved right after the name.
  assert.deepEqual(normalize(['maxOutput', 'context', 'price', 'reasoning']), [
    'cost', 'maxOutput', 'context', 'reasoning', 'input',
  ])
  // An order that already contains cost is preserved.
  assert.deepEqual(normalize(['input', 'cost', 'reasoning']), ['input', 'cost', 'reasoning', 'context', 'maxOutput'])
  // Default and garbage inputs produce the full default permutation.
  assert.deepEqual(normalize(null), ['cost', 'context', 'maxOutput', 'input', 'reasoning'])
  assert.deepEqual(normalize(['nope', 42]), ['cost', 'context', 'maxOutput', 'input', 'reasoning'])
})

test('tickerIndex rotates every five seconds and tolerates an empty list', async () => {
  const { plugin } = await loadClient()
  const index = (ms, count) => plugin.__test.tickerIndex(ms, count)
  assert.equal(index(0, 3), 0)
  assert.equal(index(4_999, 3), 0)
  assert.equal(index(5_000, 3), 1)
  assert.equal(index(10_000, 3), 2)
  assert.equal(index(15_000, 3), 0)
  assert.equal(index(15_000, 0), 0)
})

test('thresholds and beep escalation match the plan', async () => {
  const { plugin } = await loadClient()
  const { thresholdOf, beepCount } = plugin.__test
  assert.equal(thresholdOf(79), 0)
  assert.equal(thresholdOf(80), 80)
  assert.equal(thresholdOf(90), 90)
  assert.equal(thresholdOf(100), 100)
  assert.equal(beepCount(80), 1)
  assert.equal(beepCount(90), 2)
  assert.equal(beepCount(100), 3)
})

test('catalog renders the folded view, merged cost column and inline copy control', async () => {
  const { plugin } = await loadClient()
  const models = [
    uiModel({ id: 'alpha', name: 'Alpha' }),
    uiModel({ id: 'beta', name: 'Beta', new: true, free: true }),
    uiModel({
      id: 'raw-id-marker',
      name: 'Gamma',
      discount: { factor: 0.5, input: 0.5, output: 1 },
      peakFactor: 2,
      peak: {
        factor: 2,
        days: ['mon', 'tue', 'wed', 'thu', 'fri'],
        ranges: [['01:00', '04:00'], ['06:00', '10:00']],
        input: 2,
        output: 4,
      },
      monthlyLimitUsd: 60,
    }),
  ]
  const state = {
    detail: detailPayload(models, { selected: ['raw-id-marker'] }),
    actionBusy: null,
  }
  const { CatalogSection } = plugin.__test.components

  const folded = render(CatalogSection({ t: key => key, state, status: statusPayload() }))
  assert.ok(folded.text.includes('Gamma'))
  assert.equal(folded.text.includes('Beta'), false)
  assert.equal(folded.text.includes('Alpha'), false)
  // The raw model id is no longer shown under the display name.
  assert.equal(folded.text.includes('raw-id-marker'), false)
  // Status badges stay with the name; fee/free/allowance live in the cost cell.
  assert.ok(folded.text.includes('catalog.discount'))
  assert.ok(folded.text.includes('peak.hint'))
  assert.ok(folded.text.includes('catalog.monthly'))
  assert.ok(folded.text.includes('catalog.colCost'))
  // The peak-hours hint sits under the model name, not inside the cost cell.
  assert.ok(folded.text.indexOf('peak.hint') < folded.text.indexOf('catalog.price'))
  // The merged cost column is the first information column.
  const draggableHeaders = folded.elements.filter(el => el.type === 'th' && el.props.draggable === true)
  assert.equal(draggableHeaders.length, 5)
  assert.equal(draggableHeaders[0].children[0].children[1], 'catalog.colCost')
  // One checkbox per visible row, and one toggle-all button.
  const foldedChecks = folded.elements.filter(el => el.type === 'input' && el.props.type === 'checkbox')
  assert.equal(foldedChecks.length, 1)
  assert.equal(foldedChecks.find(input => input.props.checked === true) !== undefined, true)
  const toggleButtons = folded.elements.filter(el => (
    el.type === 'button'
    && el.children.length > 0
    && (el.children[0] === 'catalog.selectAll' || el.children[0] === 'catalog.clearAll')
  ))
  assert.equal(toggleButtons.length, 1)
  // Copy control sits immediately after the model name (second child).
  const modelHeads = folded.elements.filter(el => String(el.props.className || '') === 'dsh-og-model-head')
  assert.equal(modelHeads.length, 1)
  for (const head of modelHeads) {
    assert.equal(typeof head.children[1].type, 'function')
  }
  const copyButtons = folded.elements.filter(el => (
    el.type === 'button' && String(el.props.className || '').includes('dsh-og-iconbtn')
  ))
  assert.equal(copyButtons.length, 1)
  assert.equal(copyButtons[0].props['aria-label'].includes('catalog.copyId'), true)
  // The per-row console link is gone.
  assert.equal(folded.elements.filter(el => el.type === 'a').length, 0)

  const expandedState = { detail: detailPayload(models, { selected: ['raw-id-marker'], catalogExpanded: true }), actionBusy: null }
  const expanded = render(CatalogSection({ t: key => key, state: expandedState, status: statusPayload() }))
  assert.ok(expanded.text.includes('Alpha'))
  assert.ok(expanded.text.includes('Beta'))
  assert.ok(expanded.text.includes('catalog.new'))
  assert.ok(expanded.text.indexOf('Gamma') < expanded.text.indexOf('Beta'))
  assert.ok(expanded.text.indexOf('Beta') < expanded.text.indexOf('Alpha'))
  const expandedChecks = expanded.elements.filter(el => el.type === 'input' && el.props.type === 'checkbox')
  assert.equal(expandedChecks.length, 3)
})

test('catalog shows the empty folded hint and the search empty state', async () => {
  const { plugin } = await loadClient()
  const { CatalogSection } = plugin.__test.components
  const models = [uiModel({ id: 'alpha', name: 'Alpha' })]
  const empty = render(CatalogSection({
    t: key => key,
    state: { detail: detailPayload(models, { selected: [] }), actionBusy: null },
    status: statusPayload(),
  }))
  assert.ok(empty.text.includes('catalog.emptyCollapsed'))
})

test('settings groups the form, explains detection and shows the official model count', async () => {
  const { plugin } = await loadClient()
  const { SettingsSection } = plugin.__test.components
  const status = statusPayload({
    provider: { configured: true, modelCount: 99, endpointOfficial: true },
    catalog: { count: 31, fetchedAt: '2026-12-13T10:00:00.000Z' },
    scheduler: { started: true },
    fallbackMs: 300_000,
    account: {
      fetchedAt: '2026-12-13T10:00:00.000Z',
      workspaceName: 'Personal',
      expiresAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
      permissions: 'read',
      scopes: ['models:read', 'usage:read'],
      modelAccess: false,
      failure: null,
    },
    credential: { configured: true, source: 'file', masked: 'oc_sk_23de…228d4', available: true },
  })
  const { text } = render(SettingsSection({
    t: key => key,
    state: { detail: { models: [] }, actionBusy: null, capability: {} },
    status,
  }))
  assert.ok(text.includes('Personal'))
  assert.ok(text.includes('models:read'))
  assert.ok(text.includes('usage:read'))
  assert.ok(text.includes('key.expires'))
  assert.ok(text.includes('key.expiringSoon'))
  assert.ok(text.includes('diag.plan'))
  assert.ok(text.includes('diag.usageVerified'))
  assert.ok(text.includes('settings.groupUsage'))
  assert.ok(text.includes('settings.usageHint'))
  assert.ok(text.includes('settings.fallbackInterval'))
  assert.ok(text.includes('settings.groupCatalog'))
  assert.ok(text.includes('settings.catalogHint'))
  assert.ok(text.includes('key.status'))
  assert.ok(text.includes('key.statusError'))
  assert.ok(text.includes('key.reasonReadOnly'))
  assert.ok(text.includes('diag.modelAccess'))
  assert.ok(text.includes('diag.modelAccessMissing'))
  assert.ok(text.includes('diag.autoPollingRunning'))
  assert.ok(text.includes('diag.removeProvider'))
  // Diagnostics uses the official catalog count, not the provider selection.
  assert.ok(text.includes('31'))
  assert.equal(text.includes('99'), false)
  assert.equal(text.includes('diag.settingsNs'), false)
  assert.equal(text.includes('ledger.clear'), false)
  assert.equal(text.includes('manual.title'), false)
})

/**
 * @param {unknown} node - element tree.
 * @returns {boolean} whether a button appears anywhere below this node.
 */
function containsButton(node) {
  if (node === null || node === undefined || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some(containsButton)
  if (node.type === 'button') return true
  return containsButton(node.children)
}

test('the compact card keeps the notice inside the footer between age and refresh', async () => {
  const { plugin } = await loadClient()
  const { WideCard } = plugin.__test.components
  const now = Date.parse('2026-12-13T10:00:00.000Z')
  const alertStatus = statusPayload({
    alerts: [{ meter: 'rolling', threshold: 90, percent: 95, resetsAt: '2026-12-14T00:00:00.000Z', pendingSound: false }],
    newModels: [{ id: 'fresh', name: 'Fresh Model', at: '2026-12-12T00:00:00.000Z' }],
    newModelCount: 1,
  })
  const alertCard = render(WideCard({
    t: key => key,
    state: { status: alertStatus, statusError: null, statusReceivedAt: now, open: false, actionBusy: null },
    now,
  }))
  // The old separate notice bar is gone.
  assert.equal(alertCard.elements.some(el => String(el.props.className || '').includes('dsh-og-noticebar')), false)
  const alertFoot = alertCard.elements.find(el => String(el.props.className || '') === 'dsh-og-card-foot')
  assert.ok(alertFoot)
  const alertFootButtons = alertFoot.children.filter(child => child !== null && typeof child === 'object' && child.type === 'button')
  assert.equal(alertFootButtons.length, 2)
  assert.ok(String(alertFootButtons[0].props.className).includes('dsh-og-card-notice--error'))
  assert.ok(String(alertFootButtons[0].props.className).includes('dsh-og-card-notice'))
  assert.equal(alertFootButtons[0].props['aria-live'], 'polite')
  assert.ok(String(alertFootButtons[1].props.className).includes('dsh-og-card-refresh'))
  assert.ok(alertCard.text.indexOf('card.updated') < alertCard.text.indexOf('card.alertLine'))
  // No gauge anywhere in the wide card: the bar extends and the percentage is
  // the only value indicator.
  const cardRings = alertCard.elements.filter(el => String(el.props.className || '') === 'dsh-og-ring')
  assert.equal(cardRings.length, 0)
  const meterRows = alertCard.elements.filter(el => String(el.props.className || '') === 'dsh-og-meter-row')
  assert.equal(meterRows.length, 3)
  for (const row of meterRows) {
    assert.equal(row.children.length, 3)
    assert.equal(typeof row.children[1].type, 'function')
    assert.equal(row.children[1].type.name, 'MeterProgress')
    assert.equal(row.children[2].type, 'span')
  }

  const newStatus = statusPayload({
    alerts: [],
    newModels: [{ id: 'fresh', name: 'Fresh Model', at: '2026-12-12T00:00:00.000Z' }],
    newModelCount: 1,
  })
  const newCard = render(WideCard({
    t: key => key,
    state: { status: newStatus, statusError: null, statusReceivedAt: now, open: false, actionBusy: null },
    now,
  }))
  assert.ok(newCard.text.includes('catalog.new'))
  assert.ok(newCard.text.includes('Fresh Model'))
  assert.equal(newCard.text.includes('card.alertLine'), false)
  // The host renders exactly one child: the card (no extra bar below it).
  const host = newCard.elements.find(el => String(el.props.className || '') === 'dsh-og-host')
  assert.ok(host)
  assert.equal(host.children.length, 1)
  const foot = newCard.elements.find(el => String(el.props.className || '') === 'dsh-og-card-foot')
  const footButtons = foot.children.filter(child => child !== null && typeof child === 'object' && child.type === 'button')
  assert.equal(footButtons.length, 2)
  assert.ok(String(footButtons[0].props.className).includes('dsh-og-card-notice'))
  assert.equal(String(footButtons[0].props.className).includes('--error'), false)
  assert.ok(newCard.text.indexOf('card.updated') < newCard.text.indexOf('catalog.new'))
})

test('the compact card never nests one button inside another', async () => {
  const { plugin } = await loadClient()
  const { WideCard } = plugin.__test.components
  const now = Date.now()
  const card = render(WideCard({
    t: key => key,
    state: { status: statusPayload(), statusError: null, statusReceivedAt: now, open: false, actionBusy: null },
    now,
  }))
  const main = card.elements.find(el => String(el.props.className || '') === 'dsh-og-card-main')
  assert.ok(main)
  assert.equal(containsButton(main.children), false)
  const foot = card.elements.find(el => String(el.props.className || '') === 'dsh-og-card-foot')
  assert.ok(foot)
  // The footer legitimately contains buttons, but no button may contain another.
  const buttons = card.elements.filter(el => el.type === 'button')
  assert.ok(buttons.length >= 2)
  for (const button of buttons) assert.equal(containsButton(button.children), false)
  assert.ok(foot.children.some(child => (
    child !== null && typeof child === 'object' && String(child.props.className || '') === 'dsh-og-card-foot-text'
  )))
})

test('keyHealth maps normal, read-only, expired, failed and unknown keys', async () => {
  const { plugin } = await loadClient()
  const health = plugin.__test.keyHealth
  const now = Date.parse('2026-12-13T10:00:00.000Z')
  const healthyAccount = {
    fetchedAt: '2026-12-13T10:00:00.000Z',
    workspaceName: 'Personal',
    expiresAt: '2027-01-01T00:00:00.000Z',
    permissions: 'restricted',
    scopes: ['models:read', 'models:request'],
    modelAccess: true,
    failure: null,
  }

  assert.equal(health(statusPayload({ account: healthyAccount }), now).tone, 'ok')
  assert.equal(
    health(statusPayload({
      account: { ...healthyAccount, modelAccess: undefined },
    }), now).tone,
    'ok',
    'legacy account scopes still prove model access',
  )
  const readOnly = health(statusPayload({
    account: { ...healthyAccount, permissions: 'read', scopes: ['models:read'], modelAccess: false },
  }), now)
  assert.equal(readOnly.tone, 'error')
  assert.equal(readOnly.reasonKey, 'key.reasonReadOnly')
  assert.equal(
    health(statusPayload({ account: { ...healthyAccount, expiresAt: '2026-12-13T09:00:00.000Z' } }), now).reasonKey,
    'key.reasonExpired',
  )
  assert.equal(
    health(statusPayload({ account: healthyAccount, failure: { code: 'network-error' } }), now).reasonKey,
    'key.reasonUsageFailed',
  )
  const transient = health(statusPayload({ account: healthyAccount, failure: { code: 'network-error' } }), now)
  assert.equal(transient.tone, 'unknown', 'a transient upstream failure is not proof of a bad key')
  assert.equal(
    health(statusPayload({ account: healthyAccount, failure: { code: 'key-invalid' } }), now).tone,
    'error',
  )
  const accountTransient = health(statusPayload({
    account: { ...healthyAccount, failure: { code: 'timeout' }, modelAccess: null },
  }), now)
  assert.equal(accountTransient.reasonKey, 'key.reasonAccountFailed')
  assert.equal(accountTransient.tone, 'unknown')
  assert.equal(
    health(statusPayload({
      account: { ...healthyAccount, modelAccess: null, scopes: ['models:read'] },
    }), now).reasonKey,
    'key.reasonAccessUnknown',
  )
  assert.equal(health(statusPayload({ account: null }), now).reasonKey, 'key.reasonChecking')
  assert.equal(
    health(statusPayload({ configured: false, account: null }), now).reasonKey,
    'key.reasonNotConfigured',
  )
  assert.equal(
    health(statusPayload({
      account: { ...healthyAccount, expiresAt: '2026-12-14T09:00:00.000Z' },
    }), now).tone,
    'ok',
  )
})

test('the compact card and key section show the red read-only status', async () => {
  const { plugin } = await loadClient()
  const { WideCard, SettingsSection } = plugin.__test.components
  const now = Date.parse('2026-12-13T10:00:00.000Z')
  const readOnlyStatus = statusPayload({
    account: {
      fetchedAt: '2026-12-13T10:00:00.000Z',
      workspaceName: 'Personal',
      expiresAt: '2027-01-01T00:00:00.000Z',
      permissions: 'read',
      scopes: ['models:read', 'usage:read'],
      modelAccess: false,
      failure: null,
    },
    provider: { configured: true, modelCount: 2, endpointOfficial: true },
    credential: { configured: true, source: 'file', masked: 'oc_sk_ab…1234', available: true },
  })
  const card = render(WideCard({
    t: key => key,
    state: { status: readOnlyStatus, statusError: null, statusReceivedAt: now, open: false, actionBusy: null },
    now,
  }))
  assert.ok(card.text.includes('card.usageOnly'))
  assert.ok(card.elements.some(el => String(el.props.className || '').includes('dsh-og-card-chip--error')))
  const settings = render(SettingsSection({
    t: key => key,
    state: { detail: { models: [] }, actionBusy: null, capability: {} },
    status: readOnlyStatus,
  }))
  assert.ok(settings.text.includes('key.statusError'))
  assert.ok(settings.text.includes('key.reasonReadOnly'))
  assert.ok(settings.elements.some(el => String(el.props.className || '').includes('dsh-og-key-status--error')))
  assert.ok(settings.text.includes('diag.modelAccessNone'))
})

test('credential sources label .env layers and disable removal for external keys', async () => {
  const { plugin } = await loadClient()
  const sourceInfo = plugin.__test.credentialSourceInfo
  assert.equal(sourceInfo('file').labelKey, 'key.sourceFile')
  assert.equal(sourceInfo('file').external, false)
  assert.equal(sourceInfo('env').labelKey, 'key.sourceEnv')
  assert.equal(sourceInfo('env').external, true)
  assert.equal(sourceInfo('project-env').labelKey, 'key.sourceProjectEnv')
  assert.equal(sourceInfo('project-env').external, true)
  assert.equal(sourceInfo('user-env').labelKey, 'key.sourceUserEnv')
  assert.equal(sourceInfo('user-env').external, true)
  assert.equal(sourceInfo('other').labelKey, 'key.sourceUnknown')
  assert.equal(sourceInfo('other').external, false)

  const { SettingsSection } = plugin.__test.components
  const status = statusPayload({
    credential: { configured: true, source: 'project-env', masked: null, available: true },
    provider: { configured: true, modelCount: 2, endpointOfficial: true },
  })
  const settings = render(SettingsSection({
    t: key => key,
    state: { detail: { models: [] }, actionBusy: null, capability: {} },
    status,
  }))
  assert.ok(settings.text.includes('key.sourceProjectEnv'))
  assert.ok(settings.text.includes('key.envManaged'))
  const remove = settings.elements.find(el => (
    el.type === 'button'
    && el.props.disabled === true
    && render(el).text.includes('key.remove')
  ))
  assert.ok(remove, 'external .env keys cannot be removed by the plugin')
  assert.ok(settings.text.includes('key.revokeHint'))
  assert.ok(settings.text.includes('key.removeProviderHint'))
})

test('setup warns about a drifted endpoint before a key is pasted', async () => {
  const { plugin } = await loadClient()
  const { SetupPanel } = plugin.__test.components
  const view = render(SetupPanel({
    t: key => key,
    provider: { configured: true, endpointOfficial: false },
  }))
  assert.ok(view.text.includes('setup.endpointUnsafe'))
  assert.ok(view.text.includes('setup.security'))
})

test('the compact card shows stale age and a refresh-issue chip on transient failure', async () => {
  const { plugin } = await loadClient()
  const { WideCard } = plugin.__test.components
  const now = Date.parse('2026-12-13T10:00:00.000Z')
  const status = statusPayload({
    usageFetchedAt: now - 5 * 60 * 1000,
    failure: { code: 'network-error' },
  })
  const card = render(WideCard({
    t: key => key,
    state: { status, statusError: null, statusReceivedAt: now, open: false, actionBusy: null },
    now,
  }))
  assert.ok(card.text.includes('card.updateFailedAge'))
  assert.ok(card.text.includes('card.refreshProblem'))
  assert.equal(card.text.includes('card.keyError'), false)
})

test('alert acknowledgement and dismissal tolerate the offline test host', async () => {
  const { plugin } = await loadClient()
  const { markAlertsSounded, dismissAlert } = plugin.__test
  const marked = await markAlertsSounded([{ meter: 'rolling', threshold: 80 }])
  assert.equal(marked.ok, false)
  const dismissed = await dismissAlert('rolling', 80)
  assert.equal(dismissed.ok, false)
})
