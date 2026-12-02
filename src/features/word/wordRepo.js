import {
  getDb,
  getMeta,
  safeJsonParse,
  upsertMeta,
  writeWordBankToDb,
} from '#core/db.js'

export function readWordBankId(dir) {
  const raw = getMeta(getDb(dir), 'word_bank_id', 'builtin')
  return typeof raw === 'string' && raw ? raw : 'builtin'
}

export function writeWordBankId(dir, bankId) {
  upsertMeta(getDb(dir), 'word_bank_id', typeof bankId === 'string' && bankId ? bankId : 'builtin')
}

export function listCustomWordBanks(dir) {
  const db = getDb(dir)
  return db
    .prepare('SELECT bank_id, name, source, word_count, created_at FROM wordbanks ORDER BY created_at DESC')
    .all()
    .map((row) => ({
      id: row.bank_id,
      name: row.name || '未命名词库',
      count: row.word_count,
      source: row.source || 'import',
      createdAt: row.created_at || null,
      builtin: false,
    }))
}

export function loadCustomWordBank(dir, bankId) {
  const db = getDb(dir)
  const row = db
    .prepare('SELECT bank_id, name, source, created_at, entries_json FROM wordbanks WHERE bank_id = ?')
    .get(String(bankId))
  if (!row) return null
  const entries = safeJsonParse(row.entries_json, null)
  if (!Array.isArray(entries)) return null
  return {
    id: row.bank_id,
    name: row.name || '未命名词库',
    source: row.source || 'import',
    createdAt: row.created_at || null,
    entries,
  }
}

export function saveCustomWordBank(dir, bank) {
  writeWordBankToDb(getDb(dir), bank)
}

export function deleteCustomWordBank(dir, bankId) {
  const db = getDb(dir)
  return Number(db.prepare('DELETE FROM wordbanks WHERE bank_id = ?').run(String(bankId)).changes || 0) > 0
}

export function readWordRecent(dir) {
  const raw = getMeta(getDb(dir), 'word_recent', [])
  return Array.isArray(raw) ? raw : []
}

export function writeWordRecent(dir, list) {
  upsertMeta(getDb(dir), 'word_recent', Array.isArray(list) ? list : [])
}

export function readWordReviewStreak(dir) {
  const raw = getMeta(getDb(dir), 'word_review_streak', 0)
  return Number.isFinite(Number(raw)) ? Number(raw) : 0
}

export function writeWordReviewStreak(dir, count) {
  upsertMeta(getDb(dir), 'word_review_streak', Number.isFinite(Number(count)) ? Number(count) : 0)
}

function mapWordMemoryRow(row) {
  if (!row) return null
  if (row.stability !== null && row.difficulty !== null) {
    return {
      state: row.state || 'review',
      stability: row.stability,
      difficulty: row.difficulty,
      dueAt: row.due_at,
      lastAt: row.last_at,
      reps: row.reps,
      lapses: row.lapses,
      mastered: Boolean(row.mastered),
      fsrs: row.fsrs_version || 6,
    }
  }
  return {
    stage: row.legacy_stage ?? 0,
    dueAt: row.due_at,
    lastAt: row.last_at,
    reps: row.reps,
    lapses: row.lapses,
    mastered: Boolean(row.mastered),
  }
}

export function getWordMemory(dir, wordKey) {
  const key = String(wordKey || '').trim().toLowerCase()
  if (!key) return null
  const row = getDb(dir)
    .prepare(
      `SELECT word_key, state, stability, difficulty, due_at, last_at,
              reps, lapses, mastered, fsrs_version, legacy_stage
       FROM word_memory WHERE word_key = ?`,
    )
    .get(key)
  return mapWordMemoryRow(row)
}

export function getAllWordMemory(dir) {
  const rows = getDb(dir)
    .prepare(
      `SELECT word_key, state, stability, difficulty, due_at, last_at,
              reps, lapses, mastered, fsrs_version, legacy_stage
       FROM word_memory`,
    )
    .all()
  const out = {}
  for (const row of rows) {
    out[row.word_key] = mapWordMemoryRow(row)
  }
  return out
}

/** Upsert a single word's FSRS memory row (UPDATE-first preserves AUTOINCREMENT id). */
export function upsertWordMemory(dir, rawKey, mem, now = new Date().toISOString()) {
  const wordKey = String(rawKey || '').trim().toLowerCase()
  if (!wordKey || !mem || typeof mem !== 'object') return
  const db = getDb(dir)
  const hasFsrs =
    mem.stability !== null &&
    mem.stability !== undefined &&
    mem.difficulty !== null &&
    mem.difficulty !== undefined &&
    Number.isFinite(Number(mem.stability)) &&
    Number.isFinite(Number(mem.difficulty))
  const stateVal = typeof mem.state === 'string' ? mem.state : ''
  const stabilityVal = hasFsrs ? Number(mem.stability) : null
  const difficultyVal = hasFsrs ? Number(mem.difficulty) : null
  const dueAtVal =
    mem.dueAt !== null && mem.dueAt !== undefined && Number.isFinite(Number(mem.dueAt))
      ? Math.trunc(Number(mem.dueAt))
      : null
  const lastAtVal = Number.isFinite(Number(mem.lastAt)) ? Math.trunc(Number(mem.lastAt)) : 0
  const repsVal = Math.max(0, Math.trunc(Number(mem.reps) || 0))
  const lapsesVal = Math.max(0, Math.trunc(Number(mem.lapses) || 0))
  const masteredVal = mem.mastered === true || mem.mastered === 1 ? 1 : 0
  const fsrsVersionVal = hasFsrs
    ? Number.isFinite(Number(mem.fsrs))
      ? Math.trunc(Number(mem.fsrs))
      : 6
    : null
  const legacyStageVal =
    !hasFsrs && mem.stage !== null && mem.stage !== undefined && Number.isFinite(Number(mem.stage))
      ? Math.trunc(Number(mem.stage))
      : null

  const res = db
    .prepare(
      `UPDATE word_memory
       SET state = ?, stability = ?, difficulty = ?, due_at = ?, last_at = ?,
           reps = ?, lapses = ?, mastered = ?, fsrs_version = ?, legacy_stage = ?, updated_at = ?
       WHERE word_key = ?`,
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
      legacyStageVal,
      now,
      wordKey,
    )
  if (!res.changes) {
    db.prepare(
      `INSERT INTO word_memory (
         word_key, state, stability, difficulty, due_at, last_at,
         reps, lapses, mastered, fsrs_version, legacy_stage, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      wordKey,
      stateVal,
      stabilityVal,
      difficultyVal,
      dueAtVal,
      lastAtVal,
      repsVal,
      lapsesVal,
      masteredVal,
      fsrsVersionVal,
      legacyStageVal,
      now,
    )
  }
}

export function deleteWordMemoryKeys(dir, keys) {
  const list = Array.isArray(keys) ? keys.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean) : []
  if (!list.length) return 0
  const db = getDb(dir)
  const del = db.prepare('DELETE FROM word_memory WHERE word_key = ?')
  let removed = 0
  for (const k of list) {
    removed += Number(del.run(k).changes || 0)
  }
  return removed
}

export function getPendingWord(dir, id) {
  if (!id) return null
  const row = getDb(dir)
    .prepare("SELECT payload_json FROM pending_items WHERE kind = 'word' AND item_uuid = ?")
    .get(String(id))
  return row ? safeJsonParse(row.payload_json, null) : null
}

export function savePendingWord(dir, id, payload) {
  if (!id || !payload || typeof payload !== 'object') return
  const db = getDb(dir)
  const uuid = String(id)
  const json = JSON.stringify(payload)
  const createdAt = typeof payload.createdAt === 'string' && payload.createdAt ? payload.createdAt : new Date().toISOString()
  const res = db
    .prepare("UPDATE pending_items SET payload_json = ?, created_at = ? WHERE kind = 'word' AND item_uuid = ?")
    .run(json, createdAt, uuid)
  if (!res.changes) {
    db.prepare("INSERT INTO pending_items (kind, item_uuid, payload_json, created_at) VALUES ('word', ?, ?, ?)").run(
      uuid,
      json,
      createdAt,
    )
  }
}

export function deletePendingWord(dir, id) {
  if (!id) return false
  return Number(
    getDb(dir).prepare("DELETE FROM pending_items WHERE kind = 'word' AND item_uuid = ?").run(String(id)).changes || 0,
  ) > 0
}

export function clearPendingWords(dir) {
  getDb(dir).prepare("DELETE FROM pending_items WHERE kind = 'word'").run()
}

export function prunePendingWords(dir, maxKeep = 10) {
  const db = getDb(dir)
  const cap = Math.max(1, Math.trunc(Number(maxKeep) || 10))
  db.prepare(
    `DELETE FROM pending_items
     WHERE kind = 'word'
       AND id NOT IN (SELECT id FROM pending_items WHERE kind = 'word' ORDER BY created_at DESC, id DESC LIMIT ?)`,
  ).run(cap)
}
