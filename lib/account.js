/**
 * Official credential/workspace description (`GET /console/api/v2/me`).
 *
 * The endpoint answers with the key prefix, its expiry and the granted scopes,
 * which the card needs to warn about a key that is about to stop working. The
 * same payload also contains the account email, user id, credential id and the
 * key prefix; `normalizeAccount` keeps a strict allowlist and deliberately drops
 * all of that, so no key-derived or account-identifying string ever reaches the
 * browser or the on-disk state. The UI already shows DSH's own masked hint.
 */
import { ERRORS, OFFICIAL_URLS } from './constants.js'
import { OfficialRequestError, requestOfficial } from './fetch.js'

/** Bounds for the retained strings. */
const MAX_WORKSPACE_CHARS = 80
const MAX_PERMISSION_CHARS = 40
const MAX_SCOPE_CHARS = 60
const MAX_SCOPES = 32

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
 * Strip control characters, trim and cap one untrusted string.
 * @param {unknown} value - candidate.
 * @param {number} max - maximum code units.
 * @returns {string|null} safe text or null.
 */
function cleanText(value, max) {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
  return cleaned.length === 0 ? null : cleaned
}

/**
 * @param {unknown} value - candidate ISO timestamp.
 * @returns {string|null} the timestamp when parseable.
 */
function isoOrNull(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text.length === 0 || text.length > 64 || /[\u0000-\u001f\u007f]/.test(text)) return null
  return Number.isFinite(Date.parse(text)) ? text : null
}

/**
 * Reduce the official account payload to the fields this plugin displays.
 *
 * Deliberately dropped: `credential.user` (email, user id), `credential.key_id`
 * and `credential.key_prefix` (key-derived material). Only the expiry, scopes,
 * permissions and workspace name survive.
 * @param {unknown} payload - parsed `/console/api/v2/me` body.
 * @returns {{ workspaceName: string|null, expiresAt: string|null, permissions: string|null, scopes: string[] }} redacted description.
 */
export function normalizeAccount(payload) {
  if (!isPlainObject(payload)) throw new OfficialRequestError(ERRORS.INVALID_RESPONSE)
  const workspace = isPlainObject(payload.workspace) ? payload.workspace : {}
  const credential = isPlainObject(payload.credential) ? payload.credential : {}
  const scopes = []
  if (Array.isArray(payload.scopes)) {
    for (const value of payload.scopes) {
      if (typeof value !== 'string') continue
      const scope = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_SCOPE_CHARS)
      if (scope.length === 0 || !/^[A-Za-z0-9:_-]+$/.test(scope) || scopes.includes(scope)) continue
      scopes.push(scope)
      if (scopes.length >= MAX_SCOPES) break
    }
  }
  return {
    workspaceName: cleanText(workspace.name, MAX_WORKSPACE_CHARS),
    expiresAt: isoOrNull(credential.expires_at),
    permissions: cleanText(payload.permissions, MAX_PERMISSION_CHARS),
    scopes,
  }
}

/**
 * Decide whether the key described by `/me` may call models.
 *
 * The Console reports a permission preset (`read`, `restricted`, `all`) plus
 * the effective scopes. `read` keys may list models and read usage but cannot
 * call them; a `restricted` key can call models only with `models:request`.
 * Unknown presets/scopes stay unknown instead of being reported as unusable.
 * @param {unknown} account - normalized account payload, or a stored account.
 * @returns {boolean|null} true when model calls are allowed, false when they
 *   are known to be unavailable, null when the payload cannot decide.
 */
export function modelAccessOf(account) {
  if (!isPlainObject(account)) return null
  const permissions = typeof account.permissions === 'string' ? account.permissions : null
  const scopes = Array.isArray(account.scopes)
    ? account.scopes.filter(value => typeof value === 'string')
    : []
  if (permissions === 'read') return false
  if (scopes.includes('models:request')) return true
  if (permissions === 'all') return true
  if (permissions === 'restricted' && scopes.length > 0) return false
  return null
}

/**
 * Fetch and normalize the official credential description.
 * @param {{ token?: string, signal?: AbortSignal, fetchImpl?: Function, now?: () => Date }} [options] - request options.
 * @returns {Promise<{ workspaceName: string|null, expiresAt: string|null, permissions: string|null, scopes: string[], fetchedAt: string }>} account snapshot.
 */
export async function fetchAccount({ token, signal, fetchImpl, now = () => new Date() } = {}) {
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw new OfficialRequestError(ERRORS.NOT_CONFIGURED)
  }
  const response = await requestOfficial(OFFICIAL_URLS.account, { token, signal, fetchImpl })
  const normalized = normalizeAccount(response.json)
  const at = now()
  const fetchedAt = at instanceof Date && Number.isFinite(at.getTime())
    ? at.toISOString()
    : new Date().toISOString()
  return { ...normalized, fetchedAt }
}
