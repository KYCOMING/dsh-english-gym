/** SQLite transaction, kv_meta helpers, and full-state / legacy sync primitives. */

export function safeJsonParse(raw, fallback) {
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

const txDepth = new WeakMap()

export function runInTransaction(db, fn) {
  const depth = txDepth.get(db) || 0
  if (depth > 0) {
    const sp = `eg_sp_${depth}`
    txDepth.set(db, depth + 1)
    db.exec(`SAVEPOINT ${sp}`)
    try {
      const result = fn()
      db.exec(`RELEASE SAVEPOINT ${sp}`)
      return result
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch {
        /* ignore rollback error */
      }
      throw error
    } finally {
      txDepth.set(db, depth)
    }
  }
  txDepth.set(db, 1)
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* ignore rollback error */
    }
    throw error
  } finally {
    txDepth.set(db, 0)
  }
}

export function getMeta(db, key, fallback = undefined) {
  const row = db.prepare('SELECT value_json FROM kv_meta WHERE meta_key = ?').get(String(key))
  if (!row) return fallback
  const parsed = safeJsonParse(row.value_json, undefined)
  return parsed === undefined ? fallback : parsed
}

export function upsertMeta(db, key, value, now = new Date().toISOString()) {
  const k = String(key)
  const json = JSON.stringify(value === undefined ? null : value)
  const res = db.prepare('UPDATE kv_meta SET value_json = ?, updated_at = ? WHERE meta_key = ?').run(json, now, k)
  if (!res.changes) {
    db.prepare('INSERT INTO kv_meta (meta_key, value_json, created_at, updated_at) VALUES (?, ?, ?, ?)').run(k, json, now, now)
  }
}

export function syncDailyStats(db, daily, now) {
  const map = daily && typeof daily === 'object' ? daily : {}
  const incoming = new Set()
  const update = db.prepare('UPDATE daily_stats SET answered = ?, correct = ?, updated_at = ? WHERE day = ?')
  const insert = db.prepare('INSERT INTO daily_stats (day, answered, correct, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
  for (const [day, rec] of Object.entries(map)) {
    if (!day || !rec || typeof rec !== 'object') continue
    incoming.add(day)
    const answered = Math.max(0, Math.trunc(Number(rec.answered) || 0))
    const correct = Math.max(0, Math.trunc(Number(rec.correct) || 0))
    if (!update.run(answered, correct, now, day).changes) {
      insert.run(day, answered, correct, now, now)
    }
  }
  const existing = db.prepare('SELECT day FROM daily_stats').all()
  const del = db.prepare('DELETE FROM daily_stats WHERE day = ?')
  for (const row of existing) {
    if (!incoming.has(row.day)) del.run(row.day)
  }
}

export function syncStudyLog(db, log) {
  const map = log && typeof log === 'object' ? log : {}
  const incoming = new Set()
  const update = db.prepare(
    `UPDATE study_log
     SET en = ?, zh = ?, pos = ?, answer = ?, ok = ?, score = ?, studied_at = ?
     WHERE day = ? AND kind = ? AND item_key = ?`,
  )
  const insert = db.prepare(
    `INSERT INTO study_log (day, kind, item_key, en, zh, pos, answer, ok, score, studied_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const [day, bucket] of Object.entries(map)) {
    if (!day || !bucket || typeof bucket !== 'object') continue
    const words = Array.isArray(bucket.words) ? bucket.words : []
    for (const w of words) {
      if (!w || typeof w !== 'object') continue
      const en = String(w.en || '')
      const itemKey = en.toLowerCase()
      if (!itemKey) continue
      incoming.add(`${day}\0word\0${itemKey}`)
      const zh = String(w.zh || '')
      const pos = String(w.pos || '')
      const ok = w.ok ? 1 : 0
      const studiedAt = String(w.at || '')
      if (!update.run(en, zh, pos, '', ok, 0, studiedAt, day, 'word', itemKey).changes) {
        insert.run(day, 'word', itemKey, en, zh, pos, '', ok, 0, studiedAt)
      }
    }
    const phrases = Array.isArray(bucket.phrases) ? bucket.phrases : []
    for (const p of phrases) {
      if (!p || typeof p !== 'object') continue
      const zh = String(p.zh || '')
      if (!zh) continue
      incoming.add(`${day}\0phrase\0${zh}`)
      const en = String(p.en || '')
      const answer = String(p.answer || '')
      const ok = p.ok ? 1 : 0
      const score = Math.trunc(Number(p.score) || 0)
      const studiedAt = String(p.at || '')
      if (!update.run(en, zh, '', answer, ok, score, studiedAt, day, 'phrase', zh).changes) {
        insert.run(day, 'phrase', zh, en, zh, '', answer, ok, score, studiedAt)
      }
    }
  }
  const existing = db.prepare('SELECT id, day, kind, item_key FROM study_log').all()
  const del = db.prepare('DELETE FROM study_log WHERE id = ?')
  for (const row of existing) {
    if (!incoming.has(`${row.day}\0${row.kind}\0${row.item_key}`)) del.run(row.id)
  }
}

export function syncWordMemory(db, wordMemory, now) {
  const map = wordMemory && typeof wordMemory === 'object' ? wordMemory : {}
  const incoming = new Set()
  const update = db.prepare(
    `UPDATE word_memory
     SET state = ?, stability = ?, difficulty = ?, due_at = ?, last_at = ?,
         reps = ?, lapses = ?, mastered = ?, fsrs_version = ?, legacy_stage = ?, updated_at = ?
     WHERE word_key = ?`,
  )
  const insert = db.prepare(
    `INSERT INTO word_memory (
       word_key, state, stability, difficulty, due_at, last_at,
       reps, lapses, mastered, fsrs_version, legacy_stage, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const [rawKey, mem] of Object.entries(map)) {
    const wordKey = String(rawKey || '').trim().toLowerCase()
    if (!wordKey || !mem || typeof mem !== 'object') continue
    incoming.add(wordKey)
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
    const updated = update.run(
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
    if (!updated.changes) {
      insert.run(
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
  const existing = db.prepare('SELECT word_key FROM word_memory').all()
  const del = db.prepare('DELETE FROM word_memory WHERE word_key = ?')
  for (const row of existing) {
    if (!incoming.has(row.word_key)) del.run(row.word_key)
  }
}

export function syncPendingItems(db, pending, wordPending, now) {
  const incoming = new Set()
  const update = db.prepare('UPDATE pending_items SET payload_json = ?, created_at = ? WHERE kind = ? AND item_uuid = ?')
  const insert = db.prepare('INSERT INTO pending_items (kind, item_uuid, payload_json, created_at) VALUES (?, ?, ?, ?)')
  const addGroup = (kind, map) => {
    const obj = map && typeof map === 'object' ? map : {}
    for (const [uuid, payload] of Object.entries(obj)) {
      if (!uuid || !payload || typeof payload !== 'object') continue
      incoming.add(`${kind}\0${uuid}`)
      const createdAt = typeof payload.createdAt === 'string' && payload.createdAt ? payload.createdAt : now
      const json = JSON.stringify(payload)
      if (!update.run(json, createdAt, kind, uuid).changes) {
        insert.run(kind, uuid, json, createdAt)
      }
    }
  }
  addGroup('phrase', pending)
  addGroup('word', wordPending)

  const existing = db.prepare('SELECT id, kind, item_uuid FROM pending_items').all()
  const del = db.prepare('DELETE FROM pending_items WHERE id = ?')
  for (const row of existing) {
    if (!incoming.has(`${row.kind}\0${row.item_uuid}`)) del.run(row.id)
  }
}

export function writeStateToDb(db, state) {
  const s = state && typeof state === 'object' ? state : {}
  const now = new Date().toISOString()
  runInTransaction(db, () => {
    upsertMeta(db, 'version', Number.isFinite(Number(s.version)) ? Math.trunc(Number(s.version)) : 1, now)
    upsertMeta(db, 'created_at', typeof s.createdAt === 'string' && s.createdAt ? s.createdAt : now, now)
    upsertMeta(db, 'streak', s.streak && typeof s.streak === 'object' ? s.streak : { count: 0, lastActiveDay: null }, now)
    upsertMeta(db, 'totals', s.totals && typeof s.totals === 'object' ? s.totals : { answered: 0, correct: 0 }, now)
    upsertMeta(db, 'word_totals', s.word && typeof s.word === 'object' ? s.word : { answered: 0, correct: 0 }, now)
    upsertMeta(db, 'word_recent', Array.isArray(s.wordRecent) ? s.wordRecent : [], now)
    upsertMeta(db, 'word_review_streak', Number.isFinite(Number(s.wordReviewStreak)) ? Number(s.wordReviewStreak) : 0, now)
    upsertMeta(db, 'word_bank_id', typeof s.wordBankId === 'string' && s.wordBankId ? s.wordBankId : 'builtin', now)
    upsertMeta(db, 'settings', s.settings && typeof s.settings === 'object' ? s.settings : {}, now)

    syncDailyStats(db, s.daily, now)
    syncStudyLog(db, s.log)
    syncWordMemory(db, s.wordMemory, now)
    syncPendingItems(db, s.pending, s.wordPending, now)
  })
}

export function writeReportToDb(db, day, report) {
  const now = new Date().toISOString()
  const r = report && typeof report === 'object' ? report : {}
  const reportUuid = typeof r.id === 'string' ? r.id : ''
  const level = typeof r.level === 'string' ? r.level : ''
  const topic = typeof r.topic === 'string' ? r.topic : ''
  const bankLink = r.bankLink === true ? 1 : 0
  const bankId = typeof r.bankId === 'string' && r.bankId ? r.bankId : null
  const enriched = r.enriched === false ? 0 : 1
  const payloadJson = JSON.stringify(r)
  const dayStr = String(day)
  const updated = db
    .prepare(
      `UPDATE daily_reports
       SET report_uuid = ?, level = ?, topic = ?, bank_link = ?, bank_id = ?,
           enriched = ?, payload_json = ?, updated_at = ?
       WHERE day = ?`,
    )
    .run(reportUuid, level, topic, bankLink, bankId, enriched, payloadJson, now, dayStr)
  if (!updated.changes) {
    db.prepare(
      `INSERT INTO daily_reports (
         day, report_uuid, level, topic, bank_link, bank_id,
         enriched, payload_json, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(dayStr, reportUuid, level, topic, bankLink, bankId, enriched, payloadJson, now, now)
  }
}

export function writeWordBankToDb(db, bank) {
  const now = new Date().toISOString()
  const entries = Array.isArray(bank.entries) ? bank.entries : []
  const createdAt = typeof bank.createdAt === 'string' && bank.createdAt ? bank.createdAt : now
  const bankId = String(bank.id)
  const name = String(bank.name || '未命名词库')
  const source = String(bank.source || 'import')
  const entriesJson = JSON.stringify(entries)
  const updated = db
    .prepare(
      `UPDATE wordbanks
       SET name = ?, source = ?, word_count = ?, entries_json = ?, updated_at = ?
       WHERE bank_id = ?`,
    )
    .run(name, source, entries.length, entriesJson, now, bankId)
  if (!updated.changes) {
    db.prepare(
      `INSERT INTO wordbanks (bank_id, name, source, word_count, entries_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(bankId, name, source, entries.length, entriesJson, createdAt, now)
  }
}
