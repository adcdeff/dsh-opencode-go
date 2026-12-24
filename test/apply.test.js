import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { apply, inject } from '../index.js'
import { CREDENTIAL_REF, PROVIDER_ID } from '../lib/constants.js'

/** Fake response object used to invoke registered route handlers. */
function response() {
  return {
    headersSent: false,
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = String(value)
    },
    end(chunk) {
      this.headersSent = true
      if (chunk !== undefined) this.body += String(chunk)
    },
    destroy() {
      this.headersSent = true
    },
  }
}

/** Fake request with a bounded JSON body. */
function request({ method = 'GET', body } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')])
  req.method = method
  req.headers = body === undefined
    ? { 'content-type': 'application/json', 'content-length': '0' }
    : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify(body))) }
  return req
}

/** Minimal settings service with a volatile providers dictionary. */
function settingsService() {
  const state = { revision: 1, providers: {} }
  return {
    describe() {
      return [{
        ns: 'llm-pi-ai',
        revision: state.revision,
        schema: { type: 'object', properties: { providers: { type: 'object' } } },
        value: { providers: structuredClone(state.providers) },
      }]
    },
    async mutate(_ns, operations, expected) {
      assert.equal(expected, state.revision)
      for (const operation of operations) {
        const key = operation.path[1]
        if (operation.op === 'set') state.providers[key] = structuredClone(operation.value)
        else delete state.providers[key]
      }
      state.revision++
    },
    state,
  }
}

/** Admitted owner Peer used by route tests. */
const OWNER_PEER = Object.freeze({ principal: Object.freeze({ kind: 'owner' }) })

/** Fake Host context capturing routes, listeners and effects. */
function fakeContext({ configured = false } = {}) {
  const routes = new Map()
  const listeners = new Map()
  const disposers = []
  const settings = settingsService()
  const credentials = {
    async describe() {
      return configured
        ? { configured: true, source: 'file', masked: 'oc_sk_ab…1234', writable: true }
        : { configured: false, writable: true }
    },
    async resolve() {
      return configured ? { value: 'oc_sk_test_placeholder_value', source: 'file' } : undefined
    },
    async set() {},
    async unset() {},
  }
  const ctx = {
    logger: { warn() {}, info() {}, debug() {} },
    webServer: {
      register(route) {
        assert.equal(route.auth, 'required')
        assert.equal(routes.has(route.path), false, `duplicate route ${route.path}`)
        routes.set(route.path, (req, res, peer = OWNER_PEER) => route.handler(req, res, peer))
        return () => { routes.delete(route.path) }
      },
    },
    effect(callback) {
      const disposer = callback()
      disposers.push(disposer)
      return disposer
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        listeners.set(event, (listeners.get(event) ?? []).filter(entry => entry !== listener))
      }
    },
    get(name) {
      if (name === 'credentials') return credentials
      if (name === 'settings') return settings
      if (name === 'llm') {
        return {
          listConfigurableProviders() {
            return [{ provider: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'] }]
          },
        }
      }
      return undefined
    },
  }
  return { ctx, routes, listeners, disposers, settings, credentials }
}

test('apply wires routes and serves status/detail/settings/ledger without a key', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-apply-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  try {
    const fake = fakeContext()
    apply(fake.ctx)
    await new Promise(resolve => setTimeout(resolve, 50))

    assert.ok(fake.routes.has('/opencode-go/status'))
    assert.ok(fake.routes.has('/opencode-go/detail'))
    assert.ok(fake.routes.has('/opencode-go/key'))
    assert.ok(fake.routes.has('/opencode-go/settings'))
    assert.ok(fake.routes.has('/opencode-go/prefs'))
    assert.ok(fake.routes.has('/opencode-go/alerts'))
    assert.ok(fake.routes.has('/opencode-go/refresh'))
    assert.ok(fake.routes.has('/opencode-go/provider'))
    assert.ok(fake.routes.has('/opencode-go/export'))
    assert.ok(fake.routes.has('/opencode-go/ledger/clear'))
    assert.equal((fake.listeners.get('llm/stream') ?? []).length, 1)
    assert.equal((fake.listeners.get('llm-pi-ai/request-headers') ?? []).length, 1)

    const statusRes = response()
    await fake.routes.get('/opencode-go/status')(request(), statusRes)
    assert.equal(statusRes.statusCode, 200)
    const status = JSON.parse(statusRes.body)
    assert.equal(status.ok, true)
    assert.equal(status.configured, false)
    assert.equal(status.plan, 'go')
    assert.equal(status.provider.configured, false)
    assert.equal(status.usage, null)
    assert.deepEqual(status.newModels, [])
    assert.equal(status.newModelCount, 0)
    assert.deepEqual(status.alerts, [])
    assert.equal(status.account, null)
    assert.deepEqual(status.catalogSettings, {
      autoRefresh: true,
      intervalMs: 3_600_000,
      newWindowDays: 7,
      alertSound: true,
    })
    assert.equal(JSON.stringify(status).includes('oc_sk_test_placeholder_value'), false)

    const detailRes = response()
    await fake.routes.get('/opencode-go/detail')(request(), detailRes)
    assert.equal(detailRes.statusCode, 200)
    const detail = JSON.parse(detailRes.body)
    assert.equal(detail.ok, true)
    assert.deepEqual(detail.models, [])
    assert.equal(detail.ledger.byModel && Object.keys(detail.ledger.byModel).length, 0)
    assert.deepEqual(detail.prefs, {
      selected: [],
      columns: ['cost', 'context', 'maxOutput', 'input', 'reasoning'],
      catalogExpanded: false,
    })
    assert.ok(!('manualSetup' in detail))

    const settingsRes = response()
    await fake.routes.get('/opencode-go/settings')(request({
      method: 'POST',
      body: { plan: 'go-plus', activeMs: 5000, idleMs: 10000 },
    }), settingsRes)
    assert.equal(settingsRes.statusCode, 200)
    assert.equal(JSON.parse(settingsRes.body).ok, true)

    const afterRes = response()
    await fake.routes.get('/opencode-go/status')(request(), afterRes)
    const after = JSON.parse(afterRes.body)
    assert.equal(after.plan, 'go-plus')
    assert.equal(after.intervals.activeMs, 5000)
    assert.equal(after.intervals.idleMs, 10000)

    const badSettingsRes = response()
    await fake.routes.get('/opencode-go/settings')(request({
      method: 'POST',
      body: { activeMs: 10 },
    }), badSettingsRes)
    assert.equal(badSettingsRes.statusCode, 400)

    const catalogSettingsRes = response()
    await fake.routes.get('/opencode-go/settings')(request({
      method: 'POST',
      body: {
        catalogAutoRefresh: false,
        catalogIntervalMs: 360_000,
        newWindowDays: 31,
        alertSound: false,
      },
    }), catalogSettingsRes)
    assert.equal(catalogSettingsRes.statusCode, 200)
    const catalogStatusRes = response()
    await fake.routes.get('/opencode-go/status')(request(), catalogStatusRes)
    assert.deepEqual(JSON.parse(catalogStatusRes.body).catalogSettings, {
      autoRefresh: false,
      intervalMs: 360_000,
      newWindowDays: 31,
      alertSound: false,
    })

    const badCatalogSettingsRes = response()
    await fake.routes.get('/opencode-go/settings')(request({
      method: 'POST',
      body: { catalogIntervalMs: 1_000 },
    }), badCatalogSettingsRes)
    assert.equal(badCatalogSettingsRes.statusCode, 400)

    const prefsRes = response()
    await fake.routes.get('/opencode-go/prefs')(request({
      method: 'POST',
      body: { selected: ['not-in-catalog', 42, 'also-missing'], columns: ['price', 'nope'], catalogExpanded: true },
    }), prefsRes)
    assert.equal(prefsRes.statusCode, 200)
    const prefsBody = JSON.parse(prefsRes.body)
    assert.deepEqual(prefsBody.prefs.selected, [])
    assert.deepEqual(prefsBody.prefs.columns, ['cost', 'context', 'maxOutput', 'input', 'reasoning'])
    assert.equal(prefsBody.prefs.catalogExpanded, true)

    const emptyApplyRes = response()
    await fake.routes.get('/opencode-go/prefs')(request({
      method: 'POST',
      body: { selected: [], applyProvider: true },
    }), emptyApplyRes)
    assert.equal(emptyApplyRes.statusCode, 200)
    assert.deepEqual(JSON.parse(emptyApplyRes.body).warnings, ['selection-empty'])

    const badPrefsRes = response()
    await fake.routes.get('/opencode-go/prefs')(request({
      method: 'POST',
      body: { selected: 'nope' },
    }), badPrefsRes)
    assert.equal(badPrefsRes.statusCode, 400)

    const alertsRes = response()
    await fake.routes.get('/opencode-go/alerts')(request({
      method: 'POST',
      body: { dismiss: 'rolling', markSounded: ['rolling', 'bogus'] },
    }), alertsRes)
    assert.equal(alertsRes.statusCode, 200)
    assert.deepEqual(JSON.parse(alertsRes.body), { ok: true, alerts: [] })

    const badAlertRes = response()
    await fake.routes.get('/opencode-go/alerts')(request({
      method: 'POST',
      body: { dismiss: 'hourly' },
    }), badAlertRes)
    assert.equal(badAlertRes.statusCode, 400)

    const clearRes = response()
    await fake.routes.get('/opencode-go/ledger/clear')(request({ method: 'POST', body: {} }), clearRes)
    assert.equal(clearRes.statusCode, 200)

    const wrongMethodRes = response()
    await fake.routes.get('/opencode-go/status')(request({ method: 'POST', body: {} }), wrongMethodRes)
    assert.equal(wrongMethodRes.statusCode, 405)

    for (const dispose of fake.disposers) {
      try { dispose?.() } catch { /* cleanup is best effort */ }
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    await rm(home, { recursive: true, force: true })
  }
})

test('startup reconciles the DSH provider models with the saved selection', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-startup-sync-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  const now = new Date().toISOString()
  const state = {
    version: 1,
    prefs: {
      selected: ['model-a'],
      columns: ['cost', 'context', 'maxOutput', 'input', 'reasoning'],
      catalogExpanded: false,
      newNoticeAck: [],
    },
    catalog: {
      fetchedAt: now,
      models: [
        { id: 'model-a', type: 'chat', name: 'Model A' },
        { id: 'model-b', type: 'chat', name: 'Model B' },
      ],
      seen: {},
    },
    usage: null,
    ledger: { days: {}, lastUsed: {} },
    account: null,
    alerts: { ack: {}, sound: {} },
    updatedAt: now,
  }
  await mkdir(join(home, 'opencode-go'), { recursive: true })
  await writeFile(join(home, 'opencode-go', 'state-test.json'), JSON.stringify(state), 'utf8')
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.endsWith('/usage')) {
      return new Response(JSON.stringify({
        usage: {
          rolling: { status: 'ok', percent: 1, resetsAt: now },
          weekly: { status: 'ok', percent: 2, resetsAt: now },
          monthly: { status: 'ok', percent: 3, resetsAt: now },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (text.endsWith('/me')) {
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected URL ${text}`)
  }
  try {
    const fake = fakeContext({ configured: true })
    apply(fake.ctx)
    await new Promise(resolve => setTimeout(resolve, 150))
    const provider = fake.settings.state.providers[PROVIDER_ID]
    assert.ok(provider, 'startup reconciliation must create the provider')
    assert.deepEqual(provider.models.map(model => model.id), ['model-a'])
    assert.equal(provider.apiKeyEnv, 'OPENCODE_GO_API_KEY')
    for (const dispose of fake.disposers) {
      try { dispose?.() } catch { /* cleanup is best effort */ }
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  } finally {
    globalThis.fetch = previousFetch
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    await rm(home, { recursive: true, force: true })
  }
})

test('inject waits for credentials and status self-heals a missed startup', async () => {
  assert.equal(inject.includes('credentials'), true)
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-late-credentials-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  let usageCalls = 0
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.endsWith('/usage')) {
      usageCalls++
      return new Response(JSON.stringify({
        usage: {
          rolling: { status: 'ok', percent: 1, resetsAt: '2026-12-14T20:00:00.000Z' },
          weekly: { status: 'ok', percent: 2, resetsAt: '2026-12-21T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 3, resetsAt: '2027-01-11T00:00:00.000Z' },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (text.endsWith('/models')) {
      return new Response(JSON.stringify({ object: 'list', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    throw new Error(`unexpected URL ${text}`)
  }
  try {
    const fake = fakeContext({ configured: true })
    const originalGet = fake.ctx.get
    let credentialsAvailable = false
    fake.ctx.get = (name) => (
      name === 'credentials' && !credentialsAvailable
        ? undefined
        : originalGet.call(fake.ctx, name)
    )
    apply(fake.ctx)
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(usageCalls, 0, 'no automatic poll while credentials is unavailable')

    credentialsAvailable = true
    const statusRes = response()
    await fake.routes.get('/opencode-go/status')(request(), statusRes)
    assert.equal(statusRes.statusCode, 200)
    const status = JSON.parse(statusRes.body)
    assert.equal(status.configured, true)
    assert.equal(status.scheduler.started, true)
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.ok(usageCalls >= 1, 'status should activate the usage scheduler')

    for (const dispose of fake.disposers) {
      try { dispose?.() } catch { /* best-effort cleanup */ }
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  } finally {
    globalThis.fetch = previousFetch
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    await rm(home, { recursive: true, force: true })
  }
})

test('credentials/reference-updated activates runtime for an externally available key', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-credential-event-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  let usageCalls = 0
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.endsWith('/usage')) {
      usageCalls++
      return new Response(JSON.stringify({
        usage: {
          rolling: { status: 'ok', percent: 1, resetsAt: '2026-12-14T20:00:00.000Z' },
          weekly: { status: 'ok', percent: 2, resetsAt: '2026-12-21T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 3, resetsAt: '2027-01-11T00:00:00.000Z' },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected URL ${text}`)
  }
  try {
    const fake = fakeContext({ configured: true })
    const originalGet = fake.ctx.get
    let credentialsAvailable = false
    fake.ctx.get = (name) => (
      name === 'credentials' && !credentialsAvailable
        ? undefined
        : originalGet.call(fake.ctx, name)
    )
    apply(fake.ctx)
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(usageCalls, 0)
    credentialsAvailable = true
    const listeners = fake.listeners.get('credentials/reference-updated') ?? []
    assert.equal(listeners.length, 1)
    for (const listener of listeners) listener(CREDENTIAL_REF)
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.ok(usageCalls >= 1, 'credential event should start the scheduler')

    for (const dispose of fake.disposers) {
      try { dispose?.() } catch { /* best-effort cleanup */ }
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  } finally {
    globalThis.fetch = previousFetch
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    await rm(home, { recursive: true, force: true })
  }
})

test('agent turn end refreshes usage once; dialog open bypasses the manual cooldown; diagnostics persist', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-event-refresh-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  let usageCalls = 0
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.endsWith('/usage')) {
      usageCalls++
      return new Response(JSON.stringify({
        usage: {
          rolling: { status: 'ok', percent: 1, resetsAt: '2026-12-14T20:00:00.000Z' },
          weekly: { status: 'ok', percent: 2, resetsAt: '2026-12-21T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 3, resetsAt: '2027-01-11T00:00:00.000Z' },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected URL ${text}`)
  }
  try {
    const fake = fakeContext({ configured: true })
    apply(fake.ctx)
    await new Promise(resolve => setTimeout(resolve, 120))
    const baseline = usageCalls
    assert.ok(baseline >= 1, 'startup should fetch once')

    const trackers = fake.listeners.get('llm/stream') ?? []
    assert.equal(trackers.length, 1)
    const stream = trackers[0](
      { provider: 'opencode-go', model: 'minimax-m4', sessionId: 'session-event-test' },
      async function* () { yield { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    )
    for await (const _chunk of stream) { /* drain */ }
    assert.equal(usageCalls, baseline, 'stream completion alone must not poll')

    await new Promise(resolve => setTimeout(resolve, 1_200))
    assert.equal(usageCalls, baseline + 1, 'the post-stream debounce should refresh once')
    const statusListeners = fake.listeners.get('agent/status') ?? []
    assert.ok(statusListeners.length >= 1)
    for (const listener of statusListeners) {
      listener({ agent: { id: 'session-event-test' }, status: 'idle' })
    }
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.equal(usageCalls, baseline + 1, 'idle after the stream debounce must not duplicate the poll')
    let statusRes = response()
    await fake.routes.get('/opencode-go/status')(request(), statusRes)
    let status = JSON.parse(statusRes.body)
    assert.equal(status.usageSync.lastTrigger, 'turn-end')
    assert.equal(status.usageSync.lastError, null)
    assert.ok(status.usageSync.recent.some(entry => entry.trigger === 'turn-end' && entry.ok === true))
    assert.equal(status.fallbackMs, 300_000)

    const manualRes = response()
    await fake.routes.get('/opencode-go/refresh')(request({ method: 'POST', body: { target: 'usage' } }), manualRes)
    assert.equal(manualRes.statusCode, 200)
    const dialogRes = response()
    await fake.routes.get('/opencode-go/refresh')(
      request({ method: 'POST', body: { target: 'usage', trigger: 'dialog-open' } }),
      dialogRes,
    )
    assert.equal(dialogRes.statusCode, 200, 'dialog-open must not be blocked by the manual cooldown')
    assert.equal(usageCalls, baseline + 3)
    statusRes = response()
    await fake.routes.get('/opencode-go/status')(request(), statusRes)
    status = JSON.parse(statusRes.body)
    assert.equal(status.usageSync.lastTrigger, 'dialog-open')

    const settingsRes = response()
    await fake.routes.get('/opencode-go/settings')(
      request({ method: 'POST', body: { fallbackMs: 0 } }),
      settingsRes,
    )
    assert.equal(settingsRes.statusCode, 200)
    statusRes = response()
    await fake.routes.get('/opencode-go/status')(request(), statusRes)
    assert.equal(JSON.parse(statusRes.body).fallbackMs, 0)

    for (const dispose of fake.disposers) {
      try { dispose?.() } catch { /* best-effort cleanup */ }
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  } finally {
    globalThis.fetch = previousFetch
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    await rm(home, { recursive: true, force: true })
  }
})

test('routes wait for state readiness before reading or writing preferences', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-ready-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  try {
    await mkdir(join(home, 'opencode-go'), { recursive: true })
    const seeded = {
      version: 1,
      settings: { plan: 'go', activeMs: 60_000, idleMs: 60_000 },
      prefs: {
        selected: ['model-a'],
        columns: ['cost', 'context', 'maxOutput', 'input', 'reasoning'],
        catalogExpanded: false,
      },
      catalog: {
        fetchedAt: '2026-12-13T00:00:00.000Z',
        models: [{
          id: 'model-a',
          name: 'Model A',
          type: 'chat',
          description: '',
          contextWindow: 1000,
          maxOutputTokens: 100,
          input: ['text'],
          reasoning: { supported: true, efforts: ['low'] },
          tools: true,
          cost: { input: 1, output: 2, cacheRead: null, cacheWrite: null, multipliers: null },
          monthlyUsage: { go: 10, 'go-plus': 20, 'go-teams': 15 },
          free: false,
          featured: false,
          privacy: { training: false, zdr: true, limitedRegions: false },
          releaseDate: '2026-01-01',
          status: null,
          multiplierFactors: [],
        }],
        seen: { 'model-a': '2026-12-01T00:00:00.000Z' },
      },
      usage: null,
      ledger: { days: {}, lastUsed: {} },
      updatedAt: '2026-12-13T00:00:00.000Z',
    }
    await writeFile(join(home, 'opencode-go', 'state-test.json'), JSON.stringify(seeded), 'utf8')

    const fake = fakeContext()
    apply(fake.ctx)
    // No sleep: an immediate early request must still observe loaded state.
    const detailRes = response()
    await fake.routes.get('/opencode-go/detail')(request(), detailRes)
    assert.equal(detailRes.statusCode, 200)
    const detail = JSON.parse(detailRes.body)
    assert.equal(detail.models.length, 1)
    assert.deepEqual(detail.prefs.selected, ['model-a'])

    const prefsRes = response()
    await fake.routes.get('/opencode-go/prefs')(request({
      method: 'POST',
      body: { selected: ['model-a'], applyProvider: false },
    }), prefsRes)
    assert.equal(prefsRes.statusCode, 200)
    assert.deepEqual(JSON.parse(prefsRes.body).prefs.selected, ['model-a'])

    for (const dispose of fake.disposers) {
      try { dispose?.() } catch { /* best-effort cleanup */ }
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    await rm(home, { recursive: true, force: true })
  }
})

test('a failed account refresh discards stale permissions and expiry', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-account-stale-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  let accountMode = 'ok'
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.endsWith('/v1/usage')) {
      return new Response(JSON.stringify({
        usage: {
          rolling: { status: 'ok', percent: 1, resetsAt: '2026-12-24T20:00:00.000Z' },
          weekly: { status: 'ok', percent: 2, resetsAt: '2026-12-28T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 3, resetsAt: '2027-01-11T00:00:00.000Z' },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (text === 'https://opencode.ai/console/api/v2/me') {
      if (accountMode === 'fail') return new Response('{}', { status: 500 })
      return new Response(JSON.stringify({
        workspace: { name: 'Work' },
        credential: { expires_at: '2027-01-01T00:00:00.000Z' },
        permissions: 'restricted',
        scopes: ['models:request'],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected URL ${text}`)
  }
  try {
    const fake = fakeContext({ configured: true })
    apply(fake.ctx)
    await new Promise(resolve => setTimeout(resolve, 100))
    let statusRes = response()
    await fake.routes.get('/opencode-go/status')(request(), statusRes)
    let status = JSON.parse(statusRes.body)
    assert.equal(status.account.permissions, 'restricted')
    assert.deepEqual(status.account.scopes, ['models:request'])

    accountMode = 'fail'
    const refreshRes = response()
    await fake.routes.get('/opencode-go/refresh')(
      request({ method: 'POST', body: { target: 'usage', trigger: 'dialog-open' } }),
      refreshRes,
    )
    assert.equal(refreshRes.statusCode, 200)
    await new Promise(resolve => setTimeout(resolve, 80))
    statusRes = response()
    await fake.routes.get('/opencode-go/status')(request(), statusRes)
    status = JSON.parse(statusRes.body)
    assert.equal(status.account.permissions, null)
    assert.equal(status.account.expiresAt, null)
    assert.equal(status.account.workspaceName, null)
    assert.deepEqual(status.account.scopes, [])
    assert.equal(status.account.failure.code, 'upstream-error')
    for (const dispose of fake.disposers) {
      try { dispose?.() } catch { /* best-effort cleanup */ }
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  } finally {
    globalThis.fetch = previousFetch
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    await rm(home, { recursive: true, force: true })
  }
})
