import crypto from 'node:crypto'
import {
  clearWeeklyReports,
  countUnreadWeeklyReports,
  dayKey,
  deleteWeeklyReport,
  getLatestWeeklyReport,
  getWeeklyReport,
  getWeeklySubscription,
  insertWeeklyReport,
  listWeeklyReports,
  loadState,
  markWeeklyReportsRead,
  saveState,
  saveWeeklySubscription,
  updateWeeklyReport,
} from '../../core/store.js'
import { hasLlm } from '../../core/llm.js'
import { sendSse, startSse } from '../../host/http.js'
import { normalizeSettings } from '../settings/service.js'
import { aggregateWeeklyData, DAY_MS } from './aggregate.js'
import { analyzeWeeklyData, buildFallbackHeadline, renderWeeklyMarkdown } from './analyze.js'

const SSE_HEARTBEAT_MS = 25_000
const IANA_ZONE_RE = /^(?:UTC|[A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*)$/

export const WEEKLY_SCHEDULE_TITLE = 'English Gym 学习周报'
export const WEEKLY_SCHEDULE_PROMPT =
  '请立即调用 english_weekly_report 工具（参数 {"trigger":"scheduled"}）生成用户最近 7 天的英语学习周报。\n' +
  '- 若工具返回 empty: true，请用一句简洁友好的中文告知用户近 7 天暂无练习记录，期待下周一起打卡。\n' +
  '- 若工具返回周报内容，请直接以清晰易读的 Markdown 排版呈现工具返回的周报要点与下周行动建议，并提示可在 English Gym 面板「看板 → 学习周报」查看图表与历史归档。'

const WEEKDAY_MAP = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
}

export function resolveAnchorParts(date = new Date()) {
  const rawZone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
      return 'UTC'
    }
  })()
  const timeZone = IANA_ZONE_RE.test(rawZone) ? rawZone : 'UTC'

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)

  const getPart = (type) => {
    const found = parts.find((p) => p.type === type)
    return found ? found.value : ''
  }

  const hh = getPart('hour').padStart(2, '0')
  const mm = getPart('minute').padStart(2, '0')
  const ss = getPart('second').padStart(2, '0')
  const weekday = WEEKDAY_MAP[getPart('weekday')] || ((date.getDay() + 6) % 7) + 1
  return {
    timeZone,
    weekday,
    time: `${hh === '24' ? '00' : hh}:${mm}:${ss}`,
  }
}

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

function isNotFoundResult(res) {
  if (!res || typeof res !== 'object') return false
  return res.code === 'schedule_not_found'
}

/**
 * Learning weekly report service backed directly by DSH's built-in
 * `@deepseek-ai/dsh-schedule` service (`ctx.get('schedule')`).
 */
export function createWeeklyService({ ctx, conf, dir, getReasoningEffort, nowFn = () => Date.now() }) {
  const sseClients = new Set()
  let generating = false
  let inflightGenerate = null
  let closed = false

  const resolveReasoningEffort = () => {
    try {
      if (typeof getReasoningEffort === 'function') return getReasoningEffort()
    } catch {
      /* ignore */
    }
    return normalizeSettings(loadState(dir).settings).reasoningEffort
  }

  function resolveScheduleService() {
    const svc = ctx && typeof ctx.get === 'function' ? ctx.get('schedule') : null
    if (
      !svc ||
      typeof svc.create !== 'function' ||
      typeof svc.edit !== 'function' ||
      typeof svc.view !== 'function'
    ) {
      const err = new Error('当前 DSH 环境未启用内置定时任务服务（schedule），无法开启周报订阅。')
      err.status = 503
      throw err
    }
    return svc
  }

  function syncSettingsFlag(enabled) {
    const state = loadState(dir)
    const cur = Boolean(state.settings && state.settings.weeklyReport)
    if (cur === Boolean(enabled)) return
    state.settings = { ...(state.settings || {}), weeklyReport: Boolean(enabled) }
    saveState(dir, state)
  }

  function broadcast(eventName, payload) {
    for (const client of Array.from(sseClients)) {
      if (client.closed || client.res.writableEnded || client.res.destroyed) {
        cleanupClient(client)
        continue
      }
      try {
        sendSse(client.res, eventName, payload)
      } catch {
        cleanupClient(client)
      }
    }
  }

  function cleanupClient(client) {
    if (!client || client.closed) return
    client.closed = true
    sseClients.delete(client)
    if (client.heartbeat) {
      clearInterval(client.heartbeat)
      client.heartbeat = null
    }
    if (!client.res.writableEnded && !client.res.destroyed) {
      try {
        client.res.end()
      } catch {
        /* ignore */
      }
    }
  }

  function buildQuickSummary(extra = {}) {
    const sub = getWeeklySubscription(dir)
    const unread = countUnreadWeeklyReports(dir)
    const latest = compactWeeklySummary(getLatestWeeklyReport(dir))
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
      dshStatus: extra.dshStatus || (sub.enabled ? 'active' : 'off'),
      lastDeliveryAt: extra.lastDeliveryAt || null,
      latest,
    }
  }

  async function syncScheduleState() {
    const sub = getWeeklySubscription(dir)
    if (!sub.enabled || !sub.scheduleId) {
      return { sub, dshTask: null }
    }
    const svc = ctx && typeof ctx.get === 'function' ? ctx.get('schedule') : null
    if (!svc || typeof svc.view !== 'function') {
      return { sub, dshTask: null }
    }
    try {
      const viewRes = await svc.view({ id: sub.scheduleId })
      if (!viewRes || isNotFoundResult(viewRes)) {
        const cleared = saveWeeklySubscription(dir, {
          ...sub,
          enabled: false,
          scheduleId: '',
          targetSessionId: '',
        })
        syncSettingsFlag(false)
        const summary = buildQuickSummary({ dshStatus: 'off' })
        broadcast('subscription', summary)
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
      return { sub: updatedSub, dshTask }
    } catch {
      return { sub, dshTask: null }
    }
  }

  async function subscribe() {
    const svc = resolveScheduleService()
    const current = getWeeklySubscription(dir)

    if (current.enabled && current.scheduleId) {
      try {
        const existing = await svc.view({ id: current.scheduleId })
        if (existing && !isNotFoundResult(existing)) {
          if (existing.status === 'active') {
            syncSettingsFlag(true)
            return await getStatus({ sync: true })
          }
          // Replace paused/ended task with a fresh 7-day anchor from now.
          await svc.edit({ id: current.scheduleId, action: 'delete' }).catch(() => {})
        }
      } catch {
        /* proceed to recreate */
      }
    }

    const nowDate = new Date(nowFn())
    const anchorAt = nowDate.toISOString()
    const { timeZone, weekday, time } = resolveAnchorParts(nowDate)

    const created = await svc.create({
      title: WEEKLY_SCHEDULE_TITLE,
      prompt: WEEKLY_SCHEDULE_PROMPT,
      timing: {
        kind: 'weekly',
        weekly: {
          time,
          time_zone: timeZone,
          weekdays: [weekday],
        },
      },
      target: {
        kind: 'new_once',
      },
    })

    const targetSessionId =
      (created && created.target && typeof created.target.sessionId === 'string' && created.target.sessionId) || ''

    saveWeeklySubscription(dir, {
      ...current,
      enabled: true,
      scheduleId: String((created && created.id) || ''),
      targetSessionId,
      anchorAt,
      timeZone,
      weekday,
      time,
    })
    syncSettingsFlag(true)

    const status = await getStatus({ sync: false, dshTask: created })
    broadcast('subscription', status)
    return status
  }

  async function unsubscribe() {
    const current = getWeeklySubscription(dir)
    if (current.scheduleId) {
      const svc = ctx && typeof ctx.get === 'function' ? ctx.get('schedule') : null
      if (svc && typeof svc.edit === 'function') {
        try {
          await svc.edit({ id: current.scheduleId, action: 'delete' })
        } catch (err) {
          const msg = String((err && err.message) || '')
          if (!/not[_\s-]*found/i.test(msg)) {
            throw err
          }
        }
      }
    }

    saveWeeklySubscription(dir, {
      ...current,
      enabled: false,
      scheduleId: '',
      targetSessionId: '',
    })
    syncSettingsFlag(false)

    const status = await getStatus({ sync: false })
    broadcast('subscription', status)
    return status
  }

  async function setSubscribed(enabled) {
    return enabled ? subscribe() : unsubscribe()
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
      broadcast('generating', { generating: true, trigger: normTrigger })
      try {
        const endMs = nowFn()
        const startMs = endMs - safeDays * DAY_MS
        const stats = aggregateWeeklyData(dir, { startMs, endMs, days: safeDays })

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
        broadcast('report', {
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
          broadcast('generating', { generating: false })
        }
      }
    })()

    inflightGenerate = job
    return job
  }

  async function enrichReport(reportUuid) {
    const id = typeof reportUuid === 'string' ? reportUuid.trim() : ''
    if (!id) {
      const err = new Error('缺少周报 ID')
      err.status = 400
      throw err
    }
    const existing = getWeeklyReport(dir, id)
    if (!existing) {
      const err = new Error('周报不存在')
      err.status = 404
      throw err
    }
    if (existing.aiStatus === 'ready' && existing.ai) {
      return { ok: true, report: existing, cached: true }
    }
    if (!hasLlm(ctx)) {
      const err = new Error('当前未配置可用模型服务，暂时无法补全 AI 复盘')
      err.status = 503
      throw err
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
    broadcast('report', {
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
    if (!id) {
      const err = new Error('缺少周报 ID')
      err.status = 400
      throw err
    }
    const report = getWeeklyReport(dir, id)
    if (!report) {
      const err = new Error('周报不存在')
      err.status = 404
      throw err
    }
    return { report }
  }

  function markRead({ id = '' } = {}) {
    const changed = markWeeklyReportsRead(dir, { id })
    const summary = buildQuickSummary()
    if (changed > 0) {
      broadcast('read', { unread: summary.unread, latest: summary.latest })
    }
    return { ok: true, changed, ...summary }
  }

  function removeReport(reportUuid) {
    const deleted = deleteWeeklyReport(dir, reportUuid)
    const summary = buildQuickSummary()
    if (deleted) {
      broadcast('cleared', { unread: summary.unread, latest: summary.latest })
    }
    return { ok: true, deleted, ...summary }
  }

  function clearAll() {
    const removed = clearWeeklyReports(dir)
    const summary = buildQuickSummary()
    if (removed > 0) {
      broadcast('cleared', { unread: summary.unread, latest: summary.latest })
    }
    return { ok: true, removed, ...summary }
  }

  function notifyCleared() {
    const summary = buildQuickSummary()
    broadcast('cleared', { unread: summary.unread, latest: summary.latest })
  }

  function isWeeklySession(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!sid) return false
    const sub = getWeeklySubscription(dir)
    return Boolean(sub.targetSessionId && sub.targetSessionId === sid)
  }

  function attachSse(req, res) {
    startSse(res)
    const client = {
      res,
      heartbeat: null,
      closed: false,
    }
    sseClients.add(client)

    sendSse(res, 'init', buildQuickSummary())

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
    }, SSE_HEARTBEAT_MS)
    if (typeof client.heartbeat.unref === 'function') client.heartbeat.unref()

    const onClose = () => cleanupClient(client)
    if (typeof res.on === 'function') res.on('close', onClose)
    if (req && typeof req.on === 'function') req.on('close', onClose)
  }

  function close() {
    closed = true
    for (const client of Array.from(sseClients)) {
      cleanupClient(client)
    }
  }

  return {
    subscribe,
    unsubscribe,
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
    attachSse,
    close,
  }
}
