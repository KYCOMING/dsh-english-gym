import { useCallback, useEffect, useState } from 'react'
import { API, api } from '../../core/api.js'
import { store, useShared } from '../../core/store.js'

function parseSseData(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

const WEEKDAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']

export function formatScheduleLabel(weekly) {
  if (!weekly || !weekly.enabled) return '未订阅'
  const wd = WEEKDAY_NAMES[weekly.weekday] || '每周'
  const t = weekly.time ? String(weekly.time).slice(0, 5) : ''
  const prefix = wd === '每周' ? '每周' : '每' + wd
  return t ? prefix + ' ' + t : prefix
}

export function formatDshStatusLabel(dshStatus) {
  if (dshStatus === 'paused') return '已在 DSH 中暂停'
  if (dshStatus === 'ended') return 'DSH 任务已结束'
  if (dshStatus === 'active') return 'DSH 定时任务运行中'
  return '未开启'
}

/**
 * Subscribe to the weekly report SSE stream while `settings.weeklyReport` is
 * enabled or unread weekly reports exist. Mounted once on `EnglishGymPill`.
 */
export function useWeeklySubscription() {
  const shared = useShared()
  const enabled = Boolean(shared.settings && shared.settings.weeklyReport)
  const hasUnread = Number(shared.weekly && shared.weekly.unread) > 0

  useEffect(() => {
    if ((!enabled && !hasUnread) || typeof EventSource !== 'function') {
      store.setWeekly({ generating: false })
      return undefined
    }

    let es = null
    let retryTimer = null
    let disposed = false
    let retryDelay = 2000

    const applyPayload = (data) => {
      if (!data || typeof data !== 'object') return
      store.setWeekly({
        ...(typeof data.enabled === 'boolean' ? { enabled: data.enabled } : {}),
        ...(typeof data.generating === 'boolean' ? { generating: data.generating } : {}),
        ...(data.unread !== undefined ? { unread: Number(data.unread) || 0 } : {}),
        ...(data.scheduleId !== undefined ? { scheduleId: data.scheduleId || '' } : {}),
        ...(data.dshStatus !== undefined ? { dshStatus: data.dshStatus || 'off' } : {}),
        ...(data.weekday !== undefined ? { weekday: data.weekday || null } : {}),
        ...(data.time !== undefined ? { time: data.time || '' } : {}),
        ...(data.timeZone !== undefined ? { timeZone: data.timeZone || '' } : {}),
        ...(data.anchorAt !== undefined ? { anchorAt: data.anchorAt || null } : {}),
        ...(data.lastDeliveryAt !== undefined ? { lastDeliveryAt: data.lastDeliveryAt || null } : {}),
        ...(data.latest !== undefined ? { latest: data.latest } : {}),
      })
    }

    const connect = () => {
      if (disposed) return
      es = new EventSource(API + '/weekly/stream')

      es.addEventListener('init', (ev) => {
        retryDelay = 2000
        applyPayload(parseSseData(ev.data))
      })

      es.addEventListener('generating', (ev) => {
        const data = parseSseData(ev.data)
        if (!data) return
        store.setWeekly({ generating: Boolean(data.generating) })
      })

      es.addEventListener('report', (ev) => {
        retryDelay = 2000
        const data = parseSseData(ev.data)
        if (!data) return
        store.setWeekly({
          generating: Boolean(data.generating),
          unread: Number(data.unread) || 0,
          latest: data.latest !== undefined ? data.latest : null,
        })
        store.bumpWeeklyRev()
      })

      es.addEventListener('read', (ev) => {
        const data = parseSseData(ev.data)
        if (!data) return
        store.setWeekly({
          unread: Number(data.unread) || 0,
          ...(data.latest !== undefined ? { latest: data.latest } : {}),
        })
      })

      es.addEventListener('subscription', (ev) => {
        applyPayload(parseSseData(ev.data))
      })

      es.addEventListener('cleared', (ev) => {
        const data = parseSseData(ev.data)
        if (!data) return
        store.setWeekly({
          unread: Number(data.unread) || 0,
          latest: data.latest !== undefined ? data.latest : null,
        })
        store.bumpWeeklyRev()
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
  }, [enabled, hasUnread])
}

export function useWeeklyView({ open, active }) {
  const shared = useShared()
  const [reports, setReports] = useState([])
  const [selectedId, setSelectedId] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [enriching, setEnriching] = useState(false)
  const [subBusy, setSubBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const weeklyRev = (shared.weekly && shared.weekly.rev) || 0
  const unread = (shared.weekly && shared.weekly.unread) || 0

  const load = useCallback(async () => {
    setLoading((prev) => (reports.length ? prev : true))
    setError('')
    try {
      const res = await api('/weekly/reports?limit=24')
      const list = Array.isArray(res.reports) ? res.reports : []
      setReports(list)
      setSelectedId((prev) => (prev && list.some((r) => r.id === prev) ? prev : (list[0] && list[0].id) || ''))
      if (res.status) {
        store.setWeekly({
          ...res.status,
          unread: Number(res.unread) || 0,
          generating: Boolean(res.generating),
        })
      }
    } catch (e) {
      setError((e && e.message) || '加载周报失败')
    } finally {
      setLoading(false)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open || !active) return
    load()
  }, [open, active, weeklyRev, load])

  useEffect(() => {
    if (!open || !active || unread <= 0) return
    api('/weekly/read', {
      method: 'POST',
      body: JSON.stringify({}),
    })
      .then((res) => {
        store.setWeekly({
          unread: Number(res.unread) || 0,
          ...(res.latest !== undefined ? { latest: res.latest } : {}),
        })
        setReports((prev) => prev.map((r) => (r.seen ? r : { ...r, seen: true })))
      })
      .catch(() => {
        /* ignore */
      })
  }, [open, active, unread])

  const selected = reports.find((r) => r.id === selectedId) || reports[0] || null

  const generateManual = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await api('/weekly/generate', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      if (res.empty) {
        setNotice(res.message || '近 7 天暂无练习记录。')
        return
      }
      if (res.report) {
        setReports((prev) => [res.report, ...prev.filter((item) => item.id !== res.report.id)])
        setSelectedId(res.report.id)
      }
      if (res.status) store.setWeekly(res.status)
    } catch (e) {
      setError((e && e.message) || '生成周报失败')
    } finally {
      setBusy(false)
    }
  }

  const enrichCurrent = async () => {
    if (!selected || enriching) return
    setEnriching(true)
    setError('')
    try {
      const res = await api('/weekly/enrich', {
        method: 'POST',
        body: JSON.stringify({ id: selected.id }),
      })
      if (res.report) {
        setReports((prev) => prev.map((r) => (r.id === res.report.id ? res.report : r)))
      }
    } catch (e) {
      setError((e && e.message) || '补全 AI 复盘失败')
    } finally {
      setEnriching(false)
    }
  }

  const deleteReport = async (id) => {
    if (!id || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await api('/weekly/delete', {
        method: 'POST',
        body: JSON.stringify({ id }),
      })
      setReports((prev) => {
        const next = prev.filter((item) => item.id !== id)
        if (selectedId === id) setSelectedId((next[0] && next[0].id) || '')
        return next
      })
      store.setWeekly({
        unread: Number(res.unread) || 0,
        latest: res.latest !== undefined ? res.latest : null,
      })
    } catch (e) {
      setError((e && e.message) || '删除周报失败')
    } finally {
      setBusy(false)
    }
  }

  const toggleSubscription = async () => {
    if (subBusy) return
    const currentlyEnabled = Boolean(shared.weekly && shared.weekly.enabled)
    setSubBusy(true)
    setError('')
    setNotice('')
    try {
      const path = currentlyEnabled ? '/weekly/unsubscribe' : '/weekly/subscribe'
      const status = await api(path, { method: 'POST', body: JSON.stringify({}) })
      store.setWeekly(status)
    } catch (e) {
      setError((e && e.message) || '更新周报订阅失败')
    } finally {
      setSubBusy(false)
    }
  }

  return {
    weekly: shared.weekly,
    reports,
    selected,
    selectedId: (selected && selected.id) || '',
    setSelectedId,
    loading,
    busy,
    enriching,
    subBusy,
    error,
    notice,
    generateManual,
    enrichCurrent,
    deleteReport,
    toggleSubscription,
    refresh: load,
  }
}
