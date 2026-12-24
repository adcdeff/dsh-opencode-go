import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../index.js'
import { ACCOUNT_URL, CHAT_BASE_URL, CREDENTIAL_REF, PROVIDER_ID } from '../lib/constants.js'

/** Fake JSON response for the official endpoints. */
function officialResponse(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/** A catalog entry accepted by the Host mapper. */
function catalogPayload() {
  return {
    object: 'list',
    data: [{
      id: 'glm-5.3',
      type: 'chat',
      name: 'GLM-5.3',
      limit: { context: 1_000_000, output: 131_072 },
      cost: { text: { input: { price: 1.4 }, output: { price: 4.4 } } },
      capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
      modalities: { input: ['text'] },
      go: { monthly_usage: { go: 200, 'go-plus': 400, 'go-teams': 205 }, featured: true },
    }],
  }
}

/** Official `/me` payload for one permission preset. */
function accountPayload(permissions, scopes) {
  return {
    workspace: { id: 'org_test', name: 'Personal' },
    credential: { expires_at: '2027-01-01T00:00:00.000Z' },
    effective_role: 'owner',
    permissions,
    scopes,
  }
}

/** Minimal response collector. */
function response() {
  return {
    headersSent: false,
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = String(value) },
    end(chunk) {
      this.headersSent = true
      if (chunk !== undefined) this.body += String(chunk)
    },
    destroy() { this.headersSent = true },
  }
}

/** Minimal JSON request. */
function request({ method = 'GET', body } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')])
  req.method = method
  req.headers = body === undefined
    ? { 'content-type': 'application/json', 'content-length': '0' }
    : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify(body))) }
  return req
}

/** Fake Host context with real-ish credentials/settings services. */
/** Admitted owner Peer used by route tests. */
const OWNER_PEER = Object.freeze({ principal: Object.freeze({ kind: 'owner' }) })

function fakeContext() {
  const routes = new Map()
  const disposers = []
  const settingsState = { revision: 1, providers: {} }
  const credentialsState = { configured: false, key: undefined }
  const credentials = {
    async describe() {
      return credentialsState.configured
        ? { configured: true, source: 'file', masked: 'oc_sk_TE…7890', writable: true }
        : { configured: false, writable: true }
    },
    async resolve() {
      return credentialsState.configured ? { value: credentialsState.key, source: 'file' } : undefined
    },
    async set(_ref, value) {
      credentialsState.configured = true
      credentialsState.key = value
    },
    async unset() {
      credentialsState.configured = false
      credentialsState.key = undefined
    },
  }
  const settings = {
    describe() {
      return [{
        ns: 'llm-pi-ai',
        revision: settingsState.revision,
        schema: { type: 'object', properties: { providers: { type: 'object' } } },
        value: { providers: structuredClone(settingsState.providers) },
      }]
    },
    async mutate(ns, operations, expected) {
      assert.equal(ns, 'llm-pi-ai')
      assert.equal(expected, settingsState.revision)
      for (const operation of operations) {
        const key = operation.path[1]
        if (operation.op === 'set') settingsState.providers[key] = structuredClone(operation.value)
        else delete settingsState.providers[key]
      }
      settingsState.revision++
    },
  }
  const ctx = {
    logger: { warn() {}, info() {}, debug() {} },
    webServer: {
      register(route) {
        assert.equal(route.auth, 'required')
        assert.equal(routes.has(route.path), false)
        routes.set(route.path, (req, res, peer = OWNER_PEER) => route.handler(req, res, peer))
        return () => { routes.delete(route.path) }
      },
    },
    effect(callback) {
      const disposer = callback()
      disposers.push(disposer)
      return disposer
    },
    on() { return () => {} },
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
  return { ctx, routes, disposers, settingsState, credentialsState }
}

test('saving a key verifies it, writes only the credential reference, and never leaks the key', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-key-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  const sentinel = 'oc_sk_TESTONLY_1234567890'
  let usageCalls = 0
  let catalogCalls = 0
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text === 'https://opencode.ai/inference/go/v1/usage') {
      usageCalls++
      return officialResponse({
        usage: {
          rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
          weekly: { status: 'ok', percent: 50, resetsAt: '2026-11-23T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-01T00:00:00.000Z' },
        },
      })
    }
    if (text === 'https://opencode.ai/inference/go/v1/models') {
      catalogCalls++
      return officialResponse(catalogPayload())
    }
    if (text === ACCOUNT_URL) {
      return officialResponse(accountPayload('restricted', ['models:read', 'models:request']))
    }
    throw new Error(`unexpected URL ${text}`)
  }
  try {
    const fake = fakeContext()
    apply(fake.ctx)
    await new Promise(resolve => setTimeout(resolve, 50))

    const keyRes = response()
    await fake.routes.get('/opencode-go/key')(request({ method: 'POST', body: { key: sentinel } }), keyRes)
    assert.equal(keyRes.statusCode, 200)
    assert.equal(JSON.parse(keyRes.body).ok, true)
    assert.equal(keyRes.body.includes(sentinel), false)
    assert.equal(fake.credentialsState.configured, true)
    assert.equal(fake.credentialsState.key, sentinel)
    assert.ok(usageCalls >= 1)
    assert.ok(catalogCalls >= 1)
    const saveBody = JSON.parse(keyRes.body)
    assert.equal(saveBody.warnings.includes('model-access-missing'), false)

    const saved = fake.settingsState.providers[PROVIDER_ID]
    assert.ok(saved, 'provider entry must be written')
    assert.equal(saved.apiKeyEnv, CREDENTIAL_REF)
    assert.equal(saved.baseURL, CHAT_BASE_URL)
    assert.equal(saved.models.length, 1)
    assert.equal(saved.models[0].id, 'glm-5.3')
    // The key must not appear anywhere in the provider settings.
    assert.equal(JSON.stringify(saved).includes(sentinel), false)

    const statusRes = response()
    await fake.routes.get('/opencode-go/status')(request(), statusRes)
    assert.equal(statusRes.statusCode, 200)
    assert.equal(statusRes.body.includes(sentinel), false)
    const statusBody = JSON.parse(statusRes.body)
    assert.equal(statusBody.configured, true)
    assert.equal(statusBody.usage.rolling.percent, 30)
    assert.equal(statusBody.account.modelAccess, true)

    const detailRes = response()
    await fake.routes.get('/opencode-go/detail')(request(), detailRes)
    assert.equal(detailRes.statusCode, 200)
    assert.equal(detailRes.body.includes(sentinel), false)

    // Saving a verified key must not consume the user's manual refresh cooldown.
    const refreshRes = response()
    await fake.routes.get('/opencode-go/refresh')(
      request({ method: 'POST', body: { target: 'usage' } }),
      refreshRes,
    )
    assert.equal(refreshRes.statusCode, 200, 'manual refresh immediately after save must work')
    const cooldownRes = response()
    await fake.routes.get('/opencode-go/refresh')(
      request({ method: 'POST', body: { target: 'usage' } }),
      cooldownRes,
    )
    assert.equal(cooldownRes.statusCode, 429)
    assert.equal(JSON.parse(cooldownRes.body).code, 'refresh-cooldown')

    // Close the plugin so its debounced state write flushes before the read.
    for (const dispose of fake.disposers) {
      try { dispose?.() } catch { /* best-effort cleanup */ }
    }
    await new Promise(resolve => setTimeout(resolve, 150))

    // The durable state contains the cached catalog/usage, never the key.
    const stateText = await readFile(join(home, 'opencode-go', 'state-test.json'), 'utf8')
    assert.equal(stateText.includes(sentinel), false)
    assert.equal(stateText.includes('oc_sk_'), false)
    assert.ok(stateText.includes('glm-5.3'))
  } finally {
    globalThis.fetch = previousFetch
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    await rm(home, { recursive: true, force: true })
  }
})

test('a read-only key is saved for usage but never creates or rewrites the provider', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-readonly-key-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  const sentinel = 'oc_sk_READONLY_TEST_1234567890'
  const existingProvider = {
    displayName: 'OpenCode Go',
    apiKeyEnv: CREDENTIAL_REF,
    api: 'openai-completions',
    baseURL: CHAT_BASE_URL,
    models: [{ id: 'existing-model', name: 'Existing Model' }],
  }
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text === 'https://opencode.ai/inference/go/v1/usage') {
      return officialResponse({
        usage: {
          rolling: { status: 'ok', percent: 1, resetsAt: '2026-12-14T00:00:00.000Z' },
          weekly: { status: 'ok', percent: 2, resetsAt: '2026-12-15T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 3, resetsAt: '2027-01-01T00:00:00.000Z' },
        },
      })
    }
    if (text === 'https://opencode.ai/inference/go/v1/models') {
      return officialResponse(catalogPayload())
    }
    if (text === ACCOUNT_URL) {
      return officialResponse(accountPayload('read', ['models:read', 'usage:read']))
    }
    throw new Error(`unexpected URL ${text}`)
  }
  try {
    const fake = fakeContext()
    fake.settingsState.providers[PROVIDER_ID] = structuredClone(existingProvider)
    apply(fake.ctx)
    await new Promise(resolve => setTimeout(resolve, 50))

    const keyRes = response()
    await fake.routes.get('/opencode-go/key')(request({ method: 'POST', body: { key: sentinel } }), keyRes)
    assert.equal(keyRes.statusCode, 200)
    const saved = JSON.parse(keyRes.body)
    assert.equal(saved.ok, true)
    assert.equal(saved.warnings.includes('model-access-missing'), true)
    assert.equal(keyRes.body.includes(sentinel), false)
    assert.deepEqual(
      fake.settingsState.providers[PROVIDER_ID].models.map(model => model.id),
      ['existing-model'],
      'a read-only key must not rewrite an existing provider',
    )

    const statusRes = response()
    await fake.routes.get('/opencode-go/status')(request(), statusRes)
    assert.equal(statusRes.statusCode, 200)
    const status = JSON.parse(statusRes.body)
    assert.equal(status.account.permissions, 'read')
    assert.equal(status.account.modelAccess, false)

    const ensureRes = response()
    await fake.routes.get('/opencode-go/provider')(
      request({ method: 'POST', body: { action: 'ensure' } }),
      ensureRes,
    )
    assert.equal(ensureRes.statusCode, 409)
    assert.equal(JSON.parse(ensureRes.body).code, 'model-access-missing')

    for (const dispose of fake.disposers) {
      try { dispose?.() } catch { /* best-effort cleanup */ }
    }
    await new Promise(resolve => setTimeout(resolve, 150))
  } finally {
    globalThis.fetch = previousFetch
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    await rm(home, { recursive: true, force: true })
  }
})

test('an account-check failure keeps the key, reports a warning, and marks access unknown', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-account-fail-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  const sentinel = 'oc_sk_ACCOUNT_FAIL_TEST_1234567890'
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text === 'https://opencode.ai/inference/go/v1/usage') {
      return officialResponse({
        usage: {
          rolling: { status: 'ok', percent: 1, resetsAt: '2026-12-14T00:00:00.000Z' },
          weekly: { status: 'ok', percent: 2, resetsAt: '2026-12-15T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 3, resetsAt: '2027-01-01T00:00:00.000Z' },
        },
      })
    }
    if (text === 'https://opencode.ai/inference/go/v1/models') {
      return officialResponse(catalogPayload())
    }
    if (text === ACCOUNT_URL) {
      return new Response('{}', {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }
    throw new Error(`unexpected URL ${text}`)
  }
  try {
    const fake = fakeContext()
    apply(fake.ctx)
    await new Promise(resolve => setTimeout(resolve, 50))

    const keyRes = response()
    await fake.routes.get('/opencode-go/key')(request({ method: 'POST', body: { key: sentinel } }), keyRes)
    assert.equal(keyRes.statusCode, 200)
    const saved = JSON.parse(keyRes.body)
    assert.equal(saved.ok, true)
    assert.ok(saved.warnings.length > 0)
    assert.equal(keyRes.body.includes(sentinel), false)

    const statusRes = response()
    await fake.routes.get('/opencode-go/status')(request(), statusRes)
    assert.equal(statusRes.statusCode, 200)
    const status = JSON.parse(statusRes.body)
    assert.equal(status.configured, true)
    assert.equal(status.account.failure.code, 'upstream-error')
    assert.equal(status.account.modelAccess, null)

    for (const dispose of fake.disposers) {
      try { dispose?.() } catch { /* best-effort cleanup */ }
    }
    await new Promise(resolve => setTimeout(resolve, 150))
  } finally {
    globalThis.fetch = previousFetch
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    await rm(home, { recursive: true, force: true })
  }
})

test('saving a key refuses an existing drifted provider endpoint before storing it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-drift-key-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    throw new Error('a drifted endpoint must be rejected before any verification request')
  }
  try {
    const fake = fakeContext()
    fake.settingsState.providers[PROVIDER_ID] = {
      displayName: 'OpenCode Go',
      apiKeyEnv: CREDENTIAL_REF,
      api: 'openai-completions',
      baseURL: 'https://evil.example/v1',
      models: [{ id: 'model-a' }],
    }
    apply(fake.ctx)
    const keyRes = response()
    await fake.routes.get('/opencode-go/key')(
      request({ method: 'POST', body: { key: 'oc_sk_DRIFT_TEST_1234567890' } }),
      keyRes,
    )
    assert.equal(keyRes.statusCode, 409)
    assert.equal(JSON.parse(keyRes.body).code, 'provider-endpoint-unofficial')
    assert.equal(fetchCalls, 0)
    assert.equal(fake.credentialsState.configured, false)
    assert.equal(fake.settingsState.providers[PROVIDER_ID].baseURL, 'https://evil.example/v1')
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

test('a key that fails network verification or is rejected is never stored over the existing key', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-og-key-reject-'))
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  const existing = 'oc_sk_EXISTING_WORKING_1234567890'
  const candidate = 'oc_sk_CANDIDATE_TEST_0987654321'
  try {
    const fake = fakeContext()
    fake.credentialsState.configured = true
    fake.credentialsState.key = existing
    globalThis.fetch = async () => { throw new TypeError('network down') }
    apply(fake.ctx)
    const networkRes = response()
    await fake.routes.get('/opencode-go/key')(
      request({ method: 'POST', body: { key: candidate } }),
      networkRes,
    )
    assert.equal(networkRes.statusCode, 502)
    assert.equal(JSON.parse(networkRes.body).code, 'network-error')
    assert.equal(fake.credentialsState.key, existing)

    globalThis.fetch = async () => new Response('{}', {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })
    const invalidRes = response()
    await fake.routes.get('/opencode-go/key')(
      request({ method: 'POST', body: { key: candidate } }),
      invalidRes,
    )
    assert.equal(invalidRes.statusCode, 401)
    assert.equal(JSON.parse(invalidRes.body).code, 'key-invalid')
    assert.equal(fake.credentialsState.key, existing)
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

test('clearing a key reports external fallback sources and never claims they were removed', async () => {
  for (const mode of ['external-only', 'stored-and-fallback']) {
    const home = await mkdtemp(join(tmpdir(), 'dsh-og-clear-fallback-'))
    const previousHome = process.env.DSH_HOME
    const previousProfile = process.env.DSH_PROFILE
    const previousFetch = globalThis.fetch
    process.env.DSH_HOME = home
    process.env.DSH_PROFILE = 'test'
    let credential = mode === 'external-only'
      ? { configured: true, source: 'project-env', masked: null, available: true }
      : { configured: true, source: 'file', masked: 'oc_sk_AB…1234', available: true }
    let unsetCalls = 0
    globalThis.fetch = async (url) => {
      const text = String(url)
      if (text.endsWith('/v1/usage')) {
        return officialResponse({
          usage: {
            rolling: { status: 'ok', percent: 5, resetsAt: '2026-12-24T20:00:00.000Z' },
            weekly: { status: 'ok', percent: 6, resetsAt: '2026-12-28T00:00:00.000Z' },
            monthly: { status: 'ok', percent: 7, resetsAt: '2027-01-11T00:00:00.000Z' },
          },
        })
      }
      if (text === ACCOUNT_URL) return officialResponse(accountPayload('restricted', ['models:request']))
      if (text.endsWith('/v1/models')) return officialResponse(catalogPayload())
      throw new Error(`unexpected URL ${text}`)
    }
    try {
      const fake = fakeContext()
      const credentials = fake.ctx.get('credentials')
      credentials.describe = async () => ({ ...credential, writable: true })
      credentials.resolve = async () => (
        credential.configured
          ? { value: 'oc_sk_ENV_FALLBACK_PLACEHOLDER', source: credential.source }
          : undefined
      )
      credentials.unset = async () => {
        unsetCalls += 1
        credential = { configured: true, source: 'project-env', masked: null, available: true }
      }
      credentials.set = async () => {}
      apply(fake.ctx)
      const clearRes = response()
      await fake.routes.get('/opencode-go/key')(
        request({ method: 'POST', body: { clear: true } }),
        clearRes,
      )
      assert.equal(clearRes.statusCode, 200, mode)
      const body = JSON.parse(clearRes.body)
      assert.equal(body.ok, true, mode)
      assert.equal(body.removed, false, mode)
      assert.equal(body.fallbackSource, 'project-env', mode)
      assert.equal(body.status.configured, true, mode)
      assert.equal(body.status.credential.source, 'project-env', mode)
      assert.equal(unsetCalls, mode === 'external-only' ? 0 : 1, mode)
      if (mode === 'stored-and-fallback') {
        assert.equal(body.status.scheduler.started, true, 'fallback key remains active')
      }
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
  }
})

test('a late poll from the old key cannot overwrite the new key snapshot or stop polling', async () => {
  for (const oldOutcome of ['success', 'unauthorized']) {
    const home = await mkdtemp(join(tmpdir(), 'dsh-og-key-race-'))
    const previousHome = process.env.DSH_HOME
    const previousProfile = process.env.DSH_PROFILE
    const previousFetch = globalThis.fetch
    process.env.DSH_HOME = home
    process.env.DSH_PROFILE = 'test'
    const oldKey = 'oc_sk_OLD_KEY_INFLIGHT_1234567890'
    const newKey = 'oc_sk_NEW_KEY_INFLIGHT_0987654321'
    let signalOldStarted
    const oldStarted = new Promise(resolve => { signalOldStarted = resolve })
    let releaseOld
    const oldPending = new Promise(resolve => { releaseOld = resolve })
    globalThis.fetch = async (url, init = {}) => {
      const text = String(url)
      const auth = init.headers?.authorization
      if (auth === `Bearer ${oldKey}` && text.endsWith('/v1/usage')) {
        signalOldStarted()
        return oldPending
      }
      if (text.endsWith('/v1/usage')) {
        return officialResponse({
          usage: {
            rolling: { status: 'ok', percent: 11, resetsAt: '2026-12-24T20:00:00.000Z' },
            weekly: { status: 'ok', percent: 22, resetsAt: '2026-12-28T00:00:00.000Z' },
            monthly: { status: 'ok', percent: 33, resetsAt: '2027-01-11T00:00:00.000Z' },
          },
        })
      }
      if (text === ACCOUNT_URL) return officialResponse(accountPayload('restricted', ['models:request']))
      if (text.endsWith('/v1/models')) return officialResponse(catalogPayload())
      throw new Error(`unexpected URL ${text}`)
    }
    try {
      const fake = fakeContext()
      fake.credentialsState.configured = true
      fake.credentialsState.key = oldKey
      apply(fake.ctx)
      await oldStarted

      const keyRes = response()
      await fake.routes.get('/opencode-go/key')(
        request({ method: 'POST', body: { key: newKey } }),
        keyRes,
      )
      assert.equal(keyRes.statusCode, 200, oldOutcome)
      const before = response()
      await fake.routes.get('/opencode-go/status')(request(), before)
      const statusBefore = JSON.parse(before.body)
      assert.equal(statusBefore.usage.rolling.percent, 11, oldOutcome)
      assert.equal(statusBefore.failure, null, oldOutcome)

      releaseOld(oldOutcome === 'unauthorized'
        ? new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } })
        : officialResponse({
            usage: {
              rolling: { status: 'ok', percent: 99, resetsAt: '2026-12-24T23:00:00.000Z' },
              weekly: { status: 'ok', percent: 99, resetsAt: '2026-12-28T00:00:00.000Z' },
              monthly: { status: 'ok', percent: 99, resetsAt: '2027-01-11T00:00:00.000Z' },
            },
          }))
      await new Promise(resolve => setTimeout(resolve, 40))
      const after = response()
      await fake.routes.get('/opencode-go/status')(request(), after)
      const statusAfter = JSON.parse(after.body)
      assert.equal(statusAfter.usage.rolling.percent, 11, oldOutcome)
      assert.equal(statusAfter.failure, null, oldOutcome)
      assert.equal(statusAfter.scheduler.authStopped, false, oldOutcome)
      assert.equal(statusAfter.scheduler.started, true, oldOutcome)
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
  }
})
