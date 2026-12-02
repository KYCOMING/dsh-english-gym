import { dayKey } from '#core/date.js'
import { getDb, safeJsonParse, writeReportToDb } from '#core/db.js'

export function loadReport(dir, day) {
  const db = getDb(dir)
  const row = db.prepare('SELECT payload_json FROM daily_reports WHERE day = ?').get(String(day))
  if (!row) return null
  return safeJsonParse(row.payload_json, null)
}

export function saveReport(dir, day, report) {
  writeReportToDb(getDb(dir), day, report)
}

export function listReportDays(dir) {
  const db = getDb(dir)
  return db
    .prepare('SELECT day FROM daily_reports ORDER BY day ASC')
    .all()
    .map((row) => row.day)
}

export function deleteReportsBefore(dir, cutoffDay) {
  const db = getDb(dir)
  if (cutoffDay === null || cutoffDay === undefined) {
    return Number(db.prepare('DELETE FROM daily_reports').run().changes || 0)
  }
  return Number(db.prepare('DELETE FROM daily_reports WHERE day < ?').run(String(cutoffDay)).changes || 0)
}

/** Best-effort pruning of cached daily reports older than `maxAgeDays`. */
export function pruneOldReports(dir, maxAgeDays = 90, now = new Date()) {
  const days = Math.max(1, Math.floor(Number(maxAgeDays) || 90))
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days)
  return deleteReportsBefore(dir, dayKey(d))
}
