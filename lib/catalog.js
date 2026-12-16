/**
 * Normalization and fetching for the OpenCode Go model catalog.
 *
 * Upstream entries are untrusted. `normalizeCatalog` keeps only the fields the
 * plugin needs, bounds every array/string and defaults missing limits; it never
 * mutates or forwards the raw entry.
 */
import {
  CATALOG_COLUMNS,
  CHAT_MODEL_TYPE,
  DEFAULT_NEW_WINDOW_DAYS,
  ERRORS,
  MAX_CATALOG_MODELS,
  MAX_NEW_MODELS_STATUS,
  MODELS_URL,
  PLANS,
  THINKING_LEVELS,
} from './constants.js'
import { OfficialRequestError, requestOfficial } from './fetch.js'

/** Default context window when the catalog omits a positive limit. */
const DEFAULT_CONTEXT_WINDOW = 1_000_000

/** Default maximum output tokens when the catalog omits a positive limit. */
const DEFAULT_MAX_OUTPUT_TOKENS = 128_000

/** Longest accepted reasoning effort token. */
const MAX_EFFORT_CHARS = 40

/** Bounds for model strings that reach settings, state, and the browser. */
const MAX_ID_CHARS = 200
const MAX_NAME_CHARS = 200
const MAX_DESCRIPTION_CHARS = 2_000
const MAX_TYPE_CHARS = 40

/** Unicode bidi/format controls that could spoof rendered text. */
const FORMAT_CONTROLS_RE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g

/**
 * Strip control characters, trim, and cap one untrusted catalog string.
 * @param {unknown} value - candidate.
 * @param {number} max - maximum code units.
 * @returns {string|null} safe text or null when empty.
 */
function cleanText(value, max) {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(FORMAT_CONTROLS_RE, '').trim().slice(0, max)
  return cleaned.length === 0 ? null : cleaned
}

/**
 * A model id is kept exact enough to request it, but bounded and control-free.
 * @param {unknown} value - candidate.
 * @returns {string|null} safe id or null when unusable.
 */
function cleanId(value) {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return cleaned.length === 0 || cleaned.length > MAX_ID_CHARS ? null : cleaned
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
 * @returns {OfficialRequestError} a fresh invalid-payload failure.
 */
function invalidResponse() {
  return new OfficialRequestError(ERRORS.INVALID_RESPONSE)
}

/**
 * Positive finite token limit or a default.
 * @param {unknown} value - candidate.
 * @param {number} fallback - default.
 * @returns {number} usable limit.
 */
function positiveLimit(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * Finite non-negative price or null.
 * @param {unknown} value - candidate.
 * @returns {number|null} price per million tokens.
 */
function priceOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Boolean field or null.
 * @param {unknown} value - candidate.
 * @returns {boolean|null} boolean value.
 */
function booleanOrNull(value) {
  return typeof value === 'boolean' ? value : null
}

/** Shape of an official release date. */
const RELEASE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * Normalize an official `YYYY-MM-DD` date. Anything else becomes null so a
 * malformed value can never move the NEW window.
 * @param {unknown} value - candidate.
 * @returns {string|null} the date or null.
 */
function releaseDateOrNull(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!RELEASE_DATE_RE.test(text)) return null
  const parsed = Date.parse(`${text}T00:00:00.000Z`)
  return Number.isFinite(parsed) ? text : null
}

/**
 * Normalize a short official status word (`beta`, …).
 * @param {unknown} value - candidate.
 * @returns {string|null} safe status or null.
 */
function statusOrNull(value) {
  const text = cleanText(value, 20)
  return text === null ? null : text
}

/**
 * Extract the bounded price-multiplier factors of one model.
 *
 * The official rules are `{ when, factor }`; only the factor is needed for
 * display, while the full rule stays in `cost.multipliers` for cost estimates.
 * @param {unknown} multipliers - raw `cost.multipliers`.
 * @returns {number[]} finite positive factors, at most eight.
 */
function multiplierFactors(multipliers) {
  if (!Array.isArray(multipliers)) return []
  const factors = []
  for (const rule of multipliers) {
    if (!isPlainObject(rule)) continue
    const factor = priceOrNull(rule.factor)
    if (factor === null || factor <= 0) continue
    if (factors.includes(factor)) continue
    factors.push(factor)
    if (factors.length >= 8) break
  }
  return factors
}

/** Weekday tokens the official peak rules may name. */
const PEAK_DAYS = new Set(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])

/** A UTC HH:MM clock value. */
const UTC_CLOCK_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/

/**
 * @param {unknown} value - candidate clock.
 * @returns {string|null} valid HH:MM or null.
 */
function utcClock(value) {
  return typeof value === 'string' && UTC_CLOCK_RE.test(value) ? value : null
}

/**
 * Extract the official peak-hours rule for display under the model name.
 *
 * The official catalog uses rules such as:
 * `{ factor: 2, when: { utc_days: { in: [...] }, any: [
 *   { all: [{ utc_hours: { gte: '01:00' } }, { utc_hours: { lt: '04:00' } }] }
 * ] } }`
 * Only factors above 1 are peak rules; the highest factor wins when several
 * rules exist. Unknown shapes degrade to a rule without a time window instead
 * of inventing one.
 * @param {unknown} multipliers - normalized `cost.multipliers`.
 * @param {{ input: number, output: number }|null} price - base price block.
 * @returns {{ factor: number, days: string[], ranges: string[][], input: number|null, output: number|null }|null} peak rule.
 */
function peakRuleOf(multipliers, price) {
  if (!Array.isArray(multipliers) || price === null || typeof price !== 'object') return null
  let best = null
  for (const rule of multipliers) {
    if (!isPlainObject(rule)) continue
    const factor = priceOrNull(rule.factor)
    if (factor === null || factor <= 1) continue
    if (best === null || factor > best.factor) best = { rule, factor }
  }
  if (best === null) return null
  const when = isPlainObject(best.rule.when) ? best.rule.when : {}
  const days = []
  if (isPlainObject(when.utc_days) && Array.isArray(when.utc_days.in)) {
    for (const value of when.utc_days.in) {
      if (typeof value === 'string' && PEAK_DAYS.has(value) && !days.includes(value)) days.push(value)
    }
  }
  const ranges = []
  const groups = Array.isArray(when.any) ? when.any : [when]
  for (const group of groups) {
    const conditions = []
    const visit = (entry) => {
      if (!isPlainObject(entry)) return
      if (Array.isArray(entry.all)) {
        for (const item of entry.all) visit(item)
        return
      }
      if (isPlainObject(entry.utc_hours)) conditions.push(entry.utc_hours)
    }
    visit(group)
    let start = null
    let end = null
    for (const hours of conditions) {
      const from = utcClock(hours.gte) ?? utcClock(hours.gt)
      const to = utcClock(hours.lt) ?? utcClock(hours.lte)
      if (from !== null && start === null) start = from
      if (to !== null && end === null) end = to
    }
    if (start !== null && end !== null) {
      const key = start + ':' + end
      if (!ranges.some(range => range[0] + ':' + range[1] === key)) ranges.push([start, end])
    }
  }
  return {
    factor: best.factor,
    days,
    ranges,
    input: typeof price.input === 'number' ? roundPrice(price.input * best.factor) : null,
    output: typeof price.output === 'number' ? roundPrice(price.output * best.factor) : null,
  }
}

/**
 * Normalize one reasoning capability block.
 * @param {unknown} capabilities - raw `capabilities`.
 * @returns {{ supported: boolean, efforts: string[] }} normalized capability.
 */
function normalizeReasoning(capabilities) {
  const reasoning = isPlainObject(capabilities) && isPlainObject(capabilities.reasoning)
    ? capabilities.reasoning
    : {}
  const supported = reasoning.supported === true
  const efforts = []
  if (Array.isArray(reasoning.effort)) {
    for (const raw of reasoning.effort) {
      if (typeof raw !== 'string') continue
      const effort = raw.slice(0, MAX_EFFORT_CHARS)
      if (effort.length === 0 || efforts.includes(effort)) continue
      efforts.push(effort)
    }
  }
  return { supported, efforts }
}

/**
 * Normalize the price block of one model.
 * @param {unknown} rawCost - raw `cost`.
 * @returns {object|null} normalized cost or null when no price is published.
 */
function normalizeCost(rawCost) {
  if (!isPlainObject(rawCost)) return null
  const text = isPlainObject(rawCost.text) ? rawCost.text : {}
  const input = isPlainObject(text.input) ? text.input : {}
  const cache = isPlainObject(input.cache) ? input.cache : {}
  const output = isPlainObject(text.output) ? text.output : {}

  const inputPrice = priceOrNull(input.price)
  const cacheRead = priceOrNull(cache.read)
  const cacheWrite = priceOrNull(cache.write)
  const outputPrice = priceOrNull(output.price)
  if (inputPrice === null && cacheRead === null && cacheWrite === null && outputPrice === null) {
    return null
  }
  const multipliers = Array.isArray(rawCost.multipliers) ? rawCost.multipliers.slice() : null
  return {
    input: inputPrice ?? 0,
    output: outputPrice ?? 0,
    cacheRead,
    cacheWrite,
    multipliers,
  }
}

/**
 * Normalize the monthly usage allowance block of one model.
 * @param {unknown} rawUsage - raw `go.monthly_usage`.
 * @returns {Record<string, number|null>|null} limit per plan or null.
 */
function normalizeMonthlyUsage(rawUsage) {
  if (!isPlainObject(rawUsage)) return null
  const monthly = {}
  for (const plan of PLANS) {
    monthly[plan] = priceOrNull(rawUsage[plan])
  }
  return monthly
}

/**
 * Normalize the privacy block of one model.
 * @param {unknown} go - raw `go` object.
 * @returns {{ training: boolean|null, zdr: boolean|null, limitedRegions: boolean|null }} normalized privacy.
 */
function normalizePrivacy(go) {
  const source = isPlainObject(go) ? go : {}
  return {
    training: booleanOrNull(source.training),
    zdr: booleanOrNull(source.zdr),
    limitedRegions: booleanOrNull(source.limited_regions),
  }
}

/**
 * Normalize the accepted input modalities.
 * @param {unknown} modalities - raw `modalities`.
 * @returns {Array<'text'|'image'>} text/image list, never empty.
 */
function normalizeInput(modalities) {
  const raw = isPlainObject(modalities) && Array.isArray(modalities.input) ? modalities.input : []
  const hasText = raw.some(value => value === 'text')
  const hasImage = raw.some(value => typeof value === 'string' && value.startsWith('image/'))
  const input = []
  if (hasText) input.push('text')
  if (hasImage) input.push('image')
  return input.length > 0 ? input : ['text']
}

/**
 * Normalize one catalog entry.
 * @param {object} raw - raw model entry.
 * @returns {object} normalized model.
 */
function normalizeModel(raw) {
  const limit = isPlainObject(raw.limit) ? raw.limit : {}
  const capabilities = isPlainObject(raw.capabilities) ? raw.capabilities : {}
  const go = isPlainObject(raw.go) ? raw.go : {}
  const reasoning = normalizeReasoning(capabilities)
  const cost = normalizeCost(raw.cost)
  const monthlyUsage = normalizeMonthlyUsage(go.monthly_usage)
  const tools = isPlainObject(capabilities.tools) && capabilities.tools.supported === true
  const free = (cost !== null && cost.input === 0 && cost.output === 0)
    || (monthlyUsage === null && cost === null)
  return {
    id: raw.id,
    name: cleanText(raw.name, MAX_NAME_CHARS) ?? raw.id,
    type: raw.type,
    description: cleanText(raw.description, MAX_DESCRIPTION_CHARS) ?? '',
    contextWindow: positiveLimit(limit.context, DEFAULT_CONTEXT_WINDOW),
    maxOutputTokens: positiveLimit(limit.output, DEFAULT_MAX_OUTPUT_TOKENS),
    input: normalizeInput(raw.modalities),
    reasoning,
    tools,
    cost,
    monthlyUsage,
    free,
    featured: go.featured === true,
    privacy: normalizePrivacy(go),
    // Only the official `release_date` is a release signal; `last_updated`
    // changes on metadata edits and would re-flag old models as new.
    releaseDate: releaseDateOrNull(raw.release_date),
    status: statusOrNull(raw.status),
    multiplierFactors: multiplierFactors(cost === null ? null : cost.multipliers),
  }
}

/**
 * Normalize a parsed `/models` payload.
 * @param {unknown} payload - parsed upstream JSON.
 * @returns {{ models: object[] }} normalized catalog.
 */
export function normalizeCatalog(payload) {
  if (!isPlainObject(payload) || payload.object !== 'list' || !Array.isArray(payload.data)) {
    throw invalidResponse()
  }
  const models = []
  const seen = new Set()
  const rawModels = payload.data.slice(0, MAX_CATALOG_MODELS)
  for (const raw of rawModels) {
    if (!isPlainObject(raw)) continue
    const id = cleanId(raw.id)
    const type = cleanText(raw.type, MAX_TYPE_CHARS)
    if (id === null || type === null) continue
    if (seen.has(id)) continue
    seen.add(id)
    models.push(normalizeModel({ ...raw, id, type }))
  }
  return { models }
}

/**
 * Keep only chat-completion models.
 * @param {unknown} models - normalized catalog models.
 * @returns {object[]} chat models.
 */
export function chatModels(models) {
  if (!Array.isArray(models)) return []
  return models.filter(model => isPlainObject(model) && model.type === CHAT_MODEL_TYPE)
}

/**
 * Build the pi-ai reasoning-effort map for one model.
 * @param {{ supported: boolean, efforts: string[] }} reasoning - normalized capability.
 * @returns {Record<string, string|null>|false|undefined} effort map, `false`, or omit.
 */
function providerReasoningEfforts(reasoning) {
  if (!isPlainObject(reasoning) || reasoning.supported !== true) return false
  const efforts = Array.isArray(reasoning.efforts)
    ? reasoning.efforts.filter(value => typeof value === 'string')
    : []
  if (efforts.length === 0) return undefined

  const mapped = {}
  // OpenCode's "none" is pi-ai's "off".
  if (efforts.includes('none')) mapped.off = 'none'
  for (const level of THINKING_LEVELS) {
    if (level === 'off') continue
    if (efforts.includes(level)) mapped[level] = level
  }
  if (!Object.prototype.hasOwnProperty.call(mapped, 'off')) {
    mapped.off = efforts.includes('off') ? 'off' : null
  }
  return mapped
}

/**
 * Convert normalized chat models into `llm-pi-ai` provider model rows.
 * @param {unknown} models - normalized catalog models (chat-only input also accepted).
 * @returns {object[]} provider model rows.
 */
export function toProviderModels(models) {
  if (!Array.isArray(models)) return []
  return chatModels(models).map((model) => {
    const input = Array.isArray(model.input) && model.input.length > 0
      ? model.input.slice()
      : ['text']
    const row = {
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxOutputTokens,
      input,
    }
    const efforts = providerReasoningEfforts(model.reasoning)
    if (efforts !== undefined) row.reasoningEfforts = efforts
    return row
  })
}

/**
 * Convert normalized chat models into the plugin UI model rows.
 * @param {unknown} models - normalized catalog models.
 * @param {string} [plan] - active plan key used for the monthly allowance.
 * @param {{ now?: number, newWindowDays?: number, seen?: Record<string, string>, baselineAt?: string|null }} [options] - NEW-window inputs.
 * @returns {object[]} UI model rows.
 */
export function toUiModels(models, plan, options = {}) {
  if (!Array.isArray(models)) return []
  const settings = isPlainObject(options) ? options : {}
  const now = typeof settings.now === 'number' && Number.isFinite(settings.now) ? settings.now : Date.now()
  const windowDays = typeof settings.newWindowDays === 'number' && Number.isFinite(settings.newWindowDays)
    ? settings.newWindowDays
    : DEFAULT_NEW_WINDOW_DAYS
  const seen = isPlainObject(settings.seen) ? settings.seen : {}
  const baselineAt = typeof settings.baselineAt === 'string' ? settings.baselineAt : null
  return chatModels(models).map((model) => {
    const input = Array.isArray(model.input) && model.input.length > 0
      ? model.input.slice()
      : ['text']
    const reasoning = isPlainObject(model.reasoning) && Array.isArray(model.reasoning.efforts)
      ? model.reasoning.efforts.slice()
      : []
    const monthlyUsage = isPlainObject(model.monthlyUsage) ? model.monthlyUsage : null
    const cost = isPlainObject(model.cost) ? model.cost : null
    const firstSeenAt = typeof seen[model.id] === 'string' ? seen[model.id] : null
    const newAt = effectiveModelAt(model, seen, baselineAt)
    const price = cost === null
      ? null
      : {
          input: cost.input,
          output: cost.output,
          cacheRead: cost.cacheRead,
          cacheWrite: cost.cacheWrite,
        }
    return {
      id: model.id,
      name: model.name,
      description: model.description,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      input,
      reasoning,
      tools: model.tools === true,
      monthlyLimitUsd: monthlyUsage === null ? null : (monthlyUsage[plan] ?? null),
      price,
      free: model.free === true,
      featured: model.featured === true,
      releaseDate: typeof model.releaseDate === 'string' ? model.releaseDate : null,
      status: typeof model.status === 'string' ? model.status : null,
      new: newAt !== null && isWithinNewWindow(newAt, now, windowDays),
      firstSeenAt,
      discount: discountOf(price, model.multiplierFactors),
      peakFactor: peakFactorOf(model.multiplierFactors),
      peak: peakRuleOf(model.cost === null ? null : model.cost.multipliers, price),
    }
  })
}

/**
 * Epoch milliseconds of the freshest official activation signal for a model.
 *
 * The official `release_date` wins; a model without one falls back to the first
 * time this plugin observed it *after the baseline snapshot*. Baseline sightings
 * are never a release signal, so a first install cannot mark every date-less
 * model as new.
 * @param {object} model - normalized catalog model.
 * @param {Record<string, string>} [seen] - first-observation map.
 * @param {string|null} [baselineAt] - timestamp of the profile's first catalog snapshot.
 * @returns {number|null} epoch ms or null.
 */
export function effectiveModelAt(model, seen = {}, baselineAt = null) {
  if (!isPlainObject(model)) return null
  if (typeof model.releaseDate === 'string') {
    const parsed = Date.parse(`${model.releaseDate}T00:00:00.000Z`)
    if (Number.isFinite(parsed)) return parsed
  }
  if (typeof model.id === 'string' && isPlainObject(seen)) {
    const firstSeen = seen[model.id]
    if (typeof firstSeen === 'string' && !(typeof baselineAt === 'string' && firstSeen === baselineAt)) {
      const parsed = Date.parse(firstSeen)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

/**
 * @param {number} at - epoch ms of the model's activation signal.
 * @param {number} now - current epoch ms.
 * @param {number} windowDays - NEW window in days.
 * @returns {boolean} whether the model still counts as new.
 */
export function isWithinNewWindow(at, now, windowDays) {
  if (!Number.isFinite(at) || !Number.isFinite(now)) return false
  const days = Number.isFinite(windowDays) && windowDays > 0 ? windowDays : DEFAULT_NEW_WINDOW_DAYS
  const delta = now - at
  // A slightly future release date still counts as new, so a clock skew cannot
  // hide a model the official feed just announced. Anything more than a day in
  // the future is treated as bad data.
  if (delta < -24 * 60 * 60 * 1000) return false
  return delta <= days * 24 * 60 * 60 * 1000
}

/**
 * Cheap, bounded discount description for one model.
 * @param {object|null} price - base per-million-token price block.
 * @param {unknown} factors - bounded multiplier factors.
 * @returns {{ factor: number, input: number|null, output: number|null }|null} discount or null.
 */
function discountOf(price, factors) {
  if (!Array.isArray(factors) || factors.length === 0) return null
  let factor = null
  for (const value of factors) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 1) continue
    if (factor === null || value < factor) factor = value
  }
  if (factor === null) return null
  const input = price !== null && typeof price.input === 'number' ? roundPrice(price.input * factor) : null
  const output = price !== null && typeof price.output === 'number' ? roundPrice(price.output * factor) : null
  return { factor, input, output }
}

/**
 * Highest published price multiplier above 1 (official peak surcharge).
 * @param {unknown} factors - bounded multiplier factors.
 * @returns {number|null} factor or null.
 */
function peakFactorOf(factors) {
  if (!Array.isArray(factors)) return null
  let peak = null
  for (const value of factors) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 1) continue
    if (peak === null || value > peak) peak = value
  }
  return peak
}

/**
 * Round a computed price to six decimals so a multiplied price never turns into
 * a long floating-point artefact.
 * @param {number} value - computed price.
 * @returns {number} rounded price.
 */
function roundPrice(value) {
  if (!Number.isFinite(value)) return 0
  return Math.round(value * 1e6) / 1e6
}

/**
 * Models inside the NEW window, newest first, for the compact card ticker.
 * @param {unknown} models - normalized catalog models.
 * @param {{ now?: number, windowDays?: number, seen?: Record<string, string>, baselineAt?: string|null }} [options] - window inputs.
 * @returns {Array<{ id: string, name: string, at: string }>} new models, bounded.
 */
export function computeNewModels(models, options = {}) {
  if (!Array.isArray(models)) return []
  const settings = isPlainObject(options) ? options : {}
  const now = typeof settings.now === 'number' && Number.isFinite(settings.now) ? settings.now : Date.now()
  const windowDays = typeof settings.newWindowDays === 'number' && Number.isFinite(settings.newWindowDays)
    ? settings.newWindowDays
    : DEFAULT_NEW_WINDOW_DAYS
  const seen = isPlainObject(settings.seen) ? settings.seen : {}
  const baselineAt = typeof settings.baselineAt === 'string' ? settings.baselineAt : null
  const out = []
  for (const model of chatModels(models)) {
    const at = effectiveModelAt(model, seen, baselineAt)
    if (at === null || !isWithinNewWindow(at, now, windowDays)) continue
    out.push({ id: model.id, name: model.name, at: new Date(at).toISOString() })
  }
  // Sort before capping so the retained set is the newest, not the first seen.
  out.sort((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : (left.id < right.id ? -1 : 1)))
  return out.slice(0, MAX_NEW_MODELS_STATUS)
}

/**
 * Merge a freshly fetched catalog into the plugin state.
 *
 * The first snapshot of a profile sets a `baselineAt` watermark and stamps every
 * model with it. Those baseline sightings are never treated as release signals,
 * so a first install (or the first upgrade from 0.1) cannot mark the existing
 * catalog as new. Models first observed *after* the baseline are stamped with
 * the current time, which makes them new without an official `release_date`.
 *
 * The very first catalog also selects every chat model; later fetches never
 * change the selection, so a model discovered after setup stays unselected.
 * @param {object} state - current plugin state (may be empty).
 * @param {{ fetchedAt: string, models: Array<object> }} result - normalized catalog.
 * @param {Date} [now] - timestamp for first-sighting entries.
 * @returns {{ catalog: object, prefs?: object }} state patch.
 */
export function mergeCatalogState(state, result, now = new Date()) {
  const chat = chatModels(isPlainObject(result) ? result.models : [])
  const previousCatalog = isPlainObject(state) && isPlainObject(state.catalog) ? state.catalog : null
  const previousSeen = previousCatalog && isPlainObject(previousCatalog.seen) ? previousCatalog.seen : null
  const seen = {}
  if (previousSeen !== null) {
    for (const [id, at] of Object.entries(previousSeen)) {
      if (typeof id === 'string' && typeof at === 'string') seen[id] = at
    }
  }
  const stamp = now instanceof Date && Number.isFinite(now.getTime())
    ? now.toISOString()
    : new Date().toISOString()
  const existingBaseline = previousCatalog !== null && typeof previousCatalog.baselineAt === 'string'
    ? previousCatalog.baselineAt
    : null
  const baselineAt = existingBaseline === null ? stamp : existingBaseline
  for (const model of chat) {
    if (typeof seen[model.id] === 'string') continue
    seen[model.id] = existingBaseline === null ? baselineAt : stamp
  }
  const patch = {
    catalog: {
      fetchedAt: typeof result.fetchedAt === 'string' ? result.fetchedAt : stamp,
      models: Array.isArray(result.models) ? result.models : [],
      seen,
      baselineAt,
    },
  }
  const prefs = isPlainObject(state) ? state.prefs : undefined
  if (!isPlainObject(prefs) || prefs.selected === null || prefs.selected === undefined) {
    patch.prefs = {
      selected: chat.map(model => model.id),
      columns: Array.isArray(prefs?.columns) && prefs.columns.length > 0
        ? prefs.columns.slice()
        : CATALOG_COLUMNS.slice(),
      catalogExpanded: prefs?.catalogExpanded === true,
    }
  }
  return patch
}

/**
 * Fetch and normalize the official catalog.
 * @param {{ token?: string, signal?: AbortSignal, fetchImpl?: Function }} [options] - request options.
 * @returns {Promise<{ models: object[], fetchedAt: string }>} normalized catalog snapshot.
 */
export async function fetchCatalog({ token, signal, fetchImpl } = {}) {
  const response = await requestOfficial(MODELS_URL, { token, signal, fetchImpl })
  const { models } = normalizeCatalog(response.json)
  return { models, fetchedAt: new Date().toISOString() }
}

/**
 * Exact catalog lookup by id.
 * @param {unknown} models - normalized catalog models.
 * @param {string} id - model id.
 * @returns {object|undefined} matching model.
 */
export function findModel(models, id) {
  if (!Array.isArray(models) || typeof id !== 'string') return undefined
  return models.find(model => isPlainObject(model) && model.id === id)
}
