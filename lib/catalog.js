/**
 * Normalization and fetching for the OpenCode Go model catalog.
 *
 * Upstream entries are untrusted. `normalizeCatalog` keeps only the fields the
 * plugin needs, bounds every array/string and defaults missing limits; it never
 * mutates or forwards the raw entry.
 */
import {
  CHAT_MODEL_TYPE,
  ERRORS,
  MAX_CATALOG_MODELS,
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

/**
 * Strip control characters, trim, and cap one untrusted catalog string.
 * @param {unknown} value - candidate.
 * @param {number} max - maximum code units.
 * @returns {string|null} safe text or null when empty.
 */
function cleanText(value, max) {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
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
 * @returns {object[]} UI model rows.
 */
export function toUiModels(models, plan) {
  if (!Array.isArray(models)) return []
  return chatModels(models).map((model) => {
    const input = Array.isArray(model.input) && model.input.length > 0
      ? model.input.slice()
      : ['text']
    const reasoning = isPlainObject(model.reasoning) && Array.isArray(model.reasoning.efforts)
      ? model.reasoning.efforts.slice()
      : []
    const monthlyUsage = isPlainObject(model.monthlyUsage) ? model.monthlyUsage : null
    const cost = isPlainObject(model.cost) ? model.cost : null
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
      price: cost === null
        ? null
        : {
            input: cost.input,
            output: cost.output,
            cacheRead: cost.cacheRead,
            cacheWrite: cost.cacheWrite,
          },
      free: model.free === true,
      featured: model.featured === true,
    }
  })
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
