/**
 * Admit one HTTP request against the DSH Connection service.
 *
 * DSH 0.2.3+ authenticates a route before invoking its handler and passes the
 * admitted Peer as the third argument. DSH 0.2.2-rc.5 predates route-level
 * `auth` declarations: its WebRoute handler only receives `(req, res)`, so the
 * route must call `connection.admit()` itself. Keep both paths fail-closed.
 *
 * @returns {{ peer: object } | { rejection: number }}
 */
export function admitRequest(ctx, req, peer) {
  if (peer) return { peer }
  const connection = ctx && typeof ctx.get === 'function' ? ctx.get('connection') : null
  if (!connection || typeof connection.admit !== 'function') return { rejection: 401 }
  try {
    const admission = connection.admit(req)
    if (admission && admission.peer) return { peer: admission.peer }
    return { rejection: (admission && admission.rejection) || 401 }
  } catch {
    return { rejection: 401 }
  }
}
