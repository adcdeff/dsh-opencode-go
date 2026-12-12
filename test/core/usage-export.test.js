/**
 * Unit tests for lib/usage-export.js: RFC4180 parsing, per-model aggregation,
 * catalog filtering and the official error mappings.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ERRORS,
  MAX_EXPORT_BYTES,
  OFFICIAL_URLS,
  USAGE_EXPORT_RANGE,
} from '../../lib/constants.js'
import { OfficialRequestError } from '../../lib/fetch.js'
import { fetchUsageExport, parseUsageCsv } from '../../lib/usage-export.js'

/** Exact header the official export emits. */
const HEADER = 'day,provider,model,requests,input_tokens,output_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_usd'

/**
 * @param {string} text - CSV body.
 * @param {object[]} [rows] - extra rows as arrays.
 * @returns {string} CSV.
 */
function csv(text, rows = []) {
  return [text, ...rows.map(row => row.join(','))].join('\n')
}

/**
 * @param {string} code - expected code.
 * @returns {(error: unknown) => boolean} predicate.
 */
function isCode(code) {
  return (error) => error instanceof OfficialRequestError && error.code === code
}

const SAMPLE = csv(HEADER, [
  ['2026-11-01', 'opencode', 'model-a', '2', '100', '50', '10', '5', '6', '0.123456789'],
  ['2026-11-01', 'opencode', 'model-a', '1', '10', '5', '0', '0', '0', '0.01'],
  ['2026-11-02', 'opencode', 'model-b', '3', '7', '1', '0', '1', '2', '0.5'],
  ['2026-11-02', 'opencode', 'unknown-model', '9', '9', '9', '9', '9', '9', '9'],
])

test('parseUsageCsv aggregates rows per model and computes totals', () => {
  const result = parseUsageCsv(SAMPLE, { models: ['model-a', 'model-b'] })
  assert.equal(result.days, 2)
  assert.deepEqual(result.rows, [
    {
      model: 'model-a',
      provider: 'opencode',
      requests: 3,
      inputTokens: 110,
      outputTokens: 55,
      cacheReadTokens: 10,
      cacheWriteTokens: 11,
      costUsd: 0.13345679,
    },
    {
      model: 'model-b',
      provider: 'opencode',
      requests: 3,
      inputTokens: 7,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 3,
      costUsd: 0.5,
    },
  ])
  assert.deepEqual(result.totals, {
    requests: 6,
    inputTokens: 117,
    outputTokens: 56,
    costUsd: 0.63345679,
  })
})

test('parseUsageCsv aggregates every row when no catalog is supplied and accepts model objects', () => {
  const all = parseUsageCsv(SAMPLE)
  assert.equal(all.rows.length, 3)
  assert.equal(all.rows[2].model, 'unknown-model')
  const objects = parseUsageCsv(SAMPLE, { models: [{ id: 'model-b' }] })
  assert.equal(objects.rows.length, 1)
  assert.equal(objects.rows[0].model, 'model-b')
})

test('parseUsageCsv handles quoted cells, doubled quotes and CRLF line endings', () => {
  const text = [
    HEADER,
    '2026-11-01,"open,code","model-a",1,10,5,0,0,0,0.25',
    '2026-11-01,opencode,"model ""quoted""",1,1,1,0,0,0,0',
  ].join('\r\n')
  const result = parseUsageCsv(text)
  assert.equal(result.rows[0].provider, 'open,code')
  assert.equal(result.rows[1].model, 'model "quoted"')
  assert.equal(result.days, 1)
})

test('parseUsageCsv accepts extra columns and ignores bad numbers', () => {
  const text = [
    `${HEADER},extra_col`,
    '2026-11-01,opencode,model-a,1,not-a-number,-5,0,0,0,0.1,ignored',
    'bad-row-with-too-few-cells',
  ].join('\n')
  const result = parseUsageCsv(text)
  assert.deepEqual(result.rows, [{
    model: 'model-a',
    provider: 'opencode',
    requests: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.1,
  }])
})

test('parseUsageCsv returns empty results for empty/header-only input', () => {
  for (const text of ['', '   \n  ', HEADER, `${HEADER}\n`, '\ufeff']) {
    const result = parseUsageCsv(text)
    assert.deepEqual(result.rows, [])
    assert.deepEqual(result.totals, { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 })
    assert.equal(result.days, 0)
  }
})

test('parseUsageCsv rejects missing headers, unterminated quotes and non-strings', () => {
  assert.throws(() => parseUsageCsv('day,provider,model\n2026-11-01,x,y'), isCode(ERRORS.INVALID_RESPONSE))
  assert.throws(() => parseUsageCsv(`${HEADER}\n2026-11-01,x,"unterminated`), isCode(ERRORS.INVALID_RESPONSE))
  assert.throws(() => parseUsageCsv(null), isCode(ERRORS.INVALID_RESPONSE))
  const oversized = 'x'.repeat(MAX_EXPORT_BYTES + 1)
  assert.throws(() => parseUsageCsv(oversized), isCode(ERRORS.INVALID_RESPONSE))
})

test('fetchUsageExport requests CSV with the official URL and maps responses', async () => {
  const seen = []
  const fetchImpl = (url, init) => {
    seen.push({ url, init })
    return new Response(SAMPLE, { status: 200, headers: { 'content-type': 'text/csv' } })
  }
  const result = await fetchUsageExport({ token: 'sk-token', fetchImpl, models: ['model-a', 'model-b'] })
  assert.equal(seen[0].url, OFFICIAL_URLS.export)
  assert.equal(seen[0].url.endsWith(`range=${USAGE_EXPORT_RANGE}`), true)
  assert.equal(seen[0].init.headers.accept, 'text/csv')
  assert.equal(seen[0].init.headers.authorization, 'Bearer sk-token')
  assert.equal(result.rows.length, 2)
  assert.equal(result.range, USAGE_EXPORT_RANGE)
  assert.ok(Number.isFinite(Date.parse(result.fetchedAt)))

  const forbidden = () => new Response('nope', { status: 403 })
  await assert.rejects(fetchUsageExport({ token: 'sk', fetchImpl: forbidden }), isCode(ERRORS.EXPORT_FORBIDDEN))
  const invalid = () => new Response('nope', { status: 401 })
  await assert.rejects(fetchUsageExport({ token: 'sk', fetchImpl: invalid }), isCode(ERRORS.KEY_INVALID))
  const limited = () => new Response('slow', { status: 429, headers: { 'retry-after': '9' } })
  await assert.rejects(fetchUsageExport({ token: 'sk', fetchImpl: limited }), (error) => {
    assert.equal(error.code, ERRORS.RATE_LIMITED)
    assert.equal(error.retryAfterMs, 9000)
    return true
  })
  const unavailable = () => new Response('boom', { status: 503 })
  await assert.rejects(fetchUsageExport({ token: 'sk', fetchImpl: unavailable }), isCode(ERRORS.EXPORT_UNAVAILABLE))
  const badCsv = () => new Response('not,a,valid,header', { status: 200 })
  await assert.rejects(fetchUsageExport({ token: 'sk', fetchImpl: badCsv }), isCode(ERRORS.INVALID_RESPONSE))
})
