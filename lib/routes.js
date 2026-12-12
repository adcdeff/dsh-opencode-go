/**
 * Exact same-origin routes owned by the plugin.
 *
 * Every route is guarded by the DSH connection fence before its handler runs.
 * The handlers passed in own body parsing and business logic; this module only
 * enforces method selection, registration lifetime, and error envelope shape.
 */
import {
  guarded,
  methodNotAllowed,
  rejectUntrusted,
} from './http.js'

/**
 * Register the plugin's exact routes on the DSH web server.
 * @param {object} ctx - Host plugin context.
 * @param {{
 *   getConnection: () => object|undefined,
 *   onError: (error: unknown) => void,
 *   routes: Array<{ method: 'GET'|'POST', path: string, handler: (req: object, res: object) => Promise<void>|void }>,
 }} input - route table and live service lookup.
 * @returns {void}
 */
export function registerRoutes(ctx, { getConnection, onError, routes }) {
  if (ctx === undefined || typeof ctx.webServer?.register !== 'function') {
    throw new Error('webServer service is unavailable')
  }
  for (const route of routes) {
    const wrapped = guarded(async (req, res) => {
      if (rejectUntrusted(req, res, getConnection())) return
      if (String(req.method ?? '').toUpperCase() !== route.method) {
        methodNotAllowed(res, route.method)
        return
      }
      await route.handler(req, res)
    }, onError)
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: route.path,
      handler: wrapped,
    }), `opencode-go: ${route.method} ${route.path}`)
  }
}
