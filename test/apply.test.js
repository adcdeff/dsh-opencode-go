import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../index.js'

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
        assert.equal(routes.has(route.path), false, `duplicate route ${route.path}`)
        routes.set(route.path, route.handler)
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
      if (name === 'connection') return { requestRejection: () => undefined }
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
    assert.equal(JSON.stringify(status).includes('oc_sk_test_placeholder_value'), false)

    const detailRes = response()
    await fake.routes.get('/opencode-go/detail')(request(), detailRes)
    assert.equal(detailRes.statusCode, 200)
    const detail = JSON.parse(detailRes.body)
    assert.equal(detail.ok, true)
    assert.deepEqual(detail.models, [])
    assert.equal(detail.ledger.byModel && Object.keys(detail.ledger.byModel).length, 0)
    assert.equal(detail.manualSetup.providerId, 'opencode-go')
    assert.equal(detail.manualSetup.baseURL, 'https://opencode.ai/inference/go/openai/v1')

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
