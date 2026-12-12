/**
 * Tiny HTTP helpers for the plugin's same-origin data routes.
 *
 * The routes are registered on the DSH web server and are authenticated by
 * `connection.requestRejection` before any of these helpers run. Bodies are
 * bounded, JSON-only, and never echoed back; responses carry stable machine
 * codes so the Client can localize instead of receiving upstream details.
 */
import { ERRORS, MAX_BODY_BYTES } from './constants.js'

/** Error carrying an HTTP status and a stable plugin code. */
export class HttpError extends Error {
  /**
   * @param {string} code - stable code from `ERRORS`.
   * @param {number} status - HTTP status to answer.
   * @param {string} [message] - short, already-sanitized detail.
   */
  constructor(code, status, message) {
    super(message === undefined ? code : message)
    this.name = 'HttpError'
    this.code = code
    this.status = status
  }
}

/**
 * @param {unknown} value - candidate error.
 * @returns {value is HttpError} whether it is a plugin HTTP error.
 */
export function isHttpError(value) {
  return value instanceof HttpError
}

/**
 * Set standard no-store response headers.
 * @param {import('node:http').ServerResponse} res - response.
 */
function noStore(res) {
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
}

/**
 * Send a JSON response.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {number} status - HTTP status.
 * @param {unknown} payload - JSON-serializable payload.
 */
export function sendJson(res, status, payload) {
  if (res.headersSent) return
  const text = JSON.stringify(payload)
  noStore(res)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('content-length', String(Buffer.byteLength(text)))
  res.end(text)
}

/**
 * Send a stable error envelope.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {number} status - HTTP status.
 * @param {string} code - stable plugin code.
 * @param {string} [message] - safe short detail.
 */
export function sendError(res, status, code, message) {
  sendJson(res, status, message === undefined ? { ok: false, code } : { ok: false, code, message })
}

/**
 * Answer a wrong method with the Allow header.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {string} allow - comma-separated allowed methods.
 */
export function methodNotAllowed(res, allow) {
  if (!res.headersSent) {
    res.setHeader('allow', allow)
    sendError(res, 405, ERRORS.METHOD_NOT_ALLOWED)
  }
}

/**
 * Reject an unauthenticated or untrusted request through the composition's
 * connection fence. The route owner must call this first.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {object|undefined} connection - DSH connection service.
 * @returns {boolean} true when the request was already answered.
 */
export function rejectUntrusted(req, res, connection) {
  // Fail closed: a composition whose connection service lacks the fence (for
  // example a version-drift or alternate carrier) must never let requests
  // through as if they were authenticated.
  if (connection === undefined || typeof connection.requestRejection !== 'function') {
    sendError(res, 503, ERRORS.UNAUTHORIZED)
    return true
  }
  let rejection
  try {
    rejection = connection.requestRejection(req)
  } catch {
    rejection = 403
  }
  if (rejection === undefined) return false
  if (!res.headersSent) {
    res.statusCode = rejection
    res.end()
  }
  return true
}

/**
 * Read a bounded request body.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {number} [limit] - maximum bytes.
 * @returns {Promise<string>} UTF-8 text.
 */
export async function readBody(req, limit = MAX_BODY_BYTES) {
  const declared = req.headers['content-length']
  if (declared !== undefined) {
    const length = Number(declared)
    if (!Number.isFinite(length) || length < 0) throw new HttpError(ERRORS.BAD_REQUEST, 400)
    if (length > limit) {
      req.resume()
      throw new HttpError(ERRORS.PAYLOAD_TOO_LARGE, 413)
    }
  }
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > limit) {
      req.resume()
      throw new HttpError(ERRORS.PAYLOAD_TOO_LARGE, 413)
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Read and parse a JSON object body. The media type must be exactly
 * `application/json` (parameters such as charset are allowed).
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {number} [limit] - maximum bytes.
 * @returns {Promise<Record<string, unknown>>} parsed plain object.
 */
export async function readJsonObject(req, limit = MAX_BODY_BYTES) {
  const essence = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (essence !== 'application/json') {
    req.resume()
    throw new HttpError(ERRORS.UNSUPPORTED_MEDIA_TYPE, 415)
  }
  const text = await readBody(req, limit)
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new HttpError(ERRORS.BAD_REQUEST, 400)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(ERRORS.BAD_REQUEST, 400)
  }
  return value
}

/**
 * Strip control characters and cap a message so a diagnostic can be shown
 * without echoing arbitrary upstream content.
 * @param {unknown} value - candidate message.
 * @param {number} [max] - maximum length.
 * @returns {string} safe text.
 */
export function safeMessage(value, max = 300) {
  if (value === undefined || value === null) return ''
  const text = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * Run a route handler and turn thrown errors into stable responses.
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>|void} handler - handler.
 * @param {(error: unknown) => void} [onError] - sanitized host logger.
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>} wrapped handler.
 */
export function guarded(handler, onError) {
  return async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) {
      if (res.headersSent) {
        res.destroy()
        return
      }
      if (isHttpError(error)) {
        // Only the stable code crosses the wire; internal service text and
        // upstream details stay Host-side.
        sendError(res, error.status, error.code)
        return
      }
      onError?.(error)
      sendError(res, 500, ERRORS.INTERNAL)
    }
  }
}
