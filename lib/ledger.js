/**
 * Local usage ledger: per-UTC-day, per-model counters used by the plugin's
 * offline dashboard and detail view.
 *
 * The ledger contains no credentials, endpoints or prompts — only model ids,
 * token counters and locally estimated allowance. Every mutation is defensive
 * against malformed stored data.
 */
import { LEDGER_RETAIN_DAYS, MAX_LEDGER_MODELS } from './constants.js'

/** UTC day bucket key format. */
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

/** Longest accepted model id kept in the ledger. */
const MAX_MODEL_ID_CHARS = 100

/** Per-million rounding scale for allowance estimates. */
const ROUND_SCALE = 1e12

/** Aggregate fields stored in every bucket. */
const COUNTER_FIELDS = Object.freeze([
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
  'estimatedAllowanceUsd',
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
 * @param {unknown} value - candidate.
 * @returns {Date|null} valid date or null.
 */
function validDate(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value
  return null
}

/**
 * Finite non-negative number or 0.
 * @param {unknown} value - candidate.
 * @returns {number} usable number.
 */
function countOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** Object keys that must never become ledger map keys. */
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Normalize a model id for storage: string, no control characters, capped.
 * Prototype-polluting keys are rejected outright so a hostile model id cannot
 * write onto `Object.prototype`.
 * @param {unknown} value - candidate.
 * @returns {string|null} safe id or null when unusable.
 */
function sanitizeModelId(value) {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim()
  if (cleaned.length === 0 || DANGEROUS_KEYS.has(cleaned)) return null
  return cleaned.slice(0, MAX_MODEL_ID_CHARS)
}

/**
 * @returns {object} a zeroed aggregate bucket.
 */
function emptyBucket() {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    estimatedAllowanceUsd: 0,
  }
}

/**
 * Read one stored bucket as fresh sanitized numbers.
 * @param {unknown} raw - stored bucket.
 * @returns {object} sanitized bucket.
 */
function normalizeBucket(raw) {
  const bucket = emptyBucket()
  if (!isPlainObject(raw)) return bucket
  bucket.requests = countOrZero(raw.requests)
  for (const field of COUNTER_FIELDS) {
    bucket[field] = countOrZero(raw[field])
  }
  bucket.estimatedAllowanceUsd = Math.round(bucket.estimatedAllowanceUsd * ROUND_SCALE) / ROUND_SCALE
  return bucket
}

/**
 * Ensure `ledger.days` / `ledger.lastUsed` exist as plain objects.
 * @param {object} ledger - mutable ledger.
 * @returns {object} the same ledger.
 */
function ensureShape(ledger) {
  if (!isPlainObject(ledger.days)) ledger.days = {}
  if (!isPlainObject(ledger.lastUsed)) ledger.lastUsed = {}
  return ledger
}

/**
 * @returns {object} a fresh empty ledger.
 */
export function emptyLedger() {
  return { days: {}, lastUsed: {} }
}

/**
 * UTC day bucket key (`YYYY-MM-DD`) for a date.
 * @param {Date} date - valid date.
 * @returns {string} day key.
 */
export function dayKey(date) {
  const valid = validDate(date)
  if (valid === null) throw new TypeError('dayKey requires a valid Date')
  return valid.toISOString().slice(0, 10)
}

/**
 * Record one completed request against the ledger.
 *
 * `model` ids are sanitized; invalid ids are ignored. The ledger keeps at most
 * `MAX_LEDGER_MODELS` models, evicting the least recently used ones and their
 * day rows.
 * @param {object} ledger - mutable ledger.
 * @param {{ model?: string, at?: Date, usage?: object, estimatedAllowanceUsd?: number }} input - usage sample.
 * @returns {object} the same ledger.
 */
export function recordUsage(ledger, { model, at = new Date(), usage, estimatedAllowanceUsd } = {}) {
  if (!isPlainObject(ledger)) throw new TypeError('recordUsage requires a ledger object')
  ensureShape(ledger)
  const modelId = sanitizeModelId(model)
  if (modelId === null) return ledger
  const date = validDate(at) ?? new Date()
  const day = dayKey(date)
  const tokens = isPlainObject(usage) ? usage : {}

  const days = ledger.days
  if (!isPlainObject(days[day])) days[day] = {}
  const dayBucket = days[day]
  if (!isPlainObject(dayBucket[modelId])) dayBucket[modelId] = emptyBucket()
  const row = dayBucket[modelId]

  row.requests = countOrZero(row.requests) + 1
  for (const field of COUNTER_FIELDS) {
    if (field === 'estimatedAllowanceUsd') continue
    row[field] = countOrZero(row[field]) + countOrZero(tokens[field])
    if (!Number.isFinite(row[field])) row[field] = 0
  }
  row.estimatedAllowanceUsd = (
    countOrZero(row.estimatedAllowanceUsd)
    + countOrZero(estimatedAllowanceUsd)
  )
  row.estimatedAllowanceUsd = Math.round(row.estimatedAllowanceUsd * ROUND_SCALE) / ROUND_SCALE
  if (!Number.isFinite(row.estimatedAllowanceUsd)) row.estimatedAllowanceUsd = 0

  ledger.lastUsed[modelId] = date.toISOString()

  const modelIds = Object.keys(ledger.lastUsed)
  if (modelIds.length > MAX_LEDGER_MODELS) {
    modelIds.sort((left, right) => {
      const leftAt = Date.parse(ledger.lastUsed[left] ?? '')
      const rightAt = Date.parse(ledger.lastUsed[right] ?? '')
      return (Number.isFinite(leftAt) ? leftAt : 0) - (Number.isFinite(rightAt) ? rightAt : 0)
    })
    const removeCount = modelIds.length - MAX_LEDGER_MODELS
    for (let index = 0; index < removeCount; index += 1) {
      const evicted = modelIds[index]
      delete ledger.lastUsed[evicted]
      for (const key of Object.keys(ledger.days)) {
        const bucket = ledger.days[key]
        if (isPlainObject(bucket)) delete bucket[evicted]
      }
    }
  }
  return ledger
}

/**
 * Drop day buckets older than the retention window (UTC, today inclusive) and
 * forget models that no longer have any rows.
 * @param {object} ledger - mutable ledger.
 * @param {Date} [now] - current time.
 * @param {number} [retainDays] - days to keep including today.
 * @returns {object} the same ledger.
 */
export function pruneLedger(ledger, now = new Date(), retainDays = LEDGER_RETAIN_DAYS) {
  if (!isPlainObject(ledger)) throw new TypeError('pruneLedger requires a ledger object')
  ensureShape(ledger)
  const date = validDate(now) ?? new Date()
  const retain = Number.isInteger(retainDays) && retainDays >= 1
    ? Math.min(retainDays, 36_500)
    : LEDGER_RETAIN_DAYS
  const today = dayKey(date)
  const cutoffDate = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  cutoffDate.setUTCDate(cutoffDate.getUTCDate() - (retain - 1))
  const cutoff = dayKey(cutoffDate)

  const seenModels = new Set()
  for (const key of Object.keys(ledger.days)) {
    if (!DAY_KEY_RE.test(key) || key < cutoff) {
      delete ledger.days[key]
      continue
    }
    const bucket = ledger.days[key]
    if (!isPlainObject(bucket)) {
      delete ledger.days[key]
      continue
    }
    for (const modelId of Object.keys(bucket)) seenModels.add(modelId)
  }
  for (const modelId of Object.keys(ledger.lastUsed)) {
    if (!seenModels.has(modelId)) delete ledger.lastUsed[modelId]
  }
  return ledger
}

/**
 * Clear every counter and last-used timestamp in place.
 * @param {object} ledger - mutable ledger.
 * @returns {object} the same ledger.
 */
export function clearLedger(ledger) {
  if (!isPlainObject(ledger)) throw new TypeError('clearLedger requires a ledger object')
  ledger.days = {}
  ledger.lastUsed = {}
  return ledger
}

/**
 * Shift a UTC day key backwards by a number of days.
 * @param {string} key - day key.
 * @param {number} daysBack - non-negative day count.
 * @returns {string|null} shifted key or null when the input is malformed.
 */
function shiftDayKey(key, daysBack) {
  const parsed = Date.parse(`${key}T00:00:00.000Z`)
  if (!Number.isFinite(parsed)) return null
  const date = new Date(parsed - daysBack * 86_400_000)
  return Number.isFinite(date.getTime()) ? dayKey(date) : null
}

/**
 * @param {object} target - bucket being accumulated into.
 * @param {object} source - sanitized bucket.
 * @returns {void}
 */
function addBucket(target, source) {
  target.requests += source.requests
  for (const field of COUNTER_FIELDS) target[field] += source[field]
}

/**
 * Build a summarized view of the ledger for the plugin UI.
 *
 * Per model: `today`, rolling `last7d`/`last30d`, all-retained-day `total` and
 * the last-used timestamp. `totals` is the sum of every model's total.
 * @param {object} ledger - ledger snapshot.
 * @param {{ now?: Date, days?: number }} [options] - summarization options.
 * @returns {{ generatedAt: string, days: number, byModel: Record<string, object>, totals: object }} summary.
 */
export function summarizeLedger(ledger, { now = new Date(), days = 30 } = {}) {
  const date = validDate(now) ?? new Date()
  const requestedDays = Number.isInteger(days) && days >= 1 ? Math.min(days, 36_500) : 30
  const safeLedger = isPlainObject(ledger) ? ledger : emptyLedger()
  const daysMap = isPlainObject(safeLedger.days) ? safeLedger.days : {}
  const lastUsedMap = isPlainObject(safeLedger.lastUsed) ? safeLedger.lastUsed : {}

  const today = dayKey(date)
  const sevenDayStart = shiftDayKey(today, 6)
  const thirtyDayStart = shiftDayKey(today, 29)

  /** @type {Record<string, { today: object, last7d: object, last30d: object, total: object, lastUsedAt: string|null }>} */
  const byModel = {}
  const totals = emptyBucket()

  for (const key of Object.keys(daysMap)) {
    if (!DAY_KEY_RE.test(key)) continue
    const bucket = daysMap[key]
    if (!isPlainObject(bucket)) continue
    for (const modelId of Object.keys(bucket)) {
      const rawRow = bucket[modelId]
      const row = normalizeBucket(rawRow)
      if (!isPlainObject(byModel[modelId])) {
        byModel[modelId] = {
          today: emptyBucket(),
          last7d: emptyBucket(),
          last30d: emptyBucket(),
          total: emptyBucket(),
          lastUsedAt: null,
        }
      }
      const entry = byModel[modelId]
      addBucket(entry.total, row)
      if (sevenDayStart !== null && key >= sevenDayStart) addBucket(entry.last7d, row)
      if (thirtyDayStart !== null && key >= thirtyDayStart) addBucket(entry.last30d, row)
      if (key === today) addBucket(entry.today, row)
      addBucket(totals, row)
    }
  }

  for (const modelId of Object.keys(byModel)) {
    const entry = byModel[modelId]
    for (const bucketName of ['today', 'last7d', 'last30d', 'total']) {
      const bucket = entry[bucketName]
      bucket.estimatedAllowanceUsd = Math.round(bucket.estimatedAllowanceUsd * ROUND_SCALE) / ROUND_SCALE
      if (!Number.isFinite(bucket.estimatedAllowanceUsd)) bucket.estimatedAllowanceUsd = 0
    }
    const lastUsed = lastUsedMap[modelId]
    entry.lastUsedAt = typeof lastUsed === 'string' && Number.isFinite(Date.parse(lastUsed))
      ? lastUsed
      : null
  }
  totals.estimatedAllowanceUsd = Math.round(totals.estimatedAllowanceUsd * ROUND_SCALE) / ROUND_SCALE
  if (!Number.isFinite(totals.estimatedAllowanceUsd)) totals.estimatedAllowanceUsd = 0

  return {
    generatedAt: date.toISOString(),
    days: requestedDays,
    byModel,
    totals,
  }
}
