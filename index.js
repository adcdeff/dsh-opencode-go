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
  CREDENTIAL_REF,
  DEFAULT_PLAN,
  ERRORS,
  MANUAL_REFRESH_COOLDOWN_MS,
  MAX_BODY_BYTES,
  MAX_KEY_LENGTH,
  MIN_KEY_LENGTH,
  PLANS,
  ROUTES,
  USAGE_EXPORT_RANGE,
  VERSION,
} from './lib/constants.js'
import { HttpError, readJsonObject, sendJson } from './lib/http.js'
import { registerRoutes } from './lib/routes.js'
import { StateStore, resolveStatePath } from './lib/state.js'
import { fetchUsage as fetchUsageOfficial, failureFromError, isAuthFailure } from './lib/usage.js'
import { chatModels, fetchCatalog, findModel, toUiModels } from './lib/catalog.js'
import { fetchUsageExport } from './lib/usage-export.js'
import { clearLedger, emptyLedger, pruneLedger, summarizeLedger } from './lib/ledger.js'
import { UsageScheduler, validateIntervals } from './lib/scheduler.js'
import { installRequestHeaders, installStreamTracking } from './lib/tracker.js'
import {
  ProviderError,
  ensureProvider,
  manualSetup,
  providerStatus,
  refreshProviderModels,
  removeProvider,
} from './lib/provider.js'

/** Cordis plugin name. */
export const name = 'opencode-go'

/** The browser broker and web-server route registry this plugin depends on. */
export const inject = ['webServer', 'connection', 'profileContext']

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
  if (code === ERRORS.RATE_LIMITED) return new HttpError(code, 429)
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

  // Prefer the live profile context over process environment variables: the
  // Desktop host process does not always export DSH_PROFILE, and the settings
  // service exposes the authoritative profile name/home. The env fallback
  // keeps CLI and test compositions working.
  const profileContext = service(ctx, 'profileContext')
  const statePath = resolveStatePath({
    env: profileContext !== undefined && typeof profileContext.name === 'string'
      ? {
          ...process.env,
          ...(typeof profileContext.home === 'string' ? { DSH_HOME: profileContext.home } : {}),
          DSH_PROFILE: profileContext.name,
        }
      : process.env,
  })
  const store = new StateStore({ filePath: statePath })
  // The tracker and the durable state share this object from the first apply
  // pass, so stream accounting and debounced writes cannot target different
  // ledgers across a catalog/usage state replacement.
  const liveLedger = emptyLedger()
  let disposed = false
  let exportSnapshot = null
  let lastManualRefresh = 0
  const pollAbort = new AbortController()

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
   * Persist a patch while keeping the live ledger object referenced.
   * @param {Record<string, unknown>} patch - state fields to replace.
   * @returns {Promise<void>} after the write is scheduled.
   */
  async function persist(patch) {
    if (disposed) return
    try {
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
    const result = await fetchCatalog({ token: token ?? undefined })
    await persist({ catalog: { fetchedAt: result.fetchedAt, models: result.models } })
    return { fetchedAt: result.fetchedAt, models: result.models }
  }

  /** @returns {{ activeMs: number, idleMs: number, plan: string }} validated intervals/settings. */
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
      intervals = { activeMs: 60_000, idleMs: 60_000 }
    }
    return {
      ...intervals,
      plan: PLANS.includes(settings.plan) ? settings.plan : DEFAULT_PLAN,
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

  // Request-header contribution is synchronous and safe to install before the
  // state file has loaded.
  installRequestHeaders(ctx)
  installStreamTracking(ctx, {
    ledger: liveLedger,
    scheduler,
    lookupModel,
    onRecord: () => {
      // Persist lazily; StateStore debounces and the tracker runs at stream end.
      void persist({})
    },
  })

  /** @returns {Promise<object>} the compact status payload. */
  async function statusSnapshot() {
    const state = currentState()
    const credential = await describeCredential()
    const provider = providerStatus({ llm: service(ctx, 'llm'), settings: service(ctx, 'settings') })
    const settings = settingsOf()
    let schedulerState = {}
    try {
      schedulerState = scheduler.getState()
    } catch {
      schedulerState = {}
    }
    const usage = state?.usage?.usage ?? null
    const failure = credential.configured ? (state?.usage?.failure ?? null) : null
    const catalog = state?.catalog === null || state?.catalog === undefined
      ? null
      : { fetchedAt: state.catalog.fetchedAt, count: chatModels(state.catalog.models ?? []).length }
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
      intervals: { activeMs: settings.activeMs, idleMs: settings.idleMs },
      inflight: typeof schedulerState.inflight === 'number' ? schedulerState.inflight : 0,
      nextPollAt: typeof schedulerState.nextPollAt === 'number' ? schedulerState.nextPollAt : null,
    }
  }

  /** @returns {Promise<object>} the detail payload used by the dialog. */
  async function detailSnapshot() {
    const status = await statusSnapshot()
    const state = currentState()
    const models = toUiModels(chatModels(state?.catalog?.models ?? []), status.plan)
    const ledger = summarizeLedger(liveLedger, { days: 30 })
    return {
      ok: true,
      status,
      models,
      ledger,
      export: exportSnapshot,
      manualSetup: manualSetup(),
    }
  }

  /** @returns {Promise<{ok: true, configured: boolean, provider: object, warnings: string[]}>} key-save result. */
  async function saveKey(body) {
    const candidate = validateKey(body.key)
    const credentials = service(ctx, 'credentials')
    if (credentials === undefined || typeof credentials.set !== 'function') {
      throw new HttpError(ERRORS.CREDENTIALS_UNAVAILABLE, 503)
    }

    const warnings = []
    let verified = false
    let verifiedUsage = null
    let verifiedFetchedAt = null
    try {
      const result = await fetchUsageOfficial({ token: candidate })
      verified = true
      verifiedUsage = result.usage
      verifiedFetchedAt = result.fetchedAt
    } catch (error) {
      const code = typeof error === 'object' && error !== null ? error.code : undefined
      if (code === ERRORS.KEY_INVALID) throw new HttpError(ERRORS.KEY_INVALID, 401)
      if (code === ERRORS.KEY_FORBIDDEN || code === ERRORS.SUBSCRIPTION_REQUIRED) {
        throw new HttpError(code, 403)
      }
      if (code === ERRORS.RATE_LIMITED) throw new HttpError(ERRORS.RATE_LIMITED, 429)
      // Only a transport failure (the key could not be checked) stores the key
      // unverified. An upstream 5xx, an invalid payload, or an internal failure
      // is surfaced instead of persisting a key that was never accepted.
      if (code === ERRORS.NETWORK || code === ERRORS.TIMEOUT) {
        warnings.push(code)
      } else {
        throw toHttpError(error)
      }
    }

    try {
      await credentials.set(CREDENTIAL_REF, candidate)
    } catch (error) {
      throw new HttpError(ERRORS.CREDENTIALS_UNAVAILABLE, 503)
    }

    if (verified) {
      await persist({ usage: { fetchedAt: verifiedFetchedAt, usage: verifiedUsage, failure: null } })
    } else {
      await persist({
        usage: {
          ...(currentState()?.usage ?? {}),
          failure: failureFromError(codedError(warnings[warnings.length - 1] ?? ERRORS.NETWORK)),
        },
      })
    }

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
      else {
        try {
          await ensureProvider({
            llm: service(ctx, 'llm'),
            settings: service(ctx, 'settings'),
            models: catalog.models,
          })
        } catch (error) {
          warnings.push(error instanceof ProviderError ? error.code : ERRORS.PROVIDER_UNWRITABLE)
          warn('provider setup failed after key save', error)
        }
      }
    } catch (error) {
      warnings.push(typeof error === 'object' && error !== null && error.code ? error.code : ERRORS.CATALOG_UNAVAILABLE)
      warn('catalog fetch failed after key save', error)
    }

    const intervals = settingsOf()
    scheduler.setIntervals({ activeMs: intervals.activeMs, idleMs: intervals.idleMs })
    try {
      scheduler.start({ immediate: verified === false })
    } catch (error) {
      warn('scheduler start failed', error)
    }
    if (verified) void scheduler.refreshNow().catch(() => {})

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
    try {
      await credentials.unset(CREDENTIAL_REF)
    } catch (error) {
      throw new HttpError(ERRORS.CREDENTIALS_UNAVAILABLE, 503)
    }
    scheduler.stop()
    exportSnapshot = null
    await persist({ usage: null })
    return statusSnapshot()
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
    let intervals
    try {
      intervals = validateIntervals({ activeMs: next.activeMs, idleMs: next.idleMs })
    } catch {
      throw new HttpError(ERRORS.BAD_REQUEST, 400)
    }
    const settings = { plan: next.plan, ...intervals }
    await persist({ settings })
    try {
      scheduler.setIntervals(intervals)
    } catch {
      // The persisted value is valid; a stopped scheduler may refuse a live
      // change until the next start, which is harmless.
    }
    return { ok: true }
  }

  /**
   * Run one manual refresh with a small cooldown.
   * @returns {Promise<void>} after the operation is admitted.
   */
  function admitManualRefresh() {
    const now = Date.now()
    if (now - lastManualRefresh < MANUAL_REFRESH_COOLDOWN_MS) {
      throw new HttpError(ERRORS.RATE_LIMITED, 429)
    }
    lastManualRefresh = now
  }

  /** @returns {Promise<object>} refreshed status/detail. */
  async function refresh(body) {
    const target = body.target
    if (target !== 'usage' && target !== 'catalog') throw new HttpError(ERRORS.BAD_REQUEST, 400)
    admitManualRefresh()
    if (target === 'usage') {
      const snapshot = await scheduler.refreshNow()
      if (snapshot !== null && typeof snapshot === 'object' && snapshot.ok === false) {
        // Surface an auth/network/cooldown failure instead of reporting a
        // successful manual refresh whose status would only show stale data.
        throw toHttpError(codedError(snapshot.failure?.code ?? ERRORS.INTERNAL))
      }
      return { ok: true, status: await statusSnapshot() }
    }
    const catalog = await loadCatalog({ force: true })
    let provider = null
    if (body.apply === true) {
      try {
        provider = await refreshProviderModels({
          llm: service(ctx, 'llm'),
          settings: service(ctx, 'settings'),
          models: catalog.models,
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
    const catalog = await loadCatalog({ force: action === 'refresh-models' })
    try {
      const result = action === 'ensure'
        ? await ensureProvider({ llm, settings, models: catalog.models })
        : await refreshProviderModels({ llm, settings, models: catalog.models })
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
    admitManualRefresh()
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

  // Routes are registered synchronously; handlers await the state load through
  // the state store's own serialized accessors.
  registerRoutes(ctx, {
    getConnection: () => service(ctx, 'connection'),
    onError: (error) => { warn('route failed', error) },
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
              sendJson(res, 200, { ok: true, status: await clearKey() })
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

  // Load the state, adopt the durable ledger into the live object, then start
  // polling only when a key is present. Failures keep the plugin's routes
  // available with an empty but valid state.
  const ready = (async () => {
    let loaded
    try {
      loaded = await store.load()
    } catch (error) {
      warn('state load failed; starting empty', error)
      loaded = undefined
    }
    if (loaded?.ledger !== undefined && loaded.ledger !== null) {
      const pendingDays = liveLedger.days
      const pendingLast = liveLedger.lastUsed
      liveLedger.days = loaded.ledger.days ?? {}
      liveLedger.lastUsed = loaded.ledger.lastUsed ?? {}
      mergeStartupLedger(liveLedger, pendingDays, pendingLast)
      pruneLedger(liveLedger)
    }
    if (loaded !== undefined) {
      const current = store.get()
      if (current !== undefined) {
        // Point the durable state at the same live ledger object.
        await store.update(state => ({ ...state, ledger: liveLedger }))
      }
    }
    const settings = settingsOf()
    try {
      scheduler.setIntervals({ activeMs: settings.activeMs, idleMs: settings.idleMs })
    } catch {
      // Defaults are already valid.
    }
    const credential = await describeCredential()
    if (credential.configured && !disposed) {
      try {
        scheduler.start({ immediate: true })
      } catch (error) {
        warn('scheduler start failed', error)
      }
    }
  })()
  void ready.catch((error) => { warn('initialization failed', error) })

  ctx.effect(() => () => {
    disposed = true
    pollAbort.abort()
    try {
      scheduler.stop()
    } catch {
      // A stopped scheduler is already clean.
    }
    void store.close().catch((error) => { warn('state close failed', error) })
  }, 'opencode-go lifecycle')
}
