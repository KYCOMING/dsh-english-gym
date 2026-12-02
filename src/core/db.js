import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const DB_FILENAME = 'english-gym.db'
export const SCHEMA_VERSION = 1

const dbCache = new Map()
let exitHookRegistered = false

export function dbPath(dir) {
  return path.join(dir, DB_FILENAME)
}

const SCHEMA_SQL = `
-- ============================================================
-- 1. 全局元数据与偏好设置表（对应原 state.json 的标量与配置字段）
-- ============================================================
CREATE TABLE IF NOT EXISTS kv_meta (
  id          INTEGER PRIMARY KEY AUTOINCREMENT, -- 自增主键 ID
  meta_key    TEXT    NOT NULL UNIQUE,           -- 全局配置或元数据键名（如 settings、streak、totals、word_totals、word_bank_id、word_recent、word_review_streak、created_at、version、schema_version、legacy_json_migrated）
  value_json  TEXT    NOT NULL,                  -- JSON 序列化的配置或状态值
  created_at  TEXT    NOT NULL,                  -- 创建时间（ISO-8601）
  updated_at  TEXT    NOT NULL                   -- 最近更新时间（ISO-8601）
);

-- ============================================================
-- 2. 按天短语答题汇总表（对应原 state.daily）
-- ============================================================
CREATE TABLE IF NOT EXISTS daily_stats (
  id          INTEGER PRIMARY KEY AUTOINCREMENT, -- 自增主键 ID
  day         TEXT    NOT NULL UNIQUE,           -- 本地日期键（YYYY-MM-DD）
  answered    INTEGER NOT NULL DEFAULT 0,        -- 当天短语累计作答次数
  correct     INTEGER NOT NULL DEFAULT 0,        -- 当天短语累计答对次数
  created_at  TEXT    NOT NULL,                  -- 创建时间（ISO-8601）
  updated_at  TEXT    NOT NULL                   -- 最近更新时间（ISO-8601）
);

-- ============================================================
-- 3. 每日学习明细表（对应原 state.log，供数据看板与热力图使用）
-- ============================================================
CREATE TABLE IF NOT EXISTS study_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT, -- 自增主键 ID
  day         TEXT    NOT NULL,                  -- 学习日期（YYYY-MM-DD）
  kind        TEXT    NOT NULL,                  -- 练习类型：word（单词）或 phrase（短语）
  item_key    TEXT    NOT NULL,                  -- 当天去重键：单词为小写英文，短语为中文题干
  en          TEXT    NOT NULL DEFAULT '',       -- 英文单词或参考英文译文
  zh          TEXT    NOT NULL DEFAULT '',       -- 中文释义或中文题干
  pos         TEXT    NOT NULL DEFAULT '',       -- 词性（仅单词记录使用）
  answer      TEXT    NOT NULL DEFAULT '',       -- 用户提交的英文译文（仅短语记录使用）
  ok          INTEGER NOT NULL DEFAULT 0,        -- 是否答对（0=否，1=是）
  score       INTEGER NOT NULL DEFAULT 0,        -- 评分 0-100（仅短语记录使用）
  studied_at  TEXT    NOT NULL DEFAULT '',       -- 最近一次练习时间（ISO-8601）
  UNIQUE (day, kind, item_key)
);
CREATE INDEX IF NOT EXISTS idx_study_log_day ON study_log (day);

-- ============================================================
-- 4. 单词 FSRS-6 记忆进度表（对应原 state.wordMemory）
-- ============================================================
CREATE TABLE IF NOT EXISTS word_memory (
  id            INTEGER PRIMARY KEY AUTOINCREMENT, -- 自增主键 ID
  word_key      TEXT    NOT NULL UNIQUE,           -- 归一化后的小写英文单词键
  state         TEXT    NOT NULL DEFAULT '',       -- FSRS 记忆状态：learning / relearning / review
  stability     REAL,                              -- FSRS 记忆稳定性 S（单位：天；兼容旧版记录可为空）
  difficulty    REAL,                              -- FSRS 记忆难度 D（范围 1-10；兼容旧版记录可为空）
  due_at        INTEGER,                           -- 下次应复习时间戳（毫秒；已掌握为 NULL）
  last_at       INTEGER NOT NULL DEFAULT 0,        -- 最近一次复习时间戳（毫秒）
  reps          INTEGER NOT NULL DEFAULT 0,        -- 累计复习次数
  lapses        INTEGER NOT NULL DEFAULT 0,        -- 累计遗忘次数
  mastered      INTEGER NOT NULL DEFAULT 0,        -- 是否已掌握（0=否，1=是）
  fsrs_version  INTEGER,                           -- FSRS 算法版本号（新版为 6，旧版艾宾浩斯记录为空）
  legacy_stage  INTEGER,                           -- 兼容旧版艾宾浩斯阶段字段（无则为 NULL）
  updated_at    TEXT    NOT NULL                   -- 最近更新时间（ISO-8601）
);
CREATE INDEX IF NOT EXISTS idx_word_memory_due     ON word_memory (mastered, due_at);
CREATE INDEX IF NOT EXISTS idx_word_memory_last_at ON word_memory (last_at);

-- ============================================================
-- 5. 待作答/待评分临时题池表（对应原 state.pending 与 state.wordPending）
-- ============================================================
CREATE TABLE IF NOT EXISTS pending_items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT, -- 自增主键 ID
  kind          TEXT    NOT NULL,                  -- 题目类型：phrase（短语题）或 word（单词题）
  item_uuid     TEXT    NOT NULL,                  -- 前端交互使用的题目 UUID
  payload_json  TEXT    NOT NULL,                  -- 题目完整上下文 JSON
  created_at    TEXT    NOT NULL,                  -- 出题时间（ISO-8601）
  UNIQUE (kind, item_uuid)
);
CREATE INDEX IF NOT EXISTS idx_pending_items_kind_created ON pending_items (kind, created_at);

-- ============================================================
-- 6. 每日文章缓存表（对应原 reports/YYYY-MM-DD.json）
-- ============================================================
CREATE TABLE IF NOT EXISTS daily_reports (
  id            INTEGER PRIMARY KEY AUTOINCREMENT, -- 自增主键 ID
  day           TEXT    NOT NULL UNIQUE,           -- 文章所属日期（YYYY-MM-DD）
  report_uuid   TEXT    NOT NULL DEFAULT '',       -- 文章唯一标识
  level         TEXT    NOT NULL DEFAULT '',       -- CEFR 难度等级（A1-C2）
  topic         TEXT    NOT NULL DEFAULT '',       -- 内容方向主题
  bank_link     INTEGER NOT NULL DEFAULT 0,        -- 是否开启词库关联（0=否，1=是）
  bank_id       TEXT,                              -- 关联的词库 ID（未开启为 NULL）
  enriched      INTEGER NOT NULL DEFAULT 1,        -- 是否已完成二阶段翻译/要点增强（0=否，1=是）
  payload_json  TEXT    NOT NULL,                  -- 文章完整 JSON（段落、译文、语法解析缓存、配题等）
  created_at    TEXT    NOT NULL,                  -- 创建时间（ISO-8601）
  updated_at    TEXT    NOT NULL                   -- 最近更新时间（ISO-8601）
);

-- ============================================================
-- 7. 自定义词库表（对应原 wordbanks/wb-*.json）
-- ============================================================
CREATE TABLE IF NOT EXISTS wordbanks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT, -- 自增主键 ID
  bank_id       TEXT    NOT NULL UNIQUE,           -- 自定义词库业务 ID（如 wb-xxx）
  name          TEXT    NOT NULL,                  -- 词库显示名称
  source        TEXT    NOT NULL DEFAULT 'import', -- 导入来源文件名或 paste
  word_count    INTEGER NOT NULL DEFAULT 0,        -- 有效词条总数
  entries_json  TEXT    NOT NULL,                  -- 词条数组 JSON
  created_at    TEXT    NOT NULL,                  -- 导入时间（ISO-8601）
  updated_at    TEXT    NOT NULL                   -- 最近更新时间（ISO-8601）
);

-- ============================================================
-- 8. 口语实战伴随记录表（完全解耦于刷题复习队列与看板统计）
-- ============================================================
CREATE TABLE IF NOT EXISTS coach_entries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT, -- 自增主键 ID
  entry_uuid      TEXT    NOT NULL UNIQUE,           -- 前端与推送使用的记录唯一标识
  session_id      TEXT    NOT NULL DEFAULT '',       -- 来源 DSH 会话 ID
  day             TEXT    NOT NULL,                  -- 本地日期键（YYYY-MM-DD，便于按时间清理）
  mode            TEXT    NOT NULL,                  -- 分析方向：zh2en（中译英）或 en2zh（英译中评分）
  mixed           INTEGER NOT NULL DEFAULT 0,        -- 是否中英夹杂补全（0=否，1=是）
  dedup_key       TEXT    NOT NULL UNIQUE,           -- 去重键（session_id + 事件标识 + 文本摘要）
  original_text   TEXT    NOT NULL,                  -- 清洗后的用户原始指令文本
  summary_zh      TEXT    NOT NULL DEFAULT '',       -- 中文核心原意（zh2en）或英文回译核对（en2zh）
  spoken_en       TEXT    NOT NULL DEFAULT '',       -- 地道口语英文（含 **word** 重读标记）
  casual_en       TEXT    NOT NULL DEFAULT '',       -- 可选更简短随口版英文
  score           INTEGER,                           -- 英文实战口语评分 0-100（zh2en 为 NULL）
  verdict         TEXT    NOT NULL DEFAULT '',       -- 简短结论标签（如「清楚但略中式」）
  tip             TEXT    NOT NULL DEFAULT '',       -- 1-2 句具体中文点评
  asr_hint        TEXT    NOT NULL DEFAULT '',       -- 疑似语音识别同音误识提醒
  highlights_json TEXT    NOT NULL DEFAULT '[]',     -- 核心表达数组 JSON（[{en, zh}]）
  seen            INTEGER NOT NULL DEFAULT 0,        -- 用户是否已读（0=未读，1=已读）
  created_at      TEXT    NOT NULL                   -- 创建时间（ISO-8601）
);
CREATE INDEX IF NOT EXISTS idx_coach_entries_session_id ON coach_entries (session_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_coach_entries_day        ON coach_entries (day);
CREATE INDEX IF NOT EXISTS idx_coach_entries_seen       ON coach_entries (seen);

-- ============================================================
-- 9. 学习周报归档表（由 DSH 定时任务推送或手动预览生成）
-- ============================================================
CREATE TABLE IF NOT EXISTS weekly_reports (
  id            INTEGER PRIMARY KEY AUTOINCREMENT, -- 自增主键 ID
  report_uuid   TEXT    NOT NULL UNIQUE,           -- 前端与推送使用的周报唯一标识
  trigger_kind  TEXT    NOT NULL DEFAULT 'scheduled', -- 生成来源：scheduled（定时推送）或 manual（手动预览）
  period_start  TEXT    NOT NULL,                  -- 统计起始时间（ISO-8601，含）
  period_end    TEXT    NOT NULL,                  -- 统计截止时间（ISO-8601，不含）
  start_day     TEXT    NOT NULL,                  -- 统计起始本地日期（YYYY-MM-DD）
  end_day       TEXT    NOT NULL,                  -- 统计截止本地日期（YYYY-MM-DD，便于按时间清理）
  ai_status     TEXT    NOT NULL DEFAULT 'ready',  -- AI 复盘状态：ready（已完成）/ fallback（纯统计降级）
  headline      TEXT    NOT NULL DEFAULT '',       -- 周报一句话标题摘要
  payload_json  TEXT    NOT NULL,                  -- 完整周报统计与 AI 分析 JSON
  seen          INTEGER NOT NULL DEFAULT 0,        -- 用户是否已读（0=未读，1=已读）
  created_at    TEXT    NOT NULL,                  -- 生成时间（ISO-8601）
  updated_at    TEXT    NOT NULL                   -- 最近更新时间（ISO-8601）
);
CREATE INDEX IF NOT EXISTS idx_weekly_reports_created ON weekly_reports (id DESC);
CREATE INDEX IF NOT EXISTS idx_weekly_reports_end_day ON weekly_reports (end_day);
CREATE INDEX IF NOT EXISTS idx_weekly_reports_seen    ON weekly_reports (seen);
`

export function runInTransaction(db, fn) {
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
  }
}

function upsertMeta(db, key, value, now) {
  const k = String(key)
  const json = JSON.stringify(value === undefined ? null : value)
  const res = db.prepare('UPDATE kv_meta SET value_json = ?, updated_at = ? WHERE meta_key = ?').run(json, now, k)
  if (!res.changes) {
    db.prepare('INSERT INTO kv_meta (meta_key, value_json, created_at, updated_at) VALUES (?, ?, ?, ?)').run(k, json, now, now)
  }
}

function syncDailyStats(db, daily, now) {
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

function syncStudyLog(db, log) {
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

function syncWordMemory(db, wordMemory, now) {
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

function syncPendingItems(db, pending, wordPending, now) {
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

function tryReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function dbHasUserData(db) {
  const metaRows = db.prepare("SELECT meta_key FROM kv_meta WHERE meta_key NOT IN ('schema_version', 'legacy_json_migrated') LIMIT 1").all()
  if (metaRows.length > 0) return true
  const tables = ['daily_stats', 'study_log', 'word_memory', 'pending_items', 'daily_reports', 'wordbanks', 'coach_entries', 'weekly_reports']
  for (const t of tables) {
    const row = db.prepare(`SELECT 1 AS ok FROM ${t} LIMIT 1`).get()
    if (row) return true
  }
  return false
}

function migrateLegacyJsonIfNeeded(db, dir) {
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

export function getDb(dir) {
  const key = path.resolve(dir)
  const file = dbPath(key)
  const cached = dbCache.get(key)
  if (cached) {
    try {
      const stat = fs.statSync(file)
      if (stat.ino === cached.ino && stat.dev === cached.dev) {
        return cached.db
      }
    } catch {
      /* file vanished or replaced; reopen below */
    }
    try {
      cached.db.close()
    } catch {
      /* ignore */
    }
    dbCache.delete(key)
  }

  fs.mkdirSync(key, { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA synchronous = NORMAL;')
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(SCHEMA_SQL)

  const now = new Date().toISOString()
  db.prepare(
    `INSERT OR IGNORE INTO kv_meta (meta_key, value_json, created_at, updated_at)
     VALUES ('schema_version', ?, ?, ?)`,
  ).run(JSON.stringify(SCHEMA_VERSION), now, now)

  migrateLegacyJsonIfNeeded(db, key)

  const stat = fs.statSync(file)
  dbCache.set(key, { db, file, ino: stat.ino, dev: stat.dev })

  if (!exitHookRegistered) {
    exitHookRegistered = true
    process.once('exit', closeAllDbs)
  }

  return db
}

export function closeDb(dir) {
  const key = path.resolve(dir)
  const cached = dbCache.get(key)
  if (!cached) return
  dbCache.delete(key)
  try {
    cached.db.close()
  } catch {
    /* ignore */
  }
}

export function closeAllDbs() {
  for (const [key, cached] of dbCache.entries()) {
    dbCache.delete(key)
    try {
      cached.db.close()
    } catch {
      /* ignore */
    }
  }
}

function parseCoachHighlights(raw) {
  try {
    const arr = JSON.parse(raw || '[]')
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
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

export function insertCoachEntry(db, entry, maxKeep = 500) {
  const e = entry && typeof entry === 'object' ? entry : {}
  const entryUuid = String(e.id || e.entryUuid || '')
  const dedupKey = String(e.dedupKey || entryUuid)
  if (!entryUuid || !dedupKey || !e.originalText || !e.mode || !e.day) return null
  const createdAt = typeof e.createdAt === 'string' && e.createdAt ? e.createdAt : new Date().toISOString()
  const scoreVal = e.score === null || e.score === undefined || !Number.isFinite(Number(e.score))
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

export function listCoachEntries(db, { sessionId = '', scope = 'all', mode = 'all', limit = 50 } = {}) {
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

export function countUnreadCoachEntries(db, { sessionId = '', scope = 'all' } = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (scope === 'session') {
    if (!sid) return 0
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM coach_entries WHERE seen = 0 AND session_id = ?').get(sid)
    return Number((row && row.cnt) || 0)
  }
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM coach_entries WHERE seen = 0').get()
  return Number((row && row.cnt) || 0)
}

export function getLatestCoachEntry(db, { sessionId = '' } = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (sid) {
    const scoped = db.prepare('SELECT * FROM coach_entries WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(sid)
    if (scoped) return mapCoachRow(scoped)
  }
  const row = db.prepare('SELECT * FROM coach_entries ORDER BY id DESC LIMIT 1').get()
  return mapCoachRow(row)
}

export function markCoachEntriesRead(db, { sessionId = '', scope = 'all' } = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (scope === 'session') {
    if (!sid) return 0
    return Number(db.prepare('UPDATE coach_entries SET seen = 1 WHERE seen = 0 AND session_id = ?').run(sid).changes || 0)
  }
  return Number(db.prepare('UPDATE coach_entries SET seen = 1 WHERE seen = 0').run().changes || 0)
}

export function deleteCoachEntry(db, entryUuid) {
  if (!entryUuid) return false
  return Number(db.prepare('DELETE FROM coach_entries WHERE entry_uuid = ?').run(String(entryUuid)).changes || 0) > 0
}

export function clearCoachEntries(db, { sessionId = '', scope = 'all' } = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (scope === 'session') {
    if (!sid) return 0
    return Number(db.prepare('DELETE FROM coach_entries WHERE session_id = ?').run(sid).changes || 0)
  }
  return Number(db.prepare('DELETE FROM coach_entries').run().changes || 0)
}

export function countCoachEntriesBefore(db, cutoffDay) {
  if (cutoffDay === null || cutoffDay === undefined) {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM coach_entries').get()
    return Number((row && row.cnt) || 0)
  }
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM coach_entries WHERE day < ?').get(String(cutoffDay))
  return Number((row && row.cnt) || 0)
}

export function deleteCoachEntriesBefore(db, cutoffDay) {
  if (cutoffDay === null || cutoffDay === undefined) {
    return Number(db.prepare('DELETE FROM coach_entries').run().changes || 0)
  }
  return Number(db.prepare('DELETE FROM coach_entries WHERE day < ?').run(String(cutoffDay)).changes || 0)
}

export function hasCoachDedupKey(db, dedupKey) {
  if (!dedupKey) return false
  const row = db.prepare('SELECT 1 AS ok FROM coach_entries WHERE dedup_key = ? LIMIT 1').get(String(dedupKey))
  return Boolean(row)
}

function safeParseJson(raw, fallback) {
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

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

export function getWeeklySubscription(db) {
  const base = defaultWeeklySubscription()
  const row = db.prepare("SELECT value_json FROM kv_meta WHERE meta_key = 'weekly_subscription'").get()
  if (!row) return base
  const parsed = safeParseJson(row.value_json, null)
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

export function saveWeeklySubscription(db, sub) {
  const now = new Date().toISOString()
  const normalized = {
    ...defaultWeeklySubscription(),
    ...(sub && typeof sub === 'object' ? sub : {}),
    updatedAt: now,
  }
  upsertMeta(db, 'weekly_subscription', normalized, now)
  return normalized
}

function mapWeeklyReportRow(row) {
  if (!row) return null
  const payload = safeParseJson(row.payload_json, {})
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

export function insertWeeklyReport(db, report, maxKeep = 52) {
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

export function updateWeeklyReport(db, reportUuid, { aiStatus, headline, payload } = {}) {
  if (!reportUuid) return null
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

export function listWeeklyReports(db, { limit = 20 } = {}) {
  const maxRows = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 20)))
  const rows = db.prepare('SELECT * FROM weekly_reports ORDER BY id DESC LIMIT ?').all(maxRows)
  return rows.map(mapWeeklyReportRow)
}

export function getWeeklyReport(db, reportUuid) {
  if (!reportUuid) return null
  const row = db.prepare('SELECT * FROM weekly_reports WHERE report_uuid = ?').get(String(reportUuid))
  return mapWeeklyReportRow(row)
}

export function countUnreadWeeklyReports(db) {
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM weekly_reports WHERE seen = 0').get()
  return Number((row && row.cnt) || 0)
}

export function getLatestWeeklyReport(db) {
  const row = db.prepare('SELECT * FROM weekly_reports ORDER BY id DESC LIMIT 1').get()
  return mapWeeklyReportRow(row)
}

export function markWeeklyReportsRead(db, { id = '' } = {}) {
  const uuid = typeof id === 'string' ? id.trim() : ''
  if (uuid) {
    return Number(db.prepare('UPDATE weekly_reports SET seen = 1 WHERE seen = 0 AND report_uuid = ?').run(uuid).changes || 0)
  }
  return Number(db.prepare('UPDATE weekly_reports SET seen = 1 WHERE seen = 0').run().changes || 0)
}

export function deleteWeeklyReport(db, reportUuid) {
  if (!reportUuid) return false
  return Number(db.prepare('DELETE FROM weekly_reports WHERE report_uuid = ?').run(String(reportUuid)).changes || 0) > 0
}

export function clearWeeklyReports(db) {
  return Number(db.prepare('DELETE FROM weekly_reports').run().changes || 0)
}

export function countWeeklyReportsBefore(db, cutoffDay) {
  if (cutoffDay === null || cutoffDay === undefined) {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM weekly_reports').get()
    return Number((row && row.cnt) || 0)
  }
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM weekly_reports WHERE end_day < ?').get(String(cutoffDay))
  return Number((row && row.cnt) || 0)
}

export function deleteWeeklyReportsBefore(db, cutoffDay) {
  if (cutoffDay === null || cutoffDay === undefined) {
    return Number(db.prepare('DELETE FROM weekly_reports').run().changes || 0)
  }
  return Number(db.prepare('DELETE FROM weekly_reports WHERE end_day < ?').run(String(cutoffDay)).changes || 0)
}

export function queryStudyLogRange(db, { startIso, endIso, startDay, endDay, inclusiveEnd = false }) {
  const op = inclusiveEnd ? '<=' : '<'
  const rows = db
    .prepare(
      `SELECT day, kind, item_key, en, zh, pos, answer, ok, score, studied_at
       FROM study_log
       WHERE (studied_at != '' AND studied_at >= ? AND studied_at ${op} ?)
          OR (studied_at = '' AND day >= ? AND day <= ?)
       ORDER BY day ASC, id ASC`,
    )
    .all(String(startIso), String(endIso), String(startDay), String(endDay))
  return rows.map((row) => ({
    day: row.day,
    kind: row.kind,
    itemKey: row.item_key,
    en: row.en || '',
    zh: row.zh || '',
    pos: row.pos || '',
    answer: row.answer || '',
    ok: Boolean(row.ok),
    score: Number(row.score) || 0,
    at: row.studied_at || '',
  }))
}

export function queryCoachEntriesRange(db, { startIso, endIso, inclusiveEnd = false }) {
  const op = inclusiveEnd ? '<=' : '<'
  const rows = db
    .prepare(
      `SELECT *
       FROM coach_entries
       WHERE created_at >= ? AND created_at ${op} ?
       ORDER BY id ASC`,
    )
    .all(String(startIso), String(endIso))
  return rows.map(mapCoachRow)
}
