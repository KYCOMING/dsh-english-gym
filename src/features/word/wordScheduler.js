import { DAY_MS } from '#core/date.js'
import { computeRetrievability, ensureFsrsMemory, normalizeWordKey } from './wordFsrs.js'

export function dueRetrievability(mem, now) {
  if (mem.lastAt > 0) {
    return computeRetrievability(Math.max(0, (now - mem.lastAt) / DAY_MS), mem.stability)
  }
  const overdueDays = Number.isFinite(mem.dueAt) ? Math.max(0, (now - mem.dueAt) / DAY_MS) : 0
  return computeRetrievability(overdueDays + mem.stability, mem.stability)
}

/**
 * Shared urgency comparator for due FSRS records:
 * short-term consolidation (learning/relearning) first by dueAt,
 * then review cards by lowest retrievability R first, then earlier dueAt.
 */
export function compareDueUrgency(aMem, aR, bMem, bR) {
  const aShort = aMem.state === 'learning' || aMem.state === 'relearning' ? 0 : 1
  const bShort = bMem.state === 'learning' || bMem.state === 'relearning' ? 0 : 1
  if (aShort !== bShort) return aShort - bShort
  if (aShort === 0) return (Number(aMem.dueAt) || 0) - (Number(bMem.dueAt) || 0)
  if (Math.abs(aR - bR) > 1e-6) return aR - bR
  return (Number(aMem.dueAt) || 0) - (Number(bMem.dueAt) || 0)
}

/** Summarize SRS counts for the active word bank. */
export function summarizeBankMemory(entries, wordMemory, now = Date.now()) {
  const memMap = wordMemory && typeof wordMemory === 'object' ? wordMemory : {}
  const seen = new Set()
  let total = 0
  let due = 0
  let learning = 0
  let mastered = 0

  for (const entry of Array.isArray(entries) ? entries : []) {
    const key = normalizeWordKey(entry && entry.word)
    if (!key || seen.has(key)) continue
    seen.add(key)
    total += 1
    const mem = memMap[key]
    if (!mem || typeof mem !== 'object') continue
    if (mem.mastered === true) {
      mastered += 1
    } else {
      learning += 1
      if (Number.isFinite(mem.dueAt) && mem.dueAt <= now) due += 1
    }
  }

  return {
    total,
    due,
    learning,
    mastered,
    unseen: Math.max(0, total - learning - mastered),
  }
}

/**
 * Pick the next word for practice using FSRS-6 scheduling.
 * Modes:
 *  - 'smart' (default): due words first (short-term consolidation first, then lowest retrievability R),
 *    interleaving 1 unseen word after 3 consecutive reviews
 *  - 'review': only due words; returns { entry: null, kind: 'done', reason: 'no_due' } when clear
 *  - 'new': unseen words first, falling back to due/upcoming/mastered when all seen
 * Options:
 *  - swap: true when the learner skipped the current word without answering ("换一个"). The skipped word
 *    stays due and keeps its urgency, so the avoid window widens to the whole candidate pool: every
 *    candidate is shown once per pass (most urgent first) before any repeat. Default (false) keeps the
 *    short 3-word avoid window so answered words and 5m short-term consolidation stay urgent.
 */
export function pickWordSrs(
  entries,
  wordMemory,
  { mode = 'smart', recent = [], reviewStreak = 0, now = Date.now(), rng = Math.random, swap = false } = {},
) {
  const list = Array.isArray(entries) ? entries : []
  if (!list.length) return { entry: null, kind: 'done', reason: 'empty', nextReviewStreak: 0 }

  const normMode = mode === 'review' || mode === 'new' ? mode : 'smart'
  const memMap = wordMemory && typeof wordMemory === 'object' ? wordMemory : {}
  const recentKeys = (Array.isArray(recent) ? recent : []).map(normalizeWordKey).filter(Boolean)
  const lastKey = recentKeys.length ? recentKeys[recentKeys.length - 1] : ''

  const dueList = []
  const unseenList = []
  const upcomingList = []
  const masteredList = []

  for (const entry of list) {
    const key = normalizeWordKey(entry && entry.word)
    if (!key) continue
    const rawMem = memMap[key]
    const mem = ensureFsrsMemory(rawMem)
    if (!mem) {
      unseenList.push(entry)
    } else if (mem.mastered === true) {
      masteredList.push(entry)
    } else if (Number.isFinite(mem.dueAt) && mem.dueAt <= now) {
      dueList.push({ entry, mem, r: dueRetrievability(mem, now) })
    } else {
      upcomingList.push({ entry, mem })
    }
  }

  dueList.sort((a, b) => compareDueUrgency(a.mem, a.r, b.mem, b.r))
  upcomingList.sort((a, b) => (Number(a.mem.dueAt) || Infinity) - (Number(b.mem.dueAt) || Infinity))

  const sortedDue = dueList.map((x) => x.entry)
  const sortedUpcoming = upcomingList.map((x) => x.entry)

  const choose = (pool, randomPick) => {
    if (!pool.length) return null
    if (pool.length === 1) return pool[0]
    let avoid
    if (swap) {
      // Swap: avoid every pool word shown in the last (distinct pool size - 1) picks, newest first.
      // Only pool words count toward the window, so interleaved new/mastered words do not shrink it,
      // and at least one candidate always survives. Words never shown (or shown a full pass ago) win.
      const poolKeys = new Set(pool.map((e) => normalizeWordKey(e && e.word)).filter(Boolean))
      const windowSize = Math.max(3, poolKeys.size - 1)
      avoid = new Set()
      for (let i = recentKeys.length - 1; i >= 0 && avoid.size < windowSize; i -= 1) {
        if (poolKeys.has(recentKeys[i])) avoid.add(recentKeys[i])
      }
    } else {
      avoid = new Set(recentKeys.slice(-3))
    }
    const filtered = pool.filter((e) => !avoid.has(normalizeWordKey(e.word)))
    if (filtered.length) {
      return randomPick ? filtered[Math.floor(rng() * filtered.length)] : filtered[0]
    }
    const notLast = lastKey ? pool.filter((e) => normalizeWordKey(e.word) !== lastKey) : pool
    const candidates = notLast.length ? notLast : pool
    if (randomPick) return candidates[Math.floor(rng() * candidates.length)]
    let bestEntry = candidates[0]
    let bestRecency = Infinity
    for (const entry of candidates) {
      const recency = recentKeys.lastIndexOf(normalizeWordKey(entry.word))
      if (recency < bestRecency) {
        bestRecency = recency
        bestEntry = entry
      }
    }
    return bestEntry
  }

  if (normMode === 'review') {
    if (sortedDue.length) {
      return { entry: choose(sortedDue, false), kind: 'review', nextReviewStreak: reviewStreak + 1 }
    }
    return { entry: null, kind: 'done', reason: 'no_due', nextReviewStreak: 0 }
  }

  if (normMode === 'new') {
    if (unseenList.length) {
      return { entry: choose(unseenList, true), kind: 'new', nextReviewStreak: 0 }
    }
    if (sortedDue.length) {
      return { entry: choose(sortedDue, false), kind: 'review', nextReviewStreak: reviewStreak + 1 }
    }
    if (sortedUpcoming.length) {
      return { entry: choose(sortedUpcoming, false), kind: 'upcoming', nextReviewStreak: 0 }
    }
    return { entry: choose(masteredList.length ? masteredList : list, true), kind: 'mastered', nextReviewStreak: 0 }
  }

  // 'smart' mode: due words first, weave 1 unseen word every 3 reviews when unseen words remain.
  if (sortedDue.length && !(unseenList.length && reviewStreak >= 3)) {
    return { entry: choose(sortedDue, false), kind: 'review', nextReviewStreak: reviewStreak + 1 }
  }
  if (unseenList.length) {
    return { entry: choose(unseenList, true), kind: 'new', nextReviewStreak: 0 }
  }
  if (sortedDue.length) {
    return { entry: choose(sortedDue, false), kind: 'review', nextReviewStreak: reviewStreak + 1 }
  }
  if (sortedUpcoming.length) {
    return { entry: choose(sortedUpcoming, false), kind: 'upcoming', nextReviewStreak: 0 }
  }
  return { entry: choose(masteredList.length ? masteredList : list, true), kind: 'mastered', nextReviewStreak: 0 }
}
