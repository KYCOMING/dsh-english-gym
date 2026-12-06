import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { closeDb, dbPath, getDb, getMeta, upsertMeta } from '#core/db.js'
import { loadState, saveState } from '#core/store.js'
import { deleteReportsBefore, listReportDays, loadReport, saveReport } from '#features/report/reportRepo.js'
import {
  BUILTIN_LEXICON_VERSION,
  deleteWordBank,
  listWordBanks,
  loadWordBank,
} from '#features/word/wordBanks.js'
import {
  deleteCustomWordBank,
  getAffix,
  getWordMemory,
  getWordMorpheme,
  listCustomWordBanks,
  listWordFamilyByAffix,
  loadCustomWordBank,
  saveAffix,
  saveCustomWordBank,
  saveWordMorpheme,
} from '#features/word/wordRepo.js'
import {
  getWeeklyReport,
  getWeeklySubscription,
  insertWeeklyReport,
  listWeeklyReports,
  saveWeeklySubscription,
} from '#features/weekly/weeklyRepo.js'

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

const EXPECTED_TABLES = [
  'kv_meta',
  'daily_stats',
  'study_log',
  'word_memory',
  'pending_items',
  'daily_reports',
  'wordbanks',
  'coach_entries',
  'weekly_reports',
  'words',
  'word_banks',
  'word_bank_items',
  'affixes',
  'word_morphemes',
  'word_affix_links',
  'chunk_memory',
]

test('SQLite schema defines all 16 tables with auto-increment id primary keys, column comments, schema v4, and WAL mode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sqlite-schema-'))
  try {
    const db = getDb(dir)
    const modeRow = db.prepare('PRAGMA journal_mode').get()
    assert.equal(String(modeRow.journal_mode).toLowerCase(), 'wal')
    assert.equal(getMeta(db, 'schema_version'), 4)

    const rows = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
    const tableSql = new Map(rows.map((r) => [r.name, r.sql]))

    for (const table of EXPECTED_TABLES) {
      assert.ok(tableSql.has(table), `missing table ${table}`)
      const ddl = tableSql.get(table)
      assert.match(ddl, /id\s+INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/i, `${table} must have AUTOINCREMENT id`)
      assert.match(ddl, /--/, `${table} DDL must preserve column comments`)

      const cols = db.prepare(`PRAGMA table_info(${table})`).all()
      assert.equal(cols[0].name, 'id', `${table} first column must be id`)
      assert.equal(cols[0].pk, 1, `${table}.id must be primary key`)
      for (const col of cols) {
        assert.ok(ddl.includes(col.name), `${table}.${col.name} present`)
      }
    }
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('auto-increment ids increment for new rows and stay stable across updates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sqlite-id-'))
  try {
    const state = loadState(dir)
    state.daily = {
      '2026-11-20': { answered: 1, correct: 1 },
      '2026-11-21': { answered: 2, correct: 1 },
    }
    state.wordMemory = {
      alpha: { state: 'review', stability: 2.5, difficulty: 4.1, dueAt: 1000, lastAt: 500, reps: 1, lapses: 0, mastered: false, fsrs: 6 },
      beta: { stage: 2, dueAt: 2000, lastAt: 600, reps: 2, lapses: 1, mastered: false },
    }
    saveState(dir, state)

    const db = getDb(dir)
    const dailyBefore = db.prepare('SELECT id, day FROM daily_stats ORDER BY id ASC').all()
    assert.deepEqual(
      dailyBefore.map((r) => ({ id: r.id, day: r.day })),
      [
        { id: 1, day: '2026-11-20' },
        { id: 2, day: '2026-11-21' },
      ],
    )

    const memBefore = db.prepare('SELECT id, word_key FROM word_memory ORDER BY id ASC').all()
    assert.deepEqual(
      memBefore.map((r) => ({ id: r.id, word_key: r.word_key })),
      [
        { id: 1, word_key: 'alpha' },
        { id: 2, word_key: 'beta' },
      ],
    )

    // Update existing rows + add a third row; ids 1 and 2 must remain unchanged
    state.daily['2026-11-20'].answered = 5
    state.daily['2026-11-22'] = { answered: 3, correct: 3 }
    state.wordMemory.alpha.reps = 4
    saveState(dir, state)

    const dailyAfter = db.prepare('SELECT id, day, answered FROM daily_stats ORDER BY id ASC').all()
    assert.deepEqual(
      dailyAfter.map((r) => ({ id: r.id, day: r.day, answered: r.answered })),
      [
        { id: 1, day: '2026-11-20', answered: 5 },
        { id: 2, day: '2026-11-21', answered: 2 },
        { id: 3, day: '2026-11-22', answered: 3 },
      ],
    )

    const memAfter = db.prepare('SELECT id, word_key, reps FROM word_memory ORDER BY id ASC').all()
    assert.deepEqual(
      memAfter.map((r) => ({ id: r.id, word_key: r.word_key, reps: r.reps })),
      [
        { id: 1, word_key: 'alpha', reps: 4 },
        { id: 2, word_key: 'beta', reps: 2 },
      ],
    )
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('state, reports, and custom wordbanks round-trip cleanly across closeDb and reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sqlite-roundtrip-'))
  try {
    const s = loadState(dir)
    s.streak = { count: 4, lastActiveDay: '2026-11-28' }
    s.totals = { answered: 12, correct: 10 }
    s.word = { answered: 20, correct: 18 }
    s.wordBankId = 'wb-custom-1'
    s.wordRecent = ['compact', 'latency']
    s.wordReviewStreak = 3
    s.settings.reportLevel = 'C1'
    s.settings.customTopics = [{ id: 'ct-demo-1', label: 'Rust', topic: 'Rust' }]
    s.daily['2026-11-28'] = { answered: 2, correct: 2 }
    s.pending['p-1'] = { zh: '测试', en: 'test', hint: 'h', bankWords: ['compact'], source: 'topic', createdAt: '2026-11-28T01:00:00.000Z' }
    s.wordPending['w-1'] = { en: 'compact', zh: '紧凑的', createdAt: '2026-11-28T01:05:00.000Z', hadMiss: false }
    s.wordMemory.compact = {
      state: 'review',
      stability: 3.2,
      difficulty: 4.5,
      dueAt: 1800000000000,
      lastAt: 1799000000000,
      reps: 3,
      lapses: 0,
      mastered: false,
      fsrs: 6,
    }
    s.wordMemory.legacy = { stage: 2, dueAt: 1799500000000, lastAt: 1799000000000, reps: 1, lapses: 0, mastered: false }
    s.log['2026-11-28'] = {
      words: [{ en: 'compact', zh: '紧凑的', pos: 'adj', ok: true, at: '2026-11-28T01:10:00.000Z' }],
      phrases: [{ zh: '测试', en: 'test', answer: 'test', ok: true, score: 95, at: '2026-11-28T01:12:00.000Z' }],
    }
    saveState(dir, s)

    saveReport(dir, '2026-11-28', {
      id: 'rep-1',
      title: 'SQLite Migration',
      body: 'Body text',
      level: 'C1',
      topic: 'AI and technology',
      bankLink: true,
      bankId: 'wb-custom-1',
      enriched: true,
    })

    saveCustomWordBank(dir, {
      id: 'wb-custom-1',
      name: 'My Custom Bank',
      source: 'custom.csv',
      createdAt: '2026-11-28T00:00:00.000Z',
      entries: [{ word: 'compact', meaning: '紧凑的', pos: 'adj', uk: '', us: '', phonetic: '', example: '', exampleZh: '' }],
    })

    closeDb(dir)
    assert.equal(fs.existsSync(dbPath(dir)), true)

    const loaded = loadState(dir)
    assert.deepEqual(loaded.streak, s.streak)
    assert.deepEqual(loaded.totals, s.totals)
    assert.deepEqual(loaded.word, s.word)
    assert.equal(loaded.wordBankId, 'wb-custom-1')
    assert.deepEqual(loaded.wordRecent, ['compact', 'latency'])
    assert.equal(loaded.wordReviewStreak, 3)
    assert.equal(loaded.settings.reportLevel, 'C1')
    assert.deepEqual(loaded.settings.customTopics, [{ id: 'ct-demo-1', label: 'Rust', topic: 'Rust' }])
    assert.deepEqual(loaded.daily, s.daily)
    assert.deepEqual(loaded.pending, s.pending)
    assert.deepEqual(loaded.wordPending, s.wordPending)
    assert.deepEqual(loaded.wordMemory.compact, s.wordMemory.compact)
    assert.deepEqual(loaded.wordMemory.legacy, s.wordMemory.legacy)
    assert.deepEqual(loaded.log, s.log)

    const rep = loadReport(dir, '2026-11-28')
    assert.equal(rep.id, 'rep-1')
    assert.equal(rep.title, 'SQLite Migration')
    assert.deepEqual(listReportDays(dir), ['2026-11-28'])

    const banks = listCustomWordBanks(dir)
    assert.equal(banks.length, 1)
    assert.equal(banks[0].id, 'wb-custom-1')
    assert.equal(banks[0].count, 1)
    const bank = loadCustomWordBank(dir, 'wb-custom-1')
    assert.equal(bank.entries[0].word, 'compact')

    assert.equal(deleteCustomWordBank(dir, 'wb-custom-1'), true)
    assert.equal(loadCustomWordBank(dir, 'wb-custom-1'), null)
    assert.equal(deleteReportsBefore(dir, null), 1)
    assert.equal(loadReport(dir, '2026-11-28'), null)

    saveWeeklySubscription(dir, {
      enabled: true,
      scheduleId: 'sched-1',
      targetSessionId: 'sess-w1',
      anchorAt: '2026-11-28T09:00:00.000Z',
      timeZone: 'Asia/Shanghai',
      weekday: 6,
      time: '17:00:00',
    })
    insertWeeklyReport(dir, {
      id: 'weekly-roundtrip-1',
      trigger: 'scheduled',
      periodStart: '2026-11-21T09:00:00.000Z',
      periodEnd: '2026-11-28T09:00:00.000Z',
      startDay: '2026-11-21',
      endDay: '2026-11-28',
      aiStatus: 'ready',
      headline: '周报持久化测试',
      seen: false,
      payload: { version: 1, headline: '周报持久化测试' },
    })
    closeDb(dir)

    const sub = getWeeklySubscription(dir)
    assert.equal(sub.enabled, true)
    assert.equal(sub.scheduleId, 'sched-1')
    assert.equal(sub.targetSessionId, 'sess-w1')
    const wList = listWeeklyReports(dir)
    assert.equal(wList.length, 1)
    assert.equal(getWeeklyReport(dir, 'weekly-roundtrip-1').headline, '周报持久化测试')
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('migrates legacy state.json, reports/*.json, and wordbanks/*.json once without deleting backups or crashing on corrupt files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sqlite-migrate-'))
  try {
    writeJson(path.join(dir, 'state.json'), {
      version: 1,
      streak: { count: 6, lastActiveDay: '2026-11-20' },
      totals: { answered: 8, correct: 7 },
      daily: { '2026-11-20': { answered: 8, correct: 7 } },
      word: { answered: 5, correct: 4 },
      wordBankId: 'wb-legacy-01',
      wordMemory: {
        resilient: { state: 'review', stability: 5.5, difficulty: 3.1, dueAt: 1800000000000, lastAt: 1799000000000, reps: 2, lapses: 0, mastered: false, fsrs: 6 },
      },
      settings: { reportLevel: 'B2', topicId: 'software' },
      log: { '2026-11-20': { words: [{ en: 'resilient', zh: '有弹性的', ok: true, at: '2026-11-20T10:00:00.000Z' }], phrases: [] } },
    })
    writeJson(path.join(dir, 'reports', '2026-11-20.json'), {
      id: 'legacy-rep-1',
      title: 'Legacy Report',
      body: 'Legacy body',
      level: 'B2',
      topic: 'software development and engineering',
    })
    fs.writeFileSync(path.join(dir, 'reports', '2026-11-21.json'), '{corrupt json', 'utf8')
    writeJson(path.join(dir, 'wordbanks', 'wb-legacy-01.json'), {
      id: 'wb-legacy-01',
      name: 'Legacy Bank',
      source: 'legacy.txt',
      createdAt: '2026-11-20T09:00:00.000Z',
      entries: [{ word: 'resilient', meaning: '有弹性的' }],
    })
    fs.writeFileSync(path.join(dir, 'wordbanks', 'wb-corrupt-02.json'), '{broken', 'utf8')

    // First load triggers automatic one-time migration
    const migrated = loadState(dir)
    assert.equal(migrated.streak.count, 6)
    assert.equal(migrated.totals.answered, 8)
    assert.equal(migrated.settings.reportLevel, 'B2')
    assert.equal(migrated.wordBankId, 'wb-legacy-01')
    assert.ok(migrated.wordMemory.resilient)
    assert.equal(loadReport(dir, '2026-11-20').title, 'Legacy Report')
    assert.equal(loadReport(dir, '2026-11-21'), null)
    assert.equal(loadCustomWordBank(dir, 'wb-legacy-01').name, 'Legacy Bank')

    // Original JSON files stay intact as backups
    assert.equal(fs.existsSync(path.join(dir, 'state.json')), true)
    assert.equal(fs.existsSync(path.join(dir, 'reports', '2026-11-20.json')), true)
    assert.equal(fs.existsSync(path.join(dir, 'wordbanks', 'wb-legacy-01.json')), true)

    // Subsequent SQLite changes are never overwritten by legacy JSON on reopen
    migrated.streak.count = 99
    saveState(dir, migrated)
    closeDb(dir)

    const reopened = loadState(dir)
    assert.equal(reopened.streak.count, 99)

    // Confirm raw SQLite file can also be inspected directly with node:sqlite
    closeDb(dir)
    const raw = new DatabaseSync(dbPath(dir))
    const flag = raw.prepare("SELECT value_json FROM kv_meta WHERE meta_key = 'legacy_json_migrated'").get()
    assert.ok(flag)
    raw.close()
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('seeds all 4 built-in word banks into words, word_banks, and word_bank_items with lossless overrides and idempotent reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sqlite-builtins-'))
  try {
    const banks = listWordBanks(dir)
    assert.deepEqual(
      banks.map((b) => ({ id: b.id, count: b.count, builtin: b.builtin })),
      [
        { id: 'builtin', count: 4535, builtin: true },
        { id: 'builtin-cet6', count: 3990, builtin: true },
        { id: 'builtin-ielts', count: 5238, builtin: true },
        { id: 'builtin-toefl', count: 10357, builtin: true },
      ],
    )

    const db = getDb(dir)
    assert.equal(getMeta(db, 'builtin_lexicon_version'), BUILTIN_LEXICON_VERSION)
    assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM words WHERE source = 'builtin'").get().cnt, 12862)
    assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM word_banks WHERE kind = 'builtin'").get().cnt, 4)
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM word_bank_items').get().cnt, 24120)

    // Overlapping word shares one canonical row in `words`, while preserving bank-specific meaning/example
    assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM words WHERE word_key = 'abandon'").get().cnt, 1)
    const cet4Json = JSON.parse(fs.readFileSync(path.resolve('src/features/word/data/cet4.json'), 'utf8'))
    const toeflJson = JSON.parse(fs.readFileSync(path.resolve('src/features/word/data/toefl.json'), 'utf8'))
    const cet4Expected = cet4Json.entries.find((e) => e.word === 'abandon')
    const toeflExpected = toeflJson.entries.find((e) => e.word === 'abandon')
    const cet4Loaded = loadWordBank(dir, 'builtin').entries.find((e) => e.word === 'abandon')
    const toeflLoaded = loadWordBank(dir, 'builtin-toefl').entries.find((e) => e.word === 'abandon')
    assert.equal(cet4Loaded.meaning, cet4Expected.meaning)
    assert.equal(cet4Loaded.example, cet4Expected.example)
    assert.equal(toeflLoaded.meaning, toeflExpected.meaning)
    assert.equal(toeflLoaded.example, toeflExpected.example)

    const bankIdBefore = db.prepare("SELECT id FROM word_banks WHERE bank_id = 'builtin'").get().id
    const wordIdBefore = db.prepare("SELECT id FROM words WHERE word_key = 'abandon'").get().id

    closeDb(dir)
    const banksAfter = listWordBanks(dir)
    assert.equal(banksAfter.length, 4)
    const dbAfter = getDb(dir)
    assert.equal(dbAfter.prepare("SELECT id FROM word_banks WHERE bank_id = 'builtin'").get().id, bankIdBefore)
    assert.equal(dbAfter.prepare("SELECT id FROM words WHERE word_key = 'abandon'").get().id, wordIdBefore)
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('migrates v1 SQLite database to v2 with zero user data loss and preserves legacy wordbanks cold backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sqlite-v1-v2-'))
  try {
    const file = dbPath(dir)
    const raw = new DatabaseSync(file)
    raw.exec(`
      CREATE TABLE kv_meta (id INTEGER PRIMARY KEY AUTOINCREMENT, meta_key TEXT NOT NULL UNIQUE, value_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE daily_stats (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL UNIQUE, answered INTEGER NOT NULL DEFAULT 0, correct INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE study_log (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, kind TEXT NOT NULL, item_key TEXT NOT NULL, en TEXT NOT NULL DEFAULT '', zh TEXT NOT NULL DEFAULT '', pos TEXT NOT NULL DEFAULT '', answer TEXT NOT NULL DEFAULT '', ok INTEGER NOT NULL DEFAULT 0, score INTEGER NOT NULL DEFAULT 0, studied_at TEXT NOT NULL DEFAULT '', UNIQUE (day, kind, item_key));
      CREATE TABLE word_memory (id INTEGER PRIMARY KEY AUTOINCREMENT, word_key TEXT NOT NULL UNIQUE, state TEXT NOT NULL DEFAULT '', stability REAL, difficulty REAL, due_at INTEGER, last_at INTEGER NOT NULL DEFAULT 0, reps INTEGER NOT NULL DEFAULT 0, lapses INTEGER NOT NULL DEFAULT 0, mastered INTEGER NOT NULL DEFAULT 0, fsrs_version INTEGER, legacy_stage INTEGER, updated_at TEXT NOT NULL);
      CREATE TABLE pending_items (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, item_uuid TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (kind, item_uuid));
      CREATE TABLE daily_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL UNIQUE, report_uuid TEXT NOT NULL DEFAULT '', level TEXT NOT NULL DEFAULT '', topic TEXT NOT NULL DEFAULT '', bank_link INTEGER NOT NULL DEFAULT 0, bank_id TEXT, enriched INTEGER NOT NULL DEFAULT 1, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE wordbanks (id INTEGER PRIMARY KEY AUTOINCREMENT, bank_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'import', word_count INTEGER NOT NULL DEFAULT 0, entries_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE coach_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, entry_uuid TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL DEFAULT '', day TEXT NOT NULL, mode TEXT NOT NULL, mixed INTEGER NOT NULL DEFAULT 0, dedup_key TEXT NOT NULL UNIQUE, original_text TEXT NOT NULL, summary_zh TEXT NOT NULL DEFAULT '', spoken_en TEXT NOT NULL DEFAULT '', casual_en TEXT NOT NULL DEFAULT '', score INTEGER, verdict TEXT NOT NULL DEFAULT '', tip TEXT NOT NULL DEFAULT '', asr_hint TEXT NOT NULL DEFAULT '', highlights_json TEXT NOT NULL DEFAULT '[]', seen INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE weekly_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, report_uuid TEXT NOT NULL UNIQUE, trigger_kind TEXT NOT NULL DEFAULT 'scheduled', period_start TEXT NOT NULL, period_end TEXT NOT NULL, start_day TEXT NOT NULL, end_day TEXT NOT NULL, ai_status TEXT NOT NULL DEFAULT 'ready', headline TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    `)
    const now = '2026-12-01T09:00:00.000Z'
    const putMeta = raw.prepare('INSERT INTO kv_meta (meta_key, value_json, created_at, updated_at) VALUES (?, ?, ?, ?)')
    putMeta.run('schema_version', '1', now, now)
    putMeta.run('legacy_json_migrated', JSON.stringify({ migratedAt: now }), now, now)
    putMeta.run('word_bank_id', JSON.stringify('wb-v1-custom'), now, now)

    raw.prepare('INSERT INTO daily_stats (day, answered, correct, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('2026-12-01', 5, 4, now, now)
    raw.prepare("INSERT INTO study_log (day, kind, item_key, en, zh, pos, answer, ok, score, studied_at) VALUES ('2026-12-01', 'word', 'compact', 'compact', '紧凑的', 'adj', '', 1, 0, ?)").run(now)
    raw.prepare("INSERT INTO word_memory (word_key, state, stability, difficulty, due_at, last_at, reps, lapses, mastered, fsrs_version, legacy_stage, updated_at) VALUES ('compact', 'review', 4.2, 3.8, 1800000000000, 1799000000000, 3, 0, 0, 6, NULL, ?)").run(now)
    raw.prepare("INSERT INTO daily_reports (day, report_uuid, level, topic, bank_link, bank_id, enriched, payload_json, created_at, updated_at) VALUES ('2026-12-01', 'r-v1', 'B1', 'AI', 1, 'wb-v1-custom', 1, '{\"title\":\"V1 Report\",\"body\":\"Body\"}', ?, ?)").run(now, now)
    raw.prepare("INSERT INTO coach_entries (entry_uuid, session_id, day, mode, mixed, dedup_key, original_text, summary_zh, spoken_en, created_at) VALUES ('c-v1', 's1', '2026-12-01', 'zh2en', 0, 'dk-1', '测试', 'test', 'test', ?)").run(now)
    raw.prepare("INSERT INTO weekly_reports (report_uuid, trigger_kind, period_start, period_end, start_day, end_day, ai_status, headline, payload_json, created_at, updated_at) VALUES ('w-v1', 'manual', ?, ?, '2026-11-24', '2026-12-01', 'ready', 'V1 Weekly', '{}', ?, ?)").run(now, now, now, now)

    const putLegacyBank = raw.prepare('INSERT INTO wordbanks (bank_id, name, source, word_count, entries_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    putLegacyBank.run(
      'wb-v1-custom',
      'V1 Custom Bank',
      'v1.csv',
      2,
      JSON.stringify([
        { word: 'compact', meaning: '自定义紧凑释义', pos: 'adj', uk: '', us: '', phonetic: 'ˈkɒmpækt', example: '', exampleZh: '' },
        { word: 'vibecoding', meaning: '氛围编程', pos: 'n', uk: '', us: '', phonetic: '', example: '', exampleZh: '' },
      ]),
      now,
      now,
    )
    putLegacyBank.run(
      'wb-v1-second',
      'V1 Second Bank',
      'v2.csv',
      1,
      JSON.stringify([{ word: 'vibecoding', meaning: '第二词库释义' }]),
      now,
      now,
    )
    raw.close()

    const db = getDb(dir)
    assert.equal(getMeta(db, 'schema_version'), 4)

    const allBanks = listWordBanks(dir)
    assert.equal(allBanks.filter((b) => b.builtin).length, 4)
    assert.equal(allBanks.filter((b) => !b.builtin).length, 2)

    // Existing user tables remain completely intact
    assert.equal(getWordMemory(dir, 'compact').stability, 4.2)
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM daily_stats').get().cnt, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM study_log').get().cnt, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM daily_reports').get().cnt, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM coach_entries').get().cnt, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM weekly_reports').get().cnt, 1)
    // Legacy `wordbanks` cold backup table is preserved
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM wordbanks').get().cnt, 2)

    // Custom bank keeps its own meaning and explicit empty uk/us even after built-in seeding
    const custom1 = loadWordBank(dir, 'wb-v1-custom')
    assert.equal(custom1.name, 'V1 Custom Bank')
    assert.equal(custom1.entries[0].meaning, '自定义紧凑释义')
    assert.equal(custom1.entries[0].uk, '')
    assert.equal(custom1.entries[0].us, '')
    assert.equal(custom1.entries[0].phonetic, 'ˈkɒmpækt')
    assert.equal(custom1.entries[1].word, 'vibecoding')

    // Deleting wb-v1-custom keeps vibecoding (referenced by wb-v1-second) and compact (builtin)
    assert.equal(deleteWordBank(dir, 'wb-v1-custom'), true)
    assert.ok(db.prepare("SELECT 1 FROM words WHERE word_key = 'vibecoding'").get())
    assert.ok(db.prepare("SELECT 1 FROM words WHERE word_key = 'compact' AND source = 'builtin'").get())
    assert.equal(loadWordBank(dir, 'wb-v1-second').entries[0].meaning, '第二词库释义')

    // Deleting wb-v1-second prunes orphaned custom-only word while preserving word_memory
    assert.equal(deleteWordBank(dir, 'wb-v1-second'), true)
    assert.equal(db.prepare("SELECT 1 FROM words WHERE word_key = 'vibecoding'").get(), undefined)
    assert.equal(getWordMemory(dir, 'compact').stability, 4.2)
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('upgrading builtin_lexicon_version refreshes built-in banks without touching custom banks or word_memory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sqlite-lex-upgrade-'))
  try {
    listWordBanks(dir)
    saveCustomWordBank(dir, {
      id: 'wb-keep-me',
      name: 'Keep Me',
      source: 'keep.txt',
      entries: [
        { word: 'compact', meaning: '我的紧凑', uk: '', us: '', phonetic: 'ˈkɒmpækt' },
        { word: 'customonly', meaning: '仅自定义' },
      ],
    })
    const db = getDb(dir)
    const now = new Date().toISOString()
    db.prepare(
      "INSERT INTO word_memory (word_key, state, stability, difficulty, due_at, last_at, reps, lapses, mastered, fsrs_version, legacy_stage, updated_at) VALUES ('compact', 'review', 6.5, 3.0, 1800000000000, 1799000000000, 4, 0, 0, 6, NULL, ?)",
    ).run(now)

    // Simulate a built-in lexicon version bump
    upsertMeta(db, 'builtin_lexicon_version', 0)
    listWordBanks(dir)

    assert.equal(getMeta(db, 'builtin_lexicon_version'), BUILTIN_LEXICON_VERSION)
    const kept = loadCustomWordBank(dir, 'wb-keep-me')
    assert.equal(kept.entries.length, 2)
    assert.equal(kept.entries[0].meaning, '我的紧凑')
    assert.equal(kept.entries[1].meaning, '仅自定义')
    assert.equal(getWordMemory(dir, 'compact').stability, 6.5)
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('morpheme tables seed from built-in JSON and support affix/morpheme round-trips, word-family queries, cascade deletes, and v2-to-v3 upgrades', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sqlite-morphemes-'))
  try {
    // 1. Fresh DB + built-in word banks seeds the three morpheme tables with curated entries
    listWordBanks(dir)
    const db = getDb(dir)
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM affixes').get().cnt, 332)
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM word_morphemes').get().cnt, 50)
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM word_affix_links').get().cnt, 98)
    assert.equal(getMeta(db, 'builtin_morphemes_version'), 2)

    // 2. Affix upsert preserves AUTOINCREMENT id across updates
    assert.equal(
      saveAffix(dir, {
        affixKey: 'tract',
        affixKind: 'root',
        display: 'tract',
        variants: ['tract'],
        meaningZh: '拉，拽',
        origin: 'latin',
        note: 'trahere',
      }),
      true,
    )
    const affixId1 = db.prepare("SELECT id FROM affixes WHERE affix_key = 'tract' AND affix_kind = 'root'").get().id
    assert.equal(
      saveAffix(dir, {
        affixKey: 'tract',
        affixKind: 'root',
        display: 'tract / trah',
        variants: ['tract', 'trah'],
        meaningZh: '拉，引，抽',
        origin: 'latin',
        note: 'from Latin trahere',
      }),
      true,
    )
    const affixId2 = db.prepare("SELECT id FROM affixes WHERE affix_key = 'tract' AND affix_kind = 'root'").get().id
    assert.equal(affixId2, affixId1)
    const loadedAffix = getAffix(dir, { affixKey: 'tract', affixKind: 'root' })
    assert.equal(loadedAffix.display, 'tract / trah')
    assert.deepEqual(loadedAffix.variants, ['tract', 'trah'])
    assert.equal(loadedAffix.meaningZh, '拉，引，抽')

    // 3. Morpheme breakdown write populates word_morphemes & word_affix_links and queries by bank or globally
    saveCustomWordBank(dir, {
      id: 'wb-morph-custom',
      name: 'Morph Custom',
      source: 'morph.txt',
      entries: [{ word: 'pseudotract', meaning: '伪牵引词' }],
    })
    assert.equal(
      saveWordMorpheme(dir, {
        wordKey: 'abstract',
        splittable: true,
        parts: [
          { text: 'abs-', kind: 'prefix', affixKey: 'ab-', meaning: '离开' },
          { text: 'tract', kind: 'root', affixKey: 'tract', meaning: '拉' },
        ],
        mnemonic: '把具体特征从表面抽离(ab-)拉出(tract)来，就是“抽象的”。',
        source: 'llm',
      }),
      true,
    )
    assert.equal(
      saveWordMorpheme(dir, {
        wordKey: 'pseudotract',
        splittable: true,
        parts: [{ text: 'tract', kind: 'root', affixKey: 'tract', meaning: '拉' }],
        mnemonic: '测试自定义词的词根链接。',
        source: 'llm',
      }),
      true,
    )

    const loadedMorph = getWordMorpheme(dir, 'abstract')
    assert.equal(loadedMorph.splittable, true)
    assert.equal(loadedMorph.parts.length, 2)
    assert.equal(loadedMorph.parts[1].affixKey, 'tract')

    const globalFamily = listWordFamilyByAffix(dir, {
      affixKey: 'tract',
      affixKind: 'root',
      limit: 200,
    })
    const globalKeys = globalFamily.map((item) => item.wordKey)
    assert.ok(globalKeys.includes('abstract'))
    assert.ok(globalKeys.includes('pseudotract'))
    const builtinFamily = listWordFamilyByAffix(dir, {
      affixKey: 'tract',
      affixKind: 'root',
      bankId: 'builtin',
      limit: 200,
    })
    const builtinKeys = builtinFamily.map((item) => item.wordKey)
    assert.ok(builtinKeys.includes('abstract'))
    assert.ok(!builtinKeys.includes('pseudotract'))
    assert.ok(builtinFamily.every((item) => item.meaning.length > 0))

    // 4. Deleting a custom bank never fails FK or deletes cached word_morphemes
    assert.equal(deleteWordBank(dir, 'wb-morph-custom'), true)
    assert.ok(getWordMorpheme(dir, 'pseudotract'))

    // 5. Deleting from word_morphemes cascades to word_affix_links
    db.prepare("DELETE FROM word_morphemes WHERE word_key = 'abstract'").run()
    assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM word_affix_links WHERE word_key = 'abstract'").get().cnt, 0)

    // 6. Simulate a v2 database upgrading to v3 without losing existing word_banks / words / word_bank_items
    upsertMeta(db, 'schema_version', 2)
    closeDb(dir)
    const upgraded = getDb(dir)
    assert.equal(getMeta(upgraded, 'schema_version'), 4)
    assert.equal(upgraded.prepare("SELECT COUNT(*) AS cnt FROM word_banks WHERE kind = 'builtin'").get().cnt, 4)
    assert.ok(getAffix(dir, { affixKey: 'tract', affixKind: 'root' }))
    assert.ok(getWordMorpheme(dir, 'pseudotract'))
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('upgrading builtin_morphemes_version from v1 to v2 prunes stale mechanical rows while preserving source=llm cache and links', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sqlite-morph-upgrade-'))
  try {
    listWordBanks(dir)
    const db = getDb(dir)

    // Simulate a v1 database that still has stale mechanical source='builtin' rows
    // plus a user-generated source='llm' row (including an override on a curated word 'abstract' and a new word 'international')
    assert.equal(
      saveWordMorpheme(dir, {
        wordKey: 'stalemechanical',
        splittable: false,
        parts: [],
        mnemonic: '旧版机械占位词。',
        source: 'builtin',
      }),
      true,
    )
    assert.equal(
      saveWordMorpheme(dir, {
        wordKey: 'abstract',
        splittable: true,
        parts: [
          { text: 'abs-', kind: 'prefix', affixKey: 'ab-', meaning: '脱离' },
          { text: 'tract', kind: 'root', affixKey: 'tract', meaning: '拉' },
        ],
        mnemonic: 'LLM 自定义保留记忆锚点。',
        source: 'llm',
      }),
      true,
    )
    assert.equal(
      saveWordMorpheme(dir, {
        wordKey: 'international',
        splittable: true,
        parts: [
          { text: 'inter-', kind: 'prefix', affixKey: 'inter-', meaning: '在…之间' },
          { text: 'nation', kind: 'root', affixKey: 'nat', meaning: '出生/国家' },
          { text: '-al', kind: 'suffix', affixKey: '-al', meaning: '…的' },
        ],
        mnemonic: '国(nation)与国之间(inter-)的(-al)。',
        source: 'llm',
      }),
      true,
    )

    upsertMeta(db, 'builtin_morphemes_version', 1)
    closeDb(dir)

    // Reopening + listing banks triggers v1 -> v2 builtin morpheme sync
    listWordBanks(dir)
    const upgradedDb = getDb(dir)
    assert.equal(getMeta(upgradedDb, 'builtin_morphemes_version'), 2)

    // Stale mechanical builtin row was pruned
    assert.equal(getWordMorpheme(dir, 'stalemechanical'), null)

    // Both source='llm' rows and their word_affix_links survived untouched
    const llmAbstract = getWordMorpheme(dir, 'abstract')
    assert.equal(llmAbstract.source, 'llm')
    assert.equal(llmAbstract.mnemonic, 'LLM 自定义保留记忆锚点。')
    assert.equal(
      upgradedDb.prepare("SELECT COUNT(*) AS cnt FROM word_affix_links WHERE word_key = 'abstract'").get().cnt,
      2,
    )

    const llmIntl = getWordMorpheme(dir, 'international')
    assert.equal(llmIntl.source, 'llm')
    assert.equal(llmIntl.parts.length, 3)
    assert.equal(
      upgradedDb.prepare("SELECT COUNT(*) AS cnt FROM word_affix_links WHERE word_key = 'international'").get().cnt,
      3,
    )

    // Other 49 curated builtin entries remain synced
    assert.equal(upgradedDb.prepare("SELECT COUNT(*) AS cnt FROM word_morphemes WHERE source = 'builtin'").get().cnt, 49)
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
