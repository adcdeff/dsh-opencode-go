/**
 * OpenCode Go provider configuration for DSH's built-in `llm-pi-ai` adapter.
 *
 * The plugin does not implement a model protocol. It writes one ordinary
 * third-party provider route into the user's active profile through the
 * documented settings service, using a credential reference instead of the
 * API key itself. The Models page remains the owner of the provider row; this
 * module only creates it, refreshes its model list on request, or removes it.
 */
import {
  CHAT_BASE_URL,
  CREDENTIAL_REF,
  ERRORS,
  PROVIDER_DISPLAY_NAME,
  PROVIDER_ID,
} from './constants.js'
import { chatModels, toProviderModels } from './catalog.js'

/** Provider configuration failure with a stable code. */
export class ProviderError extends Error {
  /**
   * @param {string} code - stable code from `ERRORS`.
   * @param {string} [message] - short, safe detail.
   */
  constructor(code, message) {
    super(message === undefined ? code : message)
    this.name = 'ProviderError'
    this.code = code
  }
}

/**
 * @param {unknown} value - candidate.
 * @returns {value is Record<string, unknown>} plain object check.
 */
function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Locate the active third-party-provider settings namespace.
 *
 * `llm-pi-ai` registers its whole installed provider catalog in the LLM
 * directory even before any route exists, so any entry owned by it identifies
 * the namespace. If the directory is unavailable, a settings schema containing
 * a `providers` object is a conservative fallback.
 * @param {{ llm?: object, settings?: object }} services - DSH services.
 * @returns {{ settingsNs: string, entry?: object } | null} namespace or null.
 */
export function findPiAiNamespace({ llm, settings } = {}) {
  if (llm !== undefined && typeof llm.listConfigurableProviders === 'function') {
    let entries
    try {
      entries = llm.listConfigurableProviders()
    } catch {
      entries = undefined
    }
    if (Array.isArray(entries)) {
      const candidates = entries.filter(entry => (
        entry !== null
        && typeof entry === 'object'
        && typeof entry.settingsNs === 'string'
        && entry.settingsNs.length > 0
        && Array.isArray(entry.settingsPath)
        && entry.settingsPath[0] === 'providers'
      ))
      if (candidates.length > 0) {
        // Ownership check: only a pi-ai namespace is a safe write target. A
        // namespace literally named `llm` that advertises the installed
        // `openai` catalog route is the older pi-ai entry id; anything else is
        // another adapter's section and must not be guessed.
        const preferred = candidates.find(entry => /pi-ai/i.test(entry.settingsNs))
          ?? candidates.find(entry => entry.provider === 'openai' && /^llm/i.test(entry.settingsNs))
        if (preferred !== undefined) return { settingsNs: preferred.settingsNs, entry: preferred }
      }
    }
  }
  if (settings !== undefined && typeof settings.describe === 'function') {
    let descriptors
    try {
      descriptors = settings.describe()
    } catch {
      descriptors = undefined
    }
    if (Array.isArray(descriptors)) {
      const candidates = descriptors.filter((descriptor) => {
        if (descriptor === null || typeof descriptor !== 'object' || typeof descriptor.ns !== 'string') return false
        try {
          return JSON.stringify(descriptor.schema ?? {}).includes('"providers"')
        } catch {
          return false
        }
      })
      // The schema fallback is deliberately narrower than the directory path:
      // only a pi-ai namespace may be written. An unrelated plugin that also
      // happens to declare a `providers` field must never become the target.
      const preferred = candidates.find(descriptor => /pi-ai/i.test(descriptor.ns))
      if (preferred !== undefined) return { settingsNs: preferred.ns }
    }
  }
  return null
}

/**
 * Read the current provider dictionary and form revision for one namespace.
 * @param {object} settings - DSH settings service.
 * @param {string} settingsNs - profile entry id.
 * @returns {{ descriptor: object, revision: number|undefined, providers: Record<string, unknown> }} snapshot.
 */
export function readProviderSection(settings, settingsNs) {
  if (settings === undefined || typeof settings.describe !== 'function') {
    throw new ProviderError(ERRORS.SETTINGS_UNAVAILABLE)
  }
  let descriptors
  try {
    descriptors = settings.describe()
  } catch (error) {
    throw new ProviderError(ERRORS.SETTINGS_UNAVAILABLE, safeProviderMessage(error))
  }
  if (!Array.isArray(descriptors)) throw new ProviderError(ERRORS.SETTINGS_UNAVAILABLE)
  const descriptor = descriptors.find(row => row !== null && typeof row === 'object' && row.ns === settingsNs)
  if (descriptor === undefined) {
    throw new ProviderError(ERRORS.PROVIDER_MISSING, 'provider settings namespace is not active')
  }
  const value = descriptor.value
  const providers = isPlainObject(value) && isPlainObject(value.providers) ? value.providers : {}
  return {
    descriptor,
    revision: typeof descriptor.revision === 'number' ? descriptor.revision : undefined,
    providers,
  }
}

/**
 * Build the complete `opencode-go` provider profile from a catalog.
 * @param {Array<object>} models - normalized catalog models.
 * @returns {Record<string, unknown>} provider profile.
 */
export function buildProviderProfile(models) {
  const providerModels = toProviderModels(chatModels(Array.isArray(models) ? models : []))
  if (providerModels.length === 0) {
    throw new ProviderError(ERRORS.CATALOG_UNAVAILABLE, 'the official catalog contained no chat models')
  }
  return {
    displayName: PROVIDER_DISPLAY_NAME,
    apiKeyEnv: CREDENTIAL_REF,
    api: 'openai-completions',
    baseURL: CHAT_BASE_URL,
    models: providerModels,
  }
}

/**
 * Refuse to read or rewrite an existing provider row whose endpoint drifted
 * away from OpenCode Go. Returning an existing row unchanged would let DSH
 * attach OPENCODE_GO_API_KEY to a non-official destination.
 * @param {object} existing - existing provider profile.
 * @returns {void} throws when the endpoint is not official.
 */
function assertOfficialExistingProvider(existing) {
  if (existing.baseURL !== CHAT_BASE_URL) {
    throw new ProviderError(
      ERRORS.PROVIDER_ENDPOINT_UNOFFICIAL,
      'the existing opencode-go provider endpoint is not the official OpenCode Go endpoint',
    )
  }
}

/**
 * Turn a settings-service rejection into a stable provider error without
 * copying arbitrary internals.
 * @param {unknown} error - rejection.
 * @returns {ProviderError} mapped error.
 */
function mapSettingsError(error) {
  if (error instanceof ProviderError) return error
  const code = typeof error === 'object' && error !== null ? error.code : undefined
  if (code === 'SETTINGS_CONFLICT') return new ProviderError(ERRORS.PROVIDER_CONFLICT)
  return new ProviderError(ERRORS.PROVIDER_UNWRITABLE, safeProviderMessage(error))
}

/**
 * @param {unknown} error - error-like value.
 * @returns {string} a short, non-secret message.
 */
function safeProviderMessage(error) {
  const message = typeof error === 'object' && error !== null && typeof error.message === 'string'
    ? error.message
    : ''
  return message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240)
}

/**
 * Apply one provider path operation, retrying once after a settings conflict.
 * @param {object} settings - DSH settings service.
 * @param {string} settingsNs - profile entry id.
 * @param {{ op: 'set'|'unset', path: string[], value?: unknown }} operation - path operation.
 * @returns {Promise<void>} after the write is committed.
 */
async function writeProvider(settings, settingsNs, operation) {
  if (settings === undefined || typeof settings.mutate !== 'function') {
    throw new ProviderError(ERRORS.SETTINGS_UNAVAILABLE)
  }
  const first = readProviderSection(settings, settingsNs)
  try {
    await settings.mutate(settingsNs, [operation], first.revision)
    return
  } catch (error) {
    const code = typeof error === 'object' && error !== null ? error.code : undefined
    if (code !== 'SETTINGS_CONFLICT') throw mapSettingsError(error)
  }
  // A concurrent Models-page edit won the first race: re-read and retry once
  // with the fresh revision. A second conflict is surfaced, never looped.
  const second = readProviderSection(settings, settingsNs)
  try {
    await settings.mutate(settingsNs, [operation], second.revision)
  } catch (error) {
    throw mapSettingsError(error)
  }
}

/**
 * Create the provider route if it is absent. An existing profile is preserved
 * even if it was edited by the user; use `refreshProviderModels` to replace it.
 * @param {{ llm?: object, settings?: object, models: Array<object> }} input - services and catalog.
 * @returns {Promise<{ created: boolean, settingsNs: string, profile: Record<string, unknown> }>} outcome.
 */
export async function ensureProvider({ llm, settings, models }) {
  const found = findPiAiNamespace({ llm, settings })
  if (found === null) {
    throw new ProviderError(
      ERRORS.PROVIDER_MISSING,
      'the third-party model provider plugin (llm-pi-ai) is not mounted in this DSH profile',
    )
  }
  const { settingsNs } = found
  const section = readProviderSection(settings, settingsNs)
  const existing = section.providers[PROVIDER_ID]
  if (isPlainObject(existing)) {
    assertOfficialExistingProvider(existing)
    return { created: false, settingsNs, profile: existing }
  }
  const profile = buildProviderProfile(models)
  await writeProvider(settings, settingsNs, {
    op: 'set',
    path: ['providers', PROVIDER_ID],
    value: profile,
  })
  return { created: true, settingsNs, profile }
}

/**
 * Replace only the model list of an existing provider, preserving every other
 * field (compat switches, headers, retry policy, user edits).
 * @param {{ llm?: object, settings?: object, models: Array<object> }} input - services and catalog.
 * @returns {Promise<{ updated: boolean, created: boolean, settingsNs: string, profile: Record<string, unknown> }>} outcome.
 */
export async function refreshProviderModels({ llm, settings, models }) {
  const found = findPiAiNamespace({ llm, settings })
  if (found === null) {
    throw new ProviderError(
      ERRORS.PROVIDER_MISSING,
      'the third-party model provider plugin (llm-pi-ai) is not mounted in this DSH profile',
    )
  }
  const { settingsNs } = found
  const section = readProviderSection(settings, settingsNs)
  const existing = section.providers[PROVIDER_ID]
  if (!isPlainObject(existing)) {
    return { ...(await ensureProvider({ llm, settings, models })), updated: true }
  }
  assertOfficialExistingProvider(existing)
  const providerModels = toProviderModels(chatModels(Array.isArray(models) ? models : []))
  if (providerModels.length === 0) {
    throw new ProviderError(ERRORS.CATALOG_UNAVAILABLE, 'the official catalog contained no chat models')
  }
  const profile = { ...existing, models: providerModels }
  await writeProvider(settings, settingsNs, {
    op: 'set',
    path: ['providers', PROVIDER_ID],
    value: profile,
  })
  return { updated: true, created: false, settingsNs, profile }
}

/**
 * Remove this plugin's provider route. Other providers and the stored key are
 * left untouched.
 * @param {{ llm?: object, settings?: object }} input - services.
 * @returns {Promise<{ removed: boolean, settingsNs: string }>} outcome.
 */
export async function removeProvider({ llm, settings }) {
  const found = findPiAiNamespace({ llm, settings })
  if (found === null) {
    throw new ProviderError(ERRORS.PROVIDER_MISSING)
  }
  const { settingsNs } = found
  const section = readProviderSection(settings, settingsNs)
  if (!isPlainObject(section.providers[PROVIDER_ID])) {
    return { removed: false, settingsNs }
  }
  await writeProvider(settings, settingsNs, {
    op: 'unset',
    path: ['providers', PROVIDER_ID],
  })
  return { removed: true, settingsNs }
}

/**
 * Read the provider status for the UI without writing anything.
 * @param {{ llm?: object, settings?: object }} input - services.
 * @returns {{ id: string, configured: boolean, settingsNs: string|null, modelCount: number, modelIds: string[], endpointOfficial: boolean, displayName: string|null, credentialRef: string|null, errorCode?: string }} status.
 */
export function providerStatus({ llm, settings }) {
  const fallback = {
    id: PROVIDER_ID,
    configured: false,
    settingsNs: null,
    modelCount: 0,
    modelIds: [],
    endpointOfficial: true,
    displayName: null,
    credentialRef: null,
  }
  let found
  try {
    found = findPiAiNamespace({ llm, settings })
  } catch {
    return { ...fallback, errorCode: ERRORS.PROVIDER_UNWRITABLE }
  }
  if (found === null) return fallback
  try {
    const section = readProviderSection(settings, found.settingsNs)
    const profile = section.providers[PROVIDER_ID]
    if (!isPlainObject(profile)) return { ...fallback, settingsNs: found.settingsNs }
    const rawModels = Array.isArray(profile.models) ? profile.models : []
    const modelIds = []
    for (const model of rawModels) {
      if (!isPlainObject(model) || typeof model.id !== 'string' || model.id === '') continue
      if (!modelIds.includes(model.id)) modelIds.push(model.id)
      if (modelIds.length >= 200) break
    }
    return {
      id: PROVIDER_ID,
      configured: true,
      settingsNs: found.settingsNs,
      modelCount: rawModels.length,
      modelIds,
      endpointOfficial: profile.baseURL === CHAT_BASE_URL,
      displayName: typeof profile.displayName === 'string' ? profile.displayName : null,
      credentialRef: typeof profile.apiKeyEnv === 'string' ? profile.apiKeyEnv : null,
    }
  } catch (error) {
    return {
      ...fallback,
      settingsNs: found.settingsNs,
      errorCode: error instanceof ProviderError ? error.code : ERRORS.PROVIDER_UNWRITABLE,
    }
  }
}

/**
 * Copyable values for the manual fallback shown when the settings services are
 * unavailable. These are public facts, never the key.
 * @returns {{ providerId: string, displayName: string, baseURL: string, api: string, credentialRef: string }} values.
 */
export function manualSetup() {
  return {
    providerId: PROVIDER_ID,
    displayName: PROVIDER_DISPLAY_NAME,
    baseURL: CHAT_BASE_URL,
    api: 'openai-completions',
    credentialRef: CREDENTIAL_REF,
  }
}
