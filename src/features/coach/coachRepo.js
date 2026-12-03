import { getDb, safeJsonParse } from '#core/db.js'

function parseCoachHighlights(raw) {
  const arr = safeJsonParse(raw || '[]', [])
  return Array.isArray(arr) ? arr : []
}

function mapCoachRow(row) {
  if (!row) return null
  return {
    id: row.entry_uuid,
    seqId: row.id,
    sessionId: row.session_id || '',
    day: row.day,
    mode: row.mode,
    mixed: Boolean(row.mixed),
    dedupKey: row.dedup_key,
    originalText: row.original_text,
    summaryZh: row.summary_zh || '',
    spokenEn: row.spoken_en || '',
    casualEn: row.casual_en || '',
    score: row.score === null || row.score === undefined ? null : Number(row.score),
    verdict: row.verdict || '',
    tip: row.tip || '',
    asrHint: row.asr_hint || '',
    highlights: parseCoachHighlights(row.highlights_json),
    seen: Boolean(row.seen),
    createdAt: row.created_at,
  }
}

export function insertCoachEntry(dir, entry, maxKeep = 500) {
  const db = getDb(dir)
  const e = entry && typeof entry === 'object' ? entry : {}
  const entryUuid = String(e.id || e.entryUuid || '')
  const dedupKey = String(e.dedupKey || entryUuid)
  if (!entryUuid || !dedupKey || !e.originalText || !e.mode || !e.day) return null
  const createdAt = typeof e.createdAt === 'string' && e.createdAt ? e.createdAt : new Date().toISOString()
  const scoreVal =
    e.score === null || e.score === undefined || !Number.isFinite(Number(e.score))
      ? null
      : Math.max(0, Math.min(100, Math.round(Number(e.score))))
  const highlightsJson = JSON.stringify(Array.isArray(e.highlights) ? e.highlights : [])

  const res = db
    .prepare(
      `INSERT OR IGNORE INTO coach_entries (
         entry_uuid, session_id, day, mode, mixed, dedup_key, original_text,
         summary_zh, spoken_en, casual_en, score, verdict, tip, asr_hint,
         highlights_json, seen, created_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entryUuid,
      String(e.sessionId || ''),
      String(e.day),
      String(e.mode),
      e.mixed ? 1 : 0,
      dedupKey,
      String(e.originalText),
      String(e.summaryZh || ''),
      String(e.spokenEn || ''),
      String(e.casualEn || ''),
      scoreVal,
      String(e.verdict || ''),
      String(e.tip || ''),
      String(e.asrHint || ''),
      highlightsJson,
      e.seen ? 1 : 0,
      createdAt,
    )

  if (!res.changes) return null

  const cap = Math.max(10, Math.trunc(Number(maxKeep) || 500))
  db.prepare(
    `DELETE FROM coach_entries
     WHERE id NOT IN (SELECT id FROM coach_entries ORDER BY id DESC LIMIT ?)`,
  ).run(cap)

  const row = db.prepare('SELECT * FROM coach_entries WHERE entry_uuid = ?').get(entryUuid)
  return mapCoachRow(row)
}

export function listCoachEntries(dir, { sessionId = '', scope = 'all', mode = 'all', limit = 50 } = {}) {
  const db = getDb(dir)
  const conds = []
  const params = []
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (scope === 'session') {
    if (!sid) return []
    conds.push('session_id = ?')
    params.push(sid)
  }
  if (mode === 'zh2en' || mode === 'en2zh') {
    conds.push('mode = ?')
    params.push(mode)
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  const maxRows = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)))
  params.push(maxRows)
  const rows = db.prepare(`SELECT * FROM coach_entries ${where} ORDER BY id DESC LIMIT ?`).all(...params)
  return rows.map(mapCoachRow)
}

export function countUnreadCoachEntries(dir, { sessionId = '', scope = 'all' } = {}) {
  const db = getDb(dir)
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (scope === 'session') {
    if (!sid) return 0
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM coach_entries WHERE seen = 0 AND session_id = ?').get(sid)
    return Number((row && row.cnt) || 0)
  }
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM coach_entries WHERE seen = 0').get()
  return Number((row && row.cnt) || 0)
}

export function getLatestCoachEntry(dir, { sessionId = '', scope = '' } = {}) {
  const db = getDb(dir)
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  const scopedMode = scope === 'session' || (!scope && Boolean(sid))
  if (scopedMode) {
    if (!sid) return null
    const scoped = db.prepare('SELECT * FROM coach_entries WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(sid)
    return mapCoachRow(scoped)
  }
  const row = db.prepare('SELECT * FROM coach_entries ORDER BY id DESC LIMIT 1').get()
  return mapCoachRow(row)
}

export function getCoachEntrySessionId(dir, entryUuid) {
  if (!entryUuid) return ''
  const row = getDb(dir).prepare('SELECT session_id FROM coach_entries WHERE entry_uuid = ?').get(String(entryUuid))
  return (row && row.session_id) || ''
}

export function markCoachEntriesRead(dir, { sessionId = '', scope = 'all' } = {}) {
  const db = getDb(dir)
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (scope === 'session') {
    if (!sid) return 0
    return Number(db.prepare('UPDATE coach_entries SET seen = 1 WHERE seen = 0 AND session_id = ?').run(sid).changes || 0)
  }
  return Number(db.prepare('UPDATE coach_entries SET seen = 1 WHERE seen = 0').run().changes || 0)
}

export function deleteCoachEntry(dir, entryUuid) {
  if (!entryUuid) return false
  return Number(getDb(dir).prepare('DELETE FROM coach_entries WHERE entry_uuid = ?').run(String(entryUuid)).changes || 0) > 0
}

export function clearCoachEntries(dir, { sessionId = '', scope = 'all' } = {}) {
  const db = getDb(dir)
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (scope === 'session') {
    if (!sid) return 0
    return Number(db.prepare('DELETE FROM coach_entries WHERE session_id = ?').run(sid).changes || 0)
  }
  return Number(db.prepare('DELETE FROM coach_entries').run().changes || 0)
}

export function countCoachEntriesBefore(dir, cutoffDay) {
  const db = getDb(dir)
  if (cutoffDay === null || cutoffDay === undefined) {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM coach_entries').get()
    return Number((row && row.cnt) || 0)
  }
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM coach_entries WHERE day < ?').get(String(cutoffDay))
  return Number((row && row.cnt) || 0)
}

export function deleteCoachEntriesBefore(dir, cutoffDay) {
  const db = getDb(dir)
  if (cutoffDay === null || cutoffDay === undefined) {
    return Number(db.prepare('DELETE FROM coach_entries').run().changes || 0)
  }
  return Number(db.prepare('DELETE FROM coach_entries WHERE day < ?').run(String(cutoffDay)).changes || 0)
}

export function hasCoachDedupKey(dir, dedupKey) {
  if (!dedupKey) return false
  const row = getDb(dir).prepare('SELECT 1 AS ok FROM coach_entries WHERE dedup_key = ? LIMIT 1').get(String(dedupKey))
  return Boolean(row)
}

export function queryCoachEntriesRange(dir, { startIso, endIso, inclusiveEnd = false }) {
  const op = inclusiveEnd ? '<=' : '<'
  const rows = getDb(dir)
    .prepare(
      `SELECT *
       FROM coach_entries
       WHERE created_at >= ? AND created_at ${op} ?
       ORDER BY id ASC`,
    )
    .all(String(startIso), String(endIso))
  return rows.map(mapCoachRow)
}
