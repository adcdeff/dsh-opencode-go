/**
 * Persistent plugin state.
 *
 * The state file contains settings, the cached catalog, the last usage snapshot
 * and the local ledger. It never contains the API key or any other credential:
 * authentication material lives exclusively in DSH's credential store.
 *
 * `normalizeState` is the single trust boundary for data read back from disk:
 * only plain objects with v1 fields survive, every section is deep-copied,
 * arrays are bounded and unknown keys are dropped. `StateStore` adds atomic,
 * debounced writes with a corrupt-file quarantine.
 */
import { randomBytes } from 'node:crypto'
import * as nodeFs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_ACTIVE_MS,
  DEFAULT_IDLE_MS,
  DEFAULT_PLAN,
  ERRORS,
  LEDGER_RETAIN_DAYS,
  MAX_CATALOG_MODELS,
  MAX_INTERVAL_MS,
  MAX_LEDGER_MODELS,
  MIN_INTERVAL_MS,
  PLANS,
  STATE_VERSION,
  defaultSettings,
} from './constants.js'
import { emptyLedger } from './ledger.js'

/** Largest accepted state file, both on read and on write. */
const MAX_STATE_BYTES = 2 * 1024 * 1024

/** Extra UTC day buckets tolerated in stored state beyond the retention window. */
const MAX_STORED_DAY_KEYS = LEDGER_RETAIN_DAYS + 5

/** Fallback catalog limits mirror `lib/catalog.js`. */
const DEFAULT_CONTEXT_WINDOW = 1_000_000
const DEFAULT_MAX_OUTPUT_TOKENS = 128_000

/** Stored catalog model strings are bounded defensively. */
const MAX_NAME_CHARS = 200
const MAX_DESCRIPTION_CHARS = 2_000

/** Timeouts/intervals in stored settings must be integers inside this range. */
const MIN_STATE_INTERVAL_MS = MIN_INTERVAL_MS
const MAX_STATE_INTERVAL_MS = MAX_INTERVAL_MS

/** Format of UTC day buckets. */
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

/** Characters removed from the profile component of the state path. */
const PROFILE_UNSAFE_RE = /[^A-Za-z0-9._-]/g

/** Input modalities accepted by DSH's chat adapter. */
const INPUT_TYPES = new Set(['text', 'image'])

/** Every accepted error code, used to validate stored failure descriptors. */
const ERROR_CODE_SET = new Set(Object.values(ERRORS))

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
 * Build a validation error with a stable code.
 * @param {string} detail - short non-sensitive detail.
 * @returns {Error} error with `.code === 'invalid-state'`.
 */
function stateError(detail) {
  const error = new Error(`invalid-state: ${detail}`)
  error.name = 'StateValidationError'
  error.code = 'invalid-state'
  return error
}

/**
 * @param {unknown} value - candidate.
 * @returns {Date} valid date or the current time.
 */
function validDate(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value
  return new Date()
}

/**
 * @param {unknown} value - candidate.
 * @returns {string|null} the ISO timestamp if parseable.
 */
function isoOrNull(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text.length === 0 || text.length > 64 || /[\u0000-\u001f\u007f]/.test(text)) return null
  return Number.isFinite(Date.parse(text)) ? text : null
}

/**
 * @param {unknown} value - candidate.
 * @returns {number} finite non-negative number or 0.
 */
function countOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * @param {unknown} value - candidate.
 * @returns {number|null} finite non-negative number or null.
 */
function priceOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * @param {unknown} value - candidate.
 * @param {number} fallback - value used when unusable.
 * @returns {number} positive finite number.
 */
function positiveLimit(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * @param {unknown} value - candidate.
 * @returns {boolean|null} boolean or null.
 */
function booleanOrNull(value) {
  return typeof value === 'boolean' ? value : null
}

/**
 * Resolve the per-profile state file path.
 *
 * Layout: `$DSH_HOME/opencode-go/state-<profile>.json`, where `$DSH_HOME`
 * defaults to `<homedir>/.dsh` and the profile is sanitized to
 * `[A-Za-z0-9._-]` (falling back to `default`).
 * @param {{ env?: Record<string, string|undefined>, homedir?: string }} [options] - environment overrides.
 * @returns {string} absolute state file path.
 */
export function resolveStatePath({ env = process.env, homedir = os.homedir() } = {}) {
  // `process.env` is an object but not a plain object (its prototype is not
  // Object.prototype), so the env must not be filtered through isPlainObject.
  const environment = env !== null && typeof env === 'object' ? env : {}
  const homeOverride = typeof environment.DSH_HOME === 'string' && environment.DSH_HOME.trim().length > 0
    ? environment.DSH_HOME.trim()
    : null
  const baseHome = typeof homedir === 'string' && homedir.trim().length > 0
    ? path.resolve(homedir.trim())
    : path.resolve(os.homedir())
  const home = homeOverride === null
    ? path.resolve(baseHome, '.dsh')
    : path.resolve(homeOverride)
  const rawProfile = typeof environment.DSH_PROFILE === 'string' ? environment.DSH_PROFILE : ''
  const profile = rawProfile.replace(PROFILE_UNSAFE_RE, '').slice(0, 64) || 'default'
  return path.resolve(home, 'opencode-go', `state-${profile}.json`)
}

/**
 * Create a complete default state.
 * @param {Date} [now] - timestamp for `updatedAt`.
 * @returns {object} fresh default state.
 */
export function defaultState(now = new Date()) {
  const date = validDate(now)
  return {
    version: STATE_VERSION,
    settings: defaultSettings(),
    catalog: null,
    usage: null,
    ledger: emptyLedger(),
    updatedAt: date.toISOString(),
  }
}

/**
 * Normalize one stored catalog model, keeping only known fields.
 * @param {object} raw - stored model entry.
 * @returns {object|null} normalized model or null when its id is unusable.
 */
function normalizeStoredCatalogModel(raw) {
  if (!isPlainObject(raw)) return null
  const id = typeof raw.id === 'string'
    ? raw.id.replace(/[\u0000-\u001f\u007f]/g, '').trim()
    : ''
  if (id.length === 0 || id.length > 200) return null
  const reasoning = isPlainObject(raw.reasoning) ? raw.reasoning : {}
  const efforts = []
  if (Array.isArray(reasoning.efforts)) {
    for (const effort of reasoning.efforts) {
      if (typeof effort !== 'string') continue
      const value = effort.slice(0, 40)
      if (value.length === 0 || efforts.includes(value)) continue
      efforts.push(value)
    }
  }
  const input = []
  if (Array.isArray(raw.input)) {
    for (const modality of raw.input) {
      if (typeof modality === 'string' && INPUT_TYPES.has(modality) && !input.includes(modality)) {
        input.push(modality)
      }
    }
  }
  if (input.length === 0) input.push('text')

  const rawCost = isPlainObject(raw.cost) ? raw.cost : null
  const cost = rawCost === null ? null : {
    input: priceOrNull(rawCost.input) ?? 0,
    output: priceOrNull(rawCost.output) ?? 0,
    cacheRead: priceOrNull(rawCost.cacheRead),
    cacheWrite: priceOrNull(rawCost.cacheWrite),
    multipliers: Array.isArray(rawCost.multipliers) ? rawCost.multipliers.slice() : null,
  }

  const rawMonthly = isPlainObject(raw.monthlyUsage) ? raw.monthlyUsage : null
  const monthlyUsage = rawMonthly === null ? null : {
    go: priceOrNull(rawMonthly.go),
    'go-plus': priceOrNull(rawMonthly['go-plus']),
    'go-teams': priceOrNull(rawMonthly['go-teams']),
  }

  const privacy = isPlainObject(raw.privacy) ? raw.privacy : {}
  return {
    id,
    name: typeof raw.name === 'string' && raw.name.length > 0
      ? raw.name.slice(0, MAX_NAME_CHARS)
      : id,
    type: typeof raw.type === 'string' ? raw.type : '',
    description: typeof raw.description === 'string'
      ? raw.description.slice(0, MAX_DESCRIPTION_CHARS)
      : '',
    contextWindow: positiveLimit(raw.contextWindow, DEFAULT_CONTEXT_WINDOW),
    maxOutputTokens: positiveLimit(raw.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS),
    input,
    reasoning: { supported: reasoning.supported === true, efforts },
    tools: raw.tools === true,
    cost,
    monthlyUsage,
    free: raw.free === true,
    featured: raw.featured === true,
    privacy: {
      training: booleanOrNull(privacy.training),
      zdr: booleanOrNull(privacy.zdr),
      limitedRegions: booleanOrNull(privacy.limitedRegions),
    },
  }
}

/**
 * Normalize the stored catalog section.
 * @param {unknown} raw - candidate.
 * @returns {{ fetchedAt: string, models: object[] }|null} normalized catalog.
 */
function normalizeStoredCatalog(raw) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) throw stateError('catalog is invalid')
  const fetchedAt = isoOrNull(raw.fetchedAt)
  if (fetchedAt === null) throw stateError('catalog timestamp is invalid')
  if (!Array.isArray(raw.models)) throw stateError('catalog models are invalid')
  const models = []
  const seen = new Set()
  for (const entry of raw.models.slice(0, MAX_CATALOG_MODELS)) {
    const model = normalizeStoredCatalogModel(entry)
    if (model === null || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  return { fetchedAt, models }
}

/**
 * Normalize one stored failure descriptor.
 * @param {unknown} raw - candidate.
 * @returns {{ code: string, message: string, retryAfterMs?: number }|null} failure or null.
 */
function normalizeStoredFailure(raw) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) throw stateError('usage failure is invalid')
  const code = typeof raw.code === 'string' && ERROR_CODE_SET.has(raw.code)
    ? raw.code
    : ERRORS.INTERNAL
  const message = typeof raw.message === 'string'
    ? raw.message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240)
    : 'OpenCode Go request failed'
  const failure = { code, message }
  const retryAfterMs = raw.retryAfterMs
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    failure.retryAfterMs = Math.floor(retryAfterMs)
  }
  return failure
}

/**
 * Normalize one stored usage meter map.
 * @param {unknown} raw - candidate `usage` object.
 * @returns {{ rolling: object, weekly: object, monthly: object }} meters.
 */
function normalizeUsageMeters(raw) {
  if (!isPlainObject(raw)) throw stateError('usage meters are invalid')
  const statuses = new Set(['ok', 'rate-limited', 'unknown'])
  const usage = {}
  for (const meterName of ['rolling', 'weekly', 'monthly']) {
    const meter = raw[meterName]
    if (!isPlainObject(meter)) throw stateError('usage meter is invalid')
    const percent = meter.percent
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) {
      throw stateError('usage meter percent is invalid')
    }
    if (meter.resetsAt !== null && meter.resetsAt !== undefined && isoOrNull(meter.resetsAt) === null) {
      throw stateError('usage meter reset time is invalid')
    }
    const status = typeof meter.status === 'string' && statuses.has(meter.status)
      ? meter.status
      : 'unknown'
    usage[meterName] = {
      status,
      percent,
      resetsAt: typeof meter.resetsAt === 'string' ? meter.resetsAt : null,
    }
  }
  return usage
}

/**
 * Normalize the stored usage snapshot.
 *
 * A snapshot always has a `failure` slot (null on success) because the Host
 * persists the latest poll failure so the card can explain an outage; `usage`
 * is null when no meters have ever been fetched successfully.
 * @param {unknown} raw - candidate.
 * @param {Date} date - current time used when a failure-only snapshot lacks one.
 * @returns {{ fetchedAt: string|null, usage: object|null, failure: object|null }|null} normalized snapshot.
 */
function normalizeStoredUsage(raw, date) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) throw stateError('usage snapshot is invalid')
  const failure = normalizeStoredFailure(raw.failure)
  let usage = null
  if (raw.usage !== undefined && raw.usage !== null) usage = normalizeUsageMeters(raw.usage)
  if (usage === null && failure === null) return null
  let fetchedAt = isoOrNull(raw.fetchedAt)
  if (usage !== null && fetchedAt === null) fetchedAt = date.toISOString()
  return { fetchedAt, usage, failure }
}

/**
 * @param {unknown} modelId - candidate ledger model id.
 * @returns {boolean} whether the key can be stored.
 */
function isSafeModelId(modelId) {
  return typeof modelId === 'string'
    && modelId.length > 0
    && modelId.length <= 100
    && !/[\u0000-\u001f\u007f]/.test(modelId)
}

/**
 * Normalize the stored ledger section.
 * @param {unknown} raw - candidate.
 * @returns {{ days: object, lastUsed: object }} normalized ledger.
 */
function normalizeStoredLedger(raw) {
  if (raw === undefined || raw === null) return emptyLedger()
  if (!isPlainObject(raw)) throw stateError('ledger is invalid')
  const days = {}
  const rawDays = isPlainObject(raw.days) ? raw.days : {}
  const dayKeys = Object.keys(rawDays)
    .filter(key => DAY_KEY_RE.test(key))
    .sort()
    .reverse()
    .slice(0, MAX_STORED_DAY_KEYS)
  for (const key of dayKeys) {
    const bucket = rawDays[key]
    if (!isPlainObject(bucket)) continue
    const rows = {}
    const modelIds = Object.keys(bucket).filter(isSafeModelId).slice(0, MAX_LEDGER_MODELS)
    for (const modelId of modelIds) {
      const row = bucket[modelId]
      if (!isPlainObject(row)) continue
      rows[modelId] = {
        requests: countOrZero(row.requests),
        inputTokens: countOrZero(row.inputTokens),
        outputTokens: countOrZero(row.outputTokens),
        cacheReadTokens: countOrZero(row.cacheReadTokens),
        cacheWriteTokens: countOrZero(row.cacheWriteTokens),
        reasoningTokens: countOrZero(row.reasoningTokens),
        estimatedAllowanceUsd: countOrZero(row.estimatedAllowanceUsd),
      }
    }
    if (Object.keys(rows).length > 0) days[key] = rows
  }

  const lastUsed = {}
  const rawLastUsed = isPlainObject(raw.lastUsed) ? raw.lastUsed : {}
  const entries = Object.entries(rawLastUsed)
    .filter(([modelId, timestamp]) => isSafeModelId(modelId) && isoOrNull(timestamp) !== null)
    .sort((left, right) => Date.parse(right[1]) - Date.parse(left[1]))
    .slice(0, MAX_LEDGER_MODELS)
  for (const [modelId, timestamp] of entries) lastUsed[modelId] = timestamp
  return { days, lastUsed }
}

/**
 * Normalize the stored settings section.
 * @param {unknown} raw - candidate.
 * @returns {{ plan: string, activeMs: number, idleMs: number }} normalized settings.
 */
function normalizeStoredSettings(raw) {
  if (raw === undefined) return defaultSettings()
  if (!isPlainObject(raw)) throw stateError('settings is invalid')
  const plan = raw.plan === undefined ? DEFAULT_PLAN : raw.plan
  if (!PLANS.includes(plan)) throw stateError('settings plan is invalid')
  const activeMs = raw.activeMs === undefined ? DEFAULT_ACTIVE_MS : raw.activeMs
  const idleMs = raw.idleMs === undefined ? DEFAULT_IDLE_MS : raw.idleMs
  for (const [name, value] of [['activeMs', activeMs], ['idleMs', idleMs]]) {
    if (!Number.isInteger(value) || value < MIN_STATE_INTERVAL_MS || value > MAX_STATE_INTERVAL_MS) {
      throw stateError(`settings ${name} is invalid`)
    }
  }
  return { plan, activeMs, idleMs }
}

/**
 * Validate and deep-copy a state object.
 *
 * Returns a detached normalized copy containing exactly the v1 fields; extra
 * top-level keys are dropped. Unknown or malformed values throw an `Error` with
 * `code === 'invalid-state'`.
 * @param {unknown} input - candidate state.
 * @param {Date} [now] - timestamp used for missing `updatedAt`.
 * @returns {object} normalized state.
 */
export function normalizeState(input, now = new Date()) {
  const date = validDate(now)
  if (!isPlainObject(input)) throw stateError('root must be a plain object')
  if (input.version !== STATE_VERSION) throw stateError('unsupported state version')
  const updatedAt = input.updatedAt === undefined
    ? date.toISOString()
    : isoOrNull(input.updatedAt)
  if (updatedAt === null) throw stateError('updatedAt is invalid')
  return {
    version: STATE_VERSION,
    settings: normalizeStoredSettings(input.settings),
    catalog: normalizeStoredCatalog(input.catalog),
    usage: normalizeStoredUsage(input.usage, date),
    ledger: normalizeStoredLedger(input.ledger),
    updatedAt,
  }
}

/**
 * @param {unknown} error - fs/parse failure.
 * @returns {boolean} whether the file simply does not exist.
 */
function isNotFound(error) {
  const code = error !== null && typeof error === 'object' ? error.code : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Debounced, atomic JSON state store.
 *
 * `get()` is synchronous and always returns a valid state (a default one before
 * `load()`). `update()` is synchronous and validates the new state; persistence
 * is queued and debounced. `flush()` forces a write and `close()` stops the
 * store after flushing.
 */
export class StateStore {
  /**
   * @param {{
   *   filePath: string,
   *   now?: () => Date,
   *   fsImpl?: object,
   *   debounceMs?: number,
   * }} input - store configuration.
   */
  constructor({ filePath, now = () => new Date(), fsImpl = nodeFs, debounceMs = 5_000 } = {}) {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      throw new TypeError('StateStore requires an absolute filePath')
    }
    this.filePath = path.resolve(filePath)
    this.fsImpl = fsImpl ?? nodeFs
    this.now = typeof now === 'function' ? now : () => new Date()
    this.debounceMs = Number.isFinite(debounceMs) && debounceMs >= 0
      ? Math.floor(debounceMs)
      : 5_000
    this.lastWriteError = null
    this._state = null
    this._timer = null
    this._closed = false
    this._queue = Promise.resolve()
  }

  /**
   * Read and normalize the state file.
   *
   * A missing file yields defaults. An unreadable/oversized/invalid file is
   * renamed to `<filePath>.corrupt-<timestamp>` (best effort) and replaced by
   * defaults. I/O errors other than "not found" are rethrown.
   * @returns {Promise<object>} loaded state.
   */
  async load() {
    let raw
    try {
      raw = await this.fsImpl.readFile(this.filePath)
    } catch (error) {
      if (isNotFound(error)) {
        this._state = defaultState(this.now())
        return this._state
      }
      throw error
    }
    const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    let invalid = null
    let parsed = null
    if (buffer.byteLength > MAX_STATE_BYTES) {
      invalid = stateError('state file exceeds 2 MiB')
    } else {
      try {
        parsed = JSON.parse(buffer.toString('utf8'))
      } catch {
        invalid = stateError('state file is not valid JSON')
      }
    }
    if (invalid === null) {
      try {
        this._state = normalizeState(parsed, this.now())
      } catch (error) {
        invalid = error
      }
    }
    if (invalid !== null) {
      await this._quarantine()
      this._state = defaultState(this.now())
    }
    return this._state
  }

  /**
   * The current state, synchronously. Defaults are installed lazily.
   * @returns {object} current state.
   */
  get() {
    if (this._state === null) this._state = defaultState(this.now())
    return this._state
  }

  /**
   * Apply a synchronous state mutation.
   *
   * The mutator receives the current state and returns either the complete next
   * state or a shallow patch merged into the current one. Returning `undefined`
   * keeps the current state (and schedules no write). The result is validated
   * before it becomes visible; `updatedAt` is refreshed for patches that do not
   * set it themselves.
   * @param {(current: object) => object|undefined} mutator - state mutation.
   * @returns {object} the next (or unchanged) state.
   */
  update(mutator) {
    if (this._closed) throw stateError('state store is closed')
    if (typeof mutator !== 'function') throw new TypeError('StateStore.update requires a function')
    const current = this.get()
    const result = mutator(current)
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
      throw new TypeError('StateStore.update mutator must be synchronous')
    }
    if (result === undefined) return current
    if (!isPlainObject(result)) throw stateError('state mutator must return a plain object or undefined')
    const isComplete = Object.prototype.hasOwnProperty.call(result, 'version')
    const merged = isComplete ? { ...result } : { ...current, ...result }
    const next = normalizeState(merged, this.now())
    if (!isComplete && !Object.prototype.hasOwnProperty.call(result, 'updatedAt')) {
      next.updatedAt = this.now().toISOString()
    }
    this._state = next
    this._scheduleWrite()
    return next
  }

  /**
   * Force a pending write and wait for it.
   * @returns {Promise<void>} resolves after the state file is replaced.
   */
  async flush() {
    this._clearTimer()
    const pending = this._queue.then(() => this._writeState())
    this._queue = pending.catch(() => {})
    return pending
  }

  /**
   * Stop the store after flushing pending changes.
   * @returns {Promise<void>} resolves after the final write.
   */
  async close() {
    this._clearTimer()
    try {
      await this.flush()
    } finally {
      this._closed = true
    }
  }

  /**
   * Rename an unreadable state file out of the way.
   * @returns {Promise<void>} best effort.
   */
  async _quarantine() {
    const stamp = this.now().getTime()
    const target = `${this.filePath}.corrupt-${stamp}`
    try {
      await this.fsImpl.rename(this.filePath, target)
    } catch {
      // A concurrent writer or a locked file: leave the file alone.
    }
  }

  /**
   * Schedule one debounced write unless one is already scheduled.
   * @returns {void}
   */
  _scheduleWrite() {
    if (this._closed || this._timer !== null) return
    this._timer = setTimeout(() => {
      this._timer = null
      const write = this._queue.then(() => this._writeState())
      this._queue = write.catch(() => {})
      write.catch((error) => {
        this.lastWriteError = error
      })
    }, this.debounceMs)
    this._timer?.unref?.()
  }

  /** @returns {void} cancels the debounce timer. */
  _clearTimer() {
    if (this._timer !== null) {
      clearTimeout(this._timer)
      this._timer = null
    }
  }

  /**
   * Atomically replace the state file (same-directory temp file + rename).
   * @returns {Promise<void>} resolves after the rename.
   */
  async _writeState() {
    const state = this._state
    if (state === null) return
    let json
    try {
      json = JSON.stringify(state)
    } catch {
      throw stateError('state is not serializable')
    }
    const buffer = Buffer.from(json, 'utf8')
    if (buffer.byteLength > MAX_STATE_BYTES) throw stateError('state file exceeds 2 MiB')

    const directory = path.dirname(this.filePath)
    await this.fsImpl.mkdir(directory, { recursive: true })
    const tempPath = `${this.filePath}.${randomBytes(8).toString('hex')}.tmp`
    try {
      await this.fsImpl.writeFile(tempPath, buffer, { mode: 0o600 })
      if (process.platform !== 'win32' && typeof this.fsImpl.chmod === 'function') {
        try {
          await this.fsImpl.chmod(tempPath, 0o600)
        } catch {
          // The mode is a hardening step; a failure must not lose the update.
        }
      }
      await this.fsImpl.rename(tempPath, this.filePath)
    } catch (error) {
      try {
        await this.fsImpl.unlink?.(tempPath)
      } catch {
        // Best-effort temp cleanup.
      }
      this.lastWriteError = error
      throw error
    }
    this.lastWriteError = null
  }
}
