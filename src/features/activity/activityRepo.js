import { dayKey } from '#core/date.js'
import { getDb, getMeta, runInTransaction, upsertMeta } from '#core/db.js'

export function readStreak(dir) {
  const raw = getMeta(getDb(dir), 'streak', null)
  if (!raw || typeof raw !== 'object') return { count: 0, lastActiveDay: null }
  return {
    count: Math.max(0, Number(raw.count) || 0),
    lastActiveDay: typeof raw.lastActiveDay === 'string' && raw.lastActiveDay ? raw.lastActiveDay : null,
  }
}

export function writeStreak(dir, streak, nowIso = new Date().toISOString()) {
  const val = streak && typeof streak === 'object' ? streak : { count: 0, lastActiveDay: null }
  upsertMeta(getDb(dir), 'streak', val, nowIso)
}

export function readTotals(dir) {
  const raw = getMeta(getDb(dir), 'totals', null)
  if (!raw || typeof raw !== 'object') return { answered: 0, correct: 0 }
  return {
    answered: Math.max(0, Number(raw.answered) || 0),
    correct: Math.max(0, Number(raw.correct) || 0),
  }
}

export function writeTotals(dir, totals, nowIso = new Date().toISOString()) {
  const t = totals && typeof totals === 'object' ? totals : { answered: 0, correct: 0 }
  upsertMeta(getDb(dir), 'totals', {
    answered: Math.max(0, Number(t.answered) || 0),
    correct: Math.max(0, Number(t.correct) || 0),
  }, nowIso)
}

export function readWordTotals(dir) {
  const raw = getMeta(getDb(dir), 'word_totals', null)
  if (!raw || typeof raw !== 'object') return { answered: 0, correct: 0 }
  return {
    answered: Math.max(0, Number(raw.answered) || 0),
    correct: Math.max(0, Number(raw.correct) || 0),
  }
}

export function writeWordTotals(dir, totals, nowIso = new Date().toISOString()) {
  const t = totals && typeof totals === 'object' ? totals : { answered: 0, correct: 0 }
  upsertMeta(getDb(dir), 'word_totals', {
    answered: Math.max(0, Number(t.answered) || 0),
    correct: Math.max(0, Number(t.correct) || 0),
  }, nowIso)
}

export function readTodayStats(dir, day = dayKey()) {
  const db = getDb(dir)
  const row = db.prepare('SELECT answered, correct FROM daily_stats WHERE day = ?').get(String(day))
  if (!row) return { answered: 0, correct: 0 }
  return {
    answered: Math.max(0, Number(row.answered) || 0),
    correct: Math.max(0, Number(row.correct) || 0),
  }
}

/** Increment daily_stats and kv_meta.totals for a phrase answer (UPDATE-first preserves row id). */
export function incrementPhraseStats(dir, { day = dayKey(), correct = false, nowIso = new Date().toISOString() } = {}) {
  const db = getDb(dir)
  const dayStr = String(day)
  const incCorrect = correct ? 1 : 0
  const existing = db.prepare('SELECT answered, correct FROM daily_stats WHERE day = ?').get(dayStr)
  if (existing) {
    db.prepare('UPDATE daily_stats SET answered = ?, correct = ?, updated_at = ? WHERE day = ?').run(
      Math.max(0, Number(existing.answered) || 0) + 1,
      Math.max(0, Number(existing.correct) || 0) + incCorrect,
      nowIso,
      dayStr,
    )
  } else {
    db.prepare('INSERT INTO daily_stats (day, answered, correct, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
      dayStr,
      1,
      incCorrect,
      nowIso,
      nowIso,
    )
  }
  const totals = readTotals(dir)
  writeTotals(
    dir,
    {
      answered: totals.answered + 1,
      correct: totals.correct + incCorrect,
    },
    nowIso,
  )
}

export function incrementWordTotals(dir, { correct = false, nowIso = new Date().toISOString() } = {}) {
  const totals = readWordTotals(dir)
  writeWordTotals(
    dir,
    {
      answered: totals.answered + 1,
      correct: totals.correct + (correct ? 1 : 0),
    },
    nowIso,
  )
}

/** Upsert a single study_log entry by (day, kind, item_key), preserving existing row id. */
export function upsertStudyLog(dir, { day, kind, en = '', zh = '', pos = '', answer, ok = false, score = 0, at = new Date().toISOString() }) {
  const db = getDb(dir)
  const dayStr = String(day || dayKey())
  const okInt = ok ? 1 : 0
  const scoreInt = Math.trunc(Number(score) || 0)
  const atStr = String(at || '')

  if (kind === 'word') {
    const enStr = String(en || '')
    const itemKey = enStr.toLowerCase()
    if (!itemKey) return
    const existing = db
      .prepare('SELECT zh, pos FROM study_log WHERE day = ? AND kind = ? AND item_key = ?')
      .get(dayStr, 'word', itemKey)
    if (existing) {
      db.prepare(
        `UPDATE study_log
         SET en = ?, zh = ?, pos = ?, answer = '', ok = ?, score = 0, studied_at = ?
         WHERE day = ? AND kind = ? AND item_key = ?`,
      ).run(enStr, String(zh || existing.zh || ''), String(pos || existing.pos || ''), okInt, atStr, dayStr, 'word', itemKey)
    } else {
      db.prepare(
        `INSERT INTO study_log (day, kind, item_key, en, zh, pos, answer, ok, score, studied_at)
         VALUES (?, ?, ?, ?, ?, ?, '', ?, 0, ?)`,
      ).run(dayStr, 'word', itemKey, enStr, String(zh || ''), String(pos || ''), okInt, atStr)
    }
  } else if (kind === 'phrase') {
    const zhStr = String(zh || '')
    if (!zhStr) return
    const existing = db
      .prepare('SELECT en, answer FROM study_log WHERE day = ? AND kind = ? AND item_key = ?')
      .get(dayStr, 'phrase', zhStr)
    if (existing) {
      const nextEn = String(en || existing.en || '')
      const nextAnswer = answer !== undefined ? String(answer || '') : String(existing.answer || '')
      db.prepare(
        `UPDATE study_log
         SET en = ?, zh = ?, pos = '', answer = ?, ok = ?, score = ?, studied_at = ?
         WHERE day = ? AND kind = ? AND item_key = ?`,
      ).run(nextEn, zhStr, nextAnswer, okInt, scoreInt, atStr, dayStr, 'phrase', zhStr)
    } else {
      db.prepare(
        `INSERT INTO study_log (day, kind, item_key, en, zh, pos, answer, ok, score, studied_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
      ).run(dayStr, 'phrase', zhStr, String(en || ''), zhStr, String(answer || ''), okInt, scoreInt, atStr)
    }
  }
}

export function pruneStudyLog(dir, maxDays = 400) {
  const db = getDb(dir)
  const days = db.prepare('SELECT DISTINCT day FROM study_log ORDER BY day ASC').all().map((r) => r.day)
  const excess = days.length - maxDays
  if (excess <= 0) return
  const del = db.prepare('DELETE FROM study_log WHERE day = ?')
  for (let i = 0; i < excess; i += 1) del.run(days[i])
}

export function pruneDailyStats(dir, maxDays = 120) {
  const db = getDb(dir)
  const days = db.prepare('SELECT day FROM daily_stats ORDER BY day ASC').all().map((r) => r.day)
  const excess = days.length - maxDays
  if (excess <= 0) return
  const del = db.prepare('DELETE FROM daily_stats WHERE day = ?')
  for (let i = 0; i < excess; i += 1) del.run(days[i])
}

/** Read only the tables needed by the dashboard view (streak, daily_stats, study_log). */
export function readDashboardSnapshot(dir) {
  const db = getDb(dir)
  const streak = readStreak(dir)
  const daily = {}
  for (const row of db.prepare('SELECT day, answered, correct FROM daily_stats').all()) {
    daily[row.day] = { answered: row.answered, correct: row.correct }
  }
  const log = {}
  for (const row of db
    .prepare('SELECT day, kind, en, zh, pos, answer, ok, score, studied_at FROM study_log ORDER BY day ASC, id ASC')
    .all()) {
    if (!log[row.day]) log[row.day] = { words: [], phrases: [] }
    if (row.kind === 'word') {
      log[row.day].words.push({
        en: row.en,
        zh: row.zh,
        pos: row.pos,
        ok: Boolean(row.ok),
        at: row.studied_at,
      })
    } else if (row.kind === 'phrase') {
      log[row.day].phrases.push({
        zh: row.zh,
        en: row.en,
        answer: row.answer,
        ok: Boolean(row.ok),
        score: row.score,
        at: row.studied_at,
      })
    }
  }
  return { streak, daily, log }
}

export function queryStudyLogRange(dir, { startIso, endIso, startDay, endDay, inclusiveEnd = false }) {
  const db = getDb(dir)
  const op = inclusiveEnd ? '<=' : '<'
  const rows = db
    .prepare(
      `SELECT day, kind, item_key, en, zh, pos, answer, ok, score, studied_at
       FROM study_log
       WHERE (studied_at != '' AND studied_at >= ? AND studied_at ${op} ?)
          OR (studied_at = '' AND day >= ? AND day ${op} ?)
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

export function countCleanupActivityMatches(dir, cutoffDay) {
  const db = getDb(dir)
  const isAll = cutoffDay === null || cutoffDay === undefined
  const logDays = isAll
    ? db.prepare('SELECT DISTINCT day FROM study_log').all().map((r) => r.day)
    : db.prepare('SELECT DISTINCT day FROM study_log WHERE day < ?').all(String(cutoffDay)).map((r) => r.day)
  const dailyDays = isAll
    ? db.prepare('SELECT day FROM daily_stats').all().map((r) => r.day)
    : db.prepare('SELECT day FROM daily_stats WHERE day < ?').all(String(cutoffDay)).map((r) => r.day)
  return new Set([...logDays, ...dailyDays]).size
}

export function cleanupActivityBefore(dir, cutoffDay) {
  const db = getDb(dir)
  const isAll = cutoffDay === null || cutoffDay === undefined

  return runInTransaction(db, () => {
    const dailyRows = isAll
      ? db.prepare('SELECT day, answered, correct FROM daily_stats').all()
      : db.prepare('SELECT day, answered, correct FROM daily_stats WHERE day < ?').all(String(cutoffDay))
    let removedPhraseAnswered = 0
    let removedPhraseCorrect = 0
    const dailyDaySet = new Set()
    for (const row of dailyRows) {
      if (row.day) dailyDaySet.add(row.day)
      removedPhraseAnswered += Math.max(0, Number(row.answered) || 0)
      removedPhraseCorrect += Math.max(0, Number(row.correct) || 0)
    }
    if (!isAll) {
      const orphanedPhraseRows = db
        .prepare("SELECT day, ok FROM study_log WHERE kind = 'phrase' AND day < ?")
        .all(String(cutoffDay))
      for (const row of orphanedPhraseRows) {
        if (!dailyDaySet.has(row.day)) {
          removedPhraseAnswered += 1
          if (row.ok) removedPhraseCorrect += 1
        }
      }
    }

    const wordRows = isAll
      ? db.prepare("SELECT ok FROM study_log WHERE kind = 'word'").all()
      : db.prepare("SELECT ok FROM study_log WHERE kind = 'word' AND day < ?").all(String(cutoffDay))
    const removedWordAnswered = wordRows.length
    const removedWordCorrect = wordRows.filter((w) => w && w.ok).length

    if (isAll) {
      db.prepare('DELETE FROM daily_stats').run()
      db.prepare('DELETE FROM study_log').run()
      writeTotals(dir, { answered: 0, correct: 0 })
      writeWordTotals(dir, { answered: 0, correct: 0 })
    } else {
      const cutoffStr = String(cutoffDay)
      db.prepare('DELETE FROM daily_stats WHERE day < ?').run(cutoffStr)
      db.prepare('DELETE FROM study_log WHERE day < ?').run(cutoffStr)

      const remainingDailyCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM daily_stats').get()?.cnt || 0)
      const remainingPhraseCount = Number(
        db.prepare("SELECT COUNT(*) AS cnt FROM study_log WHERE kind = 'phrase'").get()?.cnt || 0,
      )
      if (remainingDailyCount === 0 && remainingPhraseCount === 0) {
        writeTotals(dir, { answered: 0, correct: 0 })
      } else {
        const prev = readTotals(dir)
        const nextAnswered = Math.max(0, prev.answered - removedPhraseAnswered)
        const nextCorrect = Math.max(0, Math.min(nextAnswered, prev.correct - removedPhraseCorrect))
        writeTotals(dir, { answered: nextAnswered, correct: nextCorrect })
      }

      const remainingWordCount = Number(
        db.prepare("SELECT COUNT(*) AS cnt FROM study_log WHERE kind = 'word'").get()?.cnt || 0,
      )
      if (remainingWordCount === 0) {
        writeWordTotals(dir, { answered: 0, correct: 0 })
      } else {
        const prevWord = readWordTotals(dir)
        const nextWordAnswered = Math.max(0, prevWord.answered - removedWordAnswered)
        const nextWordCorrect = Math.max(0, Math.min(nextWordAnswered, prevWord.correct - removedWordCorrect))
        writeWordTotals(dir, { answered: nextWordAnswered, correct: nextWordCorrect })
      }
    }

    const activeDays = new Set()
    for (const r of db.prepare('SELECT DISTINCT day FROM study_log').all()) {
      if (r.day) activeDays.add(r.day)
    }
    for (const r of db.prepare('SELECT day FROM daily_stats WHERE answered > 0').all()) {
      if (r.day) activeDays.add(r.day)
    }
    if (!activeDays.size) {
      writeStreak(dir, { count: 0, lastActiveDay: null })
    } else {
      const sorted = Array.from(activeDays).sort()
      const latest = sorted[sorted.length - 1]
      const parts = latest.split('-').map(Number)
      const cursor = new Date(parts[0], parts[1] - 1, parts[2])
      let count = 0
      while (activeDays.has(dayKey(cursor))) {
        count += 1
        cursor.setDate(cursor.getDate() - 1)
      }
      writeStreak(dir, { count, lastActiveDay: latest })
    }
  })
}
