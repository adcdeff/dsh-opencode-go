/**
 * Unit tests for lib/catalog.js: strict upstream mapping, provider/UI shaping
 * and catalog fetching.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CHAT_MODEL_TYPE,
  ERRORS,
  MAX_CATALOG_MODELS,
  MODELS_URL,
  THINKING_LEVELS,
} from '../../lib/constants.js'
import {
  chatModels,
  fetchCatalog,
  findModel,
  normalizeCatalog,
  toProviderModels,
  toUiModels,
} from '../../lib/catalog.js'
import { OfficialRequestError } from '../../lib/fetch.js'

/**
 * @param {unknown} payload - JSON payload.
 * @returns {Response} fake JSON response.
 */
function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * @param {string} code - expected code.
 * @returns {(error: unknown) => boolean} predicate.
 */
function isCode(code) {
  return (error) => error instanceof OfficialRequestError && error.code === code
}

/**
 * @param {string} id - model id.
 * @param {string} [type] - model type.
 * @returns {object} raw catalog entry with unique defaults.
 */
function rawModel(id, type = CHAT_MODEL_TYPE) {
  return { id, type, name: id.toUpperCase() }
}

const FULL_PAYLOAD = {
  object: 'list',
  data: [
    {
      id: 'opencode-go/sonnet',
      name: 'Sonnet',
      type: 'chat',
      description: 'Balanced model',
      limit: { context: 200_000, output: 64_000 },
      modalities: { input: ['text', 'image/png'] },
      capabilities: {
        reasoning: { supported: true, effort: ['none', 'minimal', 'low', 'medium', 'high', 'none'] },
        tools: { supported: true },
      },
      cost: {
        text: {
          input: { price: 3, cache: { read: 0.3, write: 3.75 } },
          output: { price: 15 },
        },
        multipliers: [{ when: { utc_days: { in: ['sat', 'sun'] } }, factor: 0.5 }],
      },
      go: {
        monthly_usage: { go: 60, 'go-plus': 120 },
        featured: true,
        training: false,
        zdr: true,
        limited_regions: false,
      },
    },
    rawModel('opencode-go/embed', 'embedding'),
    rawModel('opencode-go/minimal'),
    {
      id: 'opencode-go/vision',
      type: 'chat',
      modalities: { input: ['image/png'] },
    },
    { id: 'opencode-go/free', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
    { id: '', type: 'chat' },
    { type: 'chat' },
    null,
    'nope',
    { id: 'opencode-go/minimal', type: 'chat' },
  ],
}

test('normalizeCatalog maps the full catalog strictly and drops invalid entries', () => {
  const { models } = normalizeCatalog(FULL_PAYLOAD)
  const ids = models.map(model => model.id)
  assert.deepEqual(ids, [
    'opencode-go/sonnet',
    'opencode-go/embed',
    'opencode-go/minimal',
    'opencode-go/vision',
    'opencode-go/free',
  ])

  const full = models[0]
  assert.equal(full.name, 'Sonnet')
  assert.equal(full.description, 'Balanced model')
  assert.equal(full.contextWindow, 200_000)
  assert.equal(full.maxOutputTokens, 64_000)
  assert.deepEqual(full.input, ['text', 'image'])
  assert.equal(full.reasoning.supported, true)
  assert.deepEqual(full.reasoning.efforts, ['none', 'minimal', 'low', 'medium', 'high'])
  assert.equal(full.tools, true)
  assert.deepEqual(full.cost, {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    multipliers: [{ when: { utc_days: { in: ['sat', 'sun'] } }, factor: 0.5 }],
  })
  assert.deepEqual(full.monthlyUsage, { go: 60, 'go-plus': 120, 'go-teams': null })
  assert.equal(full.free, false)
  assert.equal(full.featured, true)
  assert.deepEqual(full.privacy, { training: false, zdr: true, limitedRegions: false })

  const minimal = models[2]
  assert.equal(minimal.contextWindow, 1_000_000)
  assert.equal(minimal.maxOutputTokens, 128_000)
  assert.deepEqual(minimal.input, ['text'])
  assert.equal(minimal.tools, false)
  assert.equal(minimal.cost, null)
  assert.equal(minimal.monthlyUsage, null)
  assert.equal(minimal.description, '')
  assert.equal(minimal.name, 'OPENCODE-GO/MINIMAL')
  assert.equal(minimal.reasoning.supported, false)
  assert.deepEqual(minimal.reasoning.efforts, [])

  const vision = models[3]
  assert.deepEqual(vision.input, ['image'])
  assert.equal(vision.free, true)
  assert.equal(models[4].free, true)
})

test('normalizeCatalog defaults reasoning efforts and caps their length', () => {
  const longEffort = 'x'.repeat(80)
  const { models } = normalizeCatalog({
    object: 'list',
    data: [{
      id: 'm',
      type: 'chat',
      capabilities: { reasoning: { supported: true, effort: [longEffort, 'x'.repeat(80), 42, 'low'] } },
    }],
  })
  assert.equal(models[0].reasoning.efforts.length, 2)
  assert.equal(models[0].reasoning.efforts[0].length, 40)
  assert.equal(models[0].reasoning.efforts[1], 'low')
})

test('normalizeCatalog rejects malformed envelopes', () => {
  const bad = [
    null,
    [],
    {},
    { object: 'list' },
    { object: 'list', data: {} },
    { object: 'models', data: [] },
    { data: [] },
  ]
  for (const payload of bad) assert.throws(() => normalizeCatalog(payload), isCode(ERRORS.INVALID_RESPONSE))
})

test('normalizeCatalog caps the number of models', () => {
  const data = Array.from({ length: MAX_CATALOG_MODELS + 50 }, (_, index) => rawModel(`model-${index}`))
  const { models } = normalizeCatalog({ object: 'list', data })
  assert.equal(models.length, MAX_CATALOG_MODELS)
  assert.equal(models[0].id, 'model-0')
})

test('chatModels keeps only chat entries', () => {
  const { models } = normalizeCatalog(FULL_PAYLOAD)
  const chats = chatModels(models)
  assert.ok(chats.every(model => model.type === CHAT_MODEL_TYPE))
  assert.equal(chats.length, 4)
  assert.deepEqual(chatModels(null), [])
})

test('toProviderModels maps limits, input and reasoning efforts', () => {
  const { models } = normalizeCatalog(FULL_PAYLOAD)
  const provider = toProviderModels(chatModels(models))
  const sonnet = provider.find(row => row.id === 'opencode-go/sonnet')
  assert.deepEqual(sonnet, {
    id: 'opencode-go/sonnet',
    name: 'Sonnet',
    contextWindow: 200_000,
    maxTokens: 64_000,
    input: ['text', 'image'],
    reasoningEfforts: { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' },
  })
  const minimal = provider.find(row => row.id === 'opencode-go/minimal')
  assert.equal(minimal.reasoningEfforts, false)
  assert.deepEqual(minimal.input, ['text'])
})

test('toProviderModels handles none/off mappings and unsupported reasoning', () => {
  const catalog = normalizeCatalog({
    object: 'list',
    data: [
      {
        id: 'with-off',
        type: 'chat',
        capabilities: { reasoning: { supported: true, effort: ['off', 'low'] } },
      },
      {
        id: 'only-unknown',
        type: 'chat',
        capabilities: { reasoning: { supported: true, effort: ['turbo'] } },
      },
      {
        id: 'no-efforts',
        type: 'chat',
        capabilities: { reasoning: { supported: true, effort: [] } },
      },
      { id: 'plain', type: 'chat' },
    ],
  }).models
  const rows = toProviderModels(catalog)
  const withOff = rows.find(row => row.id === 'with-off')
  assert.deepEqual(withOff.reasoningEfforts, { off: 'off', low: 'low' })
  const unknown = rows.find(row => row.id === 'only-unknown')
  assert.deepEqual(unknown.reasoningEfforts, { off: null })
  const noEfforts = rows.find(row => row.id === 'no-efforts')
  assert.equal(Object.prototype.hasOwnProperty.call(noEfforts, 'reasoningEfforts'), false)
  const plain = rows.find(row => row.id === 'plain')
  assert.equal(plain.reasoningEfforts, false)
  assert.ok(THINKING_LEVELS.includes('off'))
  assert.ok(!THINKING_LEVELS.includes('none'))
})

test('toUiModels exposes per-plan monthly limits and prices', () => {
  const { models } = normalizeCatalog(FULL_PAYLOAD)
  const chats = chatModels(models)
  const go = toUiModels(chats, 'go')
  const plus = toUiModels(chats, 'go-plus')
  assert.equal(go[0].monthlyLimitUsd, 60)
  assert.equal(plus[0].monthlyLimitUsd, 120)
  assert.equal(toUiModels(chats, 'go-teams')[0].monthlyLimitUsd, null)
  assert.deepEqual(go[0].price, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 })
  assert.deepEqual(go[0].reasoning, ['none', 'minimal', 'low', 'medium', 'high'])
  assert.equal(go[0].free, false)
  assert.equal(go[0].featured, true)
  assert.equal(go[1].price, null)
  assert.ok(!('cost' in go[0]))
})

test('fetchCatalog requests the official URL and stamps a timestamp', async () => {
  const seen = []
  const fetchImpl = (url, init) => {
    seen.push({ url, init })
    return jsonResponse(FULL_PAYLOAD)
  }
  const result = await fetchCatalog({ token: 'sk-token', fetchImpl })
  assert.equal(seen[0].url, MODELS_URL)
  assert.equal(seen[0].init.headers.authorization, 'Bearer sk-token')
  assert.equal(result.models.length, 5)
  assert.ok(Number.isFinite(Date.parse(result.fetchedAt)))
})

test('findModel performs an exact id lookup', () => {
  const { models } = normalizeCatalog(FULL_PAYLOAD)
  assert.equal(findModel(models, 'opencode-go/sonnet')?.id, 'opencode-go/sonnet')
  assert.equal(findModel(models, 'opencode-go/son'), undefined)
  assert.equal(findModel(null, 'x'), undefined)
  assert.equal(findModel(models, undefined), undefined)
})
