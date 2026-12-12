import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import {
  HttpError,
  guarded,
  readJsonObject,
  rejectUntrusted,
  safeMessage,
  sendJson,
} from '../lib/http.js'
import { registerRoutes } from '../lib/routes.js'
import { ERRORS } from '../lib/constants.js'

/** Create a fake IncomingMessage with a JSON body. */
function request({ method = 'POST', headers = {}, body = '' } = {}) {
  const req = Readable.from(body === '' ? [] : [Buffer.from(body, 'utf8')])
  req.method = method
  req.headers = headers
  return req
}

/** Create a fake ServerResponse capturing status, headers, and body. */
function response() {
  return {
    headersSent: false,
    statusCode: 200,
    headers: {},
    body: '',
    destroyed: false,
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = String(value)
    },
    end(chunk) {
      this.headersSent = true
      if (chunk !== undefined) this.body += String(chunk)
    },
    destroy() {
      this.destroyed = true
      this.headersSent = true
    },
  }
}

test('readJsonObject accepts a JSON object only', async () => {
  const parsed = await readJsonObject(request({
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: '{"clear":true}',
  }))
  assert.deepEqual(parsed, { clear: true })
})

test('readJsonObject rejects a wrong media type, bad JSON, arrays, and oversize bodies', async () => {
  await assert.rejects(
    readJsonObject(request({ headers: { 'content-type': 'text/plain' }, body: '{}' })),
    error => error instanceof HttpError && error.code === ERRORS.UNSUPPORTED_MEDIA_TYPE,
  )
  await assert.rejects(
    readJsonObject(request({ headers: { 'content-type': 'application/json' }, body: '{' })),
    error => error instanceof HttpError && error.code === ERRORS.BAD_REQUEST,
  )
  await assert.rejects(
    readJsonObject(request({ headers: { 'content-type': 'application/json' }, body: '[]' })),
    error => error instanceof HttpError && error.code === ERRORS.BAD_REQUEST,
  )
  await assert.rejects(
    readJsonObject(request({
      headers: { 'content-type': 'application/json', 'content-length': String(20 * 1024) },
      body: '{}',
    })),
    error => error instanceof HttpError && error.code === ERRORS.PAYLOAD_TOO_LARGE,
  )
})

test('rejectUntrusted answers the connection fence status before any handler', () => {
  const res = response()
  const rejected = rejectUntrusted(request({ method: 'GET' }), res, { requestRejection: () => 401 })
  assert.equal(rejected, true)
  assert.equal(res.statusCode, 401)
  assert.equal(res.headersSent, true)
})

test('rejectUntrusted fails closed when the connection service is unavailable or has no fence', () => {
  for (const connection of [undefined, {}, { requestRejection: undefined }]) {
    const res = response()
    const rejected = rejectUntrusted(request({ method: 'GET' }), res, connection)
    assert.equal(rejected, true)
    assert.equal(res.statusCode, 503)
  }
})

test('guarded maps HttpError and unknown failures to stable envelopes', async () => {
  const first = response()
  await guarded(async () => { throw new HttpError(ERRORS.KEY_INVALID, 401) })(request(), first)
  assert.equal(first.statusCode, 401)
  assert.deepEqual(JSON.parse(first.body), { ok: false, code: ERRORS.KEY_INVALID })

  const second = response()
  let logged = 0
  await guarded(async () => { throw new Error('raw upstream body with a secret') }, () => { logged++ })(request(), second)
  assert.equal(second.statusCode, 500)
  assert.deepEqual(JSON.parse(second.body), { ok: false, code: ERRORS.INTERNAL })
  assert.equal(logged, 1)
})

test('safeMessage strips control characters and caps length', () => {
  assert.equal(safeMessage('a\nb\tc'), 'a b c')
  assert.equal(safeMessage('x'.repeat(400)).length, 301)
})

test('sendJson sets no-store JSON headers', () => {
  const res = response()
  sendJson(res, 200, { ok: true })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.deepEqual(JSON.parse(res.body), { ok: true })
})

test('registerRoutes authenticates and checks methods before the handler', async () => {
  const registrations = []
  const ctx = {
    webServer: {
      register(route) {
        registrations.push(route)
        return () => {}
      },
    },
    effect(callback) {
      return callback()
    },
  }
  let calls = 0
  registerRoutes(ctx, {
    getConnection: () => ({ requestRejection: () => 401 }),
    onError: () => {},
    routes: [{
      method: 'GET',
      path: '/opencode-go/test',
      handler: async (_req, res) => {
        calls++
        sendJson(res, 200, { ok: true })
      },
    }],
  })
  assert.equal(registrations.length, 1)

  const unauthorized = response()
  await registrations[0].handler(request({ method: 'GET' }), unauthorized)
  assert.equal(unauthorized.statusCode, 401)
  assert.equal(calls, 0)

  // Swap the fence to authenticated and verify method enforcement.
  registrations.length = 0
  registerRoutes(ctx, {
    getConnection: () => ({ requestRejection: () => undefined }),
    onError: () => {},
    routes: [{
      method: 'GET',
      path: '/opencode-go/test',
      handler: async (_req, res) => {
        calls++
        sendJson(res, 200, { ok: true })
      },
    }],
  })
  const wrongMethod = response()
  await registrations[0].handler(request({ method: 'POST' }), wrongMethod)
  assert.equal(wrongMethod.statusCode, 405)
  assert.equal(wrongMethod.headers.allow, 'GET')
  assert.equal(calls, 0)

  const allowed = response()
  await registrations[0].handler(request({ method: 'GET' }), allowed)
  assert.equal(allowed.statusCode, 200)
  assert.equal(calls, 1)
})
