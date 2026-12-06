import fs from 'node:fs'
import path from 'node:path'
import {
  getMeta,
  runInTransaction,
  safeJsonParse,
  syncDailyStats,
  syncPendingItems,
  syncStudyLog,
  syncWordMemory,
  upsertMeta,
  writeReportToDb,
  writeWordBankToDb,
} from './dbSync.js'

function tryReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function dbHasUserData(db) {
  const metaRows = db
    .prepare(
      "SELECT meta_key FROM kv_meta WHERE meta_key NOT IN ('schema_version', 'legacy_json_migrated', 'builtin_lexicon_version', 'builtin_morphemes_version') LIMIT 1",
    )
    .all()
  if (metaRows.length > 0) return true
  const tables = ['daily_stats', 'study_log', 'word_memory', 'pending_items', 'daily_reports', 'wordbanks', 'coach_entries', 'weekly_reports', 'chunk_memory']
  for (const t of tables) {
    const row = db.prepare(`SELECT 1 AS ok FROM ${t} LIMIT 1`).get()
    if (row) return true
  }
  const customBankRow = db.prepare("SELECT 1 AS ok FROM word_banks WHERE kind != 'builtin' LIMIT 1").get()
  if (customBankRow) return true
  return false
}

export function migrateLegacyJsonIfNeeded(db, dir) {
  const already = db.prepare("SELECT 1 FROM kv_meta WHERE meta_key = 'legacy_json_migrated'").get()
  if (already) return

  const now = new Date().toISOString()
  if (dbHasUserData(db)) {
    upsertMeta(db, 'legacy_json_migrated', { migratedAt: now, skipped: 'db_non_empty' }, now)
    return
  }

  const stateFile = path.join(dir, 'state.json')
  const legacyState = fs.existsSync(stateFile) ? tryReadJson(stateFile) : null

  const reportsDir = path.join(dir, 'reports')
  const legacyReports = []
  try {
    for (const name of fs.readdirSync(reportsDir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(name)
      if (!m) continue
      const data = tryReadJson(path.join(reportsDir, name))
      if (data && typeof data === 'object' && !data.fallback) {
        legacyReports.push({ day: m[1], data })
      }
    }
  } catch {
    /* ignore missing reports dir */
  }

  const wordbanksDir = path.join(dir, 'wordbanks')
  const legacyBanks = []
  try {
    for (const name of fs.readdirSync(wordbanksDir)) {
      if (!name.endsWith('.json')) continue
      const data = tryReadJson(path.join(wordbanksDir, name))
      if (
        data &&
        typeof data === 'object' &&
        typeof data.id === 'string' &&
        /^wb-[a-z0-9-]{4,64}$/.test(data.id) &&
        Array.isArray(data.entries)
      ) {
        legacyBanks.push(data)
      }
    }
  } catch {
    /* ignore missing wordbanks dir */
  }

  runInTransaction(db, () => {
    if (legacyState && typeof legacyState === 'object') {
      upsertMeta(db, 'version', Number.isFinite(Number(legacyState.version)) ? Math.trunc(Number(legacyState.version)) : 1, now)
      upsertMeta(db, 'created_at', typeof legacyState.createdAt === 'string' && legacyState.createdAt ? legacyState.createdAt : now, now)
      upsertMeta(db, 'streak', legacyState.streak && typeof legacyState.streak === 'object' ? legacyState.streak : { count: 0, lastActiveDay: null }, now)
      upsertMeta(db, 'totals', legacyState.totals && typeof legacyState.totals === 'object' ? legacyState.totals : { answered: 0, correct: 0 }, now)
      upsertMeta(db, 'word_totals', legacyState.word && typeof legacyState.word === 'object' ? legacyState.word : { answered: 0, correct: 0 }, now)
      upsertMeta(db, 'word_recent', Array.isArray(legacyState.wordRecent) ? legacyState.wordRecent : [], now)
      upsertMeta(db, 'word_review_streak', Number.isFinite(Number(legacyState.wordReviewStreak)) ? Number(legacyState.wordReviewStreak) : 0, now)
      upsertMeta(db, 'word_bank_id', typeof legacyState.wordBankId === 'string' && legacyState.wordBankId ? legacyState.wordBankId : 'builtin', now)
      upsertMeta(db, 'settings', legacyState.settings && typeof legacyState.settings === 'object' ? legacyState.settings : {}, now)

      syncDailyStats(db, legacyState.daily, now)
      syncStudyLog(db, legacyState.log)
      syncWordMemory(db, legacyState.wordMemory, now)
      syncPendingItems(db, legacyState.pending, legacyState.wordPending, now)
    }

    for (const r of legacyReports) {
      writeReportToDb(db, r.day, r.data)
    }
    for (const b of legacyBanks) {
      writeWordBankToDb(db, b)
    }

    upsertMeta(
      db,
      'legacy_json_migrated',
      {
        migratedAt: now,
        hadState: Boolean(legacyState && typeof legacyState === 'object'),
        reports: legacyReports.length,
        wordbanks: legacyBanks.length,
      },
      now,
    )
  })
}

function ensureChunkMemoryColumns(db) {
  const cols = db.prepare('PRAGMA table_info(chunk_memory)').all()
  if (!cols.length) return
  if (!cols.some((c) => c && c.name === 'last_scene_index')) {
    db.exec('ALTER TABLE chunk_memory ADD COLUMN last_scene_index INTEGER NOT NULL DEFAULT -1;')
  }
}

/**
 * Upgrade SQLite schema data across versions inside a single transaction.
 * Preserves legacy tables (e.g. `wordbanks`) as read-only cold backups.
 */
export function migrateSchemaIfNeeded(db, targetVersion) {
  ensureChunkMemoryColumns(db)
  const currentVersion = Number(getMeta(db, 'schema_version', 0)) || 0
  if (currentVersion >= targetVersion) return

  const now = new Date().toISOString()
  runInTransaction(db, () => {
    if (currentVersion < 2) {
      const legacyRows = db
        .prepare('SELECT bank_id, name, source, entries_json, created_at FROM wordbanks ORDER BY id ASC')
        .all()
      const hasBank = db.prepare('SELECT 1 FROM word_banks WHERE bank_id = ?')
      for (const row of legacyRows) {
        if (!row || !row.bank_id || hasBank.get(row.bank_id)) continue
        const entries = safeJsonParse(row.entries_json, null)
        if (!Array.isArray(entries)) continue
        writeWordBankToDb(
          db,
          {
            id: row.bank_id,
            name: row.name,
            source: row.source,
            createdAt: row.created_at,
            entries,
          },
          { kind: 'custom' },
        )
      }
    }

    upsertMeta(db, 'schema_version', targetVersion, now)
  })
}
