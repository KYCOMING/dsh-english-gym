import { getDb, getMeta, runInTransaction, safeJsonParse, upsertMeta } from '#core/db.js'

function normKey(key) {
  return String(key || '').trim().toLowerCase()
}

function mapChunkMemoryRow(row) {
  if (!row || (row.stability === null && row.difficulty === null && !row.mastered && !row.reps)) {
    return null
  }
  return {
    state: row.state || 'review',
    stability: row.stability !== null && row.stability !== undefined ? Number(row.stability) : 0.212,
    difficulty: row.difficulty !== null && row.difficulty !== undefined ? Number(row.difficulty) : 5.0,
    dueAt: row.due_at !== null && row.due_at !== undefined ? Number(row.due_at) : null,
    lastAt: Number(row.last_at) || 0,
    reps: Number(row.reps) || 0,
    lapses: Number(row.lapses) || 0,
    mastered: Boolean(row.mastered),
    fsrs: row.fsrs_version || 6,
    lastSceneIndex: Number.isInteger(row.last_scene_index) ? row.last_scene_index : -1,
  }
}

export function getChunkMemory(dir, rawKey) {
  const key = normKey(rawKey)
  if (!key) return { memory: null, lastSceneIndex: -1 }
  const row = getDb(dir)
    .prepare(
      `SELECT chunk_key, state, stability, difficulty, due_at, last_at,
              reps, lapses, mastered, fsrs_version, last_scene_index
       FROM chunk_memory WHERE chunk_key = ?`,
    )
    .get(key)
  const mem = mapChunkMemoryRow(row)
  return {
    memory: mem,
    lastSceneIndex: mem ? mem.lastSceneIndex : -1,
  }
}

export function getAllChunkMemory(dir) {
  const rows = getDb(dir)
    .prepare(
      `SELECT chunk_key, state, stability, difficulty, due_at, last_at,
              reps, lapses, mastered, fsrs_version, last_scene_index
       FROM chunk_memory`,
    )
    .all()
  const out = {}
  for (const row of rows) {
    const mem = mapChunkMemoryRow(row)
    if (mem) out[row.chunk_key] = mem
  }
  return out
}

export function saveChunkMemory(dir, rawKey, mem, lastSceneIndex = -1, now = new Date().toISOString()) {
  const key = normKey(rawKey)
  if (!key || !mem || typeof mem !== 'object') return
  const db = getDb(dir)
  const stateVal = typeof mem.state === 'string' ? mem.state : 'review'
  const stabilityVal = Number.isFinite(Number(mem.stability)) ? Number(mem.stability) : null
  const difficultyVal = Number.isFinite(Number(mem.difficulty)) ? Number(mem.difficulty) : null
  const dueAtVal =
    mem.dueAt !== null && mem.dueAt !== undefined && Number.isFinite(Number(mem.dueAt))
      ? Math.trunc(Number(mem.dueAt))
      : null
  const lastAtVal = Number.isFinite(Number(mem.lastAt)) ? Math.trunc(Number(mem.lastAt)) : 0
  const repsVal = Math.max(0, Math.trunc(Number(mem.reps) || 0))
  const lapsesVal = Math.max(0, Math.trunc(Number(mem.lapses) || 0))
  const masteredVal = mem.mastered === true || mem.mastered === 1 ? 1 : 0
  const fsrsVersionVal = Number.isFinite(Number(mem.fsrs)) ? Math.trunc(Number(mem.fsrs)) : 6
  const sceneIdxVal = Number.isInteger(lastSceneIndex) ? lastSceneIndex : -1

  const res = db
    .prepare(
      `UPDATE chunk_memory
       SET state = ?, stability = ?, difficulty = ?, due_at = ?, last_at = ?,
           reps = ?, lapses = ?, mastered = ?, fsrs_version = ?, last_scene_index = ?, updated_at = ?
       WHERE chunk_key = ?`,
    )
    .run(
      stateVal,
      stabilityVal,
      difficultyVal,
      dueAtVal,
      lastAtVal,
      repsVal,
      lapsesVal,
      masteredVal,
      fsrsVersionVal,
      sceneIdxVal,
      now,
      key,
    )
  if (!res.changes) {
    db.prepare(
      `INSERT INTO chunk_memory
       (chunk_key, state, stability, difficulty, due_at, last_at, reps, lapses, mastered, fsrs_version, last_scene_index, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      key,
      stateVal,
      stabilityVal,
      difficultyVal,
      dueAtVal,
      lastAtVal,
      repsVal,
      lapsesVal,
      masteredVal,
      fsrsVersionVal,
      sceneIdxVal,
      now,
    )
  }
}

export function deleteChunkMemoryByKey(dir, rawKey) {
  const key = normKey(rawKey)
  if (!key) return
  getDb(dir).prepare('DELETE FROM chunk_memory WHERE chunk_key = ?').run(key)
}

export function deleteChunkMemoryKeys(dir, keys) {
  if (!Array.isArray(keys) || !keys.length) return
  const db = getDb(dir)
  runInTransaction(db, () => {
    const stmt = db.prepare('DELETE FROM chunk_memory WHERE chunk_key = ?')
    for (const k of keys) {
      const key = normKey(k)
      if (key) stmt.run(key)
    }
  })
}

export function getPendingChunk(dir, id) {
  if (!id) return null
  const row = getDb(dir)
    .prepare("SELECT payload_json FROM pending_items WHERE kind = 'chunk' AND item_uuid = ?")
    .get(String(id))
  return row ? safeJsonParse(row.payload_json, null) : null
}

export function savePendingChunk(dir, id, payload) {
  if (!id || !payload || typeof payload !== 'object') return
  const db = getDb(dir)
  const uuid = String(id)
  const json = JSON.stringify(payload)
  const createdAt = typeof payload.createdAt === 'string' && payload.createdAt ? payload.createdAt : new Date().toISOString()
  const res = db
    .prepare("UPDATE pending_items SET payload_json = ?, created_at = ? WHERE kind = 'chunk' AND item_uuid = ?")
    .run(json, createdAt, uuid)
  if (!res.changes) {
    db.prepare("INSERT INTO pending_items (kind, item_uuid, payload_json, created_at) VALUES ('chunk', ?, ?, ?)").run(
      uuid,
      json,
      createdAt,
    )
  }
}

export function prunePendingChunks(dir, maxKeep = 30) {
  const db = getDb(dir)
  const cap = Math.max(1, Math.trunc(Number(maxKeep) || 30))
  db.prepare(
    `DELETE FROM pending_items
     WHERE kind = 'chunk'
       AND id NOT IN (SELECT id FROM pending_items WHERE kind = 'chunk' ORDER BY created_at DESC, id DESC LIMIT ?)`,
  ).run(cap)
}

export function clearPendingChunks(dir) {
  getDb(dir).prepare("DELETE FROM pending_items WHERE kind = 'chunk'").run()
}

export function readRecentChunkKeys(dir) {
  const raw = getMeta(getDb(dir), 'chunk_recent', [])
  return Array.isArray(raw) ? raw.filter((k) => typeof k === 'string' && k) : []
}

export function writeRecentChunkKeys(dir, keys) {
  upsertMeta(getDb(dir), 'chunk_recent', Array.isArray(keys) ? keys.slice(0, 5) : [])
}
