/**
 * Exact same-origin routes owned by the plugin.
 *
 * Every route is registered with DSH's `required` authentication policy, and
 * the admitted Peer must be the profile owner before the handler runs. The
 * handlers passed in own body parsing and business logic; this module only
 * enforces authentication/ownership, method selection, registration lifetime,
 * and error envelope shape.
 */
import {
  guarded,
  methodNotAllowed,
  sendError,
} from './http.js'
import { ERRORS } from './constants.js'

/**
 * @param {unknown} peer - Peer passed to an admitted WebServer route.
 * @returns {boolean} true only for the profile owner's Peer.
 */
function isOwnerPeer(peer) {
  return peer !== null
    && typeof peer === 'object'
    && peer.principal !== null
    && typeof peer.principal === 'object'
    && peer.principal.kind === 'owner'
}

/**
 * Register the plugin's exact routes on the DSH web server.
 * @param {object} ctx - Host plugin context.
 * @param {{
 *   onError: (error: unknown) => void,
 *   waitForReady?: () => Promise<void>,
 *   routes: Array<{ method: 'GET'|'POST', path: string, handler: (req: object, res: object) => Promise<void>|void }>,
 }} input - route table and error logger.
 * @returns {void}
 */
export function registerRoutes(ctx, { onError, waitForReady, routes }) {
  if (ctx === undefined || typeof ctx.webServer?.register !== 'function') {
    throw new Error('webServer service is unavailable')
  }
  for (const route of routes) {
    const wrapped = guarded(async (req, res, peer) => {
      // WebServer's `required` policy has already verified the session and
      // source. This second gate keeps the plugin's own read/write routes
      // unavailable to non-owner Peers such as LiveShare viewers, and fails
      // closed if a carrier ever reaches the handler without a Peer.
      if (!isOwnerPeer(peer)) {
        sendError(res, 403, ERRORS.FORBIDDEN)
        return
      }
      if (String(req.method ?? '').toUpperCase() !== route.method) {
        methodNotAllowed(res, route.method)
        return
      }
      if (typeof waitForReady === 'function') await waitForReady()
      await route.handler(req, res)
    }, onError)
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: route.path,
      auth: 'required',
      handler: wrapped,
    }), `opencode-go: ${route.method} ${route.path}`)
  }
}
