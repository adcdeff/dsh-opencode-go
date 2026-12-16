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
  computeNewModels,
  effectiveModelAt,
  fetchCatalog,
  findModel,
  isWithinNewWindow,
  mergeCatalogState,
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

test('normalizeCatalog keeps release dates, status and multiplier factors', () => {
  const { models } = normalizeCatalog({
    object: 'list',
    data: [
      {
        id: 'released',
        type: 'chat',
        release_date: '2026-12-06',
        last_updated: '2026-12-07',
        status: 'beta',
        cost: { text: { input: { price: 2 }, output: { price: 8 } }, multipliers: [{ factor: 0.5 }, { factor: 2 }] },
      },
      { id: 'bad-date', type: 'chat', release_date: '06/12/2026' },
    ],
  })
  const released = models[0]
  assert.equal(released.releaseDate, '2026-12-06')
  assert.equal(released.status, 'beta')
  assert.deepEqual(released.multiplierFactors, [0.5, 2])
  const bad = models[1]
  assert.equal(bad.releaseDate, null)
  assert.deepEqual(bad.multiplierFactors, [])
})

test('normalizeCatalog keeps release_date but ignores last_updated', () => {
  const { models } = normalizeCatalog({
    object: 'list',
    data: [
      { id: 'released', type: 'chat', release_date: '2026-12-06', last_updated: '2026-12-07' },
      { id: 'edited-only', type: 'chat', last_updated: '2026-11-30' },
    ],
  })
  assert.equal(models[0].releaseDate, '2026-12-06')
  // A metadata edit must not look like a release.
  assert.equal(models[1].releaseDate, null)
})

test('toUiModels derives discount, peak factor and NEW state', () => {
  const now = Date.parse('2026-12-13T00:00:00.000Z')
  const { models } = normalizeCatalog({
    object: 'list',
    data: [
      {
        id: 'discounted',
        type: 'chat',
        release_date: '2026-10-01',
        cost: { text: { input: { price: 0.2 }, output: { price: 1 } }, multipliers: [{ factor: 0.5 }] },
      },
      {
        id: 'peaked',
        type: 'chat',
        release_date: '2026-10-01',
        cost: { text: { input: { price: 0.15 }, output: { price: 0.6 } }, multipliers: [{ factor: 2 }] },
      },
      { id: 'fresh', type: 'chat', release_date: '2026-12-10' },
      { id: 'unseen-date', type: 'chat' },
    ],
  })
  const rows = toUiModels(chatModels(models), 'go', {
    now,
    newWindowDays: 7,
    seen: { 'unseen-date': '2026-12-09T10:00:00.000Z' },
  })
  const byId = new Map(rows.map(row => [row.id, row]))
  assert.deepEqual(byId.get('discounted').discount, { factor: 0.5, input: 0.1, output: 0.5 })
  assert.equal(byId.get('discounted').peakFactor, null)
  assert.equal(byId.get('discounted').new, false)
  assert.equal(byId.get('peaked').discount, null)
  assert.equal(byId.get('peaked').peakFactor, 2)
  assert.equal(byId.get('peaked').peak.factor, 2)
  assert.equal(byId.get('fresh').new, true)
  assert.equal(byId.get('fresh').releaseDate, '2026-12-10')
  assert.equal(byId.get('unseen-date').new, true)
  assert.equal(byId.get('unseen-date').firstSeenAt, '2026-12-09T10:00:00.000Z')
})

test('toUiModels exposes the official peak schedule and peak prices', () => {
  const now = Date.parse('2026-12-13T00:00:00.000Z')
  const { models } = normalizeCatalog({
    object: 'list',
    data: [{
      id: 'peaked',
      type: 'chat',
      cost: {
        text: { input: { price: 0.15 }, output: { price: 0.6 } },
        multipliers: [{
          factor: 2,
          when: {
            utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] },
            any: [
              { all: [{ utc_hours: { gte: '01:00' } }, { utc_hours: { lt: '04:00' } }] },
              { all: [{ utc_hours: { gte: '06:00' } }, { utc_hours: { lt: '10:00' } }] },
            ],
          },
        }],
      },
    }],
  })
  const rows = toUiModels(chatModels(models), 'go', { now, newWindowDays: 7 })
  assert.deepEqual(rows[0].peak, {
    factor: 2,
    days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    ranges: [['01:00', '04:00'], ['06:00', '10:00']],
    input: 0.3,
    output: 1.2,
  })
})

test('computeNewModels honors the 1/7/31 day window boundaries', () => {
  const now = Date.parse('2026-12-13T00:00:00.000Z')
  const { models } = normalizeCatalog({
    object: 'list',
    data: [
      { id: 'one-day', type: 'chat', release_date: '2026-12-12' },
      { id: 'seven-day', type: 'chat', release_date: '2026-12-06' },
      { id: 'thirty-day', type: 'chat', release_date: '2026-11-13' },
      { id: 'old', type: 'chat', release_date: '2026-01-01' },
    ],
  })
  const chats = chatModels(models)
  const ids = (windowDays) => computeNewModels(chats, { now, newWindowDays: windowDays }).map(model => model.id)
  assert.deepEqual(ids(1), ['one-day'])
  assert.deepEqual(ids(7), ['one-day', 'seven-day'])
  assert.deepEqual(ids(31), ['one-day', 'seven-day', 'thirty-day'])
  assert.deepEqual(ids(1), ['one-day'])
  // Newest first, and the result is bounded.
  assert.equal(computeNewModels(chats, { now, newWindowDays: 31 })[0].id, 'one-day')
  assert.equal(computeNewModels(chats, { now, newWindowDays: 31 })[0].at, '2026-12-12T00:00:00.000Z')
  const many = Array.from({ length: 80 }, (_, index) => ({
    id: `fresh-${index}`,
    type: 'chat',
    releaseDate: '2026-12-12',
  }))
  assert.ok(computeNewModels(many, { now, newWindowDays: 7 }).length <= 50)
})

test('effectiveModelAt prefers the release date and falls back to first sighting', () => {
  assert.equal(
    effectiveModelAt({ id: 'a', releaseDate: '2026-12-01' }, { a: '2026-12-02T00:00:00.000Z' }),
    Date.parse('2026-12-01T00:00:00.000Z'),
  )
  assert.equal(
    effectiveModelAt({ id: 'b', releaseDate: null }, { b: '2026-12-02T00:00:00.000Z' }),
    Date.parse('2026-12-02T00:00:00.000Z'),
  )
  assert.equal(effectiveModelAt({ id: 'c' }, {}), null)
  assert.equal(effectiveModelAt(null), null)
})

test('isWithinNewWindow treats a slightly future date as new and rejects garbage', () => {
  const now = Date.parse('2026-12-13T00:00:00.000Z')
  assert.equal(isWithinNewWindow(now + 60_000, now, 1), true)
  assert.equal(isWithinNewWindow(now + 3 * 86_400_000, now, 31), false)
  assert.equal(isWithinNewWindow(now - 2 * 86_400_000, now, 1), false)
  assert.equal(isWithinNewWindow(Number.NaN, now, 1), false)
  assert.equal(isWithinNewWindow(now, now, 0), true)
})

test('mergeCatalogState records a baseline so a first install never marks models new', () => {
  const now = new Date('2026-12-13T10:00:00.000Z')
  const stamp = now.toISOString()
  const models = normalizeCatalog({
    object: 'list',
    data: [
      { id: 'a', type: 'chat' },
      { id: 'b', type: 'chat' },
      { id: 'embed', type: 'embedding' },
    ],
  }).models
  const fresh = mergeCatalogState({}, { fetchedAt: stamp, models }, now)
  assert.deepEqual(Array.from(fresh.prefs.selected), ['a', 'b'])
  assert.deepEqual(fresh.prefs.columns, ['cost', 'context', 'maxOutput', 'input', 'reasoning'])
  assert.equal(fresh.prefs.catalogExpanded, false)
  assert.deepEqual(fresh.catalog.seen, { a: stamp, b: stamp })
  assert.equal(fresh.catalog.baselineAt, stamp)

  // Baseline sightings are not release signals: a date-less model stays old.
  const baselineRows = toUiModels(models, 'go', {
    now: now.getTime(),
    newWindowDays: 7,
    seen: fresh.catalog.seen,
    baselineAt: fresh.catalog.baselineAt,
  })
  assert.ok(baselineRows.every(row => row.new === false))
  assert.deepEqual(computeNewModels(models, {
    now: now.getTime(),
    newWindowDays: 7,
    seen: fresh.catalog.seen,
    baselineAt: fresh.catalog.baselineAt,
  }), [])

  // Later fetches never mutate the selection, and a newly discovered id is
  // stamped with the current time so it becomes "new and unselected".
  const state = {
    prefs: {
      selected: ['a'],
      columns: ['price', 'context', 'maxOutput', 'input', 'reasoning'],
      catalogExpanded: true,
    },
    catalog: { seen: fresh.catalog.seen, baselineAt: fresh.catalog.baselineAt },
  }
  const later = new Date('2026-12-14T10:00:00.000Z')
  const laterStamp = later.toISOString()
  const withNew = normalizeCatalog({
    object: 'list',
    data: [...models.map(model => ({ id: model.id, type: model.type })), { id: 'fresh', type: 'chat' }],
  }).models
  const patch = mergeCatalogState(state, { fetchedAt: laterStamp, models: withNew }, later)
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'prefs'), false)
  assert.equal(patch.catalog.seen.a, stamp)
  assert.equal(patch.catalog.seen.fresh, laterStamp)
  assert.equal(patch.catalog.baselineAt, stamp)
  const newRows = computeNewModels(withNew, {
    now: later.getTime(),
    newWindowDays: 7,
    seen: patch.catalog.seen,
    baselineAt: patch.catalog.baselineAt,
  })
  assert.deepEqual(Array.from(newRows, row => row.id), ['fresh'])

  // A first load that happens after the user cleared everything keeps `[]`.
  const cleared = mergeCatalogState({ prefs: { selected: [], columns: [], catalogExpanded: false } }, { fetchedAt: stamp, models }, now)
  assert.equal(Object.prototype.hasOwnProperty.call(cleared, 'prefs'), false)
})
