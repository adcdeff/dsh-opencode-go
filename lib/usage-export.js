/**
 * Parser and fetcher for OpenCode's optional workspace usage CSV export.
 *
 * The export is the only endpoint that returns CSV instead of JSON. Parsing is
 * strict: the required header must be present, numbers are only summed when
 * finite and non-negative, and rows are filtered to known catalog model ids
 * (unless no catalog is supplied, in which case every row aggregates).
 */
import {
  ERRORS,
  MAX_EXPORT_BYTES,
  MAX_EXPORT_MODELS,
  OFFICIAL_URLS,
  USAGE_EXPORT_RANGE,
} from './constants.js'
import { OfficialRequestError, requestOfficial } from './fetch.js'

/** Header columns produced by the official export. */
const REQUIRED_COLUMNS = Object.freeze([
  'day',
  'provider',
  'model',
  'requests',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_5m_tokens',
  'cache_write_1h_tokens',
  'cost_usd',
])

/** Scale used to round aggregated USD costs. */
const COST_SCALE = 1e8

/**
 * @returns {OfficialRequestError} a fresh invalid-payload failure.
 */
function invalidResponse() {
  return new OfficialRequestError(ERRORS.INVALID_RESPONSE)
}

/**
 * Parse RFC4180-ish CSV (LF or CRLF line endings, quoted cells, doubled quotes).
 * @param {string} text - CSV body.
 * @returns {string[][]} parsed records.
 */
function parseCsvRecords(text) {
  const records = []
  let record = []
  let field = ''
  let inQuotes = false
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 2
          continue
        }
        inQuotes = false
        index += 1
        continue
      }
      field += char
      index += 1
      continue
    }
    if (char === '"') {
      inQuotes = true
      index += 1
      continue
    }
    if (char === ',') {
      record.push(field)
      field = ''
      index += 1
      continue
    }
    if (char === '\r' || char === '\n') {
      if (char === '\r' && text[index + 1] === '\n') index += 1
      record.push(field)
      records.push(record)
      record = []
      field = ''
      index += 1
      continue
    }
    field += char
    index += 1
  }
  if (inQuotes) throw invalidResponse()
  if (field.length > 0 || record.length > 0) {
    record.push(field)
    records.push(record)
  }
  return records
}

/**
 * @param {string[]} record - parsed cells.
 * @param {number} column - column index.
 * @returns {string} trimmed cell or ''.
 */
function cell(record, column) {
  const value = record[column]
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * @param {string} value - cell text.
 * @returns {number} finite non-negative number or 0.
 */
function nonNegativeNumber(value) {
  if (value.length === 0) return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * @returns {{ requests: number, inputTokens: number, outputTokens: number, costUsd: number }} zeroed totals.
 */
function emptyTotals() {
  return { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
}

/**
 * Parse an official usage export CSV.
 *
 * Rows are aggregated per model; `cache_write_5m_tokens` and
 * `cache_write_1h_tokens` are summed into `cacheWriteTokens`. Rows whose model
 * is missing or outside the supplied catalog id list are ignored.
 * @param {string} text - CSV body (at most 5 MiB).
 * @param {{ models?: Array<object|string> }} [options] - catalog models or ids.
 * @returns {{ rows: object[], totals: object, days: number }} parsed export.
 */
export function parseUsageCsv(text, { models = [] } = {}) {
  if (typeof text !== 'string') throw invalidResponse()
  if (Buffer.byteLength(text, 'utf8') > MAX_EXPORT_BYTES) throw invalidResponse()
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  if (body.trim().length === 0) {
    return { rows: [], totals: emptyTotals(), days: 0 }
  }

  const records = parseCsvRecords(body)
  const header = records.shift()
  if (header === undefined) {
    return { rows: [], totals: emptyTotals(), days: 0 }
  }
  const columns = header.map(name => String(name).trim())
  const indexes = {}
  for (const name of REQUIRED_COLUMNS) {
    const index = columns.indexOf(name)
    if (index === -1) throw invalidResponse()
    indexes[name] = index
  }

  const allowedIds = new Set()
  if (Array.isArray(models)) {
    for (const entry of models) {
      if (typeof entry === 'string' && entry.length > 0) allowedIds.add(entry)
      else if (entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.length > 0) {
        allowedIds.add(entry.id)
      }
    }
  }
  const filterByCatalog = allowedIds.size > 0

  /** @type {Map<string, object>} */
  const byModel = new Map()
  const seenDays = new Set()
  for (const record of records) {
    if (record.length === 1 && record[0].trim().length === 0) continue
    const model = cell(record, indexes.model).slice(0, 200)
    if (model.length === 0) continue
    if (filterByCatalog && !allowedIds.has(model)) continue
    if (!filterByCatalog && byModel.size >= MAX_EXPORT_MODELS && !byModel.has(model)) continue

    const day = cell(record, indexes.day).slice(0, 40)
    if (day.length > 0) seenDays.add(day)
    const provider = cell(record, indexes.provider).slice(0, 200)
    const requests = nonNegativeNumber(cell(record, indexes.requests))
    const inputTokens = nonNegativeNumber(cell(record, indexes.input_tokens))
    const outputTokens = nonNegativeNumber(cell(record, indexes.output_tokens))
    const cacheReadTokens = nonNegativeNumber(cell(record, indexes.cache_read_tokens))
    const cacheWriteTokens = (
      nonNegativeNumber(cell(record, indexes.cache_write_5m_tokens))
      + nonNegativeNumber(cell(record, indexes.cache_write_1h_tokens))
    )
    const costUsd = nonNegativeNumber(cell(record, indexes.cost_usd))

    let row = byModel.get(model)
    if (row === undefined) {
      row = {
        model,
        provider,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      }
      byModel.set(model, row)
    }
    if (row.provider.length === 0 && provider.length > 0) row.provider = provider
    row.requests += requests
    row.inputTokens += inputTokens
    row.outputTokens += outputTokens
    row.cacheReadTokens += cacheReadTokens
    row.cacheWriteTokens += cacheWriteTokens
    row.costUsd += costUsd
  }

  const rows = []
  const totals = emptyTotals()
  for (const row of byModel.values()) {
    row.costUsd = Math.round(row.costUsd * COST_SCALE) / COST_SCALE
    rows.push(row)
    totals.requests += row.requests
    totals.inputTokens += row.inputTokens
    totals.outputTokens += row.outputTokens
    totals.costUsd += row.costUsd
  }
  totals.costUsd = Math.round(totals.costUsd * COST_SCALE) / COST_SCALE
  return { rows, totals, days: seenDays.size }
}

/**
 * Fetch the optional official usage export and aggregate it.
 *
 * The endpoint requires the workspace-scoped "Usage › Read" permission; a 403
 * is surfaced as `EXPORT_FORBIDDEN` so the UI can explain the capability.
 * @param {{ token?: string, signal?: AbortSignal, fetchImpl?: Function, models?: Array<object|string> }} [options] - request options.
 * @returns {Promise<{ rows: object[], totals: object, days: number, fetchedAt: string, range: string }>} export payload.
 */
export async function fetchUsageExport({ token, signal, fetchImpl, models = [] } = {}) {
  let response
  try {
    response = await requestOfficial(OFFICIAL_URLS.export, {
      token,
      signal,
      fetchImpl,
      accept: 'text/csv',
      maxBytes: MAX_EXPORT_BYTES,
    })
  } catch (error) {
    if (error instanceof OfficialRequestError) {
      if (error.code === ERRORS.KEY_FORBIDDEN) {
        throw new OfficialRequestError(ERRORS.EXPORT_FORBIDDEN, {
          status: error.status,
          retryAfterMs: error.retryAfterMs,
        })
      }
      if (error.code === ERRORS.UPSTREAM) {
        throw new OfficialRequestError(ERRORS.EXPORT_UNAVAILABLE, { status: error.status })
      }
    }
    throw error
  }
  const parsed = parseUsageCsv(response.text, { models })
  return {
    ...parsed,
    fetchedAt: new Date().toISOString(),
    range: USAGE_EXPORT_RANGE,
  }
}
