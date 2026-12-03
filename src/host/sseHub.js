import { sendSse, startSse } from './http.js'

const DEFAULT_HEARTBEAT_MS = 25_000

/**
 * Shared SSE client pool with heartbeat keep-alive, clean disconnect handling,
 * and broadcast helper for host push streams (`coach` and `weekly`).
 */
export function createSseHub({ heartbeatMs = DEFAULT_HEARTBEAT_MS } = {}) {
  const clients = new Set()

  function cleanupClient(client) {
    if (!client || client.closed) return
    client.closed = true
    clients.delete(client)
    if (client.heartbeat) {
      clearInterval(client.heartbeat)
      client.heartbeat = null
    }
    if (typeof client.onDisconnect === 'function') {
      try {
        client.onDisconnect()
      } catch {
        /* ignore disconnect hook errors */
      }
      client.onDisconnect = null
    }
    if (!client.res.writableEnded && !client.res.destroyed) {
      try {
        client.res.end()
      } catch {
        /* ignore */
      }
    }
  }

  function attach(req, res, { initialEvent = 'init', initialData, onDisconnect, meta = null } = {}) {
    startSse(res)
    const client = {
      res,
      heartbeat: null,
      closed: false,
      meta,
      onDisconnect: typeof onDisconnect === 'function' ? onDisconnect : null,
    }
    clients.add(client)

    if (initialData !== undefined) {
      sendSse(res, initialEvent, initialData)
    }

    client.heartbeat = setInterval(() => {
      if (client.closed || res.writableEnded || res.destroyed) {
        cleanupClient(client)
        return
      }
      try {
        res.write(': ping\n\n')
        if (typeof res.flush === 'function') res.flush()
      } catch {
        cleanupClient(client)
      }
    }, heartbeatMs)
    if (typeof client.heartbeat.unref === 'function') client.heartbeat.unref()

    const onClose = () => cleanupClient(client)
    if (typeof res.on === 'function') res.on('close', onClose)
    if (req && typeof req.on === 'function') req.on('close', onClose)

    return () => cleanupClient(client)
  }

  function broadcast(eventName, payload) {
    const isSelector = typeof payload === 'function'
    for (const client of Array.from(clients)) {
      if (client.closed || client.res.writableEnded || client.res.destroyed) {
        cleanupClient(client)
        continue
      }
      try {
        const data = isSelector ? payload(client.meta) : payload
        if (data === undefined) continue
        sendSse(client.res, eventName, data)
      } catch {
        cleanupClient(client)
      }
    }
  }

  function close() {
    for (const client of Array.from(clients)) {
      cleanupClient(client)
    }
  }

  return {
    attach,
    broadcast,
    close,
    size: () => clients.size,
  }
}
