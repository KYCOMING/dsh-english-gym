import { getDb, getMeta, safeJsonParse, upsertMeta } from '#core/db.js'

export function defaultWeeklySubscription() {
  return {
    enabled: false,
    scheduleId: '',
    targetSessionId: '',
    anchorAt: null,
    timeZone: '',
    weekday: null,
    time: '',
    lastGeneratedAt: null,
    updatedAt: null,
  }
}

export function getWeeklySubscription(dir) {
  const base = defaultWeeklySubscription()
  const parsed = getMeta(getDb(dir), 'weekly_subscription', null)
  if (!parsed || typeof parsed !== 'object') return base
  return {
    ...base,
    ...parsed,
    enabled: parsed.enabled === true,
    scheduleId: typeof parsed.scheduleId === 'string' ? parsed.scheduleId : '',
    targetSessionId: typeof parsed.targetSessionId === 'string' ? parsed.targetSessionId : '',
    anchorAt: typeof parsed.anchorAt === 'string' && parsed.anchorAt ? parsed.anchorAt : null,
    timeZone: typeof parsed.timeZone === 'string' ? parsed.timeZone : '',
    weekday: Number.isInteger(parsed.weekday) ? parsed.weekday : null,
    time: typeof parsed.time === 'string' ? parsed.time : '',
    lastGeneratedAt: typeof parsed.lastGeneratedAt === 'string' && parsed.lastGeneratedAt ? parsed.lastGeneratedAt : null,
    updatedAt: typeof parsed.updatedAt === 'string' && parsed.updatedAt ? parsed.updatedAt : null,
  }
}

export function saveWeeklySubscription(dir, sub) {
  const now = new Date().toISOString()
  const normalized = {
    ...defaultWeeklySubscription(),
    ...(sub && typeof sub === 'object' ? sub : {}),
    updatedAt: now,
  }
  upsertMeta(getDb(dir), 'weekly_subscription', normalized, now)
  return normalized
}

function mapWeeklyReportRow(row) {
  if (!row) return null
  const payload = safeJsonParse(row.payload_json, {})
  const body = payload && typeof payload === 'object' ? payload : {}
  return {
    ...body,
    id: row.report_uuid,
    seqId: row.id,
    trigger: row.trigger_kind || body.trigger || 'scheduled',
    periodStart: row.period_start,
    periodEnd: row.period_end,
    startDay: row.start_day,
    endDay: row.end_day,
    aiStatus: row.ai_status || body.aiStatus || 'ready',
    headline: row.headline || body.headline || '',
    seen: Boolean(row.seen),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function insertWeeklyReport(dir, report, maxKeep = 52) {
  const db = getDb(dir)
  const r = report && typeof report === 'object' ? report : {}
  const reportUuid = String(r.id || r.reportUuid || '')
  if (!reportUuid || !r.periodStart || !r.periodEnd || !r.startDay || !r.endDay) return null
  const now = typeof r.createdAt === 'string' && r.createdAt ? r.createdAt : new Date().toISOString()
  const updatedAt = typeof r.updatedAt === 'string' && r.updatedAt ? r.updatedAt : now
  const triggerKind = r.trigger === 'manual' ? 'manual' : 'scheduled'
  const aiStatus = r.aiStatus === 'fallback' ? 'fallback' : 'ready'
  const headline = String(r.headline || '')
  const payloadJson = JSON.stringify(r.payload && typeof r.payload === 'object' ? r.payload : {})
  const seenVal = r.seen ? 1 : 0

  const res = db
    .prepare(
      `INSERT INTO weekly_reports (
         report_uuid, trigger_kind, period_start, period_end, start_day, end_day,
         ai_status, headline, payload_json, seen, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      reportUuid,
      triggerKind,
      String(r.periodStart),
      String(r.periodEnd),
      String(r.startDay),
      String(r.endDay),
      aiStatus,
      headline,
      payloadJson,
      seenVal,
      now,
      updatedAt,
    )

  if (!res.changes) return null

  const cap = Math.max(4, Math.trunc(Number(maxKeep) || 52))
  db.prepare(
    `DELETE FROM weekly_reports
     WHERE id NOT IN (SELECT id FROM weekly_reports ORDER BY id DESC LIMIT ?)`,
  ).run(cap)

  const row = db.prepare('SELECT * FROM weekly_reports WHERE report_uuid = ?').get(reportUuid)
  return mapWeeklyReportRow(row)
}

export function updateWeeklyReport(dir, reportUuid, { aiStatus, headline, payload } = {}) {
  if (!reportUuid) return null
  const db = getDb(dir)
  const now = new Date().toISOString()
  const existing = db.prepare('SELECT * FROM weekly_reports WHERE report_uuid = ?').get(String(reportUuid))
  if (!existing) return null
  const nextStatus = aiStatus === 'fallback' ? 'fallback' : 'ready'
  const nextHeadline = headline !== undefined ? String(headline || '') : existing.headline
  const nextPayload = payload && typeof payload === 'object' ? JSON.stringify(payload) : existing.payload_json
  db.prepare(
    `UPDATE weekly_reports
     SET ai_status = ?, headline = ?, payload_json = ?, updated_at = ?
     WHERE report_uuid = ?`,
  ).run(nextStatus, nextHeadline, nextPayload, now, String(reportUuid))
  const row = db.prepare('SELECT * FROM weekly_reports WHERE report_uuid = ?').get(String(reportUuid))
  return mapWeeklyReportRow(row)
}

export function listWeeklyReports(dir, { limit = 20 } = {}) {
  const maxRows = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 20)))
  const rows = getDb(dir).prepare('SELECT * FROM weekly_reports ORDER BY id DESC LIMIT ?').all(maxRows)
  return rows.map(mapWeeklyReportRow)
}

export function getWeeklyReport(dir, reportUuid) {
  if (!reportUuid) return null
  const row = getDb(dir).prepare('SELECT * FROM weekly_reports WHERE report_uuid = ?').get(String(reportUuid))
  return mapWeeklyReportRow(row)
}

export function countUnreadWeeklyReports(dir) {
  const row = getDb(dir).prepare('SELECT COUNT(*) AS cnt FROM weekly_reports WHERE seen = 0').get()
  return Number((row && row.cnt) || 0)
}

export function getLatestWeeklyReport(dir) {
  const row = getDb(dir).prepare('SELECT * FROM weekly_reports ORDER BY id DESC LIMIT 1').get()
  return mapWeeklyReportRow(row)
}

export function markWeeklyReportsRead(dir, { id = '' } = {}) {
  const db = getDb(dir)
  const uuid = typeof id === 'string' ? id.trim() : ''
  if (uuid) {
    return Number(db.prepare('UPDATE weekly_reports SET seen = 1 WHERE seen = 0 AND report_uuid = ?').run(uuid).changes || 0)
  }
  return Number(db.prepare('UPDATE weekly_reports SET seen = 1 WHERE seen = 0').run().changes || 0)
}

export function deleteWeeklyReport(dir, reportUuid) {
  if (!reportUuid) return false
  return Number(getDb(dir).prepare('DELETE FROM weekly_reports WHERE report_uuid = ?').run(String(reportUuid)).changes || 0) > 0
}

export function clearWeeklyReports(dir) {
  return Number(getDb(dir).prepare('DELETE FROM weekly_reports').run().changes || 0)
}

export function countWeeklyReportsBefore(dir, cutoffDay) {
  const db = getDb(dir)
  if (cutoffDay === null || cutoffDay === undefined) {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM weekly_reports').get()
    return Number((row && row.cnt) || 0)
  }
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM weekly_reports WHERE end_day < ?').get(String(cutoffDay))
  return Number((row && row.cnt) || 0)
}

export function deleteWeeklyReportsBefore(dir, cutoffDay) {
  const db = getDb(dir)
  if (cutoffDay === null || cutoffDay === undefined) {
    return Number(db.prepare('DELETE FROM weekly_reports').run().changes || 0)
  }
  return Number(db.prepare('DELETE FROM weekly_reports WHERE end_day < ?').run(String(cutoffDay)).changes || 0)
}
