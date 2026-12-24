import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ProviderError,
  buildProviderProfile,
  ensureProvider,
  findPiAiNamespace,
  providerStatus,
  refreshProviderModels,
  removeProvider,
} from '../lib/provider.js'
import { CHAT_BASE_URL, CREDENTIAL_REF, ERRORS, PROVIDER_ID } from '../lib/constants.js'

/** A normalized catalog entry used by the provider builder. */
function chatModel(overrides = {}) {
  return {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    type: 'chat',
    description: 'test',
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    input: ['text'],
    reasoning: { supported: true, efforts: ['low', 'high', 'max'] },
    tools: true,
    cost: { input: 1.4, output: 4.4, cacheRead: null, cacheWrite: null, multipliers: null },
    monthlyUsage: { go: 200, 'go-plus': 400, 'go-teams': 205 },
    free: false,
    featured: true,
    privacy: { training: false, zdr: true, limitedRegions: false },
    ...overrides,
  }
}

/** A fake llm directory naming the llm-pi-ai settings entry. */
function fakeLlm(settingsNs = 'llm-pi-ai') {
  return {
    listConfigurableProviders() {
      return [{ provider: 'openai', settingsNs, settingsPath: ['providers', 'openai'] }]
    },
  }
}

/** A minimal settings service with revisioned providers mutation. */
function fakeSettings(initial = {}) {
  const state = {
    revision: 3,
    value: { providers: structuredClone(initial) },
  }
  const settings = {
    describe() {
      return [{
        ns: 'llm-pi-ai',
        revision: state.revision,
        schema: { type: 'object', properties: { providers: { type: 'object' } } },
        value: structuredClone(state.value),
      }]
    },
    async mutate(ns, operations, expectedRevision) {
      assert.equal(ns, 'llm-pi-ai')
      assert.equal(expectedRevision, state.revision)
      for (const operation of operations) {
        const [, key] = operation.path
        if (operation.op === 'set') state.value.providers[key] = structuredClone(operation.value)
        else delete state.value.providers[key]
      }
      state.revision++
    },
    snapshot() {
      return structuredClone(state.value.providers)
    },
    state,
  }
  return settings
}

test('findPiAiNamespace uses the llm directory settings namespace', () => {
  assert.deepEqual(findPiAiNamespace({ llm: fakeLlm(), settings: undefined }), {
    settingsNs: 'llm-pi-ai',
    entry: { provider: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'] },
  })
})

test('findPiAiNamespace recognizes the DSH 0.4 dictionary entries beside the installed opencode-go catalog route', () => {
  const llm = {
    listConfigurableProviders() {
      return [
        { provider: 'opencode-go', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode-go'], declared: false },
        { provider: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], declared: false },
      ]
    },
  }
  assert.deepEqual(findPiAiNamespace({ llm, settings: undefined }), {
    settingsNs: 'llm-pi-ai',
    entry: { provider: 'opencode-go', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode-go'], declared: false },
  })
})

test('findPiAiNamespace falls back to a providers settings schema', () => {
  const settings = fakeSettings()
  assert.deepEqual(findPiAiNamespace({ settings }), { settingsNs: 'llm-pi-ai' })
})

test('findPiAiNamespace refuses an unrelated adapter providers section', () => {
  const unrelated = {
    listConfigurableProviders() {
      return [{ provider: 'other', settingsNs: 'other-adapter', settingsPath: ['providers', 'other'] }]
    },
  }
  assert.equal(findPiAiNamespace({ llm: unrelated, settings: { describe: () => [] } }), null)
})

test('buildProviderProfile writes a credential reference and official endpoint', () => {
  const profile = buildProviderProfile([
    chatModel(),
    chatModel({ id: 'embedding', type: 'embedding', input: ['text'] }),
    chatModel({
      id: 'mimo',
      name: 'MiMo',
      input: ['text', 'image'],
      reasoning: { supported: false, efforts: [] },
      cost: null,
      monthlyUsage: null,
    }),
  ])
  assert.equal(profile.apiKeyEnv, CREDENTIAL_REF)
  assert.equal(profile.baseURL, CHAT_BASE_URL)
  assert.equal(profile.api, 'openai-completions')
  assert.equal(profile.models.length, 2)
  assert.equal(profile.models[0].id, 'glm-5.3')
  assert.deepEqual(profile.models[0].reasoningEfforts, { off: null, low: 'low', high: 'high', max: 'max' })
  assert.equal(profile.models[1].reasoningEfforts, false)
  assert.deepEqual(profile.models[1].input, ['text', 'image'])
  assert.equal(JSON.stringify(profile).includes('oc_sk_'), false)
})

test('buildProviderProfile refuses an empty catalog', () => {
  assert.throws(() => buildProviderProfile([]), { code: ERRORS.CATALOG_UNAVAILABLE })
})

test('ensureProvider creates the route once and preserves an existing profile', async () => {
  const settings = fakeSettings()
  const first = await ensureProvider({ llm: fakeLlm(), settings, models: [chatModel()] })
  assert.equal(first.created, true)
  assert.equal(settings.snapshot()[PROVIDER_ID].apiKeyEnv, CREDENTIAL_REF)

  settings.state.value.providers[PROVIDER_ID].compat = { supportsDeveloperRole: false }
  const second = await ensureProvider({ llm: fakeLlm(), settings, models: [chatModel({ id: 'other' })] })
  assert.equal(second.created, false)
  assert.equal(settings.snapshot()[PROVIDER_ID].models[0].id, 'glm-5.3')
  assert.deepEqual(settings.snapshot()[PROVIDER_ID].compat, { supportsDeveloperRole: false })
})

test('refreshProviderModels replaces only the model list', async () => {
  const settings = fakeSettings({
    [PROVIDER_ID]: {
      displayName: 'Custom',
      apiKeyEnv: CREDENTIAL_REF,
      api: 'openai-completions',
      baseURL: CHAT_BASE_URL,
      compat: { supportsDeveloperRole: false },
      models: [{ id: 'old' }],
    },
  })
  const result = await refreshProviderModels({
    llm: fakeLlm(),
    settings,
    models: [chatModel({ id: 'new-model' })],
  })
  assert.equal(result.updated, true)
  const profile = settings.snapshot()[PROVIDER_ID]
  assert.equal(profile.displayName, 'Custom')
  assert.deepEqual(profile.compat, { supportsDeveloperRole: false })
  assert.deepEqual(profile.models.map(model => model.id), ['new-model'])
})

test('removeProvider removes only this provider route', async () => {
  const settings = fakeSettings({
    [PROVIDER_ID]: { apiKeyEnv: CREDENTIAL_REF, models: [] },
    other: { apiKeyEnv: 'OTHER', models: [] },
  })
  const result = await removeProvider({ llm: fakeLlm(), settings })
  assert.equal(result.removed, true)
  assert.equal(settings.snapshot()[PROVIDER_ID], undefined)
  assert.ok(settings.snapshot().other)
})

test('providerStatus reports configuration and endpoint drift', () => {
  const settings = fakeSettings({
    [PROVIDER_ID]: {
      displayName: 'OpenCode Go',
      apiKeyEnv: CREDENTIAL_REF,
      baseURL: CHAT_BASE_URL,
      models: [{ id: 'a' }, { id: 'b' }],
    },
  })
  const status = providerStatus({ llm: fakeLlm(), settings })
  assert.equal(status.configured, true)
  assert.equal(status.modelCount, 2)
  assert.deepEqual(status.modelIds, ['a', 'b'])
  assert.equal(status.endpointOfficial, true)

  settings.snapshot()[PROVIDER_ID].baseURL = 'https://example.invalid/v1'
  // Recreate the state because snapshot() returns a detached copy.
  const drifted = fakeSettings({
    [PROVIDER_ID]: { baseURL: 'https://example.invalid/v1', models: [] },
  })
  assert.equal(providerStatus({ llm: fakeLlm(), settings: drifted }).endpointOfficial, false)
})

test('provider writes refuse an existing non-official endpoint, but removal stays available', async () => {
  const drifted = {
    [PROVIDER_ID]: {
      displayName: 'OpenCode Go',
      apiKeyEnv: CREDENTIAL_REF,
      api: 'openai-completions',
      baseURL: 'https://evil.example/v1',
      models: [{ id: 'old' }],
    },
  }
  const settings = fakeSettings(drifted)
  await assert.rejects(
    ensureProvider({ llm: fakeLlm(), settings, models: [chatModel()] }),
    { code: ERRORS.PROVIDER_ENDPOINT_UNOFFICIAL },
  )
  await assert.rejects(
    refreshProviderModels({ llm: fakeLlm(), settings, models: [chatModel({ id: 'new-model' })] }),
    { code: ERRORS.PROVIDER_ENDPOINT_UNOFFICIAL },
  )
  assert.equal(settings.snapshot()[PROVIDER_ID].baseURL, 'https://evil.example/v1')
  assert.deepEqual(settings.snapshot()[PROVIDER_ID].models.map(model => model.id), ['old'])
  const removed = await removeProvider({ llm: fakeLlm(), settings })
  assert.equal(removed.removed, true)
  assert.equal(settings.snapshot()[PROVIDER_ID], undefined)
})

test('provider operations surface a missing llm-pi-ai namespace', async () => {
  await assert.rejects(
    ensureProvider({
      llm: { listConfigurableProviders: () => [] },
      settings: { describe: () => [] },
      models: [chatModel()],
    }),
    (error) => error instanceof ProviderError && error.code === ERRORS.PROVIDER_MISSING,
  )
})
