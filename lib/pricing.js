/**
 * Local cost estimation for OpenCode Go usage.
 *
 * Prices come from the normalized catalog and are expressed in USD per one
 * million tokens. Some catalog entries ship time-of-day discount rules
 * (`cost.multipliers`); those are evaluated entirely locally so the plugin can
 * estimate subscription allowance draw without contacting OpenCode.
 *
 * Every function here is defensive: malformed prices, usage numbers or
 * multiplier rules yield 0 / no-match instead of throwing.
 */

/** UTC day shorthands in JavaScript `Date#getUTCDay()` order. */
const UTC_DAY_NAMES = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'])

/** Keys understood inside a multiplier `when` clause. */
const SUPPORTED_WHEN_KEYS = new Set(['utc_days', 'utc_hours', 'any', 'all'])

/** Scale used to round estimates to a stable number of decimals. */
const ROUND_SCALE = 1e12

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
 * Coerce a token count: finite non-negative numbers count, everything else is 0.
 * @param {unknown} value - candidate.
 * @returns {number} usable count.
 */
function tokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Coerce a price: finite non-negative numbers count, everything else is null.
 * @param {unknown} value - candidate.
 * @returns {number|null} usable price.
 */
function priceOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Valid clock time in `Date` objects.
 * @param {unknown} value - candidate.
 * @returns {Date} a valid date.
 */
function toValidDate(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value
  return new Date()
}

/**
 * Parse an `HH:MM` UTC clock string into minutes of the day.
 * `24:00` is accepted as the exclusive end-of-day bound used by some rules.
 * @param {unknown} value - candidate.
 * @returns {number|null} minutes in [0, 1440] or null when malformed.
 */
function parseClockMinutes(value) {
  if (typeof value !== 'string') return null
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (match === null) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null
  if (minutes > 59 || hours > 24) return null
  if (hours === 24 && minutes !== 0) return null
  return hours * 60 + minutes
}

/**
 * Evaluate the `utc_days` clause.
 * @param {unknown} clause - `{ in: string[] }`.
 * @param {Date} date - evaluation instant.
 * @returns {boolean} whether today's UTC weekday is listed.
 */
function matchUtcDays(clause, date) {
  if (!isPlainObject(clause) || !Array.isArray(clause.in)) return false
  const current = UTC_DAY_NAMES[date.getUTCDay()]
  return clause.in.some((day) => (
    typeof day === 'string' && day.trim().toLowerCase() === current
  ))
}

/**
 * Evaluate the `utc_hours` clause, including overnight wrap-around ranges.
 * @param {unknown} clause - `{ gte?: 'HH:MM', lt?: 'HH:MM' }`.
 * @param {Date} date - evaluation instant.
 * @returns {boolean} whether the current UTC clock time is inside the window.
 */
function matchUtcHours(clause, date) {
  if (!isPlainObject(clause)) return false
  const hasGte = clause.gte !== undefined
  const hasLt = clause.lt !== undefined
  if (!hasGte && !hasLt) return true
  const gte = hasGte ? parseClockMinutes(clause.gte) : null
  const lt = hasLt ? parseClockMinutes(clause.lt) : null
  if ((hasGte && gte === null) || (hasLt && lt === null)) return false
  const now = date.getUTCHours() * 60 + date.getUTCMinutes()
  if (hasGte && hasLt) {
    // A range such as 22:00 -> 06:00 wraps around midnight.
    return gte <= lt ? (now >= gte && now < lt) : (now >= gte || now < lt)
  }
  if (hasGte) return now >= gte
  return now < lt
}

/**
 * Evaluate one multiplier `when` clause recursively. Unknown keys and malformed
 * shapes fail closed (no match).
 * @param {unknown} when - clause object.
 * @param {Date} date - evaluation instant.
 * @returns {boolean} whether the clause matches.
 */
function matchWhen(when, date, depth = 0) {
  // Bound recursion so a hostile/deeply nested rule cannot throw a RangeError
  // into the stream-recording path.
  if (depth > 16 || !isPlainObject(when)) return false
  const keys = Object.keys(when)
  if (keys.length === 0) return false
  for (const key of keys) {
    if (!SUPPORTED_WHEN_KEYS.has(key)) return false
  }
  for (const key of keys) {
    const clause = when[key]
    if (key === 'utc_days') {
      if (!matchUtcDays(clause, date)) return false
      continue
    }
    if (key === 'utc_hours') {
      if (!matchUtcHours(clause, date)) return false
      continue
    }
    if (!Array.isArray(clause) || clause.length === 0) return false
    if (key === 'any') {
      let matched = false
      for (const sub of clause) {
        if (matchWhen(sub, date, depth + 1)) {
          matched = true
          break
        }
      }
      if (!matched) return false
      continue
    }
    // key === 'all'
    for (const sub of clause) {
      if (!matchWhen(sub, date, depth + 1)) return false
    }
  }
  return true
}

/**
 * Return the discount factor of the first matching multiplier rule.
 *
 * Rules are `{ when, factor }`; malformed rules are skipped, a malformed factor
 * counts as malformed (skip), and no match yields the neutral factor `1`.
 * @param {unknown} multipliers - raw `cost.multipliers` array.
 * @param {Date} [at] - evaluation instant (UTC).
 * @returns {number} finite non-negative factor.
 */
export function evaluateMultiplier(multipliers, at = new Date()) {
  if (!Array.isArray(multipliers) || multipliers.length === 0) return 1
  const date = toValidDate(at)
  for (const rule of multipliers) {
    if (!isPlainObject(rule)) continue
    if (!isPlainObject(rule.when)) continue
    const factor = priceOrNull(rule.factor)
    if (factor === null) continue
    if (matchWhen(rule.when, date)) return factor
  }
  return 1
}

/**
 * Estimate the USD allowance consumed by one usage sample.
 *
 * Pricing: `(inputTokens * input + cacheReadTokens * cacheRead +
 * cacheWriteTokens * cacheWrite + outputTokens * output) / 1e6`, multiplied by
 * the first matching time-based multiplier. Reasoning tokens are a subset of
 * the output tokens and are not billed twice.
 * @param {object|null|undefined} cost - normalized catalog cost block.
 * @param {{ inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number, reasoningTokens?: number }} [usage] - token counts.
 * @param {Date} [at] - evaluation instant for multiplier rules.
 * @returns {number} finite non-negative estimate rounded to 12 decimals.
 */
export function estimateAllowanceUsd(cost, usage, at = new Date()) {
  if (!isPlainObject(cost)) return 0
  const tokens = isPlainObject(usage) ? usage : {}
  const inputPrice = priceOrNull(cost.input) ?? 0
  const outputPrice = priceOrNull(cost.output) ?? 0
  const cacheReadPrice = priceOrNull(cost.cacheRead) ?? inputPrice
  const cacheWritePrice = priceOrNull(cost.cacheWrite) ?? inputPrice

  const base = (
    tokenCount(tokens.inputTokens) * inputPrice
    + tokenCount(tokens.cacheReadTokens) * cacheReadPrice
    + tokenCount(tokens.cacheWriteTokens) * cacheWritePrice
    + tokenCount(tokens.outputTokens) * outputPrice
  ) / 1e6

  const factor = evaluateMultiplier(cost.multipliers, at)
  const total = base * factor
  if (!Number.isFinite(total)) return 0
  const scaled = total * ROUND_SCALE
  if (!Number.isFinite(scaled)) return Math.max(0, total)
  return Math.max(0, Math.round(scaled) / ROUND_SCALE)
}
