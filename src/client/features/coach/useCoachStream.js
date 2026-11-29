import { useCallback, useEffect, useRef, useState } from 'react'
import { API, api } from '../../core/api.js'
import { store, useShared } from '../../core/store.js'

function parseSseData(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/**
 * Subscribe to the live coach SSE stream while `settings.liveCoach` is enabled.
 * Mounted once on `EnglishGymPill` so the composer pill stays live with zero polling.
 */
export function useCoachSubscription() {
  const shared = useShared()
  const enabled = Boolean(shared.settings && shared.settings.liveCoach)
  const sessionId = shared.sessionId || ''

  useEffect(() => {
    if (!enabled || typeof EventSource !== 'function') {
      store.setCoach({ analyzing: false })
      return undefined
    }

    let es = null
    let retryTimer = null
    let disposed = false
    let retryDelay = 2000

    const connect = () => {
      if (disposed) return
      const query = sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : ''
      es = new EventSource(API + '/coach/stream' + query)

      es.addEventListener('init', (ev) => {
        retryDelay = 2000
        const data = parseSseData(ev.data)
        if (!data) return
        store.setCoach({
          analyzing: Boolean(data.analyzing),
          unread: Number(data.unread) || 0,
          latest: data.latest !== undefined ? data.latest : null,
        })
      })

      es.addEventListener('analyzing', (ev) => {
        const data = parseSseData(ev.data)
        if (!data) return
        store.setCoach({ analyzing: Boolean(data.analyzing) })
      })

      es.addEventListener('entry', (ev) => {
        retryDelay = 2000
        const data = parseSseData(ev.data)
        if (!data) return
        store.setCoach({
          analyzing: false,
          unread: Number(data.unread) || 0,
          latest: data.latest || data.entry || null,
        })
        store.bumpCoachRev()
      })

      es.addEventListener('read', (ev) => {
        const data = parseSseData(ev.data)
        if (!data) return
        store.setCoach({
          unread: Number(data.unread) || 0,
          ...(data.latest !== undefined ? { latest: data.latest } : {}),
        })
      })

      es.addEventListener('cleared', (ev) => {
        const data = parseSseData(ev.data)
        if (!data) return
        store.setCoach({
          unread: Number(data.unread) || 0,
          latest: data.latest !== undefined ? data.latest : null,
        })
        store.bumpCoachRev()
      })

      es.onerror = () => {
        if (es) {
          es.close()
          es = null
        }
        if (disposed) return
        const wait = retryDelay
        retryDelay = Math.min(15000, retryDelay * 2)
        retryTimer = setTimeout(connect, wait)
      }
    }

    connect()

    return () => {
      disposed = true
      if (retryTimer) clearTimeout(retryTimer)
      if (es) {
        es.close()
        es = null
      }
    }
  }, [enabled, sessionId])
}

/**
 * Manage the coach timeline view inside the floating board's `口语` tab.
 */
export function useCoachFeed({ open, active, sessionId }) {
  const shared = useShared()
  const [scope, setScope] = useState(() => (sessionId ? 'session' : 'all'))
  const [modeFilter, setModeFilter] = useState('all')
  const [entries, setEntries] = useState([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const prevSidRef = useRef(sessionId)

  useEffect(() => {
    if (!prevSidRef.current && sessionId) {
      setScope('session')
    }
    prevSidRef.current = sessionId
  }, [sessionId])

  const effectiveScope = scope === 'session' && sessionId ? 'session' : 'all'
  const coachRev = (shared.coach && shared.coach.rev) || 0
  const unread = (shared.coach && shared.coach.unread) || 0
  const enabled = Boolean(shared.settings && shared.settings.liveCoach)
  const liveCoachMode = (shared.settings && shared.settings.liveCoachMode) || 'both'

  const load = useCallback(async () => {
    setLoading((prev) => (entries.length ? prev : true))
    setError('')
    try {
      const qs = new URLSearchParams({
        scope: effectiveScope,
        mode: modeFilter,
        limit: '60',
      })
      if (sessionId) qs.set('sessionId', sessionId)
      const res = await api('/coach/entries?' + qs.toString())
      setEntries(Array.isArray(res.entries) ? res.entries : [])
      store.setCoach({
        analyzing: Boolean(res.analyzing),
        unread: Number(res.unread) || 0,
        latest: res.latest !== undefined ? res.latest : null,
      })
      if (typeof res.enabled === 'boolean') {
        store.setSettings({
          liveCoach: res.enabled,
          ...(res.mode ? { liveCoachMode: res.mode } : {}),
        })
      }
    } catch (e) {
      setError((e && e.message) || '加载口语记录失败')
    } finally {
      setLoading(false)
    }
  }, [effectiveScope, modeFilter, sessionId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open || !active) return
    load()
  }, [open, active, coachRev, enabled, load])

  useEffect(() => {
    if (!open || !active || unread <= 0) return
    api('/coach/read', {
      method: 'POST',
      body: JSON.stringify({ sessionId, scope: 'all' }),
    })
      .then((res) => {
        store.setCoach({
          unread: Number(res.unread) || 0,
          ...(res.latest !== undefined ? { latest: res.latest } : {}),
        })
      })
      .catch(() => {
        /* ignore */
      })
  }, [open, active, unread, sessionId])

  const toggleEnabled = async (nextVal) => {
    if (busy) return
    const target = typeof nextVal === 'boolean' ? nextVal : !enabled
    setBusy(true)
    setError('')
    store.setSettings({ liveCoach: target })
    try {
      const res = await api('/settings', {
        method: 'POST',
        body: JSON.stringify({ liveCoach: target }),
      })
      if (res && res.settings) store.setSettings(res.settings)
    } catch (e) {
      store.setSettings({ liveCoach: !target })
      setError((e && e.message) || '更新口语伴随开关失败')
    } finally {
      setBusy(false)
    }
  }

  const setCoachMode = async (mode) => {
    if (busy || !mode || mode === liveCoachMode) return
    const prev = liveCoachMode
    setBusy(true)
    setError('')
    store.setSettings({ liveCoachMode: mode })
    try {
      const res = await api('/settings', {
        method: 'POST',
        body: JSON.stringify({ liveCoachMode: mode }),
      })
      if (res && res.settings) store.setSettings(res.settings)
    } catch (e) {
      store.setSettings({ liveCoachMode: prev })
      setError((e && e.message) || '切换监听方向失败')
    } finally {
      setBusy(false)
    }
  }

  const deleteItem = async (id) => {
    if (!id || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await api('/coach/delete', {
        method: 'POST',
        body: JSON.stringify({ id, sessionId }),
      })
      setEntries((prev) => prev.filter((item) => item.id !== id))
      store.setCoach({
        unread: Number(res.unread) || 0,
        latest: res.latest !== undefined ? res.latest : null,
      })
    } catch (e) {
      setError((e && e.message) || '删除失败')
    } finally {
      setBusy(false)
    }
  }

  const clearAll = async () => {
    if (busy || !entries.length) return
    setBusy(true)
    setError('')
    try {
      const res = await api('/coach/delete', {
        method: 'POST',
        body: JSON.stringify({ scope: effectiveScope, sessionId }),
      })
      setEntries([])
      store.setCoach({
        unread: Number(res.unread) || 0,
        latest: res.latest !== undefined ? res.latest : null,
      })
    } catch (e) {
      setError((e && e.message) || '清空失败')
    } finally {
      setBusy(false)
    }
  }

  return {
    scope: effectiveScope,
    setScope,
    modeFilter,
    setModeFilter,
    entries,
    loading,
    busy,
    error,
    enabled,
    liveCoachMode,
    analyzing: Boolean(shared.coach && shared.coach.analyzing),
    hasSession: Boolean(sessionId),
    toggleEnabled,
    setCoachMode,
    deleteItem,
    clearAll,
    refresh: load,
  }
}
