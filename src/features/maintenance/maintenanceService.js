import { dayKey } from '#core/date.js'
import { getDb, runInTransaction } from '#core/db.js'
import { HttpError } from '#core/errors.js'
import { CLEANUP_RANGES } from '#shared/constants.js'
import { cleanupActivityBefore, countCleanupActivityMatches } from '#features/activity/activityRepo.js'
import { countCoachEntriesBefore, deleteCoachEntriesBefore } from '#features/coach/coachRepo.js'
import { clearPendingPhrases } from '#features/phrase/phraseRepo.js'
import {
  clearPendingChunks,
  deleteChunkMemoryKeys,
  getAllChunkMemory,
  writeRecentChunkKeys,
} from '#features/phrase/phraseChunkRepo.js'
import { deleteReportsBefore, listReportDays } from '#features/report/reportRepo.js'
import { countWeeklyReportsBefore, deleteWeeklyReportsBefore } from '#features/weekly/weeklyRepo.js'
import {
  clearPendingWords,
  deleteWordMemoryKeys,
  getAllWordMemory,
  writeWordRecent,
  writeWordReviewStreak,
} from '#features/word/wordRepo.js'

function assertValidRange(range) {
  const id = String(range == null ? '' : range).trim()
  if (!CLEANUP_RANGES.some((r) => r.id === id)) {
    throw new HttpError(400, '无效的清理时间范围')
  }
  return id
}

export function cutoffDayKey(range, now = new Date()) {
  const norm = assertValidRange(range)
  const meta = CLEANUP_RANGES.find((r) => r.id === norm)
  if (!meta || meta.days === null) return null
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - meta.days)
  return dayKey(d)
}

function computeMatches(dir, { range, clearMemory = false, now = new Date() } = {}) {
  const normRange = assertValidRange(range)
  const cutoff = cutoffDayKey(normRange, now)
  const isOld = (day) => cutoff === null || String(day) < cutoff

  const recordDays = countCleanupActivityMatches(dir, cutoff)
  const reportDays = listReportDays(dir).filter(isOld)
  const coachEntries = countCoachEntriesBefore(dir, cutoff)
  const weeklyReports = countWeeklyReportsBefore(dir, cutoff)

  let memoryKeys = []
  if (clearMemory === true) {
    const memMap = getAllWordMemory(dir)
    const cutoffMs = cutoff ? new Date(cutoff + 'T00:00:00').getTime() : null
    memoryKeys = Object.keys(memMap).filter((k) => {
      const mem = memMap[k]
      if (cutoffMs === null) return true
      if (mem && mem.mastered === true) return false
      const lastAt = mem && Number(mem.lastAt)
      return !Number.isFinite(lastAt) || lastAt < cutoffMs
    })
  }

  let chunkMemoryKeys = []
  if (clearMemory === true) {
    const chunkMemMap = getAllChunkMemory(dir)
    const cutoffMs = cutoff ? new Date(cutoff + 'T00:00:00').getTime() : null
    chunkMemoryKeys = Object.keys(chunkMemMap).filter((k) => {
      const mem = chunkMemMap[k]
      if (cutoffMs === null) return true
      if (mem && mem.mastered === true) return false
      const lastAt = mem && Number(mem.lastAt)
      return !Number.isFinite(lastAt) || lastAt < cutoffMs
    })
  }

  return {
    range: normRange,
    cutoff,
    recordDays,
    reportDays,
    coachEntries,
    weeklyReports,
    memoryKeys,
    chunkMemoryKeys,
  }
}

/** Read-only preview of how many items match a time-based cleanup request. */
export function previewCleanup(dir, { range, clearMemory = false, now = new Date() } = {}) {
  assertValidRange(range)
  const m = computeMatches(dir, { range, clearMemory, now })
  return {
    range: m.range,
    cutoff: m.cutoff,
    recordDays: m.recordDays,
    reports: m.reportDays.length,
    coachEntries: m.coachEntries,
    weeklyReports: m.weeklyReports,
    memoryWords: m.memoryKeys.length,
    memoryChunks: m.chunkMemoryKeys.length,
  }
}

/**
 * Remove study records and cached reports matching the chosen time range.
 * Settings and custom word banks are never touched; `wordMemory` is preserved
 * unless `clearMemory` is explicitly true.
 */
export function executeCleanup(dir, { range, clearMemory = false, now = new Date() } = {}) {
  assertValidRange(range)
  const db = getDb(dir)

  return runInTransaction(db, () => {
    const m = computeMatches(dir, { range, clearMemory, now })

    cleanupActivityBefore(dir, m.cutoff)

    if (m.range === 'all') {
      clearPendingPhrases(dir)
      clearPendingChunks(dir)
      clearPendingWords(dir)
      writeWordRecent(dir, [])
      writeWordReviewStreak(dir, 0)
      writeRecentChunkKeys(dir, [])
    }

    if (clearMemory === true) {
      deleteWordMemoryKeys(dir, m.memoryKeys)
      deleteChunkMemoryKeys(dir, m.chunkMemoryKeys)
      if (m.range === 'all') {
        writeWordRecent(dir, [])
        writeWordReviewStreak(dir, 0)
        writeRecentChunkKeys(dir, [])
      }
    }

    const removedReports = deleteReportsBefore(dir, m.cutoff)
    const removedCoachEntries = deleteCoachEntriesBefore(dir, m.cutoff)
    const removedWeeklyReports = deleteWeeklyReportsBefore(dir, m.cutoff)

    return {
      ok: true,
      range: m.range,
      cutoff: m.cutoff,
      removed: {
        recordDays: m.recordDays,
        reports: removedReports,
        coachEntries: removedCoachEntries,
        weeklyReports: removedWeeklyReports,
        memoryWords: m.memoryKeys.length,
        memoryChunks: m.chunkMemoryKeys.length,
      },
    }
  })
}
