export const DB_FILENAME = 'english-gym.db'
export const SCHEMA_VERSION = 1

export const SCHEMA_SQL = `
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
