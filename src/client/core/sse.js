import React from 'react'
import { API } from './api.js'

const { useEffect, useRef } = React

/**
 * Parse a Server-Sent Events `data` payload safely.
 */
export function parseSseData(event) {
  try {
    return JSON.parse(event?.data || '{}')
  } catch {
    return null
  }
}

/**
 * Subscribe to a JSON SSE endpoint with exponential backoff (2s -> 15s) and clean teardown.
 */
export function useEventSource({ url, enabled = true, handlers, onDisabled }) {
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers
  const onDisabledRef = useRef(onDisabled)
  onDisabledRef.current = onDisabled

  useEffect(() => {
    if (!enabled) {
      onDisabledRef.current?.()
      return undefined
    }
    if (typeof EventSource === 'undefined') return undefined

    let es = null
    let closed = false
    let retryTimer = null
    let retryDelay = 2000

    function connect() {
      if (closed) return
      const fullUrl = url.startsWith('http') || url.startsWith(API)
        ? url
        : `${API}${url.startsWith('/') ? '' : '/'}${url}`
      es = new EventSource(fullUrl)

      const map = handlersRef.current || {}
      for (const eventName of Object.keys(map)) {
        es.addEventListener(eventName, (ev) => {
          const data = parseSseData(ev)
          if (data == null) return
          if (eventName === 'init' || eventName === 'ping') retryDelay = 2000
          handlersRef.current?.[eventName]?.(data, ev)
        })
      }

      es.onerror = () => {
        if (closed) return
        try { es?.close() } catch {}
        es = null
        if (retryTimer) clearTimeout(retryTimer)
        retryTimer = setTimeout(connect, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 15000)
      }
    }

    connect()

    return () => {
      closed = true
      if (retryTimer) clearTimeout(retryTimer)
      try { es?.close() } catch {}
      es = null
    }
  }, [url, enabled])
}
