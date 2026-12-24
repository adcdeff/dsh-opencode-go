/**
 * dsh-opencode-go Host half.
 *
 * The plugin has two jobs:
 *  1. Give DSH a native `opencode-go` provider route by writing one entry into
 *     the built-in `llm-pi-ai` adapter's settings section. The API key is
 *     stored only in DSH's credential store; the provider holds a reference.
 *  2. Poll OpenCode's official usage endpoint on a consumption-aware schedule,
 *     keep a local per-model ledger from DSH's own token usage, and serve the
 *     Client's compact card and detail dialog over same-origin routes.
 *
 * No model request is made here. The official control-plane calls are the
 * models list, the usage meters, and the optional usage export.
 */
import {
  ALERT_METERS,
  ALERT_THRESHOLDS,
  CATALOG_COLUMNS,
  CREDENTIAL_REF,
  DEFAULT_FALLBACK_MS,
  DEFAULT_PLAN,
  ERRORS,
  MANUAL_REFRESH_COOLDOWN_MS,
  MAX_BODY_BYTES,
  MAX_KEY_LENGTH,
  MAX_NEW_NOTICE_ACK,
  MAX_NEW_WINDOW_DAYS,
  MAX_SELECTED_MODELS,
  MIN_KEY_LENGTH,
  MIN_NEW_WINDOW_DAYS,
  PLANS,
  ROUTES,
  USAGE_EXPORT_RANGE,
  VERSION,
  normalizeCatalogColumns,
  validateFallbackMs,
} from './lib/constants.js'
import { HttpError, readJsonObject, sendJson } from './lib/http.js'
import { registerRoutes } from './lib/routes.js'
import { StateStore, emptyUsageSync, resolveStatePath } from './lib/state.js'
import { fetchUsage as fetchUsageOfficial, failureFromError, isAuthFailure } from './lib/usage.js'
import { chatModels, computeNewModels, fetchCatalog, findModel, mergeCatalogState, toUiModels } from './lib/catalog.js'
import { fetchUsageExport } from './lib/usage-export.js'
import { clearLedger, emptyLedger, pruneLedger, summarizeLedger } from './lib/ledger.js'
import { UsageScheduler, validateIntervals } from './lib/scheduler.js'
import { CatalogWatcher, validateCatalogInterval } from './lib/catalog-watch.js'
import { ackDismiss, ackSound, computeAlerts } from './lib/alerts.js'
import { fetchAccount, modelAccessOf } from './lib/account.js'
import { installRequestHeaders, installStreamTracking } from './lib/tracker.js'
import {
  ProviderError,
  ensureProvider,
  providerStatus,
  refreshProviderModels,
  removeProvider,
} from './lib/provider.js'

/** Cordis plugin name. */
export const name = 'opencode-go'

/**
 * The browser broker and web-server route registry this plugin depends on.
 * `connection` supplies the authenticated owner Peer and source checks for the
 * routes registered with `auth: 'required'`.
 */
export const inject = ['webServer', 'connection', 'credentials']

/**
 * @param {object} ctx - Host plugin context.
 * @param {string} serviceName - Cordis service name.
 * @returns {any} the live service or undefined.
 */
function service(ctx, serviceName) {
  try {
    return ctx.get(serviceName)
  } catch {
    return undefined
  }
}

/**
 * Build an Error with a stable code for the scheduler and HTTP mapper.
 * @param {string} code - stable error code.
 * @param {string} [message] - optional safe detail.
 * @returns {Error} coded error.
 */
function codedError(code, message) {
  const error = new Error(message === undefined ? code : message)
  error.code = code
  return error
}

/**
 * Map a control-plane/provider rejection to an HTTP error without copying
 * upstream details.
 * @param {unknown} error - rejection.
 * @returns {HttpError} safe response error.
 */
function toHttpError(error) {
  if (error instanceof HttpError) return error
  if (error instanceof ProviderError) {
    const status = error.code === ERRORS.PROVIDER_MISSING || error.code === ERRORS.PROVIDER_CONFLICT
      ? 409
      : error.code === ERRORS.SETTINGS_UNAVAILABLE
        ? 503
        : 409
    return new HttpError(error.code, status)
  }
  const code = typeof error === 'object' && error !== null ? error.code : undefined
  if (code === ERRORS.KEY_INVALID) return new HttpError(code, 401)
  if (code === ERRORS.KEY_FORBIDDEN || code === ERRORS.SUBSCRIPTION_REQUIRED) return new HttpError(code, 403)
  if (code === ERRORS.MODEL_ACCESS_MISSING) return new HttpError(code, 409)
  if (code === ERRORS.RATE_LIMITED || code === ERRORS.REFRESH_COOLDOWN) return new HttpError(code, 429)
  if (code === ERRORS.PROVIDER_ENDPOINT_UNOFFICIAL) return new HttpError(code, 409)
  if (code === ERRORS.NOT_CONFIGURED) return new HttpError(code, 409)
  if (code === ERRORS.EXPORT_FORBIDDEN) return new HttpError(code, 403)
  if (code === ERRORS.EXPORT_UNAVAILABLE) return new HttpError(code, 503)
  if (code === ERRORS.NETWORK || code === ERRORS.TIMEOUT || code === ERRORS.UPSTREAM || code === ERRORS.INVALID_RESPONSE) {
    return new HttpError(code, 502)
  }
  if (code === ERRORS.CATALOG_UNAVAILABLE) return new HttpError(code, 409)
  if (code === ERRORS.CREDENTIALS_UNAVAILABLE || code === ERRORS.SETTINGS_UNAVAILABLE) {
    return new HttpError(code, 503)
  }
  return new HttpError(ERRORS.INTERNAL, 500)
}

/**
 * Validate a pasted API key without retaining it.
 * @param {unknown} value - candidate.
 * @returns {string} trimmed key.
 */
function validateKey(value) {
  if (typeof value !== 'string') throw new HttpError(ERRORS.BAD_REQUEST, 400)
  const key = value.trim()
  if (key.length < MIN_KEY_LENGTH || key.length > MAX_KEY_LENGTH) {
    throw new HttpError(ERRORS.BAD_REQUEST, 400)
  }
  if (!/^[\x21-\x7e]+$/.test(key)) throw new HttpError(ERRORS.BAD_REQUEST, 400)
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(key)) throw new HttpError(ERRORS.BAD_REQUEST, 400)
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    throw new HttpError(ERRORS.BAD_REQUEST, 400)
  }
  return key
}

/**
 * Parse an ISO timestamp into epoch milliseconds.
 * @param {unknown} value - ISO string.
 * @returns {number|null} epoch ms or null.
 */
function timeOf(value) {
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Mount the Host plugin.
 * @param {object} ctx - Host plugin context.
 */
export function apply(ctx) {
  const logger = ctx.logger
  const warn = (message, error) => {
    try {
      const code = typeof error === 'object' && error !== null ? error.code : undefined
      logger?.warn?.(`opencode-go: ${message}${code === undefined ? '' : ` (${String(code)})`}`)
    } catch {
      // Logging must never take the plugin down.
    }
  }

  // DSH exports DSH_HOME and DSH_PROFILE for a profile launch; the resolver
  // also falls back to DSH_PROFILE_DIR's basename. Do not read
  // profileContext.name/home: DSH 0.3 no longer exposes those fields.
  const statePath = resolveStatePath({ env: process.env })
  const store = new StateStore({ filePath: statePath })
  // The tracker and the durable state share this object from the first apply
  // pass, so stream accounting and debounced writes cannot target different
  // ledgers across a catalog/usage state replacement.
  const liveLedger = emptyLedger()
  /** Session ids that used opencode-go since their last idle turn boundary. */
  const usageDirtySessions = new Set()
  /** Per-session debounce timers for the latest completed model stream. */
  const usageStreamRefreshTimers = new Map()
  let disposed = false
  let exportSnapshot = null
  const lastManualRefresh = new Map()
  let hasCredential = false
  let credentialWritePending = false
  let pollAbort = new AbortController()
  let credentialEpoch = 0

  // Persist calls may arrive before the state file has loaded (for example an
  // early route request). Wait for load/ledger reconciliation so a write can
  // never overwrite loaded preferences or cached snapshots with defaults.
  const stateLoaded = (async () => {
    let loaded
    try {
      loaded = await store.load()
    } catch (error) {
      warn('state load failed; starting empty', error)
      return
    }
    try {
      if (loaded?.ledger !== undefined && loaded.ledger !== null) {
        const pendingDays = liveLedger.days
        const pendingLast = liveLedger.lastUsed
        liveLedger.days = loaded.ledger.days ?? {}
        liveLedger.lastUsed = loaded.ledger.lastUsed ?? {}
        mergeStartupLedger(liveLedger, pendingDays, pendingLast)
        pruneLedger(liveLedger)
      }
      const current = store.get()
      if (current !== undefined) {
        // Point the durable state at the same live ledger object.
        await store.update(state => ({ ...state, ledger: liveLedger }))
      }
    } catch (error) {
      warn('state initialization failed', error)
    }
  })()

  /** Counter fields shared by every ledger bucket. */
  const LEDGER_COUNTERS = Object.freeze([
    'requests',
    'inputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'reasoningTokens',
    'estimatedAllowanceUsd',
  ])

  /**
   * Merge stream records that completed before the durable state loaded into
   * the loaded ledger instead of replacing them.
   * @param {{days: object, lastUsed: object}} target - loaded live ledger.
   * @param {object} pendingDays - records recorded during startup.
   * @param {object} pendingLast - last-used map recorded during startup.
   * @returns {void}
   */
  function mergeStartupLedger(target, pendingDays, pendingLast) {
    if (pendingDays !== null && typeof pendingDays === 'object') {
      for (const [day, models] of Object.entries(pendingDays)) {
        if (models === null || typeof models !== 'object') continue
        if (target.days[day] === undefined) target.days[day] = {}
        for (const [model, bucket] of Object.entries(models)) {
          if (bucket === null || typeof bucket !== 'object') continue
          const existing = target.days[day][model]
          if (existing === undefined) {
            target.days[day][model] = { ...bucket }
            continue
          }
          for (const key of LEDGER_COUNTERS) {
            const value = typeof bucket[key] === 'number' && Number.isFinite(bucket[key]) ? bucket[key] : 0
            existing[key] = (typeof existing[key] === 'number' ? existing[key] : 0) + value
          }
        }
      }
    }
    if (pendingLast !== null && typeof pendingLast === 'object') {
      for (const [model, value] of Object.entries(pendingLast)) {
        if (typeof value !== 'string') continue
        const current = target.lastUsed[model]
        if (typeof current !== 'string' || value > current) target.lastUsed[model] = value
      }
    }
  }

  /** @returns {object} the current state, or a safe default before load. */
  const currentState = () => {
    try {
      return store.get()
    } catch {
      return undefined
    }
  }

  /**
   * Model access from the last successful account check.
   *
   * A failed account check leaves the stored permissions stale, so its result
   * is treated as unknown rather than letting an old scope block or allow a
   * provider write.
   * @returns {boolean|null} true/false when known, null when unknown.
   */
  function storedModelAccess() {
    const account = currentState()?.account
    if (account === null || account === undefined) return null
    if (account.failure !== null && account.failure !== undefined) return null
    return modelAccessOf(account)
  }

  /**
   * Add the derived model-access flag to the account sent to the Client.
   * @param {object|null|undefined} account - stored account.
   * @returns {object|null} account with `modelAccess`, or null.
   */
  function accountForStatus(account) {
    if (account === null || account === undefined) return null
    return {
      ...account,
      modelAccess: account.failure ? null : modelAccessOf(account),
    }
  }

  /**
   * Persist a patch while keeping the live ledger object referenced.
   * @param {Record<string, unknown>} patch - state fields to replace.
   * @returns {Promise<void>} after the write is scheduled.
   */
  async function persist(patch) {
    if (disposed) return
    try {
      await stateLoaded
      if (disposed) return
      // Enforce the documented retention window on every durable write.
      pruneLedger(liveLedger)
      await store.update((current) => ({
        ...(current ?? {}),
        ...patch,
        ledger: liveLedger,
        version: current?.version ?? 1,
        updatedAt: new Date().toISOString(),
      }))
    } catch (error) {
      warn('state write failed', error)
    }
  }

  /** @returns {Promise<{configured: boolean, source: string|null, masked: string|null, available: boolean}>} redacted credential info. */
  async function describeCredential() {
    const credentials = service(ctx, 'credentials')
    if (credentials === undefined || typeof credentials.describe !== 'function') {
      return { configured: false, source: null, masked: null, available: false }
    }
    try {
      const info = await credentials.describe(CREDENTIAL_REF)
      return {
        configured: info?.configured === true,
        source: typeof info?.source === 'string' ? info.source : null,
        masked: typeof info?.masked === 'string' ? info.masked : null,
        available: true,
      }
    } catch {
      return { configured: false, source: null, masked: null, available: false }
    }
  }

  /** @returns {Promise<string|null>} the key, only for official requests. */
  async function resolveKey() {
    const credentials = service(ctx, 'credentials')
    if (credentials === undefined || typeof credentials.resolve !== 'function') return null
    try {
      const hit = await credentials.resolve(CREDENTIAL_REF)
      return typeof hit?.value === 'string' && hit.value.length > 0 ? hit.value : null
    } catch {
      return null
    }
  }

  /** @returns {Array<object>} the cached catalog models. */
  function cachedModels() {
    const state = currentState()
    return Array.isArray(state?.catalog?.models) ? state.catalog.models : []
  }

  /** @returns {object|undefined} the cached model, for pricing and lookup. */
  function lookupModel(modelId) {
    return findModel(cachedModels(), modelId)
  }

  /**
   * Merge a freshly fetched catalog into the durable state (first-sighting
   * timestamps and the one-time default selection).
   * @param {{ fetchedAt: string, models: Array<object> }} result - normalized catalog.
   * @returns {Promise<void>} after the merge is persisted.
   */
  async function mergeCatalog(result) {
    const state = currentState()
    await persist(mergeCatalogState(state, result))
  }

  /**
   * Fetch and cache the official model catalog. A key is optional; with one the
   * list reflects the workspace.
   * @param {{ force?: boolean }} [options] - force a refresh.
   * @returns {Promise<{ fetchedAt: string, models: Array<object> }>} catalog.
   */
  async function loadCatalog({ force = false } = {}) {
    const state = currentState()
    if (!force && Array.isArray(state?.catalog?.models) && state.catalog.models.length > 0) {
      return state.catalog
    }
    const token = await resolveKey()
    const result = await fetchCatalog({ token: token ?? undefined, signal: pollAbort.signal })
    await mergeCatalog(result)
    return { fetchedAt: result.fetchedAt, models: result.models }
  }

  /**
   * Refresh the official credential description (expiry and scopes). Failure is
   * recorded but never blocks usage polling or the catalog.
   * @returns {Promise<object|null>} the fresh account snapshot, or null.
   */
  async function refreshAccount() {
    const epoch = credentialEpoch
    const signal = pollAbort.signal
    const token = await resolveKey()
    if (token === null) return null
    try {
      const account = await fetchAccount({ token, signal })
      if (disposed || epoch !== credentialEpoch) return null
      await persist({ account: { ...account, failure: null } })
      return account
    } catch (error) {
      if (disposed || epoch !== credentialEpoch) return null
      const failure = failureFromError(error)
      // Never keep the previous key's scopes/expiry visible after a failed
      // refresh: stale permissions must not masquerade as current facts.
      await persist({
        account: {
          fetchedAt: new Date().toISOString(),
          workspaceName: null,
          expiresAt: null,
          permissions: null,
          scopes: [],
          failure,
        },
      })
      return null
    }
  }

  /** @returns {{ activeMs: number, idleMs: number, plan: string, catalogAutoRefresh: boolean, catalogIntervalMs: number, newWindowDays: number, alertSound: boolean }} validated settings. */
  function settingsOf() {
    const state = currentState()
    const settings = state?.settings ?? {}
    let intervals
    try {
      intervals = validateIntervals({
        activeMs: settings.activeMs,
        idleMs: settings.idleMs,
      })
    } catch {
      intervals = { activeMs: 30_000, idleMs: 30_000 }
    }
    let fallbackMs = DEFAULT_FALLBACK_MS
    try {
      fallbackMs = validateFallbackMs(settings.fallbackMs ?? DEFAULT_FALLBACK_MS)
    } catch {
      fallbackMs = DEFAULT_FALLBACK_MS
    }
    let catalogIntervalMs = 3_600_000
    try {
      catalogIntervalMs = validateCatalogInterval(settings.catalogIntervalMs)
    } catch {
      catalogIntervalMs = 3_600_000
    }
    const newWindowDays = Number.isInteger(settings.newWindowDays)
      && settings.newWindowDays >= MIN_NEW_WINDOW_DAYS
      && settings.newWindowDays <= MAX_NEW_WINDOW_DAYS
      ? settings.newWindowDays
      : 7
    return {
      ...intervals,
      fallbackMs,
      plan: PLANS.includes(settings.plan) ? settings.plan : DEFAULT_PLAN,
      catalogAutoRefresh: settings.catalogAutoRefresh !== false,
      catalogIntervalMs,
      newWindowDays,
      alertSound: settings.alertSound !== false,
    }
  }

  const scheduler = new UsageScheduler({
    fetchUsage: async () => {
      const token = await resolveKey()
      if (token === null) throw codedError(ERRORS.NOT_CONFIGURED)
      return fetchUsageOfficial({ token, signal: pollAbort.signal })
    },
    onSnapshot: (snapshot) => {
      if (disposed) return
      void (async () => {
        if (snapshot.ok === true) {
          await persist({ usage: { fetchedAt: snapshot.fetchedAt, usage: snapshot.usage, failure: null } })
          return
        }
        if (snapshot.failure?.code === ERRORS.NOT_CONFIGURED) return
        await persist({
          usage: {
            ...(currentState()?.usage ?? {}),
            failure: snapshot.failure ?? { code: ERRORS.INTERNAL },
          },
        })
      })().catch((error) => { warn('usage snapshot persistence failed', error) })
    },
  })

  const catalogWatcher = new CatalogWatcher({
    // The catalog endpoint is public, but the automatic check only runs once a
    // key is configured: detection is a subscription feature, not a crawler.
    // A configured key is sent so the list stays workspace-scoped.
    fetchCatalog: async () => {
      const token = await resolveKey()
      return fetchCatalog({ token: token ?? undefined, signal: pollAbort.signal })
    },
    onCatalog: async (result) => {
      if (disposed) return
      try {
        await mergeCatalog(result)
      } catch (error) {
        warn('catalog merge failed', error)
      }
    },
    onFailure: (error) => {
      const code = typeof error === 'object' && error !== null ? error.code : undefined
      warn('catalog auto-refresh failed', typeof code === 'string' ? error : undefined)
    },
    intervalMs: settingsOf().catalogIntervalMs,
    enabled: false,
  })

  /**
   * Apply the persisted catalog schedule, gated on a configured key.
   * @returns {void}
   */
  function applyWatcher() {
    if (disposed) return
    const settings = settingsOf()
    try {
      catalogWatcher.setSchedule({
        enabled: settings.catalogAutoRefresh && hasCredential,
        intervalMs: settings.catalogIntervalMs,
      })
      if (settings.catalogAutoRefresh && hasCredential && !catalogWatcher.getState().running) {
        catalogWatcher.start({ immediate: false })
      }
      if (!settings.catalogAutoRefresh || !hasCredential) catalogWatcher.stop()
    } catch (error) {
      warn('catalog watcher schedule failed', error)
    }
  }

  /**
   * Invalidate every operation that belongs to the previous credential.
   * Stopping the scheduler suppresses in-flight snapshots; aborting the shared
   * controller cancels account/catalog requests; bumping the epoch drops late
   * account results. A fresh controller is installed for the new credential.
   * @returns {void}
   */
  function invalidateCredentialOperations() {
    credentialEpoch += 1
    try {
      pollAbort.abort()
    } catch {
      // Already aborted.
    }
    pollAbort = new AbortController()
    try {
      scheduler.stop()
    } catch {
      // A stopped scheduler is already clean.
    }
    try {
      catalogWatcher.stop()
    } catch {
      // A stopped watcher is already clean.
    }
  }

  /**
   * Start the automatic runtime once a credential is known to be configured.
   *
   * The credentials service can become ready after the plugin's first apply
   * pass (and a key may be installed externally). Activation is idempotent:
   * only the first caller starts the scheduler and catalog watcher.
   * @param {{ immediate?: boolean }} [options] - whether to poll usage at once.
   * @returns {boolean} true when this call activated the runtime.
   */
  function activateRuntime({ immediate = true } = {}) {
    if (disposed || credentialWritePending) return false
    let alreadyStarted = false
    try {
      alreadyStarted = scheduler.getState().started === true
    } catch {
      alreadyStarted = false
    }
    if (hasCredential && alreadyStarted) return false
    hasCredential = true
    applyWatcher()
    const settings = settingsOf()
    try {
      scheduler.setIntervals({ activeMs: settings.activeMs, idleMs: settings.idleMs })
    } catch {
      // Defaults are already valid.
    }
    try {
      scheduler.start({ immediate })
    } catch (error) {
      warn('scheduler start failed', error)
    }
    return true
  }

  /**
   * Reconcile the runtime after an external credential-reference edit.
   * Plugin-initiated set/unset paths set `credentialWritePending` and update
   * `hasCredential` themselves, so this mainly handles Console/credential UI
   * changes while the plugin is already mounted.
   * @returns {void}
   */
  function syncRuntimeFromCredential() {
    if (disposed || credentialWritePending) return
    void (async () => {
      await stateLoaded
      if (disposed || credentialWritePending) return
      invalidateCredentialOperations()
      const epoch = credentialEpoch
      hasCredential = false
      const credential = await describeCredential()
      if (disposed || credentialWritePending || epoch !== credentialEpoch) return
      exportSnapshot = null
      // The reference changed outside this plugin: cached data may belong to
      // the previous key, so clear it before the fresh runtime starts.
      await persist({ usage: null, account: null, alerts: { ack: {}, sound: {} } })
      if (!credential.configured) return
      if (activateRuntime({ immediate: true })) {
        void refreshAccount().then((fresh) => {
          if (fresh !== null && modelAccessOf(fresh) !== false) {
            void reconcileProviderSelection().catch((error) => {
              warn('credential activation provider sync failed', error)
            })
          }
        })
      }
    })().catch(() => {})
  }

  /**
   * Append one bounded refresh diagnostic entry. No credential, response body
   * or request detail is stored.
   * @param {string} trigger - one of manual, turn-end, dialog-open, fallback, start.
   * @param {number} startedAt - epoch ms when the refresh was requested.
   * @param {object} result - scheduler snapshot.
   * @returns {void}
   */
  function recordUsageSync(trigger, startedAt, result) {
    const previousRaw = currentState()?.usageSync
    const previous = previousRaw !== null && typeof previousRaw === 'object'
      ? previousRaw
      : emptyUsageSync()
    const endedAt = Date.now()
    const at = new Date(startedAt).toISOString()
    const ok = result?.ok === true
    const code = ok
      ? null
      : (typeof result?.failure?.code === 'string' ? result.failure.code : ERRORS.INTERNAL)
    const durationMs = Math.max(0, endedAt - startedAt)
    const recent = [
      ...(Array.isArray(previous.recent) ? previous.recent : []),
      { at, trigger, ok, code, durationMs },
    ].slice(-20)
    const usageSync = {
      lastTrigger: trigger,
      lastAttemptAt: at,
      lastSuccessAt: ok ? new Date(endedAt).toISOString() : (previous.lastSuccessAt ?? null),
      lastError: ok ? null : code,
      lastDurationMs: durationMs,
      recent,
    }
    void persist({ usageSync })
  }

  /**
   * Request one event-driven usage refresh and record diagnostics for the
   * caller that actually started the poll. Concurrent callers join the same
   * in-flight poll and do not add duplicate history entries.
   * @param {string} trigger - refresh cause.
   * @returns {Promise<object|null>} scheduler snapshot.
   */
  async function requestUsageRefresh(trigger = 'turn-end', { manual = false } = {}) {
    if (disposed) return null
    const before = scheduler.getState()
    const startedAt = Date.now()
    const result = manual
      ? await scheduler.refreshNow()
      : await scheduler.requestRefresh({ trigger })
    const after = scheduler.getState()
    if (!before.polling && after.lastPollAt !== before.lastPollAt && result !== null) {
      recordUsageSync(trigger, startedAt, result)
    }
    return result
  }

  /**
   * Cancel a pending post-stream refresh for one session.
   * @param {string} sessionId - session identity.
   * @returns {void}
   */
  function clearUsageStreamTimer(sessionId) {
    const timer = usageStreamRefreshTimers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      usageStreamRefreshTimers.delete(sessionId)
    }
  }

  /**
   * Consume the dirty marker for a session and refresh once. Used both by the
   * short post-stream debounce and by the idle backstop so they never double
   * poll for the same turn.
   * @param {string} sessionId - session identity.
   * @returns {void}
   */
  function flushUsageSession(sessionId) {
    clearUsageStreamTimer(sessionId)
    if (!usageDirtySessions.delete(sessionId)) return
    if (disposed || !hasCredential) return
    void requestUsageRefresh('turn-end').catch(() => {})
  }

  /**
   * Schedule a refresh after one opencode-go model execution finished. The
   * one-second debounce coalesces rapid tool steps but updates long running
   * turns before the agent reaches idle.
   * @param {string} sessionId - session identity.
   * @returns {void}
   */
  function scheduleUsageStreamRefresh(sessionId) {
    if (disposed || !hasCredential) return
    usageDirtySessions.add(sessionId)
    // Keep an already-armed timer: resetting it on every new stream can starve
    // refreshes during a rapid tool loop. One timer may cover several stream
    // ends; the next end after it fires schedules another.
    if (usageStreamRefreshTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      usageStreamRefreshTimers.delete(sessionId)
      if (disposed || !hasCredential) return
      if (!usageDirtySessions.delete(sessionId)) return
      void requestUsageRefresh('turn-end').catch(() => {})
    }, 1_000)
    if (typeof timer?.unref === 'function') timer.unref()
    usageStreamRefreshTimers.set(sessionId, timer)
  }

  /**
   * The provider model list implied by the current catalog selection.
   *
   * Every internal provider write goes through this helper so the DSH model
   * picker always matches the catalog checkboxes. With no explicit selection
   * yet (first run) the full catalog is used.
   * @param {Array<object>} models - normalized catalog models.
   * @returns {Array<object>} chat models to write.
   */
  function providerModelsForSelection(models) {
    const chat = chatModels(Array.isArray(models) ? models : [])
    const selected = currentState()?.prefs?.selected
    if (!Array.isArray(selected) || selected.length === 0) return chat
    const selectedSet = new Set(selected)
    const subset = chat.filter(model => selectedSet.has(model.id))
    return subset.length > 0 ? subset : chat
  }

  /**
   * @param {string[]} left - ids.
   * @param {string[]} right - ids.
   * @returns {boolean} whether both lists contain the same ids.
   */
  function sameProviderIds(left, right) {
    if (left.length !== right.length) return false
    const set = new Set(left)
    return right.every(id => set.has(id))
  }

  /**
   * Reconcile the DSH provider model list with the saved selection on startup.
   *
   * The provider row is only rewritten on key save, preference change, or a
   * manual provider action. Without this pass a restart can leave the model
   * picker with the old models even though the catalog checkboxes (and the
   * provider configuration count) show the new selection. A matching list is
   * left untouched; an explicit empty selection is never expanded to all.
   * @returns {Promise<void>} after the best-effort reconciliation.
   */
  async function reconcileProviderSelection() {
    if (disposed || !hasCredential) return
    if (storedModelAccess() === false) return
    const state = currentState()
    const chat = chatModels(state?.catalog?.models ?? [])
    if (chat.length === 0) return
    const selected = state?.prefs?.selected
    if (Array.isArray(selected) && selected.length === 0) return
    const selectedSet = Array.isArray(selected) ? new Set(selected) : null
    const desired = selectedSet === null ? chat : chat.filter(model => selectedSet.has(model.id))
    if (desired.length === 0) return
    const llm = service(ctx, 'llm')
    const settings = service(ctx, 'settings')
    const status = providerStatus({ llm, settings })
    if (sameProviderIds(Array.isArray(status.modelIds) ? status.modelIds : [], desired.map(model => model.id))) {
      return
    }
    try {
      if (status.configured === true) {
        await refreshProviderModels({ llm, settings, models: desired })
      } else {
        await ensureProvider({ llm, settings, models: desired })
      }
    } catch (error) {
      warn('startup provider selection sync failed', error)
    }
  }


  // Request-header contribution is synchronous and safe to install before the
  // state file has loaded.
  installRequestHeaders(ctx)
  installStreamTracking(ctx, {
    ledger: liveLedger,
    lookupModel,
    onStreamStart: ({ sessionId }) => {
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        usageDirtySessions.add(sessionId)
      }
    },
    onStreamEnd: ({ sessionId }) => {
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        scheduleUsageStreamRefresh(sessionId)
      }
    },
    onRecord: () => {
      // Persist lazily; StateStore debounces and the tracker runs at stream end.
      void persist({})
    },
  })
  ctx.on('credentials/reference-updated', (ref) => {
    if (ref === CREDENTIAL_REF) syncRuntimeFromCredential()
  })
  ctx.on('agent/status', (payload) => {
    if (payload?.status !== 'idle' || disposed || !hasCredential) return
    const sessionId = typeof payload.agent?.id === 'string' ? payload.agent.id : null
    if (sessionId === null) return
    flushUsageSession(sessionId)
  })

  /** @returns {Promise<object>} the compact status payload. */
  async function statusSnapshot() {
    const state = currentState()
    const credential = await describeCredential()
    const provider = providerStatus({ llm: service(ctx, 'llm'), settings: service(ctx, 'settings') })
    const settings = settingsOf()
    // Self-heal a startup race: a configured key may become visible only after
    // the plugin's first apply pass. Starting here also covers an externally
    // installed key without waiting for the next desktop restart.
    let schedulerStarted = false
    try {
      schedulerStarted = scheduler.getState().started === true
    } catch {
      schedulerStarted = false
    }
    if (credential.configured && (!hasCredential || !schedulerStarted) && !disposed) {
      if (activateRuntime({ immediate: true })) {
        void reconcileProviderSelection().catch((error) => {
          warn('status activation provider sync failed', error)
        })
      }
    }
    let schedulerState = {}
    try {
      schedulerState = scheduler.getState()
    } catch {
      schedulerState = {}
    }
    const usage = state?.usage?.usage ?? null
    const failure = credential.configured ? (state?.usage?.failure ?? null) : null
    const chat = chatModels(state?.catalog?.models ?? [])
    const catalog = state?.catalog === null || state?.catalog === undefined
      ? null
      : { fetchedAt: state.catalog.fetchedAt, count: chat.length }
    const newModels = computeNewModels(chat, {
      now: Date.now(),
      newWindowDays: settings.newWindowDays,
      seen: state?.catalog?.seen ?? {},
      baselineAt: state?.catalog?.baselineAt ?? null,
    })
    const selected = state?.prefs?.selected
    const selectedSet = Array.isArray(selected) ? new Set(selected) : null
    const ackedNew = state?.prefs?.newNoticeAck
    const ackedSet = Array.isArray(ackedNew) ? new Set(ackedNew) : new Set()
    const unselectedNew = (selectedSet === null
      ? newModels
      : newModels.filter(model => !selectedSet.has(model.id)))
      .filter(model => !ackedSet.has(model.id))
    const schedulerInflight = typeof schedulerState.inflight === 'number' ? schedulerState.inflight : 0
    const schedulerNextPollAt = typeof schedulerState.nextPollAt === 'number' ? schedulerState.nextPollAt : null
    return {
      ok: true,
      now: Date.now(),
      version: VERSION,
      configured: credential.configured,
      credential,
      plan: settings.plan,
      usage,
      usageFetchedAt: timeOf(state?.usage?.fetchedAt),
      failure,
      provider,
      catalog,
      newModels: unselectedNew,
      newModelCount: unselectedNew.length,
      account: accountForStatus(state?.account),
      alerts: computeAlerts(usage, state?.alerts ?? {}),
      intervals: { activeMs: settings.activeMs, idleMs: settings.idleMs },
      catalogSettings: {
        autoRefresh: settings.catalogAutoRefresh,
        intervalMs: settings.catalogIntervalMs,
        newWindowDays: settings.newWindowDays,
        alertSound: settings.alertSound,
      },
      inflight: schedulerInflight,
      nextPollAt: schedulerNextPollAt,
      scheduler: {
        started: schedulerState.started === true,
        inflight: schedulerInflight,
        nextPollAt: schedulerNextPollAt,
        lastPollAt: typeof schedulerState.lastPollAt === 'number' ? schedulerState.lastPollAt : null,
        lastSuccessAt: typeof schedulerState.lastSuccessAt === 'number' ? schedulerState.lastSuccessAt : null,
        authStopped: schedulerState.authStopped === true,
      },
      fallbackMs: settings.fallbackMs,
      usageSync: state?.usageSync ?? emptyUsageSync(),
    }
  }

  /** @returns {Promise<object>} the detail payload used by the dialog. */
  async function detailSnapshot() {
    const status = await statusSnapshot()
    const state = currentState()
    const chat = chatModels(state?.catalog?.models ?? [])
    const models = toUiModels(chat, status.plan, {
      now: Date.now(),
      newWindowDays: status.catalogSettings.newWindowDays,
      seen: state?.catalog?.seen ?? {},
      baselineAt: state?.catalog?.baselineAt ?? null,
    })
    const ledger = summarizeLedger(liveLedger, { days: 30 })
    const prefs = state?.prefs ?? { selected: null, columns: CATALOG_COLUMNS.slice(), catalogExpanded: false }
    return {
      ok: true,
      status,
      models,
      ledger,
      export: exportSnapshot,
      prefs: {
        selected: Array.isArray(prefs.selected) ? prefs.selected.slice() : chat.map(model => model.id),
        columns: Array.isArray(prefs.columns) && prefs.columns.length > 0
          ? prefs.columns.slice()
          : CATALOG_COLUMNS.slice(),
        catalogExpanded: prefs.catalogExpanded === true,
      },
      newWindowDays: status.catalogSettings.newWindowDays,
    }
  }

  /** @returns {Promise<{ok: true, configured: boolean, provider: object, warnings: string[]}>} key-save result. */
  async function saveKey(body) {
    const candidate = validateKey(body.key)
    const credentials = service(ctx, 'credentials')
    if (credentials === undefined || typeof credentials.set !== 'function') {
      throw new HttpError(ERRORS.CREDENTIALS_UNAVAILABLE, 503)
    }
    const providerBefore = providerStatus({ llm: service(ctx, 'llm'), settings: service(ctx, 'settings') })
    if (providerBefore.configured === true && providerBefore.endpointOfficial !== true) {
      throw new HttpError(ERRORS.PROVIDER_ENDPOINT_UNOFFICIAL, 409)
    }

    const warnings = []
    let verifiedUsage = null
    let verifiedFetchedAt = null
    let account = null
    let accountFailure = null

    // Check usage and the key description together: usage proves the Go
    // subscription, and `/me` proves whether the key may call models. Running
    // them in parallel keeps one save bounded by one request timeout.
    const [usageOutcome, accountOutcome] = await Promise.allSettled([
      fetchUsageOfficial({ token: candidate }),
      fetchAccount({ token: candidate }),
    ])

    if (usageOutcome.status === 'fulfilled') {
      verifiedUsage = usageOutcome.value.usage
      verifiedFetchedAt = usageOutcome.value.fetchedAt
    } else {
      const code = typeof usageOutcome.reason === 'object' && usageOutcome.reason !== null
        ? usageOutcome.reason.code
        : undefined
      if (code === ERRORS.KEY_INVALID) throw new HttpError(ERRORS.KEY_INVALID, 401)
      if (code === ERRORS.KEY_FORBIDDEN || code === ERRORS.SUBSCRIPTION_REQUIRED) {
        throw new HttpError(code, 403)
      }
      if (code === ERRORS.RATE_LIMITED || code === ERRORS.REFRESH_COOLDOWN) {
        throw new HttpError(code, 429)
      }
      // A key that cannot be verified is never stored: a network failure must
      // not silently replace an existing working key with an unverified one.
      throw toHttpError(usageOutcome.reason)
    }

    if (accountOutcome.status === 'fulfilled') {
      account = accountOutcome.value
    } else {
      accountFailure = failureFromError(accountOutcome.reason)
      warnings.push(accountFailure.code)
    }

    credentialWritePending = true
    try {
      await credentials.set(CREDENTIAL_REF, candidate)
      hasCredential = true
    } catch (error) {
      throw new HttpError(ERRORS.CREDENTIALS_UNAVAILABLE, 503)
    } finally {
      credentialWritePending = false
    }

    // The credentials write succeeded; no in-flight request from the previous
    // key may persist a snapshot or auth failure for the new one.
    invalidateCredentialOperations()
    await persist({ usage: { fetchedAt: verifiedFetchedAt, usage: verifiedUsage, failure: null } })
    // A new key may replace a previous key with different permissions. Never
    // keep the old key's workspace/scopes after a failed account check.
    await persist({
      account: account !== null
        ? { ...account, failure: null }
        : {
            fetchedAt: new Date().toISOString(),
            workspaceName: null,
            expiresAt: null,
            permissions: null,
            scopes: [],
            failure: accountFailure,
          },
    })

    const modelAccess = modelAccessOf(account)
    if (modelAccess === false) warnings.push(ERRORS.MODEL_ACCESS_MISSING)

    if (disposed) {
      // The plugin was unloaded while the request was in flight: the key is
      // stored, but no provider write or new scheduler may outlive apply().
      return {
        ok: true,
        configured: true,
        provider: providerStatus({ llm: service(ctx, 'llm'), settings: service(ctx, 'settings') }),
        warnings,
      }
    }

    try {
      const catalog = await loadCatalog({ force: cachedModels().length === 0 })
      if (catalog.models.length === 0) warnings.push(ERRORS.CATALOG_UNAVAILABLE)
      else if (modelAccess !== false) {
        try {
          const models = providerModelsForSelection(catalog.models)
          const outcome = await ensureProvider({
            llm: service(ctx, 'llm'),
            settings: service(ctx, 'settings'),
            models,
          })
          // A pre-existing route is preserved by ensureProvider; sync its model
          // list so the picker matches the checkbox selection after a re-save.
          if (outcome !== null && typeof outcome === 'object' && outcome.created === false) {
            await refreshProviderModels({
              llm: service(ctx, 'llm'),
              settings: service(ctx, 'settings'),
              models,
            })
          }
        } catch (error) {
          warnings.push(error instanceof ProviderError ? error.code : ERRORS.PROVIDER_UNWRITABLE)
          warn('provider setup failed after key save', error)
        }
      }
    } catch (error) {
      warnings.push(typeof error === 'object' && error !== null && error.code ? error.code : ERRORS.CATALOG_UNAVAILABLE)
      warn('catalog fetch failed after key save', error)
    }

    applyWatcher()

    const intervals = settingsOf()
    scheduler.setIntervals({ activeMs: intervals.activeMs, idleMs: intervals.idleMs })
    try {
      // The verified usage snapshot above is already fresh; do not spend an
      // extra official request or consume the manual-refresh cooldown here.
      scheduler.start({ immediate: false })
    } catch (error) {
      warn('scheduler start failed', error)
    }

    return {
      ok: true,
      configured: true,
      provider: providerStatus({ llm: service(ctx, 'llm'), settings: service(ctx, 'settings') }),
      warnings,
    }
  }

  /** @returns {Promise<object>} status after clearing the key. */
  async function clearKey() {
    const credentials = service(ctx, 'credentials')
    if (credentials === undefined || typeof credentials.unset !== 'function') {
      throw new HttpError(ERRORS.CREDENTIALS_UNAVAILABLE, 503)
    }
    const before = await describeCredential()
    if (!before.available) throw new HttpError(ERRORS.CREDENTIALS_UNAVAILABLE, 503)
    // Environment / .env sources are not stored by this plugin and cannot be
    // removed through credentials.unset. Leave the active runtime untouched.
    if (before.configured && before.source !== 'file') {
      return {
        ok: true,
        removed: false,
        fallbackSource: before.source,
        status: await statusSnapshot(),
      }
    }
    credentialWritePending = true
    try {
      await credentials.unset(CREDENTIAL_REF)
    } catch (error) {
      throw new HttpError(ERRORS.CREDENTIALS_UNAVAILABLE, 503)
    } finally {
      credentialWritePending = false
    }
    invalidateCredentialOperations()
    hasCredential = false
    exportSnapshot = null
    await persist({ usage: null, account: null, alerts: { ack: {}, sound: {} } })
    const after = await describeCredential()
    if (after.configured) {
      // Removing the stored reference revealed an environment/.env fallback.
      // Restart the runtime against that key and report the partial removal.
      activateRuntime({ immediate: true })
      void refreshAccount().then((fresh) => {
        if (fresh !== null && modelAccessOf(fresh) !== false) {
          void reconcileProviderSelection().catch((error) => {
            warn('fallback credential provider sync failed', error)
          })
        }
      })
      return {
        ok: true,
        removed: false,
        fallbackSource: after.source,
        status: await statusSnapshot(),
      }
    }
    return { ok: true, removed: before.configured, status: await statusSnapshot() }
  }

  /** @returns {Promise<{ok: true}>} result. */
  async function updateSettings(body) {
    const current = settingsOf()
    const next = { ...current }
    if (body.plan !== undefined) {
      if (!PLANS.includes(body.plan)) throw new HttpError(ERRORS.BAD_REQUEST, 400)
      next.plan = body.plan
    }
    if (body.activeMs !== undefined) next.activeMs = body.activeMs
    if (body.idleMs !== undefined) next.idleMs = body.idleMs
    if (body.fallbackMs !== undefined) {
      try {
        next.fallbackMs = validateFallbackMs(body.fallbackMs)
      } catch {
        throw new HttpError(ERRORS.BAD_REQUEST, 400)
      }
    }
    if (body.catalogAutoRefresh !== undefined) {
      if (typeof body.catalogAutoRefresh !== 'boolean') throw new HttpError(ERRORS.BAD_REQUEST, 400)
      next.catalogAutoRefresh = body.catalogAutoRefresh
    }
    if (body.catalogIntervalMs !== undefined) {
      try {
        next.catalogIntervalMs = validateCatalogInterval(body.catalogIntervalMs)
      } catch {
        throw new HttpError(ERRORS.BAD_REQUEST, 400)
      }
    }
    if (body.newWindowDays !== undefined) {
      if (!Number.isInteger(body.newWindowDays)
        || body.newWindowDays < MIN_NEW_WINDOW_DAYS
        || body.newWindowDays > MAX_NEW_WINDOW_DAYS) {
        throw new HttpError(ERRORS.BAD_REQUEST, 400)
      }
      next.newWindowDays = body.newWindowDays
    }
    if (body.alertSound !== undefined) {
      if (typeof body.alertSound !== 'boolean') throw new HttpError(ERRORS.BAD_REQUEST, 400)
      next.alertSound = body.alertSound
    }
    let intervals
    try {
      intervals = validateIntervals({ activeMs: next.activeMs, idleMs: next.idleMs })
    } catch {
      throw new HttpError(ERRORS.BAD_REQUEST, 400)
    }
    const settings = {
      plan: next.plan,
      ...intervals,
      fallbackMs: next.fallbackMs,
      catalogAutoRefresh: next.catalogAutoRefresh,
      catalogIntervalMs: next.catalogIntervalMs,
      newWindowDays: next.newWindowDays,
      alertSound: next.alertSound,
    }
    await persist({ settings })
    try {
      scheduler.setIntervals(intervals)
    } catch {
      // The persisted value is valid; a stopped scheduler may refuse a live
      // change until the next start, which is harmless.
    }
    applyWatcher()
    return { ok: true }
  }

  /**
   * Persist client preferences (model selection, column order, catalog fold)
   * and, when asked, rewrite the provider model list to the selected subset.
   * @param {object} body - request body.
   * @returns {Promise<{ok: true, prefs: object, provider: object|null, warnings: string[], status: object}>} result.
   */
  async function updatePrefs(body) {
    const state = currentState()
    const current = state?.prefs ?? {
      selected: null,
      columns: CATALOG_COLUMNS.slice(),
      catalogExpanded: false,
      newNoticeAck: [],
    }
    const next = {
      selected: Array.isArray(current.selected) ? current.selected.slice() : null,
      columns: Array.isArray(current.columns) ? current.columns.slice() : CATALOG_COLUMNS.slice(),
      catalogExpanded: current.catalogExpanded === true,
      newNoticeAck: Array.isArray(current.newNoticeAck) ? current.newNoticeAck.slice() : [],
    }
    const models = cachedModels()
    const chat = chatModels(models)
    const known = new Set(chat.map(model => model.id))

    if (body.ackNewModels !== undefined) {
      if (!Array.isArray(body.ackNewModels)) throw new HttpError(ERRORS.BAD_REQUEST, 400)
      const ack = next.newNoticeAck.slice()
      for (const value of body.ackNewModels) {
        if (typeof value !== 'string' || !known.has(value) || ack.includes(value)) continue
        ack.push(value)
        if (ack.length >= MAX_NEW_NOTICE_ACK) break
      }
      next.newNoticeAck = ack
    }

    if (body.selected !== undefined) {
      if (!Array.isArray(body.selected)) throw new HttpError(ERRORS.BAD_REQUEST, 400)
      const selected = []
      for (const value of body.selected) {
        if (typeof value !== 'string' || !known.has(value) || selected.includes(value)) continue
        selected.push(value)
        if (selected.length >= MAX_SELECTED_MODELS) break
      }
      next.selected = selected
    }
    if (body.columns !== undefined) {
      if (!Array.isArray(body.columns)) throw new HttpError(ERRORS.BAD_REQUEST, 400)
      // Also migrates a legacy `price` order to the merged `cost` column.
      next.columns = normalizeCatalogColumns(body.columns)
    }
    if (body.catalogExpanded !== undefined) {
      if (typeof body.catalogExpanded !== 'boolean') throw new HttpError(ERRORS.BAD_REQUEST, 400)
      next.catalogExpanded = body.catalogExpanded
    }
    const before = currentState()?.prefs ?? null
    // An identical patch must not schedule a durable write.
    if (JSON.stringify(next) !== JSON.stringify(before)) await persist({ prefs: next })
    const saved = currentState()?.prefs ?? next

    const warnings = []
    let provider = null
    if (body.applyProvider === true) {
      if (saved.selected !== null && saved.selected.length === 0) {
        // An empty provider route would break DSH's model picker; keep the
        // previous list and tell the client why nothing was written.
        warnings.push('selection-empty')
      } else if (storedModelAccess() === false) {
        // The selection is still durable, but the key cannot call models, so
        // rewriting the provider would only expose unusable routes.
        warnings.push(ERRORS.MODEL_ACCESS_MISSING)
      } else if (saved.selected !== null && hasCredential && !disposed) {
        // Only a configured key may rewrite the provider: without one the write
        // would either create a dead route or update a route no request can use.
        const selectedSet = new Set(saved.selected)
        const subset = chat.filter(model => selectedSet.has(model.id))
        if (subset.length > 0) {
          try {
            provider = await refreshProviderModels({
              llm: service(ctx, 'llm'),
              settings: service(ctx, 'settings'),
              models: subset,
            })
          } catch (error) {
            warnings.push(error instanceof ProviderError ? error.code : ERRORS.PROVIDER_UNWRITABLE)
            warn('provider model sync failed', error)
          }
        }
      }
    }
    return {
      ok: true,
      prefs: {
        selected: Array.isArray(saved.selected) ? saved.selected.slice() : null,
        columns: Array.isArray(saved.columns) ? saved.columns.slice() : CATALOG_COLUMNS.slice(),
        catalogExpanded: saved.catalogExpanded === true,
      },
      provider,
      warnings,
      status: await statusSnapshot(),
    }
  }

  /**
   * Acknowledge one usage alert or record that its sound already played.
   *
   * The client sends the threshold it displayed. Acknowledging only that
   * threshold means a higher alert that appeared in the meantime stays visible
   * (and audible) instead of being silently swallowed.
   * @param {object} body - request body.
   * @returns {Promise<{ok: true, alerts: Array<object>}>} remaining alerts.
   */
  async function updateAlerts(body) {
    const usage = currentState()?.usage?.usage ?? null
    const before = currentState()?.alerts ?? { ack: {}, sound: {} }
    let alertsState = before
    if (body.dismiss !== undefined) {
      const dismiss = body.dismiss
      const meter = typeof dismiss === 'string'
        ? dismiss
        : (dismiss !== null && typeof dismiss === 'object' ? dismiss.meter : undefined)
      if (!ALERT_METERS.includes(meter)) throw new HttpError(ERRORS.BAD_REQUEST, 400)
      let threshold
      if (dismiss !== null && typeof dismiss === 'object' && dismiss.threshold !== undefined) {
        if (!ALERT_THRESHOLDS.includes(dismiss.threshold)) throw new HttpError(ERRORS.BAD_REQUEST, 400)
        threshold = dismiss.threshold
      }
      alertsState = ackDismiss(alertsState, meter, usage, threshold)
    }
    if (body.markSounded !== undefined) {
      if (!Array.isArray(body.markSounded)) throw new HttpError(ERRORS.BAD_REQUEST, 400)
      alertsState = ackSound(alertsState, body.markSounded, usage)
    }
    const changed = JSON.stringify(alertsState) !== JSON.stringify(before)
    if (changed) await persist({ alerts: alertsState })
    return { ok: true, alerts: computeAlerts(usage, alertsState) }
  }


  /**
   * Run one manual refresh with a small cooldown.
   * @returns {void} after the operation is admitted.
   */
  function admitManualRefresh(target) {
    const now = Date.now()
    const last = lastManualRefresh.get(target) ?? 0
    if (now - last < MANUAL_REFRESH_COOLDOWN_MS) {
      throw new HttpError(ERRORS.REFRESH_COOLDOWN, 429)
    }
    lastManualRefresh.set(target, now)
  }

  /** @returns {Promise<object>} refreshed status/detail. */
  async function refresh(body) {
    const target = body.target
    if (target !== 'usage' && target !== 'catalog') throw new HttpError(ERRORS.BAD_REQUEST, 400)
    if (target === 'usage') {
      const trigger = ['manual', 'turn-end', 'dialog-open', 'fallback'].includes(body.trigger)
        ? body.trigger
        : 'manual'
      if (trigger === 'manual') admitManualRefresh('usage')
      let schedulerStarted = false
      try {
        schedulerStarted = scheduler.getState().started === true
      } catch {
        schedulerStarted = false
      }
      if (!hasCredential || !schedulerStarted) {
        const credential = await describeCredential()
        if (credential.configured && !disposed && activateRuntime({ immediate: false })) {
          void reconcileProviderSelection().catch((error) => {
            warn('manual refresh activation provider sync failed', error)
          })
        }
      }
      const snapshot = await requestUsageRefresh(trigger, { manual: trigger === 'manual' })
      if (snapshot !== null && typeof snapshot === 'object' && snapshot.ok === false) {
        if (trigger === 'manual') {
          // Surface an auth/network/cooldown failure instead of reporting a
          // successful manual refresh whose status would only show stale data.
          throw toHttpError(codedError(snapshot.failure?.code ?? ERRORS.INTERNAL))
        }
        // Event-driven refreshes keep the cached values on failure; diagnostics
        // record the error and the client can retry on the next event/manual click.
        return { ok: true, status: await statusSnapshot(), refreshFailed: true }
      }
      if (trigger === 'manual' || trigger === 'dialog-open') {
        // Keep the key expiry/scopes block fresh when the user opens or
        // explicitly refreshes usage; turn-end/fallback only refresh the meters.
        void refreshAccount().then((account) => {
          if (account !== null && modelAccessOf(account) !== false) {
            void reconcileProviderSelection()
          }
        })
      }
      return { ok: true, status: await statusSnapshot() }
    }
    admitManualRefresh('catalog')
    const catalog = await loadCatalog({ force: true })
    // A manual catalog check restarts the automatic cadence.
    applyWatcher()
    let provider = null
    if (body.apply === true && !disposed) {
      if (storedModelAccess() === false) {
        throw new HttpError(ERRORS.MODEL_ACCESS_MISSING, 409)
      }
      try {
        provider = await refreshProviderModels({
          llm: service(ctx, 'llm'),
          settings: service(ctx, 'settings'),
          models: providerModelsForSelection(catalog.models),
        })
      } catch (error) {
        warn('provider model refresh failed', error)
        throw toHttpError(error)
      }
    }
    return { ok: true, provider, status: await statusSnapshot() }
  }

  /** @returns {Promise<object>} provider operation result. */
  async function providerAction(body) {
    const action = body.action
    if (action !== 'ensure' && action !== 'refresh-models' && action !== 'remove') {
      throw new HttpError(ERRORS.BAD_REQUEST, 400)
    }
    const llm = service(ctx, 'llm')
    const settings = service(ctx, 'settings')
    if (action === 'remove') {
      const result = await removeProvider({ llm, settings })
      return { ok: true, result, status: await statusSnapshot() }
    }
    if (storedModelAccess() === false) {
      throw new HttpError(ERRORS.MODEL_ACCESS_MISSING, 409)
    }
    const catalog = await loadCatalog({ force: action === 'refresh-models' })
    if (disposed) return { ok: true, result: null, status: await statusSnapshot() }
    const models = providerModelsForSelection(catalog.models)
    try {
      const result = action === 'ensure'
        ? await ensureProvider({ llm, settings, models })
        : await refreshProviderModels({ llm, settings, models })
      return { ok: true, result, status: await statusSnapshot() }
    } catch (error) {
      throw toHttpError(error)
    }
  }

  /** @returns {Promise<object>} official export result. */
  async function officialExport(body) {
    if (body.range !== undefined && body.range !== USAGE_EXPORT_RANGE) {
      throw new HttpError(ERRORS.BAD_REQUEST, 400)
    }
    admitManualRefresh('export')
    const token = await resolveKey()
    if (token === null) throw new HttpError(ERRORS.NOT_CONFIGURED, 409)
    const catalog = cachedModels()
    const chat = chatModels(catalog)
    // Never ask the parser to aggregate an unknown universe: without a Go
    // catalog the export could be any workspace model list.
    if (chat.length === 0) throw new HttpError(ERRORS.CATALOG_UNAVAILABLE, 409)
    const result = await fetchUsageExport({
      token,
      models: chat.map(model => model.id),
    })
    exportSnapshot = {
      fetchedAt: result.fetchedAt,
      range: result.range ?? USAGE_EXPORT_RANGE,
      rows: result.rows,
      totals: result.totals,
    }
    return { ok: true, export: exportSnapshot }
  }

  // Routes are registered synchronously; the route wrapper awaits `ready`
  // before any handler reads or writes state, so early requests cannot observe
  // the pre-load defaults.
  registerRoutes(ctx, {
    onError: (error) => { warn('route failed', error) },
    waitForReady: () => ready,
    routes: [
      {
        method: 'GET',
        path: ROUTES.status,
        handler: async (_req, res) => { sendJson(res, 200, await statusSnapshot()) },
      },
      {
        method: 'GET',
        path: ROUTES.detail,
        handler: async (_req, res) => { sendJson(res, 200, await detailSnapshot()) },
      },
      {
        method: 'POST',
        path: ROUTES.key,
        handler: async (req, res) => {
          try {
            const body = await readJsonObject(req, MAX_BODY_BYTES)
            if (body.clear === true) {
              sendJson(res, 200, await clearKey())
              return
            }
            sendJson(res, 200, await saveKey(body))
          } catch (error) {
            throw toHttpError(error)
          }
        },
      },
      {
        method: 'POST',
        path: ROUTES.settings,
        handler: async (req, res) => {
          try {
            const body = await readJsonObject(req, MAX_BODY_BYTES)
            await updateSettings(body)
            sendJson(res, 200, { ok: true, status: await statusSnapshot() })
          } catch (error) {
            throw toHttpError(error)
          }
        },
      },
      {
        method: 'POST',
        path: ROUTES.prefs,
        handler: async (req, res) => {
          try {
            const body = await readJsonObject(req, MAX_BODY_BYTES)
            sendJson(res, 200, await updatePrefs(body))
          } catch (error) {
            throw toHttpError(error)
          }
        },
      },
      {
        method: 'POST',
        path: ROUTES.alerts,
        handler: async (req, res) => {
          try {
            const body = await readJsonObject(req, MAX_BODY_BYTES)
            sendJson(res, 200, await updateAlerts(body))
          } catch (error) {
            throw toHttpError(error)
          }
        },
      },
      {
        method: 'POST',
        path: ROUTES.refresh,
        handler: async (req, res) => {
          try {
            const body = await readJsonObject(req, MAX_BODY_BYTES)
            sendJson(res, 200, await refresh(body))
          } catch (error) {
            throw toHttpError(error)
          }
        },
      },
      {
        method: 'POST',
        path: ROUTES.provider,
        handler: async (req, res) => {
          try {
            const body = await readJsonObject(req, MAX_BODY_BYTES)
            sendJson(res, 200, await providerAction(body))
          } catch (error) {
            throw toHttpError(error)
          }
        },
      },
      {
        method: 'POST',
        path: ROUTES.export,
        handler: async (req, res) => {
          try {
            const body = await readJsonObject(req, MAX_BODY_BYTES)
            sendJson(res, 200, await officialExport(body))
          } catch (error) {
            throw toHttpError(error)
          }
        },
      },
      {
        method: 'POST',
        path: ROUTES.ledgerClear,
        handler: async (req, res) => {
          try {
            await readJsonObject(req, MAX_BODY_BYTES)
            clearLedger(liveLedger)
            await persist({})
            sendJson(res, 200, { ok: true })
          } catch (error) {
            throw toHttpError(error)
          }
        },
      },
    ],
  })

  // Wait for state load/ledger reconciliation, then start polling only when a
  // key is present. A rejected activation is logged and resolved so routes
  // still remain available with a valid state.
  const ready = (async () => {
    await stateLoaded
    if (disposed) return
    const settings = settingsOf()
    try {
      scheduler.setIntervals({ activeMs: settings.activeMs, idleMs: settings.idleMs })
    } catch {
      // Defaults are already valid.
    }
    const credential = await describeCredential()
    if (credential.configured && !disposed) {
      activateRuntime({ immediate: true })
      try {
        await reconcileProviderSelection()
      } catch (error) {
        warn('startup provider selection sync failed', error)
      }
      applyWatcher()
      const account = currentState()?.account
      const fetchedAt = account !== null && account !== undefined && typeof account.fetchedAt === 'string'
        ? Date.parse(account.fetchedAt)
        : Number.NaN
      const access = storedModelAccess()
      if (!Number.isFinite(fetchedAt)
        || Date.now() - fetchedAt > 6 * 60 * 60 * 1000
        || access === false) {
        void refreshAccount().then((fresh) => {
          if (fresh !== null && modelAccessOf(fresh) !== false) {
            void reconcileProviderSelection()
          }
        })
      }
    }
  })().catch((error) => { warn('initialization failed', error) })

  ctx.effect(() => () => {
    disposed = true
    pollAbort.abort()
    for (const timer of usageStreamRefreshTimers.values()) {
      try { clearTimeout(timer) } catch { /* timers may already have fired */ }
    }
    usageStreamRefreshTimers.clear()
    try {
      scheduler.stop()
    } catch {
      // A stopped scheduler is already clean.
    }
    try {
      catalogWatcher.stop()
    } catch {
      // A stopped watcher is already clean.
    }
    void store.close().catch((error) => { warn('state close failed', error) })
  }, 'opencode-go lifecycle')
}
