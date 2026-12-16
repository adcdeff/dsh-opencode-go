/**
 * Unit tests for lib/fetch.js: URL allowlisting, header composition, bounded
 * responses and stable error classification.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ERRORS,
  MAX_JSON_BYTES,
  MODELS_URL,
  OFFICIAL_URLS,
  REQUEST_TIMEOUT_MS,
  USER_AGENT,
  USAGE_URL,
} from '../../lib/constants.js'
import {
  OfficialRequestError,
  assertOfficialUrl,
  readLimited,
  requestOfficial,
} from '../../lib/fetch.js'

/**
 * @param {unknown} payload - JSON value.
 * @param {{ status?: number, headers?: Record<string, string> }} [options] - response options.
 * @returns {Response} fetch-like response.
 */
function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

/**
 * @param {string} code - expected error code.
 * @returns {(error: unknown) => boolean} assertion predicate.
 */
function isCode(code) {
  return (error) => error instanceof OfficialRequestError && error.code === code
}

test('assertOfficialUrl accepts exactly the official URLs and nothing else', () => {
  for (const url of Object.values(OFFICIAL_URLS)) assert.doesNotThrow(() => assertOfficialUrl(url))
  const rejected = [
    '',
    'http://opencode.ai/inference/go/v1/models',
    `${MODELS_URL}/`,
    'https://evil.example/inference/go/v1/models',
    'https://opencode.ai.evil.example/inference/go/v1/models',
    'https://opencode.ai/inference/go/v1/models?x=1',
    null,
    42,
  ]
  for (const url of rejected) {
    assert.throws(() => assertOfficialUrl(url), isCode(ERRORS.INTERNAL))
  }
})

test('requestOfficial rejects a non-official URL before touching fetch', async () => {
  let calls = 0
  const fetchImpl = () => {
    calls += 1
    return jsonResponse({})
  }
  await assert.rejects(
    requestOfficial('https://evil.example/steal', { token: 'sk-secret', fetchImpl }),
    isCode(ERRORS.INTERNAL),
  )
  assert.equal(calls, 0)
})

test('requestOfficial composes the official headers and never forwards caller authorization', async () => {
  const seen = []
  const fetchImpl = (url, init) => {
    seen.push({ url, init })
    return jsonResponse({ object: 'list', data: [] })
  }
  const result = await requestOfficial(MODELS_URL, {
    token: 'sk-live-token',
    headers: { 'x-trace': 'abc', authorization: 'Bearer caller-injected' },
    fetchImpl,
  })
  assert.equal(result.status, 200)
  assert.deepEqual(result.json, { object: 'list', data: [] })
  assert.equal(result.text, '{"object":"list","data":[]}')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, MODELS_URL)
  assert.equal(seen[0].init.method, 'GET')
  assert.equal(seen[0].init.redirect, 'error')
  assert.equal(seen[0].init.headers.authorization, 'Bearer sk-live-token')
  assert.equal(seen[0].init.headers['user-agent'], USER_AGENT)
  assert.equal(seen[0].init.headers.accept, 'application/json')
  assert.equal(seen[0].init.headers['x-trace'], 'abc')
  assert.equal(seen[0].init.headers['content-type'], undefined)
  assert.ok(OFFICIAL_URLS.models === MODELS_URL)
})

test('requestOfficial omits authorization without a token and sends JSON bodies', async () => {
  const seen = []
  const fetchImpl = (url, init) => {
    seen.push(init)
    return jsonResponse({ ok: true })
  }
  await requestOfficial(MODELS_URL, { fetchImpl })
  assert.equal(seen[0].headers.authorization, undefined)
  await requestOfficial(MODELS_URL, { token: '   ', fetchImpl })
  assert.equal(seen[1].headers.authorization, undefined)
  await requestOfficial(MODELS_URL, { token: 't', method: 'POST', body: { a: 1 }, fetchImpl })
  assert.equal(seen[2].method, 'POST')
  assert.equal(seen[2].headers['content-type'], 'application/json')
  assert.equal(seen[2].body, '{"a":1}')
})

test('requestOfficial removes the body and JSON parsing when accept is not JSON', async () => {
  const fetchImpl = () => new Response('day,provider\n', {
    status: 200,
    headers: { 'content-type': 'text/csv' },
  })
  const result = await requestOfficial(OFFICIAL_URLS.export, { accept: 'text/csv', fetchImpl })
  assert.equal(result.text, 'day,provider\n')
  assert.equal(result.json, undefined)
})

test('requestOfficial caps response bytes', async () => {
  const fetchImpl = () => jsonResponse({ message: 'x'.repeat(2048) })
  await assert.rejects(
    requestOfficial(MODELS_URL, { fetchImpl, maxBytes: 128 }),
    isCode(ERRORS.INVALID_RESPONSE),
  )
})

test('readLimited enforces the cap for streaming bodies', async () => {
  const response = new Response(new Uint8Array(2048))
  await assert.rejects(readLimited(response, 64), isCode(ERRORS.INVALID_RESPONSE))
  const ok = await readLimited(new Response('hello'), 16)
  assert.equal(ok.toString('utf8'), 'hello')
})

test('requestOfficial rejects invalid JSON on 2xx', async () => {
  const fetchImpl = () => new Response('{not json', { status: 200, headers: { 'content-type': 'application/json' } })
  await assert.rejects(requestOfficial(MODELS_URL, { fetchImpl }), isCode(ERRORS.INVALID_RESPONSE))
})

test('requestOfficial maps 401/403/429/5xx/other statuses without leaking the body', async () => {
  const cases = [
    [401, ERRORS.KEY_INVALID],
    [403, ERRORS.KEY_FORBIDDEN],
    [404, ERRORS.UPSTREAM],
    [500, ERRORS.UPSTREAM],
    [503, ERRORS.UPSTREAM],
  ]
  for (const [status, code] of cases) {
    const fetchImpl = () => new Response('SECRET-UPSTREAM-BODY', { status })
    await assert.rejects(requestOfficial(USAGE_URL, { fetchImpl, token: 'sk-secret-key' }), (error) => {
      assert.ok(error instanceof OfficialRequestError)
      assert.equal(error.code, code)
      assert.equal(error.status, status)
      assert.ok(!error.message.includes('SECRET-UPSTREAM-BODY'))
      assert.ok(!error.message.includes('sk-secret-key'))
      return true
    })
  }
})

test('requestOfficial parses retry-after seconds, HTTP dates and caps the hint', async () => {
  const now = Date.UTC(2026, 10, 21, 12, 0, 0)
  const future = new Date(now + 30_000).toUTCString()
  const cases = [
    ['120', 120_000],
    ['0', 0],
    ['100000', 600_000],
    [future, 30_000],
    [new Date(now - 60_000).toUTCString(), 0],
    ['not-a-date', null],
    [undefined, null],
  ]
  for (const [retryAfter, expected] of cases) {
    const headers = retryAfter === undefined ? {} : { 'retry-after': retryAfter }
    const fetchImpl = () => new Response('slow down', { status: 429, headers })
    await assert.rejects(
      requestOfficial(USAGE_URL, { fetchImpl, now: () => now }),
      (error) => {
        assert.equal(error.code, ERRORS.RATE_LIMITED)
        assert.equal(error.retryAfterMs, expected)
        return true
      },
    )
  }
})

test('requestOfficial maps network failures to NETWORK', async () => {
  const fetchImpl = () => {
    throw new TypeError('fetch failed')
  }
  await assert.rejects(requestOfficial(MODELS_URL, { fetchImpl }), isCode(ERRORS.NETWORK))
})

test('requestOfficial maps internal timeouts to TIMEOUT', async () => {
  // Node 22's AbortSignal.timeout() timer is unref'ed; hold the event loop
  // open here like a real in-flight socket would so the abort can fire.
  const keepAlive = setTimeout(() => {}, 1_000)
  try {
    const fetchImpl = (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')), { once: true })
    })
    await assert.rejects(
      requestOfficial(MODELS_URL, { fetchImpl, timeoutMs: 20 }),
      isCode(ERRORS.TIMEOUT),
    )
  } finally {
    clearTimeout(keepAlive)
  }
})

test('requestOfficial maps caller aborts to NETWORK', async () => {
  const controller = new AbortController()
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    controller.abort()
  })
  await assert.rejects(
    requestOfficial(MODELS_URL, { fetchImpl, signal: controller.signal, timeoutMs: 60_000 }),
    isCode(ERRORS.NETWORK),
  )
})

test('OfficialRequestError carries stable defaults', () => {
  const error = new OfficialRequestError(ERRORS.RATE_LIMITED, { status: 429, retryAfterMs: 1234.9 })
  assert.equal(error.code, ERRORS.RATE_LIMITED)
  assert.equal(error.status, 429)
  assert.equal(error.retryAfterMs, 1234)
  assert.ok(error instanceof Error)
  const fallback = new OfficialRequestError('unknown-code')
  assert.equal(fallback.code, ERRORS.INTERNAL)
  assert.equal(fallback.status, 0)
  assert.equal(fallback.retryAfterMs, null)
  assert.equal(REQUEST_TIMEOUT_MS, 15_000)
  assert.equal(MAX_JSON_BYTES, 2 * 1024 * 1024)
})
