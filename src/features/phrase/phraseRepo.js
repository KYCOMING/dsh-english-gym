import { dayKey } from '#core/date.js'
import { getDb, safeJsonParse } from '#core/db.js'

export function getPendingPhrase(dir, id) {
  if (!id) return null
  const row = getDb(dir)
    .prepare("SELECT payload_json FROM pending_items WHERE kind = 'phrase' AND item_uuid = ?")
    .get(String(id))
  return row ? safeJsonParse(row.payload_json, null) : null
}

export function listRecentPendingPhrases(dir, limit = 6) {
  const max = Math.max(1, Math.trunc(Number(limit) || 6))
  const rows = getDb(dir)
    .prepare("SELECT payload_json FROM pending_items WHERE kind = 'phrase' ORDER BY created_at DESC, id DESC LIMIT ?")
    .all(max)
  return rows.map((r) => safeJsonParse(r.payload_json, null)).filter(Boolean)
}

export function savePendingPhrase(dir, id, payload) {
  if (!id || !payload || typeof payload !== 'object') return
  const db = getDb(dir)
  const uuid = String(id)
  const json = JSON.stringify(payload)
  const createdAt = typeof payload.createdAt === 'string' && payload.createdAt ? payload.createdAt : new Date().toISOString()
  const res = db
    .prepare("UPDATE pending_items SET payload_json = ?, created_at = ? WHERE kind = 'phrase' AND item_uuid = ?")
    .run(json, createdAt, uuid)
  if (!res.changes) {
    db.prepare("INSERT INTO pending_items (kind, item_uuid, payload_json, created_at) VALUES ('phrase', ?, ?, ?)").run(
      uuid,
      json,
      createdAt,
    )
  }
}

export function clearPendingPhrases(dir) {
  getDb(dir).prepare("DELETE FROM pending_items WHERE kind = 'phrase'").run()
}

export function prunePendingPhrases(dir, maxKeep = 30) {
  const db = getDb(dir)
  const cap = Math.max(1, Math.trunc(Number(maxKeep) || 30))
  db.prepare(
    `DELETE FROM pending_items
     WHERE kind = 'phrase'
       AND id NOT IN (SELECT id FROM pending_items WHERE kind = 'phrase' ORDER BY created_at DESC, id DESC LIMIT ?)`,
  ).run(cap)
}

export function listStudyPhrasesForDay(dir, day = dayKey(), limit = 12) {
  const rows = getDb(dir)
    .prepare("SELECT zh FROM study_log WHERE day = ? AND kind = 'phrase' ORDER BY id DESC LIMIT ?")
    .all(String(day), Math.max(1, Math.trunc(Number(limit) || 12)))
  return rows.map((r) => r.zh).filter(Boolean)
}
