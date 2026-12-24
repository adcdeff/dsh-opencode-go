/**
 * Request/stream tracking hooks installed into DSH's `llm-pi-ai` adapter.
 *
 * Two independent pieces:
 *  - a request-headers hook that marks each OpenCode request with a sanitized
 *    session id (`x-opencode-session`) for upstream attribution;
 *  - a `llm/stream` wrapper that keeps the usage scheduler informed about
 *    in-flight requests and records the final usage chunk into the local ledger.
 *
 * Neither hook ever reads, copies or logs the API key. Tracking mistakes are
 * isolated from the model stream: the original chunks, errors and cancellation
 * always propagate unchanged.
 */
import { CHAT_BASE_URL, PROVIDER_ID } from './constants.js'
import { recordUsage } from './ledger.js'
import { estimateAllowanceUsd } from './pricing.js'

/** Longest accepted header value / session id. */
const MAX_SESSION_ID_CHARS = 128

/** Characters that are unsafe inside an HTTP header value token. */
const UNSAFE_SESSION_CHARS = /[^A-Za-z0-9._-]/g

/**
 * @param {unknown} value - candidate.
 * @returns {value is Record<string, unknown>} true for plain objects only.
 */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Sanitize a session identifier into a short safe header value.
 *
 * Trims, replaces anything outside `[A-Za-z0-9._-]` with `-`, truncates to 128
 * characters and returns null for empty/non-string input.
 * @param {unknown} value - candidate id.
 * @returns {string|null} safe value or null.
 */
export function sanitizeSessionId(value) {
  if (typeof value !== 'string') return null
  const sanitized = value.trim().replace(UNSAFE_SESSION_CHARS, '-').slice(0, MAX_SESSION_ID_CHARS)
  return sanitized.length === 0 ? null : sanitized
}

/**
 * Derive the `x-opencode-session` value from a provider request.
 *
 * Prefers the real DSH session id; otherwise derives a stable purpose tag;
 * otherwise `dsh-aux`. Returns null only when `request` is not an object.
 * @param {unknown} request - provider request metadata.
 * @returns {string|null} header value.
 */
export function sessionHeaderValue(request) {
  if (!isObject(request)) return null
  const sessionId = sanitizeSessionId(request.sessionId)
  if (sessionId !== null) return sessionId
  const purpose = sanitizeSessionId(request.purpose)
  if (purpose !== null) return `dsh-${purpose}`.slice(0, MAX_SESSION_ID_CHARS)
  return 'dsh-aux'
}

/**
 * Set one header on a `Headers` instance or a plain header map.
 * @param {unknown} headers - header container.
 * @param {string} name - header name.
 * @param {string} value - header value.
 * @returns {void}
 */
function setHeader(headers, name, value) {
  if (headers === null || typeof headers !== 'object') return
  if (typeof headers.set === 'function') {
    headers.set(name, value)
    return
  }
  headers[name] = value
}

/**
 * Install the outbound session header hook.
 * @param {{ on: Function }} ctx - host plugin context.
 * @param {{ providerId?: string }} [options] - provider route to tag.
 * @returns {unknown} the disposer returned by `ctx.on`.
 */
export function installRequestHeaders(ctx, { providerId = PROVIDER_ID } = {}) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('installRequestHeaders requires a plugin context with ctx.on')
  }
  return ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    if (request?.provider !== providerId) return next()
    // The provider row is editable in DSH Models. Refuse inference before
    // dispatch when its resolved endpoint is not the official Go endpoint, so
    // a drifted row can never receive OPENCODE_GO_API_KEY.
    if (request?.baseURL !== CHAT_BASE_URL) {
      throw new Error('opencode-go: refused model request because the provider endpoint is not the official OpenCode Go endpoint')
    }
    const value = sessionHeaderValue(request)
    if (value !== null) setHeader(headers, 'x-opencode-session', value)
    return next()
  })
}

/**
 * Extract the token usage object from a stream chunk, if it carries one.
 * @param {unknown} chunk - stream chunk.
 * @returns {object|null} usage object or null.
 */
function usageFromChunk(chunk) {
  if (!isObject(chunk)) return null
  const usage = chunk.usage
  return isObject(usage) ? usage : null
}

/**
 * Install the stream tracking wrapper.
 *
 * The wrapper is a pass-through async generator. It counts an in-flight request
 * for the duration of the stream (guaranteed exactly one start and one end
 * notification), remembers the last usage chunk and records it into the ledger
 * once the stream finishes. Recording is best effort: it never throws into the
 * stream and never swallows a stream error or cancellation.
 * @param {{ on: Function, logger?: object }} ctx - host plugin context.
 * @param {{
 *   providerId?: string,
 *   ledger?: object,
 *   scheduler?: { noteActivityStart?: Function, noteActivityEnd?: Function },
 *   lookupModel?: (id: string) => object|undefined,
 *   now?: () => Date,
 *   onStreamStart?: (info: { sessionId?: string, model?: string }) => void,
 *   onStreamEnd?: (info: { sessionId?: string, model?: string }) => void,
 *   onRecord?: (record: { model: string, usage: object, estimatedAllowanceUsd: number }) => void,
 * }} [options] - tracking dependencies.
 * @returns {unknown} the disposer returned by `ctx.on`.
 */
export function installStreamTracking(ctx, {
  providerId = PROVIDER_ID,
  ledger,
  scheduler,
  lookupModel,
  now = () => new Date(),
  onStreamStart,
  onStreamEnd,
  onRecord,
} = {}) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('installStreamTracking requires a plugin context with ctx.on')
  }
  const nowFn = typeof now === 'function' ? now : () => new Date()
  const lookup = typeof lookupModel === 'function' ? lookupModel : () => undefined
  const schedulerStart = scheduler !== null && typeof scheduler === 'object'
    && typeof scheduler.noteActivityStart === 'function'
    ? () => scheduler.noteActivityStart()
    : null
  const schedulerEnd = scheduler !== null && typeof scheduler === 'object'
    && typeof scheduler.noteActivityEnd === 'function'
    ? () => scheduler.noteActivityEnd()
    : null

  /**
   * Report a tracking failure through the plugin logger only.
   * @param {unknown} error - failure.
   * @returns {void}
   */
  const reportRecordingFailure = (error) => {
    const code = isObject(error) && typeof error.code === 'string' ? error.code : 'internal-error'
    try {
      ctx.logger?.warn?.('opencode-go: failed to record stream usage', code)
    } catch {
      // Logging must never break the stream.
    }
  }

  /**
   * Persist the usage sample captured from one completed stream.
   * @param {unknown} modelId - requested model id.
   * @param {object|null} usage - last usage chunk.
   * @param {Date} at - request start time.
   * @returns {void}
   */
  const persist = (modelId, usage, at) => {
    if (usage === null) return
    try {
      const found = typeof modelId === 'string' ? lookup(modelId) : undefined
      const catalogModel = found !== null && typeof found === 'object' ? found : { cost: null }
      const estimatedAllowanceUsd = estimateAllowanceUsd(catalogModel.cost ?? null, usage, at)
      recordUsage(ledger, { model: modelId, at, usage, estimatedAllowanceUsd })
      if (typeof onRecord === 'function') {
        try {
          onRecord({ model: modelId, usage, estimatedAllowanceUsd })
        } catch {
          // A persistence callback must never break the stream.
        }
      }
    } catch (error) {
      reportRecordingFailure(error)
    }
  }

  return ctx.on('llm/stream', (options, next) => {
    if (options?.provider !== providerId) return next()
    return trackStream()

    /**
     * @returns {AsyncGenerator<unknown>} pass-through chunk stream.
     */
    async function* trackStream() {
      const at = nowFn()
      const modelId = isObject(options) ? options.model : undefined
      if (typeof onStreamStart === 'function') {
        try {
          onStreamStart({
            sessionId: isObject(options) && typeof options.sessionId === 'string' ? options.sessionId : undefined,
            model: typeof modelId === 'string' ? modelId : undefined,
          })
        } catch {
          // Activity hints must never break the stream.
        }
      }
      const streamInfo = {
        sessionId: isObject(options) && typeof options.sessionId === 'string' ? options.sessionId : undefined,
        model: typeof modelId === 'string' ? modelId : undefined,
      }
      let activityStarted = false
      let lastUsage = null
      if (schedulerStart !== null) {
        activityStarted = true
        try {
          schedulerStart()
        } catch {
          // Activity accounting is advisory.
        }
      }
      try {
        for await (const chunk of next()) {
          const usage = usageFromChunk(chunk)
          if (usage !== null) lastUsage = usage
          yield chunk
        }
      } finally {
        try {
          persist(modelId, lastUsage, at)
        } catch (error) {
          reportRecordingFailure(error)
        }
        if (typeof onStreamEnd === 'function') {
          try {
            onStreamEnd(streamInfo)
          } catch {
            // Activity hints must never break the stream.
          }
        }
        if (activityStarted && schedulerEnd !== null) {
          try {
            schedulerEnd()
          } catch {
            // Activity accounting is advisory.
          }
        }
      }
    }
  })
}
