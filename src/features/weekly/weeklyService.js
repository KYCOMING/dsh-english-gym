import crypto from 'node:crypto'
import { HttpError } from '#core/errors.js'
import { hasLlm } from '#core/llm.js'
import { patchSettings, readSettings } from '#features/settings/settingsRepo.js'
import { normalizeSettings } from '#features/settings/settingsService.js'
import { aggregateWeeklyData } from './weeklyAggregate.js'
import { analyzeWeeklyData, buildFallbackHeadline, renderWeeklyMarkdown } from './weeklyAnalyze.js'
import {
  clearWeeklyReports,
  countUnreadWeeklyReports,
  deleteWeeklyReport,
  getLatestWeeklyReport,
  getWeeklyReport,
  getWeeklySubscription,
  insertWeeklyReport,
  listWeeklyReports,
  markWeeklyReportsRead,
  saveWeeklySubscription,
  updateWeeklyReport,
} from './weeklyRepo.js'
import {
  createScheduleAdapter,
  isScheduleNotFound,
  resolveAnchorParts,
} from './weeklySchedule.js'

export { resolveAnchorParts }

function compactWeeklySummary(report) {
  if (!report) return null
  return {
    id: report.id,
    trigger: report.trigger,
    startDay: report.startDay,
    endDay: report.endDay,
    aiStatus: report.aiStatus,
    headline: report.headline,
    seen: Boolean(report.seen),
    createdAt: report.createdAt,
  }
}

/**
 * Learning weekly report domain service backed directly by DSH's built-in
 * `@deepseek-ai/dsh-schedule` service (`ctx.get('schedule')`).
 * Emits domain events via `subscribe(fn)` without touching HTTP/SSE directly.
 */
export function createWeeklyService({ ctx, conf, dir, getReasoningEffort, nowFn = () => Date.now() }) {
  const listeners = new Set()
  const schedule = createScheduleAdapter(ctx)
  let generating = false
  let inflightGenerate = null
  let closed = false
  let lastSyncedTask = null

  function emit(eventName, payload) {
    for (const fn of Array.from(listeners)) {
      try {
        fn(eventName, payload)
      } catch {
        /* listener errors must not break service execution */
      }
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  const resolveReasoningEffort = () => {
    try {
      if (typeof getReasoningEffort === 'function') return getReasoningEffort()
    } catch {
      /* ignore */
    }
    return normalizeSettings(readSettings(dir)).reasoningEffort
  }

  function syncSettingsFlag(enabled) {
    const cur = Boolean(readSettings(dir).weeklyReport)
    if (cur === Boolean(enabled)) return
    patchSettings(dir, { weeklyReport: Boolean(enabled) })
  }

  function buildQuickSummary(extra = {}) {
    const sub = getWeeklySubscription(dir)
    const unread = countUnreadWeeklyReports(dir)
    const latest = compactWeeklySummary(getLatestWeeklyReport(dir))
    const cached =
      lastSyncedTask && sub.enabled && sub.scheduleId && lastSyncedTask.scheduleId === sub.scheduleId
        ? lastSyncedTask
        : null
    const dshStatus = extra.dshStatus || (cached && cached.status) || (sub.enabled ? 'active' : 'off')
    const lastDeliveryAt =
      extra.lastDeliveryAt !== undefined
        ? extra.lastDeliveryAt
        : cached
          ? cached.lastDeliveryAt
          : null
    return {
      enabled: Boolean(sub.enabled),
      generating,
      unread,
      scheduleId: sub.scheduleId || '',
      targetSessionId: sub.targetSessionId || '',
      anchorAt: sub.anchorAt,
      timeZone: sub.timeZone || '',
      weekday: sub.weekday,
      time: sub.time || '',
      lastGeneratedAt: sub.lastGeneratedAt,
      dshStatus,
      lastDeliveryAt,
      latest,
    }
  }

  async function syncScheduleState() {
    const sub = getWeeklySubscription(dir)
    if (!sub.enabled || !sub.scheduleId) {
      return { sub, dshTask: null }
    }
    if (!schedule.getOptional()) {
      return { sub, dshTask: null }
    }
    try {
      const viewRes = await schedule.view(sub.scheduleId)
      if (!viewRes || isScheduleNotFound(viewRes)) {
        lastSyncedTask = null
        const cleared = saveWeeklySubscription(dir, {
          ...sub,
          enabled: false,
          scheduleId: '',
          targetSessionId: '',
        })
        syncSettingsFlag(false)
        const summary = buildQuickSummary({ dshStatus: 'off' })
        emit('subscription', summary)
        return { sub: cleared, dshTask: null }
      }

      const targetSessionId =
        (viewRes.target && typeof viewRes.target.sessionId === 'string' && viewRes.target.sessionId) ||
        sub.targetSessionId ||
        ''
      const nextTime = typeof viewRes.time === 'string' && viewRes.time ? viewRes.time.slice(0, 8) : sub.time
      const nextZone = typeof viewRes.timeZone === 'string' && viewRes.timeZone ? viewRes.timeZone : sub.timeZone
      const nextWeekday =
        Array.isArray(viewRes.weekdays) && Number.isInteger(viewRes.weekdays[0]) ? viewRes.weekdays[0] : sub.weekday

      let updatedSub = sub
      if (
        targetSessionId !== sub.targetSessionId ||
        nextTime !== sub.time ||
        nextZone !== sub.timeZone ||
        nextWeekday !== sub.weekday
      ) {
        updatedSub = saveWeeklySubscription(dir, {
          ...sub,
          targetSessionId,
          time: nextTime,
          timeZone: nextZone,
          weekday: nextWeekday,
        })
      }

      const dshTask = {
        id: viewRes.id,
        status: viewRes.status || 'active',
        time: nextTime,
        timeZone: nextZone,
        weekdays: Array.isArray(viewRes.weekdays) ? viewRes.weekdays : nextWeekday ? [nextWeekday] : [],
        targetSessionId,
        lastDelivery: viewRes.lastDelivery || null,
        updatedAt: viewRes.updatedAt || null,
      }
      lastSyncedTask = {
        scheduleId: updatedSub.scheduleId,
        status: dshTask.status,
        lastDeliveryAt: (dshTask.lastDelivery && dshTask.lastDelivery.deliveredAt) || null,
      }
      return { sub: updatedSub, dshTask }
    } catch {
      return { sub, dshTask: null }
    }
  }

  async function subscribeSchedule({ syncSetting = true } = {}) {
    schedule.requireService()
    const current = getWeeklySubscription(dir)

    if (current.enabled && current.scheduleId) {
      try {
        const existing = await schedule.view(current.scheduleId)
        if (existing && !isScheduleNotFound(existing)) {
          if (existing.status === 'active') {
            if (syncSetting) syncSettingsFlag(true)
            return await getStatus({ sync: true })
          }
          await schedule.deleteById(current.scheduleId, { ignoreNotFound: true }).catch(() => {})
        }
      } catch {
        /* proceed to recreate */
      }
    }

    const nowDate = new Date(nowFn())
    const anchorAt = nowDate.toISOString()
    const { created, timeZone, weekday, time } = await schedule.createWeekly(nowDate)

    const targetSessionId =
      (created && created.target && typeof created.target.sessionId === 'string' && created.target.sessionId) || ''

    const createdScheduleId = String((created && created.id) || '')
    saveWeeklySubscription(dir, {
      ...current,
      enabled: true,
      scheduleId: createdScheduleId,
      targetSessionId,
      anchorAt,
      timeZone,
      weekday,
      time,
    })
    lastSyncedTask = createdScheduleId
      ? {
          scheduleId: createdScheduleId,
          status: (created && created.status) || 'active',
          lastDeliveryAt: (created && created.lastDelivery && created.lastDelivery.deliveredAt) || null,
        }
      : null
    if (syncSetting) syncSettingsFlag(true)

    const status = await getStatus({ sync: false, dshTask: created })
    emit('subscription', status)
    return status
  }

  async function unsubscribeSchedule({ syncSetting = true } = {}) {
    const current = getWeeklySubscription(dir)
    if (current.scheduleId) {
      await schedule.deleteById(current.scheduleId, { ignoreNotFound: true })
    }

    lastSyncedTask = null
    saveWeeklySubscription(dir, {
      ...current,
      enabled: false,
      scheduleId: '',
      targetSessionId: '',
    })
    if (syncSetting) syncSettingsFlag(false)

    const status = await getStatus({ sync: false })
    emit('subscription', status)
    return status
  }

  async function setSubscribed(enabled, opts) {
    return enabled ? subscribeSchedule(opts) : unsubscribeSchedule(opts)
  }

  async function getStatus({ sync = true, dshTask = null } = {}) {
    let syncedTask = dshTask
    if (sync && !syncedTask) {
      const synced = await syncScheduleState()
      syncedTask = synced.dshTask
    }
    const lastDeliveryAt =
      syncedTask && syncedTask.lastDelivery && syncedTask.lastDelivery.deliveredAt
        ? syncedTask.lastDelivery.deliveredAt
        : null
    const dshStatus = syncedTask
      ? syncedTask.status || 'active'
      : getWeeklySubscription(dir).enabled
        ? 'active'
        : 'off'
    return {
      ...buildQuickSummary({ dshStatus, lastDeliveryAt }),
      dshTask: syncedTask,
    }
  }

  async function generateReport({ trigger = 'manual', days = 7 } = {}) {
    if (inflightGenerate) return inflightGenerate

    const normTrigger = trigger === 'scheduled' ? 'scheduled' : 'manual'
    const safeDays = Math.max(1, Math.min(31, Math.trunc(Number(days) || 7)))

    const job = (async () => {
      await Promise.resolve()
      generating = true
      emit('generating', { generating: true, trigger: normTrigger })
      try {
        const endMs = nowFn()
        const stats = aggregateWeeklyData(dir, { endMs, days: safeDays })

        if (!stats.overview || stats.overview.totalActions === 0) {
          return {
            ok: true,
            empty: true,
            trigger: normTrigger,
            period: stats.period,
            message: `近 ${safeDays} 天暂无单词训练、短语训练或口语伴随记录，继续保持日常练习后即可生成周报。`,
            status: buildQuickSummary(),
          }
        }

        let ai = null
        let aiStatus = 'fallback'
        let headline = buildFallbackHeadline(stats)
        if (hasLlm(ctx)) {
          try {
            ai = await analyzeWeeklyData(ctx, conf, stats, {
              reasoningEffort: resolveReasoningEffort(),
            })
            aiStatus = 'ready'
            headline = ai.headline || headline
          } catch (err) {
            console.warn('[english-gym] weekly AI analysis fallback:', (err && err.message) || String(err))
          }
        }

        const createdAt = new Date(endMs).toISOString()
        const reportId = `weekly-${crypto.randomUUID()}`
        const saved = insertWeeklyReport(dir, {
          id: reportId,
          trigger: normTrigger,
          periodStart: stats.period.startAt,
          periodEnd: stats.period.endAt,
          startDay: stats.period.startDay,
          endDay: stats.period.endDay,
          aiStatus,
          headline,
          seen: normTrigger === 'manual' ? 1 : 0,
          createdAt,
          updatedAt: createdAt,
          payload: {
            version: 1,
            trigger: normTrigger,
            period: stats.period,
            stats,
            ai,
            aiStatus,
            headline,
          },
        })

        const curSub = getWeeklySubscription(dir)
        saveWeeklySubscription(dir, { ...curSub, lastGeneratedAt: createdAt })

        const status = buildQuickSummary()
        emit('report', {
          report: saved,
          unread: status.unread,
          latest: status.latest,
          generating: false,
        })

        return {
          ok: true,
          empty: false,
          report: saved,
          markdown: renderWeeklyMarkdown(saved),
          status,
        }
      } finally {
        generating = false
        if (inflightGenerate === job) inflightGenerate = null
        if (!closed) {
          emit('generating', { generating: false })
        }
      }
    })()

    inflightGenerate = job
    return job
  }

  async function enrichReport(reportUuid) {
    const id = typeof reportUuid === 'string' ? reportUuid.trim() : ''
    if (!id) throw new HttpError(400, '缺少周报 ID')
    const existing = getWeeklyReport(dir, id)
    if (!existing) throw new HttpError(404, '周报不存在')
    if (existing.aiStatus === 'ready' && existing.ai) {
      return { ok: true, report: existing, cached: true }
    }
    if (!hasLlm(ctx)) {
      throw new HttpError(503, '当前未配置可用模型服务，暂时无法补全 AI 复盘')
    }

    const ai = await analyzeWeeklyData(ctx, conf, existing.stats, {
      reasoningEffort: resolveReasoningEffort(),
    })
    const headline = ai.headline || existing.headline
    const updated = updateWeeklyReport(dir, id, {
      aiStatus: 'ready',
      headline,
      payload: {
        version: existing.version || 1,
        trigger: existing.trigger,
        period: existing.period,
        stats: existing.stats,
        ai,
        aiStatus: 'ready',
        headline,
      },
    })

    const status = buildQuickSummary()
    emit('report', {
      report: updated,
      unread: status.unread,
      latest: status.latest,
      generating,
    })

    return { ok: true, report: updated, cached: false }
  }

  async function listReports({ limit = 20, sync = true } = {}) {
    const status = await getStatus({ sync })
    const reports = listWeeklyReports(dir, { limit })
    return {
      reports,
      unread: status.unread,
      generating: status.generating,
      status,
    }
  }

  function getReportById(reportUuid) {
    const id = typeof reportUuid === 'string' ? reportUuid.trim() : ''
    if (!id) throw new HttpError(400, '缺少周报 ID')
    const report = getWeeklyReport(dir, id)
    if (!report) throw new HttpError(404, '周报不存在')
    return { report }
  }

  function markRead({ id = '' } = {}) {
    const changed = markWeeklyReportsRead(dir, { id })
    const summary = buildQuickSummary()
    if (changed > 0) {
      emit('read', { unread: summary.unread, latest: summary.latest })
    }
    return { ok: true, changed, ...summary }
  }

  function removeReport(reportUuid) {
    const deleted = deleteWeeklyReport(dir, reportUuid)
    const summary = buildQuickSummary()
    if (deleted) {
      emit('cleared', { unread: summary.unread, latest: summary.latest })
    }
    return { ok: true, deleted, ...summary }
  }

  function clearAll() {
    const removed = clearWeeklyReports(dir)
    const summary = buildQuickSummary()
    if (removed > 0) {
      emit('cleared', { unread: summary.unread, latest: summary.latest })
    }
    return { ok: true, removed, ...summary }
  }

  function notifyCleared() {
    const summary = buildQuickSummary()
    emit('cleared', { unread: summary.unread, latest: summary.latest })
  }

  function isWeeklySession(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!sid) return false
    const sub = getWeeklySubscription(dir)
    return Boolean(sub.targetSessionId && sub.targetSessionId === sid)
  }

  function close() {
    closed = true
    listeners.clear()
  }

  return {
    subscribe: subscribeSchedule,
    unsubscribe: unsubscribeSchedule,
    setSubscribed,
    getStatus,
    getQuickSummary: buildQuickSummary,
    syncScheduleState,
    generateReport,
    enrichReport,
    listReports,
    getReport: getReportById,
    markRead,
    removeReport,
    clearAll,
    notifyCleared,
    isWeeklySession,
    onEvent: subscribe,
    close,
  }
}
