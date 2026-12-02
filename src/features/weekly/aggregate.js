import {
  dayKey,
  loadState,
  queryCoachEntriesRange,
  queryStudyLogRange,
} from '../../core/store.js'
import { currentStreak } from '../activity/service.js'
import { resolveActiveBank } from '../word/banks.js'
import { ensureFsrsMemory, normalizeWordKey, summarizeBankMemory } from '../word/srs.js'

export const DAY_MS = 24 * 60 * 60 * 1000
export const WEEK_MS = 7 * DAY_MS

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10
}

function buildBankLookup(bankEntries) {
  const map = new Map()
  for (const item of Array.isArray(bankEntries) ? bankEntries : []) {
    const key = normalizeWordKey(item && item.word)
    if (!key || map.has(key)) continue
    map.set(key, item)
  }
  return map
}

function buildWindowDays(endMs, dayCount) {
  const count = Math.max(1, Math.min(31, Math.trunc(Number(dayCount) || 7)))
  const endDate = new Date(endMs)
  const list = []
  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() - i)
    list.push(dayKey(d))
  }
  return list
}

function aggregateWindowLogs(dir, state, bankLookup, startMs, endMs, dayCount = 7, inclusiveEnd = false) {
  const startDate = new Date(startMs)
  const endDate = new Date(endMs)
  const startIso = startDate.toISOString()
  const endIso = endDate.toISOString()
  const startDay = dayKey(startDate)
  const endDay = dayKey(endDate)

  const studyRows = queryStudyLogRange(dir, { startIso, endIso, startDay, endDay, inclusiveEnd })
  const coachRows = queryCoachEntriesRange(dir, { startIso, endIso, inclusiveEnd })

  const activeDaySet = new Set()
  const dailyMap = new Map()
  const windowDays = buildWindowDays(endMs, dayCount)
  for (const d of windowDays) {
    dailyMap.set(d, { day: d, words: 0, phrases: 0, coach: 0, total: 0 })
  }

  const wordMap = new Map()
  const phraseMap = new Map()

  for (const row of studyRows) {
    if (row.day) activeDaySet.add(row.day)
    if (row.kind === 'word') {
      const key = normalizeWordKey(row.en || row.itemKey)
      if (!key) continue
      const prev = wordMap.get(key)
      if (!prev || String(row.at || '') >= String(prev.at || '')) {
        wordMap.set(key, {
          key,
          en: row.en || key,
          zh: row.zh || '',
          pos: row.pos || '',
          ok: Boolean(row.ok),
          day: row.day,
          at: row.at || '',
        })
      }
      const bucket = dailyMap.get(row.day)
      if (bucket) {
        bucket.words += 1
        bucket.total += 1
      }
    } else if (row.kind === 'phrase') {
      const key = String(row.zh || row.itemKey || '').trim()
      if (!key) continue
      const prev = phraseMap.get(key)
      if (!prev || String(row.at || '') >= String(prev.at || '')) {
        phraseMap.set(key, {
          day: row.day,
          zh: row.zh || key,
          en: row.en || '',
          answer: row.answer || '',
          ok: Boolean(row.ok),
          score: Number(row.score) || 0,
          at: row.at || '',
        })
      }
      const bucket = dailyMap.get(row.day)
      if (bucket) {
        bucket.phrases += 1
        bucket.total += 1
      }
    }
  }

  for (const entry of coachRows) {
    if (entry.day) activeDaySet.add(entry.day)
    const bucket = dailyMap.get(entry.day)
    if (bucket) {
      bucket.coach += 1
      bucket.total += 1
    }
  }

  const wordList = Array.from(wordMap.values())
  const wordCorrect = wordList.filter((w) => w.ok).length
  const wordAccuracy = wordList.length ? Math.round((wordCorrect / wordList.length) * 100) : null

  const phraseList = Array.from(phraseMap.values())
  const phraseCorrect = phraseList.filter((p) => p.ok).length
  const phraseAccuracy = phraseList.length ? Math.round((phraseCorrect / phraseList.length) * 100) : null
  const phraseScoreSum = phraseList.reduce((acc, p) => acc + (Number(p.score) || 0), 0)
  const phraseAvgScore = phraseList.length ? Math.round(phraseScoreSum / phraseList.length) : null

  const scoreBuckets = { high: 0, mid: 0, low: 0 }
  for (const p of phraseList) {
    if (p.score >= 85) scoreBuckets.high += 1
    else if (p.score >= 65) scoreBuckets.mid += 1
    else scoreBuckets.low += 1
  }

  const weakPhrases = phraseList
    .filter((p) => !p.ok || p.score < 80)
    .sort((a, b) => a.score - b.score || String(b.at).localeCompare(String(a.at)))
    .slice(0, 6)
    .map((p) => ({
      day: p.day,
      zh: p.zh,
      en: p.en,
      answer: p.answer,
      score: p.score,
      ok: p.ok,
    }))

  const highlightPhrases = phraseList
    .filter((p) => p.ok && p.score >= 85)
    .sort((a, b) => b.score - a.score || String(b.at).localeCompare(String(a.at)))
    .slice(0, 3)
    .map((p) => ({
      day: p.day,
      zh: p.zh,
      en: p.en,
      answer: p.answer,
      score: p.score,
    }))

  let zh2enCount = 0
  let en2zhCount = 0
  let mixedCount = 0
  let en2zhScoreSum = 0
  let en2zhScoredCount = 0
  const verdictCounts = new Map()
  const asrHints = []
  const highlightMap = new Map()
  const en2zhScoredList = []
  const zh2enList = []

  coachRows.forEach((entry, idx) => {
    if (entry.mode === 'zh2en') {
      zh2enCount += 1
      zh2enList.push({
        originalText: entry.originalText,
        summaryZh: entry.summaryZh,
        spokenEn: entry.spokenEn,
        casualEn: entry.casualEn,
      })
    } else if (entry.mode === 'en2zh') {
      en2zhCount += 1
      if (entry.mixed) mixedCount += 1
      if (entry.score !== null && entry.score !== undefined && Number.isFinite(Number(entry.score))) {
        const s = Number(entry.score)
        en2zhScoreSum += s
        en2zhScoredCount += 1
        en2zhScoredList.push({
          originalText: entry.originalText,
          summaryZh: entry.summaryZh,
          spokenEn: entry.spokenEn,
          score: s,
          verdict: entry.verdict || '',
          tip: entry.tip || '',
        })
      }
      if (entry.verdict) {
        verdictCounts.set(entry.verdict, (verdictCounts.get(entry.verdict) || 0) + 1)
      }
      if (entry.asrHint) {
        asrHints.push({
          day: entry.day,
          originalText: entry.originalText,
          asrHint: entry.asrHint,
          spokenEn: entry.spokenEn,
        })
      }
    }

    for (const hl of Array.isArray(entry.highlights) ? entry.highlights : []) {
      const en = String((hl && hl.en) || '').trim()
      const zh = String((hl && hl.zh) || '').trim()
      if (!en || !zh) continue
      const key = en.toLowerCase()
      const cur = highlightMap.get(key)
      if (cur) {
        cur.count += 1
        cur.latestIdx = idx
      } else {
        highlightMap.set(key, { en, zh, count: 1, latestIdx: idx })
      }
    }
  })

  const en2zhAvgScore = en2zhScoredCount ? Math.round(en2zhScoreSum / en2zhScoredCount) : null
  const verdictDistribution = Array.from(verdictCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([verdict, count]) => ({ verdict, count }))

  const topHighlights = Array.from(highlightMap.values())
    .sort((a, b) => b.count - a.count || b.latestIdx - a.latestIdx)
    .slice(0, 10)
    .map(({ en, zh, count }) => ({ en, zh, count }))

  const lowScoreSamples = en2zhScoredList
    .filter((item) => item.score < 88)
    .sort((a, b) => a.score - b.score)
    .slice(0, 5)

  const zh2enSamples = zh2enList.slice(-5).reverse()

  const wordMemMap = state.wordMemory || {}
  const newlyMastered = []
  const weakCandidates = new Map()

  for (const w of wordList) {
    const fsrs = ensureFsrsMemory(wordMemMap[w.key])
    const bankItem = bankLookup.get(w.key)
    const zh = w.zh || (bankItem && bankItem.meaning) || ''
    const pos = w.pos || (bankItem && bankItem.pos) || ''
    if (!w.ok || (fsrs && !fsrs.mastered && (fsrs.lapses >= 1 || fsrs.difficulty >= 7))) {
      weakCandidates.set(w.key, {
        en: w.en,
        zh,
        pos,
        ok: w.ok,
        lapses: fsrs ? fsrs.lapses : w.ok ? 0 : 1,
        difficulty: fsrs ? round1(fsrs.difficulty) : 0,
        stability: fsrs ? round1(fsrs.stability) : 0,
        reps: fsrs ? fsrs.reps : 1,
        state: fsrs ? fsrs.state : 'learning',
      })
    }
  }

  for (const [rawKey, rawMem] of Object.entries(wordMemMap)) {
    const key = normalizeWordKey(rawKey)
    if (!key) continue
    const fsrs = ensureFsrsMemory(rawMem)
    if (!fsrs) continue
    const touchedInWindow = fsrs.lastAt >= startMs && fsrs.lastAt < endMs
    const bankItem = bankLookup.get(key)
    const logItem = wordMap.get(key)
    const en = (logItem && logItem.en) || (bankItem && bankItem.word) || key
    const zh = (logItem && logItem.zh) || (bankItem && bankItem.meaning) || ''
    const pos = (logItem && logItem.pos) || (bankItem && bankItem.pos) || ''

    if (fsrs.mastered && touchedInWindow) {
      newlyMastered.push({ en, zh, pos })
    } else if (!fsrs.mastered && touchedInWindow && fsrs.lapses >= 1 && !weakCandidates.has(key)) {
      weakCandidates.set(key, {
        en,
        zh,
        pos,
        ok: true,
        lapses: fsrs.lapses,
        difficulty: round1(fsrs.difficulty),
        stability: round1(fsrs.stability),
        reps: fsrs.reps,
        state: fsrs.state,
      })
    }
  }

  const weakWords = Array.from(weakCandidates.values())
    .sort((a, b) => {
      if (a.ok !== b.ok) return a.ok ? 1 : -1
      if (b.lapses !== a.lapses) return b.lapses - a.lapses
      if (Math.abs(b.difficulty - a.difficulty) > 0.05) return b.difficulty - a.difficulty
      return a.stability - b.stability
    })
    .slice(0, 8)

  return {
    startIso,
    endIso,
    startDay,
    endDay,
    activeDays: activeDaySet.size,
    totalActions: wordList.length + phraseList.length + coachRows.length,
    dailyBreakdown: windowDays.map((d) => dailyMap.get(d)),
    word: {
      count: wordList.length,
      entriesCount: studyRows.filter((r) => r.kind === 'word').length,
      correctCount: wordCorrect,
      accuracy: wordAccuracy,
      newlyMasteredCount: newlyMastered.length,
      newlyMastered: newlyMastered.slice(0, 8),
      weakWords,
    },
    phrase: {
      count: phraseList.length,
      correctCount: phraseCorrect,
      accuracy: phraseAccuracy,
      avgScore: phraseAvgScore,
      scoreBuckets,
      weakSamples: weakPhrases,
      highlightSamples: highlightPhrases,
    },
    coach: {
      total: coachRows.length,
      zh2enCount,
      en2zhCount,
      mixedCount,
      en2zhAvgScore,
      verdictDistribution,
      asrHints: asrHints.slice(0, 5),
      topHighlights,
      lowScoreSamples,
      zh2enSamples,
    },
  }
}

function buildReviewForecast(wordMemory, nowMs) {
  const memMap = wordMemory && typeof wordMemory === 'object' ? wordMemory : {}
  let overdueNow = 0
  let dueNext7Days = 0
  const buckets = []
  for (let i = 0; i < 7; i += 1) {
    buckets.push({ day: dayKey(new Date(nowMs + i * DAY_MS)), count: 0 })
  }

  for (const rawMem of Object.values(memMap)) {
    const fsrs = ensureFsrsMemory(rawMem)
    if (!fsrs || fsrs.mastered || !Number.isFinite(fsrs.dueAt)) continue
    if (fsrs.dueAt <= nowMs) {
      overdueNow += 1
    } else if (fsrs.dueAt <= nowMs + WEEK_MS) {
      dueNext7Days += 1
      const offset = Math.min(6, Math.max(0, Math.floor((fsrs.dueAt - nowMs) / DAY_MS)))
      buckets[offset].count += 1
    }
  }

  return {
    overdueNow,
    dueNext7Days,
    daily: buckets,
  }
}

/**
 * Aggregate 7-day learning activity (plus prior 7-day comparison) across
 * word training, phrase training, and live spoken coach. Pure local SQLite read.
 */
export function aggregateWeeklyData(dir, { startMs, endMs, nowMs, days = 7 } = {}) {
  const safeDays = Math.max(1, Math.min(31, Math.trunc(Number(days) || 7)))
  const windowMs = safeDays * DAY_MS
  const resolvedEndMs = Number.isFinite(Number(endMs))
    ? Number(endMs)
    : Number.isFinite(Number(nowMs))
      ? Number(nowMs)
      : Date.now()
  const resolvedStartMs = Number.isFinite(Number(startMs)) ? Number(startMs) : resolvedEndMs - windowMs

  const state = loadState(dir)
  const bank = resolveActiveBank(dir, state)
  const bankEntries = bank && Array.isArray(bank.entries) ? bank.entries : []
  const bankLookup = buildBankLookup(bankEntries)

  const cur = aggregateWindowLogs(dir, state, bankLookup, resolvedStartMs, resolvedEndMs, safeDays, true)
  const prev = aggregateWindowLogs(dir, state, bankLookup, resolvedStartMs - windowMs, resolvedStartMs, safeDays, false)

  const bankSummary = summarizeBankMemory(bankEntries, state.wordMemory, resolvedEndMs)
  const reviewForecast = buildReviewForecast(state.wordMemory, resolvedEndMs)

  return {
    period: {
      startAt: cur.startIso,
      endAt: cur.endIso,
      startDay: cur.startDay,
      endDay: cur.endDay,
      days: safeDays,
    },
    overview: {
      activeDays: cur.activeDays,
      prevActiveDays: prev.activeDays,
      activeDaysDelta: cur.activeDays - prev.activeDays,
      totalActions: cur.totalActions,
      prevTotalActions: prev.totalActions,
      totalActionsDelta: cur.totalActions - prev.totalActions,
      streakDays: currentStreak(state, new Date(resolvedEndMs)),
      dailyBreakdown: cur.dailyBreakdown,
    },
    word: {
      count: cur.word.count,
      entriesCount: cur.word.entriesCount,
      correctCount: cur.word.correctCount,
      accuracy: cur.word.accuracy,
      prevCount: prev.word.count,
      prevAccuracy: prev.word.accuracy,
      countDelta: cur.word.count - prev.word.count,
      accuracyDelta:
        cur.word.accuracy !== null && prev.word.accuracy !== null
          ? cur.word.accuracy - prev.word.accuracy
          : null,
      newlyMasteredCount: cur.word.newlyMasteredCount,
      newlyMastered: cur.word.newlyMastered,
      bankProgress: {
        bankId: (bank && bank.id) || 'builtin',
        bankName: (bank && bank.name) || '内置词库',
        ...bankSummary,
      },
      weakWords: cur.word.weakWords,
      reviewForecast,
    },
    phrase: {
      count: cur.phrase.count,
      correctCount: cur.phrase.correctCount,
      accuracy: cur.phrase.accuracy,
      avgScore: cur.phrase.avgScore,
      scoreBuckets: cur.phrase.scoreBuckets,
      prevCount: prev.phrase.count,
      prevAccuracy: prev.phrase.accuracy,
      prevAvgScore: prev.phrase.avgScore,
      countDelta: cur.phrase.count - prev.phrase.count,
      avgScoreDelta:
        cur.phrase.avgScore !== null && prev.phrase.avgScore !== null
          ? cur.phrase.avgScore - prev.phrase.avgScore
          : null,
      weakSamples: cur.phrase.weakSamples,
      highlightSamples: cur.phrase.highlightSamples,
    },
    coach: {
      total: cur.coach.total,
      zh2enCount: cur.coach.zh2enCount,
      en2zhCount: cur.coach.en2zhCount,
      mixedCount: cur.coach.mixedCount,
      en2zhAvgScore: cur.coach.en2zhAvgScore,
      prevTotal: prev.coach.total,
      prevEn2zhAvgScore: prev.coach.en2zhAvgScore,
      totalDelta: cur.coach.total - prev.coach.total,
      avgScoreDelta:
        cur.coach.en2zhAvgScore !== null && prev.coach.en2zhAvgScore !== null
          ? cur.coach.en2zhAvgScore - prev.coach.en2zhAvgScore
          : null,
      verdictDistribution: cur.coach.verdictDistribution,
      asrHints: cur.coach.asrHints,
      topHighlights: cur.coach.topHighlights,
      lowScoreSamples: cur.coach.lowScoreSamples,
      zh2enSamples: cur.coach.zh2enSamples,
    },
  }
}
