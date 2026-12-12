/**
 * Shared constants for dsh-opencode-go.
 *
 * Every network destination the plugin may contact is a fixed constant here.
 * There is deliberately no configuration field, environment variable, or
 * request parameter that can change these hosts: the API key is only ever
 * sent to OpenCode's official endpoints.
 */

/** npm package name, also the Client module id. */
export const PACKAGE_NAME = 'dsh-opencode-go'

/** Plugin version shown in diagnostics and User-Agent. */
export const VERSION = '0.1.0'

/** Loader row id declared in cordis.patch.yml. */
export const PLUGIN_ID = 'opencode-go'

/** `llm-pi-ai` provider route name (matches OpenCode's own provider id). */
export const PROVIDER_ID = 'opencode-go'

/** Label shown by the DSH model picker and Models settings. */
export const PROVIDER_DISPLAY_NAME = 'OpenCode Go'

/** DSH credential reference that stores the user's OpenCode API key. */
export const CREDENTIAL_REF = 'OPENCODE_GO_API_KEY'

/** The only origin this plugin contacts. */
export const OFFICIAL_ORIGIN = 'https://opencode.ai'

/** OpenAI Chat Completions base URL for every Go text model. */
export const CHAT_BASE_URL = 'https://opencode.ai/inference/go/openai/v1'

/** Go model catalog (public without a key, workspace-scoped with one). */
export const MODELS_URL = 'https://opencode.ai/inference/go/v1/models'

/** Go rolling/weekly/monthly usage meters. */
export const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage'

/** Optional official workspace usage export (requires Usage › Read). */
export const USAGE_EXPORT_URL = 'https://opencode.ai/console/api/v2/usage/export'

/** Fixed range for the optional official export. */
export const USAGE_EXPORT_RANGE = '30d'

/** Exact official URLs; used by the fetch helper as an allowlist. */
export const OFFICIAL_URLS = Object.freeze({
  models: MODELS_URL,
  usage: USAGE_URL,
  export: `${USAGE_EXPORT_URL}?range=${USAGE_EXPORT_RANGE}`,
})

/** User-Agent for the plugin's own control-plane requests. */
export const USER_AGENT = `dsh-opencode-go/${VERSION}`

/** Model type accepted by DSH's chat adapter. */
export const CHAT_MODEL_TYPE = 'chat'

/** pi-ai reasoning level keys, in escalation order. */
export const THINKING_LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/** Supported OpenCode Go plans and the `go.monthly_usage` key of each. */
export const PLANS = Object.freeze(['go', 'go-plus', 'go-teams'])
export const DEFAULT_PLAN = 'go'

/** Polling defaults and bounds (milliseconds). */
export const DEFAULT_ACTIVE_MS = 60_000
export const DEFAULT_IDLE_MS = 60_000
export const MIN_INTERVAL_MS = 5_000
export const MAX_INTERVAL_MS = 600_000

/** Minimum gap between user-triggered refreshes. */
export const MANUAL_REFRESH_COOLDOWN_MS = 5_000

/** Timeout for one official request. */
export const REQUEST_TIMEOUT_MS = 15_000

/** Response body caps (bytes). */
export const MAX_JSON_BYTES = 2 * 1024 * 1024
export const MAX_EXPORT_BYTES = 5 * 1024 * 1024

/** HTTP request body cap for plugin routes (bytes). */
export const MAX_BODY_BYTES = 16 * 1024

/** Maximum accepted API key length (characters). */
export const MAX_KEY_LENGTH = 512
export const MIN_KEY_LENGTH = 8

/** State file schema version. */
export const STATE_VERSION = 1

/** How many UTC day buckets the local ledger retains. */
export const LEDGER_RETAIN_DAYS = 95

/** Largest catalog accepted from the official endpoint. */
export const MAX_CATALOG_MODELS = 200

/** Largest accepted ledger rows per model. */
export const MAX_LEDGER_MODELS = 500

/** Largest number of distinct models retained from the optional CSV export. */
export const MAX_EXPORT_MODELS = 500

/** Route prefix owned by this plugin. */
export const ROUTE_PREFIX = '/opencode-go'

/** Route paths (server-side exact paths). */
export const ROUTES = Object.freeze({
  status: `${ROUTE_PREFIX}/status`,
  detail: `${ROUTE_PREFIX}/detail`,
  key: `${ROUTE_PREFIX}/key`,
  settings: `${ROUTE_PREFIX}/settings`,
  refresh: `${ROUTE_PREFIX}/refresh`,
  provider: `${ROUTE_PREFIX}/provider`,
  export: `${ROUTE_PREFIX}/export`,
  ledgerClear: `${ROUTE_PREFIX}/ledger/clear`,
})

/**
 * Stable machine-readable error codes. The Client localizes these; the Host
 * never forwards upstream bodies, headers, or credentials.
 */
export const ERRORS = Object.freeze({
  NOT_CONFIGURED: 'not-configured',
  KEY_INVALID: 'key-invalid',
  KEY_FORBIDDEN: 'key-forbidden',
  SUBSCRIPTION_REQUIRED: 'subscription-required',
  RATE_LIMITED: 'rate-limited',
  NETWORK: 'network-error',
  TIMEOUT: 'timeout',
  UPSTREAM: 'upstream-error',
  INVALID_RESPONSE: 'invalid-response',
  PROVIDER_MISSING: 'provider-missing',
  PROVIDER_UNWRITABLE: 'provider-unwritable',
  PROVIDER_CONFLICT: 'provider-conflict',
  SETTINGS_CONFLICT: 'settings-conflict',
  SETTINGS_UNAVAILABLE: 'settings-unavailable',
  CREDENTIALS_UNAVAILABLE: 'credentials-unavailable',
  CATALOG_UNAVAILABLE: 'catalog-unavailable',
  EXPORT_FORBIDDEN: 'usage-export-forbidden',
  EXPORT_UNAVAILABLE: 'usage-export-unavailable',
  BAD_REQUEST: 'bad-request',
  UNSUPPORTED_MEDIA_TYPE: 'unsupported-media-type',
  PAYLOAD_TOO_LARGE: 'payload-too-large',
  METHOD_NOT_ALLOWED: 'method-not-allowed',
  UNAUTHORIZED: 'unauthorized',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not-found',
  INTERNAL: 'internal-error',
})

/** Default settings for a fresh install. */
export function defaultSettings() {
  return {
    plan: DEFAULT_PLAN,
    activeMs: DEFAULT_ACTIVE_MS,
    idleMs: DEFAULT_IDLE_MS,
  }
}

/** Empty usage meters placeholder used only for UI typing, never as data. */
export const EMPTY_USAGE = null
