/**
 * Normalization and fetching for the OpenCode Go rolling/weekly/monthly usage
 * meters.
 *
 * The upstream payload is untrusted: every meter is validated strictly and the
 * normalized snapshot only keeps the three safe numbers/strings the UI needs.
 */
import { ERRORS, USAGE_URL } from './constants.js'
import { OfficialRequestError, requestOfficial } from './fetch.js'

/** Meter names in display order. */
const METER_NAMES = Object.freeze(['rolling', 'weekly', 'monthly'])

/** Accepted meter status values. */
const METER_STATUSES = new Set(['ok', 'rate-limited', 'unknown'])

/** Short, non-sensitive default messages per error code. */
const SAFE_MESSAGES = Object.freeze({
  [ERRORS.NOT_CONFIGURED]: 'No OpenCode API key is configured',
  [ERRORS.KEY_INVALID]: 'OpenCode rejected the API key',
  [ERRORS.KEY_FORBIDDEN]: 'The OpenCode API key does not grant usage access',
  [ERRORS.MODEL_ACCESS_MISSING]: 'The OpenCode API key cannot call models',
  [ERRORS.SUBSCRIPTION_REQUIRED]: 'An OpenCode Go subscription is required',
  [ERRORS.RATE_LIMITED]: 'OpenCode rate limit reached',
  [ERRORS.REFRESH_COOLDOWN]: 'A refresh happened moments ago; wait a few seconds and try again',
  [ERRORS.NETWORK]: 'Could not reach OpenCode',
  [ERRORS.TIMEOUT]: 'OpenCode did not respond in time',
  [ERRORS.UPSTREAM]: 'OpenCode returned an unexpected response',
  [ERRORS.INVALID_RESPONSE]: 'OpenCode returned an invalid usage payload',
  [ERRORS.INTERNAL]: 'OpenCode Go usage is unavailable',
})

/** Auth failures stop automatic polling until the key changes. */
const AUTH_FAILURE_CODES = new Set([
  ERRORS.NOT_CONFIGURED,
  ERRORS.KEY_INVALID,
  ERRORS.KEY_FORBIDDEN,
  ERRORS.SUBSCRIPTION_REQUIRED,
])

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
 * @returns {OfficialRequestError} a fresh invalid-payload failure.
 */
function invalidResponse() {
  return new OfficialRequestError(ERRORS.INVALID_RESPONSE)
}

/**
 * Normalize the official usage payload.
 *
 * Requires `{ usage: { rolling, weekly, monthly } }`; each meter must carry a
 * finite percentage in [0, 100] and, when present, a parseable ISO reset time.
 * Unknown status values collapse to `'unknown'`.
 * @param {unknown} payload - parsed upstream JSON.
 * @param {{ now?: Date }} [options] - current time (reserved for future skew checks).
 * @returns {{ rolling: object, weekly: object, monthly: object }} normalized meters.
 */
export function normalizeUsage(payload, { now = new Date() } = {}) {
  void now
  if (!isPlainObject(payload)) throw invalidResponse()
  const rawUsage = payload.usage
  if (!isPlainObject(rawUsage)) throw invalidResponse()

  const normalized = {}
  for (const meterName of METER_NAMES) {
    const meter = rawUsage[meterName]
    if (!isPlainObject(meter)) throw invalidResponse()

    const percent = meter.percent
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) {
      throw invalidResponse()
    }

    let resetsAt = null
    // Official payload uses camelCase `resetsAt`; `resets_at` is a tolerated
    // legacy alias only (the normalized output is always `resetsAt`).
    const rawResetsAt = meter.resetsAt !== undefined ? meter.resetsAt : meter.resets_at
    if (rawResetsAt !== undefined && rawResetsAt !== null) {
      if (typeof rawResetsAt !== 'string') throw invalidResponse()
      const text = rawResetsAt.trim()
      // A real ISO timestamp is short; cap and reject control characters so
      // an untrusted payload cannot inflate state/props with a huge string.
      if (text.length === 0 || text.length > 64 || /[\u0000-\u001f\u007f]/.test(text)) {
        throw invalidResponse()
      }
      if (!Number.isFinite(Date.parse(text))) throw invalidResponse()
      resetsAt = text
    }

    const rawStatus = typeof meter.status === 'string' ? meter.status.toLowerCase() : ''
    const status = METER_STATUSES.has(rawStatus) ? rawStatus : 'unknown'

    normalized[meterName] = { status, percent, resetsAt }
  }
  return normalized
}

/**
 * Fetch and normalize the live usage snapshot.
 *
 * A 403 on this endpoint means the key lacks a Go subscription, so it is
 * surfaced as `SUBSCRIPTION_REQUIRED`.
 * @param {{ token?: string, signal?: AbortSignal, fetchImpl?: Function, now?: Date|(() => Date) }} [options] - request options.
 * @returns {Promise<{ usage: object, fetchedAt: string }>} normalized snapshot.
 */
export async function fetchUsage({ token, signal, fetchImpl, now } = {}) {
  let response
  try {
    response = await requestOfficial(USAGE_URL, { token, signal, fetchImpl })
  } catch (error) {
    if (error instanceof OfficialRequestError && error.code === ERRORS.KEY_FORBIDDEN) {
      throw new OfficialRequestError(ERRORS.SUBSCRIPTION_REQUIRED, {
        status: error.status,
        retryAfterMs: error.retryAfterMs,
      })
    }
    throw error
  }
  const usage = normalizeUsage(response.json, { now })
  // The freshness timestamp belongs to the response, not to request start:
  // a slow official response must not make the cached snapshot look newer.
  const fetchedDate = typeof now === 'function'
    ? now()
    : (now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date())
  return { usage, fetchedAt: fetchedDate.toISOString() }
}

/**
 * Convert any thrown value into a safe failure descriptor.
 *
 * Never copies messages, headers, bodies or credentials from the source error.
 * @param {unknown} error - thrown value.
 * @param {{ now?: number }} [options] - current epoch milliseconds (reserved).
 * @returns {{ code: string, message: string, retryAfterMs?: number }} failure.
 */
export function failureFromError(error, { now = Date.now() } = {}) {
  void now
  const rawCode = error !== null && typeof error === 'object' ? error.code : undefined
  const code = typeof rawCode === 'string' && Object.values(ERRORS).includes(rawCode)
    ? rawCode
    : ERRORS.INTERNAL
  const failure = {
    code,
    message: SAFE_MESSAGES[code] ?? 'OpenCode Go request failed',
  }
  const retryAfterMs = error !== null && typeof error === 'object' ? error.retryAfterMs : undefined
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    failure.retryAfterMs = Math.floor(retryAfterMs)
  }
  return failure
}

/**
 * Whether a code means the configured credential cannot be used until changed.
 * @param {unknown} code - candidate error code.
 * @returns {boolean} true for auth/subscription failures.
 */
export function isAuthFailure(code) {
  return typeof code === 'string' && AUTH_FAILURE_CODES.has(code)
}
