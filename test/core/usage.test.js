/**
 * Unit tests for lib/usage.js: strict meter normalization, auth failure mapping
 * and safe failure descriptors.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { ERRORS, USAGE_URL } from '../../lib/constants.js'
import { OfficialRequestError } from '../../lib/fetch.js'
import {
  failureFromError,
  fetchUsage,
  isAuthFailure,
  normalizeUsage,
} from '../../lib/usage.js'

/** Exact payload shape documented for the usage endpoint. */
const DOCUMENTED_PAYLOAD = {
  usage: {
    rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
    weekly: { status: 'ok', percent: 12.5, resetsAt: '2026-11-24T00:00:00.000Z' },
    monthly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00.000Z' },
  },
}

/**
 * @param {unknown} payload - JSON payload.
 * @param {{ status?: number, headers?: Record<string, string> }} [options] - response.
 * @returns {Response} fake http response.
 */
function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

/**
 * @param {string} code - expected code.
 * @returns {(error: unknown) => boolean} predicate.
 */
function isCode(code) {
  return (error) => error instanceof OfficialRequestError && error.code === code
}

test('normalizeUsage accepts the documented camelCase payload verbatim', () => {
  const usage = normalizeUsage(DOCUMENTED_PAYLOAD)
  assert.deepEqual(usage, {
    rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
    weekly: { status: 'ok', percent: 12.5, resetsAt: '2026-11-24T00:00:00.000Z' },
    monthly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00.000Z' },
  })
})

test('normalizeUsage tolerates a legacy resets_at alias and prefers resetsAt', () => {
  const legacy = normalizeUsage({
    usage: {
      rolling: { status: 'ok', percent: 1, resets_at: '2026-11-21T15:00:00.000Z' },
      weekly: { status: 'ok', percent: 2 },
      monthly: { status: 'ok', percent: 3 },
    },
  })
  assert.equal(legacy.rolling.resetsAt, '2026-11-21T15:00:00.000Z')
  assert.equal(legacy.weekly.resetsAt, null)

  const both = normalizeUsage({
    usage: {
      rolling: { status: 'ok', percent: 1, resetsAt: '2026-11-21T15:00:00.000Z', resets_at: '1999-01-01T00:00:00.000Z' },
      weekly: { status: 'ok', percent: 2 },
      monthly: { status: 'ok', percent: 3 },
    },
  })
  assert.equal(both.rolling.resetsAt, '2026-11-21T15:00:00.000Z')
})

test('normalizeUsage maps unknown statuses to unknown and missing resets to null', () => {
  const usage = normalizeUsage({
    usage: {
      rolling: { status: 'weird', percent: 0 },
      weekly: { percent: 99.5 },
      monthly: { status: 'OK', percent: 100, resetsAt: null },
    },
  })
  assert.equal(usage.rolling.status, 'unknown')
  assert.equal(usage.weekly.status, 'unknown')
  assert.equal(usage.monthly.status, 'ok')
  assert.equal(usage.rolling.percent, 0)
  assert.equal(usage.weekly.percent, 99.5)
})

test('normalizeUsage rejects malformed payloads and meters', () => {
  const bad = [
    null,
    [],
    'payload',
    {},
    { usage: null },
    { usage: [] },
    { usage: { rolling: {}, weekly: {}, monthly: {} } },
    { usage: { rolling: { percent: 1 }, weekly: { percent: 1 } } },
    { usage: { rolling: { percent: -1 }, weekly: { percent: 1 }, monthly: { percent: 1 } } },
    { usage: { rolling: { percent: 101 }, weekly: { percent: 1 }, monthly: { percent: 1 } } },
    { usage: { rolling: { percent: '50' }, weekly: { percent: 1 }, monthly: { percent: 1 } } },
    { usage: { rolling: { percent: Number.NaN }, weekly: { percent: 1 }, monthly: { percent: 1 } } },
    { usage: { rolling: { percent: Infinity }, weekly: { percent: 1 }, monthly: { percent: 1 } } },
    {
      usage: {
        rolling: { percent: 1, resetsAt: 'not-a-date' },
        weekly: { percent: 1 },
        monthly: { percent: 1 },
      },
    },
    {
      usage: {
        rolling: { percent: 1, resetsAt: 12345 },
        weekly: { percent: 1 },
        monthly: { percent: 1 },
      },
    },
  ]
  for (const payload of bad) {
    assert.throws(() => normalizeUsage(payload), isCode(ERRORS.INVALID_RESPONSE), JSON.stringify(payload))
  }
})

test('fetchUsage requests the official URL and returns a normalized snapshot', async () => {
  const now = new Date('2026-11-21T10:00:00.000Z')
  const seen = []
  const fetchImpl = (url, init) => {
    seen.push({ url, init })
    return jsonResponse(DOCUMENTED_PAYLOAD)
  }
  const result = await fetchUsage({ token: 'sk-token', fetchImpl, now })
  assert.equal(seen[0].url, USAGE_URL)
  assert.equal(seen[0].init.headers.authorization, 'Bearer sk-token')
  assert.deepEqual(result, {
    usage: {
      rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
      weekly: { status: 'ok', percent: 12.5, resetsAt: '2026-11-24T00:00:00.000Z' },
      monthly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00.000Z' },
    },
    fetchedAt: '2026-11-21T10:00:00.000Z',
  })
})

test('fetchUsage stamps fetchedAt when the response completes, not when it starts', async () => {
  let current = new Date('2026-11-21T10:00:00.000Z')
  let release
  const response = new Promise((resolve) => { release = resolve })
  const pending = fetchUsage({
    token: 'sk-token',
    fetchImpl: () => response,
    now: () => current,
  })
  current = new Date('2026-11-21T10:00:07.000Z')
  release(jsonResponse(DOCUMENTED_PAYLOAD))
  const result = await pending
  assert.equal(result.fetchedAt, '2026-11-21T10:00:07.000Z')
})

test('fetchUsage maps 401 to KEY_INVALID and 403 to SUBSCRIPTION_REQUIRED', async () => {
  await assert.rejects(
    fetchUsage({ token: 'sk', fetchImpl: () => new Response('nope', { status: 401 }) }),
    isCode(ERRORS.KEY_INVALID),
  )
  await assert.rejects(
    fetchUsage({ token: 'sk', fetchImpl: () => new Response('nope', { status: 403 }) }),
    (error) => {
      assert.equal(error.code, ERRORS.SUBSCRIPTION_REQUIRED)
      assert.equal(error.status, 403)
      return true
    },
  )
})

test('fetchUsage surfaces 429 with the retry-after hint', async () => {
  const fetchImpl = () => new Response('slow down', { status: 429, headers: { 'retry-after': '42' } })
  await assert.rejects(
    fetchUsage({ token: 'sk', fetchImpl }),
    (error) => {
      assert.equal(error.code, ERRORS.RATE_LIMITED)
      assert.equal(error.retryAfterMs, 42_000)
      return true
    },
  )
})

test('failureFromError produces a safe descriptor only', () => {
  const rateLimited = new OfficialRequestError(ERRORS.RATE_LIMITED, { status: 429, retryAfterMs: 9000 })
  assert.deepEqual(failureFromError(rateLimited), {
    code: ERRORS.RATE_LIMITED,
    message: 'OpenCode rate limit reached',
    retryAfterMs: 9000,
  })

  const plain = failureFromError(new Error('boom sk-secret-key https://internal.example'))
  assert.deepEqual(Object.keys(plain).sort(), ['code', 'message'])
  assert.equal(plain.code, ERRORS.INTERNAL)
  assert.ok(!plain.message.includes('sk-secret-key'))
  assert.ok(!plain.message.includes('internal.example'))

  const notConfigured = failureFromError({ code: ERRORS.NOT_CONFIGURED, message: 'sk-secret' })
  assert.equal(notConfigured.code, ERRORS.NOT_CONFIGURED)
  assert.ok(!notConfigured.message.includes('sk-secret'))
})

test('isAuthFailure covers exactly the credential-blocking codes', () => {
  for (const code of [
    ERRORS.NOT_CONFIGURED,
    ERRORS.KEY_INVALID,
    ERRORS.KEY_FORBIDDEN,
    ERRORS.SUBSCRIPTION_REQUIRED,
  ]) {
    assert.equal(isAuthFailure(code), true, code)
  }
  for (const code of [ERRORS.RATE_LIMITED, ERRORS.NETWORK, ERRORS.TIMEOUT, ERRORS.INTERNAL, undefined, 42]) {
    assert.equal(isAuthFailure(code), false)
  }
})
