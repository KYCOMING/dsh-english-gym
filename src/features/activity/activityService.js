import { dayKey, yesterdayKey } from '#core/date.js'
import { getDb, runInTransaction } from '#core/db.js'
import {
  incrementPhraseStats,
  incrementWordTotals,
  pruneDailyStats,
  pruneStudyLog,
  readDashboardSnapshot,
  readStreak,
  upsertStudyLog,
  writeStreak,
} from './activityRepo.js'

const MAX_DAYS = 400

/** Advance the daily study streak when a study event happens today. */
export function touchStreak(state, now = new Date()) {
  const day = dayKey(now)
  if (!state.streak || typeof state.streak !== 'object') state.streak = { count: 0, lastActiveDay: null }
  if (state.streak.lastActiveDay === day) return
  state.streak.count = state.streak.lastActiveDay === yesterdayKey(now) ? (Number(state.streak.count) || 0) + 1 : 1
  state.streak.lastActiveDay = day
}

/** Return the active streak count, or 0 if the streak has expired (missed yesterday & today). */
export function currentStreak(state, now = new Date()) {
  const streak = state && state.streak
  if (!streak || !streak.lastActiveDay) return 0
  const today = dayKey(now)
  const yesterday = yesterdayKey(now)
  if (streak.lastActiveDay !== today && streak.lastActiveDay !== yesterday) return 0
  return Math.max(0, Number(streak.count) || 0)
}

/** Read current streak directly from kv_meta without scanning study_log. */
export function readCurrentStreak(dir, now = new Date()) {
  return currentStreak({ streak: readStreak(dir) }, now)
}

function advanceStreakInDb(dir, now = new Date()) {
  const streak = readStreak(dir)
  const holder = { streak }
  touchStreak(holder, now)
  writeStreak(dir, holder.streak, now.toISOString())
}

/** Incremental SQLite write for a word spelling attempt (totals + study_log + streak). */
export function recordWordStudy(dir, { en, zh = '', pos = '', ok = false } = {}) {
  const now = new Date()
  const day = dayKey(now)
  const at = now.toISOString()
  runInTransaction(getDb(dir), () => {
    incrementWordTotals(dir, { correct: Boolean(ok), nowIso: at })
    upsertStudyLog(dir, { day, kind: 'word', en, zh, pos, ok: Boolean(ok), at })
    advanceStreakInDb(dir, now)
    pruneStudyLog(dir, MAX_DAYS)
  })
}

/** Incremental SQLite write for a phrase translation attempt (daily_stats + totals + study_log + streak). */
export function recordPhraseStudy(dir, { zh, en = '', answer = '', ok = false, score = 0 } = {}) {
  const now = new Date()
  const day = dayKey(now)
  const at = now.toISOString()
  runInTransaction(getDb(dir), () => {
    incrementPhraseStats(dir, { day, correct: Boolean(ok), nowIso: at })
    upsertStudyLog(dir, { day, kind: 'phrase', zh, en, answer, ok: Boolean(ok), score, at })
    advanceStreakInDb(dir, now)
    pruneDailyStats(dir, MAX_DAYS)
    pruneStudyLog(dir, MAX_DAYS)
  })
}

/** Update today's phrase study_log entry on retry without double-counting totals/daily_stats. */
export function updatePhraseStudyLog(dir, { zh, en = '', answer = '', ok = false, score = 0 } = {}) {
  const now = new Date()
  const day = dayKey(now)
  const at = now.toISOString()
  runInTransaction(getDb(dir), () => {
    upsertStudyLog(dir, { day, kind: 'phrase', zh, en, answer, ok: Boolean(ok), score, at })
  })
}

/**
 * Build the dashboard payload: a compact per-day activity series for the
 * calendar, plus the full grouped records (each day's words + sentences,
 * newest first) for the list below it.
 */
export function buildDashboard(state) {
  const log = state.log || {}
  const activity = []
  const days = []
  const keys = Object.keys(log).sort().reverse()
  for (const day of keys) {
    const bucket = log[day] || {}
    const words = Array.isArray(bucket.words)
      ? bucket.words.slice().sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
      : []
    const phrases = Array.isArray(bucket.phrases)
      ? bucket.phrases.slice().sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
      : []
    const wordCount = words.length
    const phraseCount = phrases.length
    if (!wordCount && !phraseCount) continue
    const correct = words.filter((w) => w.ok).length + phrases.filter((p) => p.ok).length
    activity.push({ day, words: wordCount, phrases: phraseCount, total: wordCount + phraseCount, correct })
    days.push({
      day,
      words,
      phrases,
      totals: { words: wordCount, phrases: phraseCount, total: wordCount + phraseCount, correct },
    })
  }
  const wordTotal = activity.reduce((sum, a) => sum + a.words, 0)
  const phraseTotal = activity.reduce((sum, a) => sum + a.phrases, 0)

  const daily = state.daily || {}
  const seen = new Set(activity.map((a) => a.day))
  for (const day of Object.keys(daily)) {
    if (seen.has(day)) continue
    const rec = daily[day] || {}
    const n = Number(rec.answered) || 0
    if (!n) continue
    activity.push({ day, words: 0, phrases: n, total: n, correct: Number(rec.correct) || 0, rough: true })
  }
  activity.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0))

  return {
    today: dayKey(),
    streak: currentStreak(state),
    totals: { days: activity.length, words: wordTotal, phrases: phraseTotal },
    activity,
    days,
  }
}

/** Build the dashboard payload directly from the minimal SQLite tables. */
export function buildDashboardFromDb(dir) {
  return buildDashboard(readDashboardSnapshot(dir))
}
