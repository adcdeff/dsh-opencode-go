/**
 * Integration tests for the preferences route: model selection is validated
 * against the catalog, persisted, and only the selected models are written into
 * the DSH provider. Writes go to a temporary DSH home, never a real profile.
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply } from '../index.js'

/**
 * @param {string} body - JSON text.
 * @returns {object} fake request.
 */
function request(body) {
  const text = JSON.stringify(body)
  const req = Readable.from([Buffer.from(text, 'utf8')])
  req.method = 'POST'
  req.headers = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(text)),
  }
  return req
}

/** @returns {object} fake response. */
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

/**
 * Minimal settings service holding one `llm-pi-ai` providers dictionary.
 * @returns {object} settings service.
 */
function settingsService() {
  const state = {
    revision: 1,
    providers: {
      'opencode-go': {
        displayName: 'OpenCode Go',
        apiKeyEnv: 'OPENCODE_GO_API_KEY',
        api: 'openai-completions',
        baseURL: 'https://opencode.ai/inference/go/openai/v1',
        models: [{ id: 'stale-model' }],
      },
    },
  }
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

/**
 * @param {object} state - settings service state.
 * @param {object} routes - registered routes.
 * @returns {object} the provider profile written by the plugin.
 */
function writtenProfile(state) {
  return state.providers['opencode-go']
}

/**
 * Mount the Host plugin over a seeded state file.
 * @param {object} seed - state JSON to write before apply.
 * @param {{ configured?: boolean }} [options] - credential state.
 * @returns {Promise<object>} harness.
 */
/** Admitted owner Peer used by route tests. */
const OWNER_PEER = Object.freeze({ principal: Object.freeze({ kind: 'owner' }) })

async function mount(seed, options = {}) {
  const configured = options.configured !== false
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-prefs-'))
  const stateDir = join(home, 'opencode-go')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'state-test.json'), JSON.stringify(seed), 'utf8')
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  const routes = new Map()
  const disposers = []
  const settings = settingsService()
  const ctx = {
    logger: { warn() {}, info() {}, debug() {} },
    webServer: {
      register(route) {
        assert.equal(route.auth, 'required')
        routes.set(route.path, (req, res, peer = OWNER_PEER) => route.handler(req, res, peer))
        return () => { routes.delete(route.path) }
      },
    },
    effect(callback) {
      const disposer = callback()
      disposers.push(disposer)
      return disposer
    },
    on() {
      return () => {}
    },
    get(name) {
      if (name === 'settings') return settings
      if (name === 'llm') {
        return {
          listConfigurableProviders() {
            return [{ provider: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'] }]
          },
        }
      }
      if (name === 'credentials') {
        return {
          async describe() {
            return configured
              ? { configured: true, source: 'file', masked: 'oc_sk_ab…1234', writable: true }
              : { configured: false, writable: true }
          },
          async resolve() { return undefined },
          async set() {},
          async unset() {},
        }
      }
      return undefined
    },
  }
  apply(ctx)
  // Establish a deterministic barrier: the status route awaits Host
  // initialization (state load + startup provider reconciliation) before
  // answering, so tests never record a baseline mid-startup.
  const ready = await get(routes, '/opencode-go/status')
  if (ready.status !== 200) throw new Error(`prefs test mount was not ready: ${ready.status}`)
  return {
    routes,
    settings,
    async close() {
      for (const dispose of disposers) {
        try { dispose?.() } catch { /* best effort */ }
      }
      await new Promise(resolve => setTimeout(resolve, 50))
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      if (previousProfile === undefined) delete process.env.DSH_PROFILE
      else process.env.DSH_PROFILE = previousProfile
      await rm(home, { recursive: true, force: true })
    },
  }
}

/**
 * @param {object} [overrides] - top-level state overrides.
 * @returns {object} seeded state with two chat models.
 */
function seedState(overrides = {}) {
  return {
    version: 1,
    settings: { plan: 'go', activeMs: 60_000, idleMs: 60_000 },
    prefs: { selected: null, columns: ['context', 'maxOutput', 'input', 'reasoning', 'price'], catalogExpanded: false },
    catalog: {
      fetchedAt: '2026-12-13T00:00:00.000Z',
      models: [
        {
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
        },
        {
          id: 'model-b',
          name: 'Model B',
          type: 'chat',
          description: '',
          contextWindow: 2000,
          maxOutputTokens: 200,
          input: ['text'],
          reasoning: { supported: false, efforts: [] },
          tools: true,
          cost: { input: 1, output: 2, cacheRead: null, cacheWrite: null, multipliers: null },
          monthlyUsage: { go: 10, 'go-plus': 20, 'go-teams': 15 },
          free: false,
          featured: false,
          privacy: { training: false, zdr: true, limitedRegions: false },
          releaseDate: '2026-01-01',
          status: null,
          multiplierFactors: [],
        },
      ],
      seen: { 'model-a': '2026-12-01T00:00:00.000Z', 'model-b': '2026-12-01T00:00:00.000Z' },
    },
    usage: null,
    ledger: { days: {}, lastUsed: {} },
    updatedAt: '2026-12-13T00:00:00.000Z',
    ...overrides,
  }
}

/**
 * @param {Map<string, Function>} routes - route map.
 * @param {object} body - JSON body.
 * @returns {Promise<{ status: number, body: object }>} response.
 */
async function post(routes, path, body) {
  const res = response()
  await routes.get(path)(request(body), res)
  return { status: res.statusCode, body: res.body === '' ? {} : JSON.parse(res.body) }
}

/**
 * Invoke one GET route with the same fake response shape as {@link post}.
 * @param {Map<string, Function>} routes - route map.
 * @param {string} path - route path.
 * @returns {Promise<{ status: number, body: object }>} response.
 */
async function get(routes, path) {
  const res = response()
  const req = Readable.from([])
  req.method = 'GET'
  req.headers = {}
  await routes.get(path)(req, res)
  return { status: res.statusCode, body: res.body === '' ? {} : JSON.parse(res.body) }
}

test('prefs applies only the selected catalog models to the provider', async () => {
  const harness = await mount(seedState())
  try {
    const result = await post(harness.routes, '/opencode-go/prefs', {
      selected: ['model-b', 'unknown-model'],
      applyProvider: true,
    })
    assert.equal(result.status, 200)
    assert.deepEqual(result.body.prefs.selected, ['model-b'])
    assert.deepEqual(result.body.warnings, [])
    assert.equal(result.body.provider.updated, true)
    const profile = writtenProfile(harness.settings.state)
    assert.deepEqual(profile.models.map(model => model.id), ['model-b'])
    // Other provider fields are preserved.
    assert.equal(profile.baseURL, 'https://opencode.ai/inference/go/openai/v1')
    assert.equal(profile.apiKeyEnv, 'OPENCODE_GO_API_KEY')
  } finally {
    await harness.close()
  }
})

test('prefs keeps an empty selection but never writes an empty provider', async () => {
  const harness = await mount(seedState())
  try {
    const baseline = writtenProfile(harness.settings.state).models.map(model => model.id)
    const result = await post(harness.routes, '/opencode-go/prefs', {
      selected: [],
      applyProvider: true,
    })
    assert.equal(result.status, 200)
    assert.deepEqual(result.body.prefs.selected, [])
    assert.deepEqual(result.body.warnings, ['selection-empty'])
    assert.equal(result.body.provider, null)
    assert.deepEqual(writtenProfile(harness.settings.state).models.map(model => model.id), baseline)
  } finally {
    await harness.close()
  }
})

test('prefs without applyProvider persists without touching the provider', async () => {
  const harness = await mount(seedState())
  try {
    const baseline = writtenProfile(harness.settings.state).models.map(model => model.id)
    const result = await post(harness.routes, '/opencode-go/prefs', {
      selected: ['model-a'],
      columns: ['reasoning', 'price'],
      catalogExpanded: true,
    })
    assert.equal(result.status, 200)
    assert.deepEqual(result.body.prefs, {
      selected: ['model-a'],
      columns: ['cost', 'reasoning', 'context', 'maxOutput', 'input'],
      catalogExpanded: true,
    })
    assert.deepEqual(writtenProfile(harness.settings.state).models.map(model => model.id), baseline)

    // The detail snapshot echoes the persisted preferences.
    const detail = response()
    await harness.routes.get('/opencode-go/detail')({ method: 'GET', headers: {} }, detail)
    const payload = JSON.parse(detail.body)
    assert.deepEqual(payload.prefs.selected, ['model-a'])
    assert.deepEqual(payload.prefs.columns, ['cost', 'reasoning', 'context', 'maxOutput', 'input'])
    assert.equal(payload.models.length, 2)
    assert.equal(payload.models[0].new, false)
  } finally {
    await harness.close()
  }
})

test('prefs rejects malformed payloads', async () => {
  const harness = await mount(seedState())
  try {
    for (const body of [{ selected: 'x' }, { columns: 'x' }, { catalogExpanded: 'yes' }]) {
      const result = await post(harness.routes, '/opencode-go/prefs', body)
      assert.equal(result.status, 400)
    }
  } finally {
    await harness.close()
  }
})

test('prefs never creates or rewrites the provider without a configured key', async () => {
  const harness = await mount(seedState(), { configured: false })
  try {
    const result = await post(harness.routes, '/opencode-go/prefs', {
      selected: ['model-a'],
      applyProvider: true,
    })
    assert.equal(result.status, 200)
    assert.deepEqual(result.body.prefs.selected, ['model-a'])
    assert.equal(result.body.provider, null)
    assert.deepEqual(result.body.warnings, [])
    assert.deepEqual(writtenProfile(harness.settings.state).models, [{ id: 'stale-model' }])
  } finally {
    await harness.close()
  }
})

test('NEW compact reminders acknowledge once while the catalog keeps its NEW badge', async () => {
  const recent = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  const seed = seedState()
  seed.catalog.models[0] = { ...seed.catalog.models[0], releaseDate: recent }
  const harness = await mount(seed)
  try {
    const initial = await get(harness.routes, '/opencode-go/status')
    assert.equal(initial.status, 200)
    assert.ok(initial.body.newModels.some(model => model.id === 'model-a'))

    const acked = await post(harness.routes, '/opencode-go/prefs', {
      ackNewModels: ['model-a', 'missing-model'],
    })
    assert.equal(acked.status, 200)
    assert.equal(acked.body.status.newModels.some(model => model.id === 'model-a'), false)

    // The catalog NEW badge is independent of the compact notice ack.
    const detail = await get(harness.routes, '/opencode-go/detail')
    const row = detail.body.models.find(model => model.id === 'model-a')
    assert.equal(row.new, true)

    const bad = await post(harness.routes, '/opencode-go/prefs', { ackNewModels: 'model-a' })
    assert.equal(bad.status, 400)
  } finally {
    await harness.close()
  }
})

test('usage alerts surface and dismissals persist', async () => {
  const usage = {
    fetchedAt: '2026-12-13T09:00:00.000Z',
    usage: {
      rolling: { status: 'ok', percent: 92, resetsAt: '2026-12-13T14:00:00.000Z' },
      weekly: { status: 'ok', percent: 81, resetsAt: '2026-12-15T00:00:00.000Z' },
      monthly: { status: 'ok', percent: 10, resetsAt: '2027-01-01T00:00:00.000Z' },
    },
    failure: null,
  }
  const harness = await mount(seedState({ usage }))
  try {
    const status = response()
    await harness.routes.get('/opencode-go/status')({ method: 'GET', headers: {} }, status)
    const initial = JSON.parse(status.body)
    assert.deepEqual(initial.alerts.map(alert => [alert.meter, alert.threshold]), [
      ['rolling', 90],
      ['weekly', 80],
    ])
    assert.ok(initial.alerts.every(alert => alert.pendingSound === true))

    // Dismissing the 80% alert the user saw must keep the current 90% alert.
    const stale = await post(harness.routes, '/opencode-go/alerts', {
      dismiss: { meter: 'rolling', threshold: 80 },
    })
    assert.equal(stale.status, 200)
    assert.deepEqual(stale.body.alerts.map(alert => [alert.meter, alert.threshold]), [
      ['rolling', 90],
      ['weekly', 80],
    ])
    assert.equal(stale.body.alerts[0].pendingSound, true)

    // Dismissing the current threshold hides it.
    const dismissed = await post(harness.routes, '/opencode-go/alerts', {
      dismiss: { meter: 'rolling', threshold: 90 },
    })
    assert.deepEqual(dismissed.body.alerts.map(alert => alert.meter), ['weekly'])

    const sounded = await post(harness.routes, '/opencode-go/alerts', {
      markSounded: [{ meter: 'weekly', threshold: 80 }],
    })
    assert.equal(sounded.body.alerts[0].pendingSound, false)

    // A second dismissal of the same watermark is idempotent.
    const idempotent = await post(harness.routes, '/opencode-go/alerts', { dismiss: 'rolling' })
    assert.equal(idempotent.status, 200)
    assert.deepEqual(idempotent.body.alerts.map(alert => alert.meter), ['weekly'])
    const badThreshold = await post(harness.routes, '/opencode-go/alerts', {
      dismiss: { meter: 'rolling', threshold: 42 },
    })
    assert.equal(badThreshold.status, 400)
    const badMeter = await post(harness.routes, '/opencode-go/alerts', { dismiss: 'hourly' })
    assert.equal(badMeter.status, 400)
  } finally {
    await harness.close()
  }
})

test('manual provider refresh and provider actions honor the selection', async () => {
  const harness = await mount(seedState({
    prefs: {
      selected: ['model-b'],
      columns: ['context', 'maxOutput', 'input', 'reasoning', 'price'],
      catalogExpanded: false,
    },
  }))
  const originalFetch = globalThis.fetch
  // The official catalog request is the only network call in this flow; stub it
  // so the test stays offline while exercising the real handler path.
  globalThis.fetch = async () => new Response(JSON.stringify({
    object: 'list',
    data: [
      { id: 'model-a', type: 'chat' },
      { id: 'model-b', type: 'chat' },
      { id: 'model-c', type: 'chat' },
    ],
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const refreshed = await post(harness.routes, '/opencode-go/refresh', { target: 'catalog', apply: true })
    assert.equal(refreshed.status, 200)
    assert.deepEqual(writtenProfile(harness.settings.state).models.map(model => model.id), ['model-b'])

    const ensured = await post(harness.routes, '/opencode-go/provider', { action: 'refresh-models' })
    assert.equal(ensured.status, 200)
    assert.deepEqual(writtenProfile(harness.settings.state).models.map(model => model.id), ['model-b'])
  } finally {
    globalThis.fetch = originalFetch
    await harness.close()
  }
})
