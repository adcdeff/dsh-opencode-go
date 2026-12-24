/**
 * Bounded, allowlisted access to OpenCode's official HTTP endpoints.
 *
 * Security invariants enforced here:
 *  - the URL must be one of the exact constants in `OFFICIAL_URLS` (no SSRF);
 *  - redirects are refused, so the key can never be replayed to another host;
 *  - response bodies are read with a hard byte cap;
 *  - upstream bodies, headers and request details never leak into errors.
 *
 * This module never logs and never includes credentials in thrown values.
 */
import {
  ERRORS,
  MAX_JSON_BYTES,
  OFFICIAL_URLS,
  REQUEST_TIMEOUT_MS,
  USER_AGENT,
} from './constants.js'

/** Upper bound applied to any `retry-after` hint (10 minutes). */
const MAX_RETRY_AFTER_MS = 10 * 60 * 1000

/** Every value accepted as an error code. */
const ERROR_CODES = new Set(Object.values(ERRORS))

/** Short, non-sensitive default messages per error code. */
const SAFE_MESSAGES = Object.freeze({
  [ERRORS.NOT_CONFIGURED]: 'No OpenCode API key is configured',
  [ERRORS.KEY_INVALID]: 'OpenCode rejected the API key',
  [ERRORS.KEY_FORBIDDEN]: 'The OpenCode API key is not allowed to perform this request',
  [ERRORS.MODEL_ACCESS_MISSING]: 'The OpenCode API key cannot call models',
  [ERRORS.SUBSCRIPTION_REQUIRED]: 'An OpenCode Go subscription is required',
  [ERRORS.RATE_LIMITED]: 'OpenCode rate limit reached',
  [ERRORS.REFRESH_COOLDOWN]: 'A refresh happened moments ago; wait a few seconds and try again',
  [ERRORS.NETWORK]: 'Could not reach OpenCode',
  [ERRORS.TIMEOUT]: 'OpenCode did not respond in time',
  [ERRORS.UPSTREAM]: 'OpenCode returned an unexpected response',
  [ERRORS.INVALID_RESPONSE]: 'OpenCode returned an invalid response',
  [ERRORS.INTERNAL]: 'Internal OpenCode Go error',
})

/**
 * Structured failure for every official request attempt.
 *
 * `code` is always one of `ERRORS`, `status` is the HTTP status (0 when no
 * response was received) and `retryAfterMs` is only set for rate limiting.
 */
export class OfficialRequestError extends Error {
  /**
   * @param {string} code - stable code from `ERRORS`.
   * @param {{ status?: number, retryAfterMs?: number|null, cause?: unknown }} [details] - safe metadata.
   */
  constructor(code, { status = 0, retryAfterMs = null, cause = null } = {}) {
    const normalizedCode = ERROR_CODES.has(code) ? code : ERRORS.INTERNAL
    super(SAFE_MESSAGES[normalizedCode] ?? 'OpenCode request failed')
    this.name = 'OfficialRequestError'
    this.code = normalizedCode
    this.status = Number.isFinite(status) && status >= 0 ? Math.floor(status) : 0
    this.retryAfterMs = Number.isFinite(retryAfterMs) && retryAfterMs >= 0
      ? Math.floor(retryAfterMs)
      : null
    if (cause !== null && cause !== undefined) this.cause = cause
    if (typeof Error.captureStackTrace === 'function') {
      Error.captureStackTrace(this, OfficialRequestError)
    }
  }
}

/** Exact official URLs; anything else is an internal programming error. */
const OFFICIAL_URL_SET = new Set(Object.values(OFFICIAL_URLS))

/**
 * Reject any URL that is not one of the fixed official constants.
 * @param {unknown} url - candidate URL.
 * @returns {void} throws `OfficialRequestError(INTERNAL)` when not allowlisted.
 */
export function assertOfficialUrl(url) {
  if (typeof url !== 'string' || !OFFICIAL_URL_SET.has(url)) {
    throw new OfficialRequestError(ERRORS.INTERNAL)
  }
}

/**
 * @param {unknown} value - candidate.
 * @returns {value is Record<string, unknown>} true for plain objects only.
 */
function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Convert one chunk coming out of a body stream into a byte view.
 * @param {unknown} value - chunk.
 * @returns {Uint8Array|null} byte view or null when unusable.
 */
function toBytes(value) {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  return null
}

/**
 * Read a response body with a hard byte cap.
 *
 * Prefers the streaming body so a malicious/oversized upstream response is
 * aborted once the cap is crossed; never returns more than `maxBytes` bytes.
 * @param {unknown} response - fetch `Response`-like object.
 * @param {number} [maxBytes] - cap in bytes.
 * @returns {Promise<Buffer>} the raw body bytes.
 */
export async function readLimited(response, maxBytes = MAX_JSON_BYTES) {
  const cap = Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.floor(maxBytes)
    : MAX_JSON_BYTES
  const body = response !== null && typeof response === 'object' ? response.body : undefined

  if (body !== null && body !== undefined && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const bytes = toBytes(value)
        if (bytes === null) continue
        total += bytes.byteLength
        if (total > cap) {
          try {
            await reader.cancel()
          } catch {
            // The oversized body is discarded; cancellation failure is irrelevant.
          }
          throw new OfficialRequestError(ERRORS.INVALID_RESPONSE)
        }
        chunks.push(Buffer.from(bytes))
      }
    } finally {
      try {
        reader.releaseLock?.()
      } catch {
        // Releasing twice or a detach race must not change the outcome.
      }
    }
    return Buffer.concat(chunks)
  }

  if (response !== null && typeof response === 'object' && typeof response.arrayBuffer === 'function') {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.byteLength > cap) throw new OfficialRequestError(ERRORS.INVALID_RESPONSE)
    return buffer
  }

  if (response !== null && typeof response === 'object' && typeof response.text === 'function') {
    const buffer = Buffer.from(String(await response.text()), 'utf8')
    if (buffer.byteLength > cap) throw new OfficialRequestError(ERRORS.INVALID_RESPONSE)
    return buffer
  }

  throw new OfficialRequestError(ERRORS.INVALID_RESPONSE)
}

/**
 * Case-insensitive header lookup for real `Headers` objects and plain maps.
 * @param {unknown} headers - response headers.
 * @param {string} name - header name.
 * @returns {string|null} value if present.
 */
function getHeader(headers, name) {
  if (headers === null || headers === undefined) return null
  if (typeof headers.get === 'function') {
    try {
      const value = headers.get(name)
      return value === null || value === undefined ? null : String(value)
    } catch {
      return null
    }
  }
  if (typeof headers === 'object') {
    const target = name.toLowerCase()
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === target) {
        return value === null || value === undefined ? null : String(value)
      }
    }
  }
  return null
}

/**
 * Parse `retry-after` as either delta seconds or an HTTP date.
 * @param {string|null} raw - header value.
 * @param {number} nowMs - current epoch milliseconds.
 * @returns {number|null} bounded delay in milliseconds.
 */
function parseRetryAfter(raw, nowMs) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text.length === 0) return null
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text)
    if (!Number.isFinite(seconds) || seconds < 0) return null
    return Math.min(Math.floor(seconds * 1000), MAX_RETRY_AFTER_MS)
  }
  const timestamp = Date.parse(text)
  if (!Number.isFinite(timestamp)) return null
  const delta = Math.max(0, timestamp - nowMs)
  return Math.min(Math.floor(delta), MAX_RETRY_AFTER_MS)
}

/**
 * Compose the exact headers sent to the official endpoint.
 * @param {{ accept: string, headers: object, token?: string, hasBody: boolean }} input - parts.
 * @returns {Record<string, string>} request headers.
 */
function buildHeaders({ accept, headers, token, hasBody }) {
  const out = {}
  if (typeof accept === 'string' && accept.length > 0) out.accept = accept
  out['user-agent'] = USER_AGENT
  if (isPlainObject(headers)) {
    for (const [key, value] of Object.entries(headers)) {
      if (typeof key !== 'string' || key.length === 0) continue
      // The bearer token may only come from the explicit `token` option.
      if (key.toLowerCase() === 'authorization') continue
      if (value === null || value === undefined) continue
      out[key] = String(value)
    }
  }
  if (typeof token === 'string' && token.trim().length > 0) {
    out.authorization = `Bearer ${token}`
  }
  if (hasBody) out['content-type'] = 'application/json'
  return out
}

/**
 * Best-effort cancellation of an unread error body.
 * @param {unknown} response - fetch response.
 * @returns {void} never throws.
 */
function discardBody(response) {
  try {
    const body = response !== null && typeof response === 'object' ? response.body : undefined
    if (body !== null && body !== undefined && typeof body.cancel === 'function') {
      const pending = body.cancel()
      if (pending !== null && typeof pending === 'object' && typeof pending.catch === 'function') {
        pending.catch(() => {})
      }
    }
  } catch {
    // Nothing to clean up.
  }
}

/**
 * Perform one request against a fixed official URL.
 *
 * Behavior: caller abort maps to `NETWORK`, internal timeout to `TIMEOUT`,
 * 401/403/429/5xx to their stable codes. Success returns the bounded body text
 * and, for JSON accepts, the parsed value.
 * @param {string} url - exact official URL.
 * @param {{
 *   token?: string,
 *   method?: string,
 *   body?: unknown,
 *   headers?: Record<string, string>,
 *   accept?: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 *   fetchImpl?: Function,
 *   now?: () => number,
 * }} [options] - request options.
 * @returns {Promise<{ status: number, headers: unknown, text: string, json: unknown }>} response.
 */
export async function requestOfficial(url, options = {}) {
  assertOfficialUrl(url)
  const opts = isPlainObject(options) ? options : {}
  const {
    token,
    method = 'GET',
    body,
    headers = {},
    accept = 'application/json',
    signal,
    timeoutMs = REQUEST_TIMEOUT_MS,
    maxBytes = MAX_JSON_BYTES,
    fetchImpl = globalThis.fetch,
    now = Date.now,
  } = opts

  if (typeof fetchImpl !== 'function') {
    throw new OfficialRequestError(ERRORS.NETWORK)
  }
  const nowFn = typeof now === 'function' ? now : Date.now
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.floor(timeoutMs)
    : REQUEST_TIMEOUT_MS
  const cap = Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.floor(maxBytes)
    : MAX_JSON_BYTES

  let requestBody
  if (body !== undefined) {
    try {
      requestBody = typeof body === 'string' ? body : JSON.stringify(body)
    } catch {
      throw new OfficialRequestError(ERRORS.INTERNAL)
    }
  }

  const callerSignal = signal !== null
    && typeof signal === 'object'
    && typeof signal.aborted === 'boolean'
    ? signal
    : undefined

  let timeoutSignal = null
  let manualController = null
  let timer = null
  let timedOut = false
  const cleanup = []
  let combinedSignal

  if (typeof AbortSignal === 'function' && typeof AbortSignal.timeout === 'function') {
    timeoutSignal = AbortSignal.timeout(timeout)
    if (callerSignal !== undefined) {
      if (typeof AbortSignal.any === 'function') {
        combinedSignal = AbortSignal.any([callerSignal, timeoutSignal])
      } else {
        manualController = new AbortController()
        combinedSignal = manualController.signal
        const onCallerAbort = () => {
          try {
            manualController.abort()
          } catch {
            // Already aborted.
          }
        }
        const onTimeout = () => {
          timedOut = true
          onCallerAbort()
        }
        if (callerSignal.aborted) onCallerAbort()
        else callerSignal.addEventListener('abort', onCallerAbort, { once: true })
        if (timeoutSignal.aborted) onTimeout()
        else timeoutSignal.addEventListener('abort', onTimeout, { once: true })
        cleanup.push(() => {
          try {
            callerSignal.removeEventListener('abort', onCallerAbort)
          } catch {
            // Ignore.
          }
          try {
            timeoutSignal.removeEventListener('abort', onTimeout)
          } catch {
            // Ignore.
          }
        })
      }
    } else {
      combinedSignal = timeoutSignal
    }
  } else {
    manualController = new AbortController()
    combinedSignal = manualController.signal
    timer = setTimeout(() => {
      timedOut = true
      try {
        manualController.abort()
      } catch {
        // Already aborted.
      }
    }, timeout)
    timer?.unref?.()
    const onCallerAbort = () => {
      try {
        manualController.abort()
      } catch {
        // Already aborted.
      }
    }
    if (callerSignal !== undefined) {
      if (callerSignal.aborted) onCallerAbort()
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true })
      cleanup.push(() => {
        try {
          callerSignal.removeEventListener('abort', onCallerAbort)
        } catch {
          // Ignore.
        }
      })
    }
    cleanup.push(() => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    })
  }

  /**
   * Map an abort/transport failure to a stable code without copying internals.
   * @param {unknown} error - rejection.
   * @returns {OfficialRequestError} structured failure.
   */
  const wrapTransportError = (error) => {
    if (error instanceof OfficialRequestError) return error
    if (callerSignal !== undefined && callerSignal.aborted) {
      return new OfficialRequestError(ERRORS.NETWORK, { cause: error })
    }
    if (timedOut || (timeoutSignal !== null && timeoutSignal.aborted) || error?.name === 'TimeoutError') {
      return new OfficialRequestError(ERRORS.TIMEOUT, { cause: error })
    }
    return new OfficialRequestError(ERRORS.NETWORK, { cause: error })
  }

  try {
    let response
    try {
      response = await fetchImpl(url, {
        method,
        redirect: 'error',
        signal: combinedSignal,
        headers: buildHeaders({ accept, headers, token, hasBody: requestBody !== undefined }),
        ...(requestBody === undefined ? {} : { body: requestBody }),
      })
    } catch (error) {
      throw wrapTransportError(error)
    }

    const status = response !== null
      && typeof response === 'object'
      && Number.isFinite(response.status)
      ? Math.floor(response.status)
      : 0
    const responseHeaders = response !== null && typeof response === 'object' && response.headers
      ? response.headers
      : {}

    if (status >= 200 && status < 300) {
      const declaredLength = Number(getHeader(responseHeaders, 'content-length'))
      if (Number.isFinite(declaredLength) && declaredLength > cap) {
        discardBody(response)
        throw new OfficialRequestError(ERRORS.INVALID_RESPONSE, { status })
      }
      let raw
      try {
        raw = await readLimited(response, cap)
      } catch (error) {
        if (error instanceof OfficialRequestError) throw error
        throw wrapTransportError(error)
      }
      const text = raw.toString('utf8')
      let json
      const acceptsJson = typeof accept === 'string'
        && accept.toLowerCase().includes('application/json')
      if (acceptsJson && text.trim().length > 0) {
        try {
          json = JSON.parse(text)
        } catch {
          throw new OfficialRequestError(ERRORS.INVALID_RESPONSE, { status })
        }
      }
      return { status, headers: responseHeaders, text, json }
    }

    discardBody(response)
    if (status === 401) throw new OfficialRequestError(ERRORS.KEY_INVALID, { status })
    if (status === 403) throw new OfficialRequestError(ERRORS.KEY_FORBIDDEN, { status })
    if (status === 429) {
      throw new OfficialRequestError(ERRORS.RATE_LIMITED, {
        status,
        retryAfterMs: parseRetryAfter(getHeader(responseHeaders, 'retry-after'), nowFn()),
      })
    }
    throw new OfficialRequestError(ERRORS.UPSTREAM, { status })
  } finally {
    for (const dispose of cleanup) {
      try {
        dispose()
      } catch {
        // Cleanup must not mask the request outcome.
      }
    }
  }
}
