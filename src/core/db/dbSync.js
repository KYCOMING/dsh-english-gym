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

export function writeWordBankToDb(db, bank, options = {}) {
  const now = new Date().toISOString()
  const kind = options && options.kind === 'builtin' ? 'builtin' : 'custom'
  const sortOrder = Number.isFinite(Number(options && options.sortOrder)) ? Math.trunc(Number(options.sortOrder)) : 0
  const bankId = String(bank && bank.id ? bank.id : '')
  if (!bankId) return
  const name = String((bank && bank.name) || '未命名词库')
  const source = String((bank && bank.source) || (kind === 'builtin' ? 'builtin' : 'import'))
  const createdAt = typeof (bank && bank.createdAt) === 'string' && bank.createdAt ? bank.createdAt : now
  const entries = dedupeBankEntries(bank && bank.entries)

  runInTransaction(db, () => {
    upsertWordBankMeta(db, {
      bankId,
      name,
      kind,
      source,
      sortOrder,
      wordCount: entries.length,
      createdAt,
      now,
    })
    db.prepare('DELETE FROM word_bank_items WHERE bank_id = ?').run(bankId)

    const insertItem = prepareInsertBankItem(db)
    if (kind === 'custom') {
      const insertCustomWord = db.prepare(
        `INSERT OR IGNORE INTO words (
           word_key, word, entry_type, meaning, pos, uk, us, phonetic, example, example_zh,
           source, created_at, updated_at
         )
         VALUES (?, ?, 'word', ?, ?, ?, ?, ?, ?, ?, 'custom', ?, ?)`,
      )
      entries.forEach((entry, idx) => {
        insertCustomWord.run(
          entry.wordKey,
          entry.word,
          entry.meaning,
          entry.pos,
          entry.uk,
          entry.us,
          entry.phonetic,
          entry.example,
          entry.exampleZh,
          createdAt,
          now,
        )
        insertItem.run(
          bankId,
          entry.wordKey,
          idx,
          entry.word,
          entry.meaning,
          entry.pos,
          entry.uk,
          entry.us,
          entry.phonetic,
          entry.example,
          entry.exampleZh,
          createdAt,
        )
      })
      pruneOrphanWords(db, 'custom')
    } else {
      const selectWord = db.prepare(
        `SELECT word, meaning, pos, uk, us, phonetic, example, example_zh AS exampleZh
         FROM words WHERE word_key = ?`,
      )
      const upsertBuiltinWord = prepareUpsertBuiltinWord(db)
      entries.forEach((entry, idx) => {
        const existing = selectWord.get(entry.wordKey)
        if (!existing) {
          upsertBuiltinWord(entry, now)
          insertItem.run(bankId, entry.wordKey, idx, null, null, null, null, null, null, null, null, createdAt)
        } else {
          insertItem.run(
            bankId,
            entry.wordKey,
            idx,
            entry.word !== existing.word ? entry.word : null,
            entry.meaning !== existing.meaning ? entry.meaning : null,
            entry.pos !== existing.pos ? entry.pos : null,
            entry.uk !== existing.uk ? entry.uk : null,
            entry.us !== existing.us ? entry.us : null,
            entry.phonetic !== existing.phonetic ? entry.phonetic : null,
            entry.example !== existing.example ? entry.example : null,
            entry.exampleZh !== existing.exampleZh ? entry.exampleZh : null,
            createdAt,
          )
        }
      })
    }
  })
}

function normalizeRawWordEntry(row) {
  if (!row || typeof row !== 'object') return null
  const word = String(row.word || '').trim()
  const meaning = String(row.meaning || '').trim()
  if (!word || !meaning) return null
  return {
    wordKey: word.toLowerCase(),
    word,
    meaning,
    pos: String(row.pos || '').trim(),
    uk: String(row.uk ?? row.ukphone ?? row.phoneticUk ?? row.phonetic_uk ?? '').trim(),
    us: String(row.us ?? row.usphone ?? row.phoneticUs ?? row.phonetic_us ?? '').trim(),
    phonetic: String(row.phonetic ?? row.ipa ?? '').trim(),
    example: String(row.example || '').trim(),
    exampleZh: String(row.exampleZh ?? row.example_zh ?? '').trim(),
  }
}

function dedupeBankEntries(rawEntries) {
  const seen = new Set()
  const out = []
  for (const raw of Array.isArray(rawEntries) ? rawEntries : []) {
    const entry = normalizeRawWordEntry(raw)
    if (!entry || seen.has(entry.wordKey)) continue
    seen.add(entry.wordKey)
    out.push(entry)
  }
  return out
}

function upsertWordBankMeta(db, { bankId, name, kind, source, sortOrder, wordCount, createdAt, now }) {
  const updated = db
    .prepare(
      `UPDATE word_banks
       SET name = ?, kind = ?, source = ?, sort_order = ?, word_count = ?, updated_at = ?
       WHERE bank_id = ?`,
    )
    .run(name, kind, source, sortOrder, wordCount, now, bankId)
  if (!updated.changes) {
    db.prepare(
      `INSERT INTO word_banks (bank_id, name, kind, source, sort_order, word_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(bankId, name, kind, source, sortOrder, wordCount, createdAt, now)
  }
}

function prepareInsertBankItem(db) {
  return db.prepare(
    `INSERT INTO word_bank_items (
       bank_id, word_key, sort_order,
       word_override, meaning_override, pos_override, uk_override, us_override,
       phonetic_override, example_override, example_zh_override, created_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
}

function prepareUpsertBuiltinWord(db) {
  const update = db.prepare(
    `UPDATE words
     SET word = ?, entry_type = 'word', meaning = ?, pos = ?, uk = ?, us = ?, phonetic = ?,
         example = ?, example_zh = ?, source = 'builtin', updated_at = ?
     WHERE word_key = ?`,
  )
  const insert = db.prepare(
    `INSERT INTO words (
       word_key, word, entry_type, meaning, pos, uk, us, phonetic, example, example_zh,
       source, created_at, updated_at
     )
     VALUES (?, ?, 'word', ?, ?, ?, ?, ?, ?, ?, 'builtin', ?, ?)`,
  )
  return (entry, now) => {
    const res = update.run(
      entry.word,
      entry.meaning,
      entry.pos,
      entry.uk,
      entry.us,
      entry.phonetic,
      entry.example,
      entry.exampleZh,
      now,
      entry.wordKey,
    )
    if (!res.changes) {
      insert.run(
        entry.wordKey,
        entry.word,
        entry.meaning,
        entry.pos,
        entry.uk,
        entry.us,
        entry.phonetic,
        entry.example,
        entry.exampleZh,
        now,
        now,
      )
    }
  }
}

function pruneOrphanWords(db, source) {
  db.prepare(
    `DELETE FROM words
     WHERE source = ?
       AND NOT EXISTS (SELECT 1 FROM word_bank_items wbi WHERE wbi.word_key = words.word_key)`,
  ).run(source)
}

export function syncBuiltinWordBanksToDb(db, banks, version) {
  const now = new Date().toISOString()
  const list = Array.isArray(banks) ? banks : []

  runInTransaction(db, () => {
    const canonicalByKey = new Map()
    const activeBankIds = new Set()
    const upsertBuiltinWord = prepareUpsertBuiltinWord(db)
    const insertItem = prepareInsertBankItem(db)
    const clearBankItems = db.prepare('DELETE FROM word_bank_items WHERE bank_id = ?')

    list.forEach((bank, bankIndex) => {
      if (!bank || !bank.id) return
      const bankId = String(bank.id)
      const name = String(bank.name || bankId)
      const source = String(bank.source || 'builtin')
      const entries = dedupeBankEntries(bank.entries)
      activeBankIds.add(bankId)

      upsertWordBankMeta(db, {
        bankId,
        name,
        kind: 'builtin',
        source,
        sortOrder: bankIndex,
        wordCount: entries.length,
        createdAt: now,
        now,
      })
      clearBankItems.run(bankId)

      entries.forEach((entry, idx) => {
        const canonical = canonicalByKey.get(entry.wordKey)
        if (!canonical) {
          upsertBuiltinWord(entry, now)
          canonicalByKey.set(entry.wordKey, entry)
          insertItem.run(bankId, entry.wordKey, idx, null, null, null, null, null, null, null, null, now)
        } else {
          insertItem.run(
            bankId,
            entry.wordKey,
            idx,
            entry.word !== canonical.word ? entry.word : null,
            entry.meaning !== canonical.meaning ? entry.meaning : null,
            entry.pos !== canonical.pos ? entry.pos : null,
            entry.uk !== canonical.uk ? entry.uk : null,
            entry.us !== canonical.us ? entry.us : null,
            entry.phonetic !== canonical.phonetic ? entry.phonetic : null,
            entry.example !== canonical.example ? entry.example : null,
            entry.exampleZh !== canonical.exampleZh ? entry.exampleZh : null,
            now,
          )
        }
      })
    })

    const existingBuiltins = db.prepare("SELECT bank_id FROM word_banks WHERE kind = 'builtin'").all()
    const deleteBank = db.prepare('DELETE FROM word_banks WHERE bank_id = ?')
    for (const row of existingBuiltins) {
      if (!activeBankIds.has(row.bank_id)) {
        deleteBank.run(row.bank_id)
      }
    }

    pruneOrphanWords(db, 'builtin')
    upsertMeta(db, 'builtin_lexicon_version', version, now)
  })
}

export function deleteWordBankFromDb(db, bankId, { onlyCustom = true } = {}) {
  const id = String(bankId || '')
  if (!id) return false
  return runInTransaction(db, () => {
    const sql = onlyCustom
      ? "DELETE FROM word_banks WHERE bank_id = ? AND kind = 'custom'"
      : 'DELETE FROM word_banks WHERE bank_id = ?'
    const changes = Number(db.prepare(sql).run(id).changes || 0)
    if (changes > 0) {
      pruneOrphanWords(db, 'custom')
    }
    return changes > 0
  })
}

const VALID_AFFIX_KINDS = new Set(['prefix', 'root', 'suffix'])

function normalizeAffixKind(raw) {
  const kind = String(raw || '').trim().toLowerCase()
  return VALID_AFFIX_KINDS.has(kind) ? kind : ''
}

export function writeAffixToDb(db, affix) {
  if (!affix || typeof affix !== 'object') return false
  const affixKey = String(affix.affixKey ?? affix.key ?? '').trim().toLowerCase()
  const affixKind = normalizeAffixKind(affix.affixKind ?? affix.kind)
  if (!affixKey || !affixKind) return false

  const now = new Date().toISOString()
  const display = String(affix.display || affixKey).trim()
  const variants = Array.isArray(affix.variants)
    ? Array.from(new Set(affix.variants.map((v) => String(v || '').trim()).filter(Boolean)))
    : []
  const variantsJson = JSON.stringify(variants)
  const meaningZh = String(affix.meaningZh ?? affix.meaning_zh ?? affix.meaning ?? '').trim()
  const origin = String(affix.origin || '').trim().toLowerCase()
  const note = String(affix.note || '').trim()
  const source = affix.source === 'llm' ? 'llm' : 'builtin'

  const updated = db
    .prepare(
      `UPDATE affixes
       SET display = ?, variants_json = ?, meaning_zh = ?, origin = ?, note = ?, source = ?, updated_at = ?
       WHERE affix_key = ? AND affix_kind = ?`,
    )
    .run(display, variantsJson, meaningZh, origin, note, source, now, affixKey, affixKind)

  if (!updated.changes) {
    db.prepare(
      `INSERT INTO affixes (
         affix_key, affix_kind, display, variants_json, meaning_zh, origin, note, source, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(affixKey, affixKind, display, variantsJson, meaningZh, origin, note, source, now, now)
  }
  return true
}

export function writeWordMorphemeToDb(db, record) {
  if (!record || typeof record !== 'object') return false
  const wordKey = String(record.wordKey ?? record.word ?? '').trim().toLowerCase()
  if (!wordKey) return false

  const now = new Date().toISOString()
  const splittable = record.splittable === false || record.splittable === 0 ? 0 : 1
  const parts = []
  for (const raw of Array.isArray(record.parts) ? record.parts : []) {
    if (!raw || typeof raw !== 'object') continue
    const kind = normalizeAffixKind(raw.kind)
    const text = String(raw.text || '').trim()
    const affixKey = String(raw.affixKey ?? raw.affix_key ?? '').trim().toLowerCase()
    const meaning = String(raw.meaning || '').trim()
    if (!kind || (!text && !affixKey)) continue
    parts.push({
      text: text || affixKey,
      kind,
      affixKey: affixKey || text.toLowerCase(),
      meaning,
    })
  }

  const partsJson = JSON.stringify(parts)
  const mnemonic = String(record.mnemonic || '').trim()
  const etymology = String(record.etymology || '').trim()
  const source = record.source === 'llm' ? 'llm' : 'builtin'

  runInTransaction(db, () => {
    const updated = db
      .prepare(
        `UPDATE word_morphemes
         SET splittable = ?, parts_json = ?, mnemonic = ?, etymology = ?, source = ?, updated_at = ?
         WHERE word_key = ?`,
      )
      .run(splittable, partsJson, mnemonic, etymology, source, now, wordKey)

    if (!updated.changes) {
      db.prepare(
        `INSERT INTO word_morphemes (
           word_key, splittable, parts_json, mnemonic, etymology, source, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(wordKey, splittable, partsJson, mnemonic, etymology, source, now, now)
    }

    db.prepare('DELETE FROM word_affix_links WHERE word_key = ?').run(wordKey)
    if (splittable) {
      const insertLink = db.prepare(
        `INSERT INTO word_affix_links (word_key, affix_key, affix_kind, part_text, position, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      parts.forEach((part, idx) => {
        if (!part.affixKey || !part.kind) return
        insertLink.run(wordKey, part.affixKey, part.kind, part.text, idx, now)
      })
    }
  })
  return true
}

/**
 * Bulk sync the built-in affix dictionary and morpheme breakdowns in one transaction.
 *
 * The per-record helpers open a transaction each, which is far too slow for the
 * full 12k-word payload. Builtin rows that vanished from the static data are
 * pruned; custom/llm rows for other word keys are left untouched.
 */
export function syncBuiltinMorphemesToDb(db, affixes, morphemes, version) {
  const now = new Date().toISOString()
  const affixList = Array.isArray(affixes) ? affixes : []
  const morphemeList = Array.isArray(morphemes) ? morphemes : []

  return runInTransaction(db, () => {
    const upsertAffix = db.prepare(
      `INSERT INTO affixes (
         affix_key, affix_kind, display, variants_json, meaning_zh, origin, note, source, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, 'builtin', ?, ?)
       ON CONFLICT(affix_key, affix_kind) DO UPDATE SET
         display = excluded.display,
         variants_json = excluded.variants_json,
         meaning_zh = excluded.meaning_zh,
         origin = excluded.origin,
         note = excluded.note,
         source = excluded.source,
         updated_at = excluded.updated_at
       WHERE affixes.source = 'builtin'`,
    )
    const affixKeys = new Set()
    for (const affix of affixList) {
      if (!affix || typeof affix !== 'object') continue
      const affixKey = String(affix.affixKey ?? affix.key ?? '').trim().toLowerCase()
      const affixKind = normalizeAffixKind(affix.affixKind ?? affix.kind)
      if (!affixKey || !affixKind) continue
      const display = String(affix.display || affixKey).trim()
      const variants = Array.isArray(affix.variants)
        ? Array.from(new Set(affix.variants.map((value) => String(value || '').trim()).filter(Boolean)))
        : []
      const meaningZh = String(affix.meaningZh ?? affix.meaning_zh ?? affix.meaning ?? '').trim()
      const origin = String(affix.origin || '').trim().toLowerCase()
      const note = String(affix.note || '').trim()
      upsertAffix.run(
        affixKey,
        affixKind,
        display,
        JSON.stringify(variants),
        meaningZh,
        origin,
        note,
        now,
        now,
      )
      affixKeys.add(`${affixKey}|${affixKind}`)
    }

    const upsertMorpheme = db.prepare(
      `INSERT INTO word_morphemes (
         word_key, splittable, parts_json, mnemonic, etymology, source, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, 'builtin', ?, ?)
       ON CONFLICT(word_key) DO UPDATE SET
         splittable = excluded.splittable,
         parts_json = excluded.parts_json,
         mnemonic = excluded.mnemonic,
         etymology = excluded.etymology,
         source = excluded.source,
         updated_at = excluded.updated_at
       WHERE word_morphemes.source = 'builtin'`,
    )
    const deleteLinks = db.prepare('DELETE FROM word_affix_links WHERE word_key = ?')
    const insertLink = db.prepare(
      `INSERT INTO word_affix_links (word_key, affix_key, affix_kind, part_text, position, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    const wordKeys = new Set()

    for (const record of morphemeList) {
      if (!record || typeof record !== 'object') continue
      const wordKey = String(record.wordKey ?? record.word ?? '').trim().toLowerCase()
      if (!wordKey) continue
      const splittable = record.splittable === false || record.splittable === 0 ? 0 : 1
      const parts = []
      for (const raw of Array.isArray(record.parts) ? record.parts : []) {
        if (!raw || typeof raw !== 'object') continue
        const kind = normalizeAffixKind(raw.kind)
        const text = String(raw.text || '').trim()
        const affixKey = String(raw.affixKey ?? raw.affix_key ?? '').trim().toLowerCase()
        const meaning = String(raw.meaning || '').trim()
        if (!kind || (!text && !affixKey)) continue
        parts.push({ text: text || affixKey, kind, affixKey: affixKey || text.toLowerCase(), meaning })
      }
      const mnemonic = String(record.mnemonic || '').trim()
      const etymology = String(record.etymology || '').trim()
      const res = upsertMorpheme.run(wordKey, splittable, JSON.stringify(parts), mnemonic, etymology, now, now)
      wordKeys.add(wordKey)
      if (res.changes > 0) {
        deleteLinks.run(wordKey)
        if (splittable) {
          parts.forEach((part, idx) => {
            if (!part.affixKey || !part.kind) return
            insertLink.run(wordKey, part.affixKey, part.kind, part.text, idx, now)
          })
        }
      }
    }

    const deleteAffix = db.prepare('DELETE FROM affixes WHERE affix_key = ? AND affix_kind = ?')
    for (const row of db.prepare("SELECT affix_key, affix_kind FROM affixes WHERE source = 'builtin'").all()) {
      if (!affixKeys.has(`${row.affix_key}|${row.affix_kind}`)) {
        deleteAffix.run(row.affix_key, row.affix_kind)
      }
    }
    const deleteMorpheme = db.prepare("DELETE FROM word_morphemes WHERE word_key = ? AND source = 'builtin'")
    for (const row of db.prepare("SELECT word_key FROM word_morphemes WHERE source = 'builtin'").all()) {
      if (!wordKeys.has(row.word_key)) deleteMorpheme.run(row.word_key)
    }

    const affixCount = Number(
      db.prepare("SELECT COUNT(*) AS cnt FROM affixes WHERE source = 'builtin'").get().cnt,
    )
    const morphemeCount = Number(
      db.prepare("SELECT COUNT(*) AS cnt FROM word_morphemes WHERE source = 'builtin'").get().cnt,
    )
    const linkCount = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM word_affix_links l
           JOIN word_morphemes m ON m.word_key = l.word_key
           WHERE m.source = 'builtin'`,
        )
        .get().cnt,
    )
    upsertMeta(db, 'builtin_morphemes_version', version, now)
    return { affixes: affixCount, morphemes: morphemeCount, links: linkCount }
  })
}
