import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  applyWordReview,
  computeRetrievability,
  ensureFsrsMemory,
  FSRS_DEFAULT_WEIGHTS,
  FSRS_RATING,
  inspectWordMemory,
  markWordMastered,
  MASTERY_STABILITY_DAYS,
  MIN_GOOD_REVIEW_MS,
  MIN_HARD_REVIEW_MS,
  pickWordSrs,
  previewWordRatings,
  SHORT_TERM_MS,
  summarizeBankMemory,
} from '#features/word/wordSrs.js'
import { createWordService } from '#features/word/wordService.js'
import { upsertWordMemory } from '#features/word/wordRepo.js'
import { createSettingsService } from '#features/settings/settingsService.js'
import { countDueBankWords, pickBankCandidates } from '#features/word/wordSample.js'
import { formatPos, formatMeaning } from '#client/core/text.js'
import { loadState, saveState } from '#core/store.js'

const DAY = 24 * 60 * 60 * 1000

test('applyWordReview handles FSRS-6 initial ratings, misses, retries, early consolidation, and auto-mastery', () => {
  const t0 = 1_700_000_000_000

  // Brand new word spelled cleanly -> monotonic Hard < Good < Easy intervals
  const firstHard = applyWordReview(null, { correct: true, clean: true, rating: FSRS_RATING.HARD, now: t0 })
  const firstGood = applyWordReview(null, { correct: true, clean: true, rating: FSRS_RATING.GOOD, now: t0 })
  const firstEasy = applyWordReview(null, { correct: true, clean: true, rating: FSRS_RATING.EASY, now: t0 })
  assert.equal(firstGood.mastered, false)
  assert.equal(firstGood.state, 'review')
  assert.equal(firstGood.rating, FSRS_RATING.GOOD)
  assert.ok(firstHard.nextIntervalMs < firstGood.nextIntervalMs)
  assert.ok(firstGood.nextIntervalMs < firstEasy.nextIntervalMs)
  assert.ok(firstGood.memory.stability > 0 && firstGood.memory.difficulty >= 1)

  // Missed word -> 5m consolidation and lapses = 1; retry miss does not double-count lapses
  const miss1 = applyWordReview(null, { correct: false, clean: false, countLapse: true, now: t0 })
  assert.equal(miss1.state, 'learning')
  assert.equal(miss1.memory.lapses, 1)
  assert.equal(miss1.nextIntervalMs, SHORT_TERM_MS)
  assert.equal(miss1.nextReviewText, '5 分钟后再次巩固')

  const missRetry = applyWordReview(miss1.memory, { correct: false, clean: false, countLapse: false, now: t0 + 5000 })
  assert.equal(missRetry.memory.lapses, 1)
  assert.equal(missRetry.memory.stability, miss1.memory.stability)
  assert.equal(missRetry.memory.difficulty, miss1.memory.difficulty)

  // Retry-after-miss spelled right (clean=false) stays in 5m consolidation
  const retryCorrect = applyWordReview(missRetry.memory, { correct: true, clean: false, now: t0 + 10_000 })
  assert.equal(retryCorrect.mastered, false)
  assert.equal(retryCorrect.nextIntervalMs, SHORT_TERM_MS)
  assert.equal(retryCorrect.nextReviewText, '5 分钟后再次巩固')

  // Early review during 5m consolidation preserves dueAt and marks early=true
  const earlyLearning = applyWordReview(retryCorrect.memory, { correct: true, clean: true, now: t0 + 60_000 })
  assert.equal(earlyLearning.early, true)
  assert.equal(earlyLearning.memory.dueAt, retryCorrect.memory.dueAt)
  assert.ok(earlyLearning.nextReviewText.startsWith('提前巩固 · 仍于 '))

  // Early clean review right after graduation keeps schedule unchanged, only incrementing reps
  const earlyClean = applyWordReview(firstGood.memory, { correct: true, clean: true, now: t0 + 60_000 })
  assert.equal(earlyClean.early, true)
  assert.equal(earlyClean.memory.dueAt, firstGood.memory.dueAt)
  assert.equal(earlyClean.memory.reps, firstGood.memory.reps + 1)

  // Early miss before dueAt enters relearning with 5m consolidation and increments lapses
  const earlyMiss = applyWordReview(firstGood.memory, { correct: false, clean: false, countLapse: true, now: t0 + 120_000 })
  assert.equal(earlyMiss.state, 'relearning')
  assert.equal(earlyMiss.memory.lapses, 1)
  assert.equal(earlyMiss.nextIntervalMs, SHORT_TERM_MS)

  // Lapse on a previously mastered word exits mastered and enters relearning
  const masteredMem = markWordMastered(firstGood.memory, t0)
  const masteredLapse = applyWordReview(masteredMem, { correct: false, clean: false, countLapse: true, now: t0 + 10 * DAY })
  assert.equal(masteredLapse.mastered, false)
  assert.equal(masteredLapse.state, 'relearning')
  assert.equal(masteredLapse.memory.lapses, 1)

  // Multi-step clean progression grows stability monotonically until auto-mastery (>= 90d)
  let mem = firstGood.memory
  let prevStability = mem.stability
  let guard = 0
  while (!mem.mastered && guard < 20) {
    const step = applyWordReview(mem, { correct: true, clean: true, rating: FSRS_RATING.GOOD, now: mem.dueAt })
    assert.ok(step.memory.stability > prevStability)
    prevStability = step.memory.stability
    mem = step.memory
    guard += 1
  }
  assert.equal(mem.mastered, true)
  assert.ok(mem.stability >= MASTERY_STABILITY_DAYS)
})

test('previewWordRatings matches applyWordReview intervals and respects requestRetention', () => {
  const t0 = 1_700_000_000_000
  const mem = applyWordReview(null, { correct: true, clean: true, rating: FSRS_RATING.GOOD, now: t0 }).memory
  const reviewAt = mem.dueAt

  const previews90 = previewWordRatings(mem, { now: reviewAt, requestRetention: 0.9 })
  assert.ok(previews90)
  for (const [k, r] of [
    ['hard', FSRS_RATING.HARD],
    ['good', FSRS_RATING.GOOD],
    ['easy', FSRS_RATING.EASY],
  ]) {
    const applied = applyWordReview(mem, { correct: true, clean: true, rating: r, now: reviewAt, requestRetention: 0.9 })
    assert.equal(previews90[k].intervalMs, applied.nextIntervalMs)
  }
  assert.ok(previews90.hard.intervalMs < previews90.good.intervalMs)
  assert.ok(previews90.good.intervalMs < previews90.easy.intervalMs)

  // Higher desired retention produces shorter (or equal) review intervals for the same card
  const good85 = applyWordReview(mem, { correct: true, clean: true, rating: FSRS_RATING.GOOD, now: reviewAt, requestRetention: 0.85 })
  const good95 = applyWordReview(mem, { correct: true, clean: true, rating: FSRS_RATING.GOOD, now: reviewAt, requestRetention: 0.95 })
  assert.ok(good95.nextIntervalMs < good85.nextIntervalMs)

  // Early consolidation and mastered words have null rating previews
  assert.equal(previewWordRatings(mem, { now: t0 + 60_000 }), null)
  assert.equal(previewWordRatings(markWordMastered(mem, t0), { now: reviewAt }), null)
})

test('ensureFsrsMemory lazily migrates legacy Ebbinghaus records without losing progress', () => {
  const t0 = 1_700_000_000_000
  const legacyReview = { stage: 4, dueAt: t0 + 2 * DAY, lastAt: t0, reps: 5, lapses: 1, mastered: false }
  const migrated = ensureFsrsMemory(legacyReview)
  assert.equal(migrated.state, 'review')
  assert.equal(migrated.dueAt, legacyReview.dueAt)
  assert.equal(migrated.reps, 5)
  assert.equal(migrated.lapses, 1)
  assert.equal(migrated.mastered, false)
  assert.equal(migrated.stability, 2)
  assert.ok(migrated.difficulty >= 1 && migrated.difficulty <= 10)

  const legacyMastered = ensureFsrsMemory({ stage: 9, dueAt: null, lastAt: t0, reps: 9, lapses: 0, mastered: true })
  assert.equal(legacyMastered.mastered, true)
  assert.ok(legacyMastered.stability >= MASTERY_STABILITY_DAYS)

  const info = inspectWordMemory(legacyReview, t0 + DAY)
  assert.ok(info.retrievability > 0 && info.retrievability <= 100)
  assert.ok(info.familiarity >= 1 && info.familiarity <= 5)
})

test('summarizeBankMemory and markWordMastered count due, learning, mastered, and unseen accurately', () => {
  const now = 1_700_000_000_000
  const entries = [
    { word: 'alpha', meaning: 'a' },
    { word: 'beta', meaning: 'b' },
    { word: 'gamma', meaning: 'c' },
    { word: 'delta', meaning: 'd' },
  ]
  const wordMemory = {
    alpha: { state: 'learning', stability: 0.212, difficulty: 6.4, dueAt: now - 1000, lastAt: now - 5000, reps: 1, lapses: 0, mastered: false },
    beta: { state: 'review', stability: 4, difficulty: 5.0, dueAt: now + 60_000, lastAt: now - 5000, reps: 2, lapses: 0, mastered: false },
    gamma: markWordMastered(null, now),
  }

  const stats = summarizeBankMemory(entries, wordMemory, now)
  assert.deepEqual(stats, {
    total: 4,
    due: 1,
    learning: 2,
    mastered: 1,
    unseen: 1,
  })
})

test('pickWordSrs prioritizes short-term consolidation, then lowest retrievability R, and interleaves new words', () => {
  const now = 1_700_000_000_000
  const entries = [
    { word: 'high_r_due', meaning: '1' },
    { word: 'low_r_due', meaning: '2' },
    { word: 'short_due', meaning: '3' },
    { word: 'fresh_word', meaning: '4' },
  ]
  const wordMemory = {
    high_r_due: { state: 'review', stability: 10, difficulty: 4, lastAt: now - 11 * DAY, dueAt: now - 1000, reps: 4, lapses: 0, mastered: false },
    low_r_due: { state: 'review', stability: 2, difficulty: 6, lastAt: now - 8 * DAY, dueAt: now - 1000, reps: 3, lapses: 1, mastered: false },
    short_due: { state: 'relearning', stability: 0.212, difficulty: 7, lastAt: now - 600_000, dueAt: now - 10_000, reps: 2, lapses: 1, mastered: false },
  }

  // Short-term due word comes before review due words
  const p1 = pickWordSrs(entries, wordMemory, { mode: 'smart', reviewStreak: 0, now })
  assert.equal(p1.entry.word, 'short_due')
  assert.equal(p1.kind, 'review')
  assert.equal(p1.nextReviewStreak, 1)

  // Among review due words, lower retrievability R comes first
  const pLowR = pickWordSrs(entries, wordMemory, { mode: 'review', recent: ['short_due'], now })
  assert.equal(pLowR.entry.word, 'low_r_due')
  assert.ok(computeRetrievability(8, 2) < computeRetrievability(11, 10))

  // After 3 consecutive reviews, smart mode interleaves an unseen word
  const p2 = pickWordSrs(entries, wordMemory, { mode: 'smart', reviewStreak: 3, now })
  assert.equal(p2.entry.word, 'fresh_word')
  assert.equal(p2.kind, 'new')
  assert.equal(p2.nextReviewStreak, 0)

  // Explicit 'new' mode picks unseen word even when due words exist
  const pNew = pickWordSrs(entries, wordMemory, { mode: 'new', now })
  assert.equal(pNew.entry.word, 'fresh_word')
  assert.equal(pNew.kind, 'new')

  // Explicit 'review' mode returns done when nothing is due
  const pDone = pickWordSrs(
    entries,
    {
      high_r_due: { state: 'review', stability: 10, difficulty: 4, lastAt: now, dueAt: now + 100_000, reps: 3, lapses: 0, mastered: false },
      low_r_due: markWordMastered(null, now),
      short_due: markWordMastered(null, now),
    },
    { mode: 'review', now },
  )
  assert.equal(pDone.entry, null)
  assert.equal(pDone.kind, 'done')
  assert.equal(pDone.reason, 'no_due')
})

// "换一个" (swap) leaves the skipped word due and most urgent, so the default 3-word avoid window made
// the picker loop over the 4 most urgent due words forever. Swap must rotate through the whole pool.
const SWAP_NOW = 1_700_000_000_000
const swapDueEntries = Array.from({ length: 8 }, (_, i) => ({ word: 'w' + (i + 1), meaning: 'm' + (i + 1) }))
const swapDueMemory = Object.fromEntries(
  swapDueEntries.map((e, i) => [
    e.word,
    {
      state: 'review',
      stability: 2 + i,
      difficulty: 5,
      lastAt: SWAP_NOW - (10 + i) * DAY,
      dueAt: SWAP_NOW - (1000 + i * 1000),
      reps: 2,
      lapses: 0,
      mastered: false,
    },
  ]),
)
const runSwapSequence = (entries, mem, opts, count) => {
  const recent = []
  const seq = []
  for (let i = 0; i < count; i += 1) {
    const pick = pickWordSrs(entries, mem, { mode: 'review', recent, now: SWAP_NOW, ...opts })
    seq.push(pick.entry.word)
    recent.push(pick.entry.word)
  }
  return seq
}

test('pickWordSrs swap shows every due word once per pass instead of looping over the 4 most urgent', () => {
  const seq = runSwapSequence(swapDueEntries, swapDueMemory, { swap: true }, 18)
  assert.deepEqual(seq.slice(0, 8), ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8'])
  assert.equal(new Set(seq.slice(0, 8)).size, 8)
  assert.deepEqual(seq.slice(8, 16), ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8'])
  for (let i = 1; i < seq.length; i += 1) assert.notEqual(seq[i], seq[i - 1])
})

test('pickWordSrs swap never returns the current word and keeps small pools rotating', () => {
  const twoEntries = [
    { word: 'alpha', meaning: 'a' },
    { word: 'beta', meaning: 'b' },
  ]
  const twoMem = {
    alpha: { state: 'review', stability: 2, difficulty: 5, lastAt: SWAP_NOW - 10 * DAY, dueAt: SWAP_NOW - 20_000, reps: 1, lapses: 1, mastered: false },
    beta: { state: 'review', stability: 3, difficulty: 5, lastAt: SWAP_NOW - 10 * DAY, dueAt: SWAP_NOW - 10_000, reps: 1, lapses: 1, mastered: false },
  }
  assert.deepEqual(runSwapSequence(twoEntries, twoMem, { swap: true }, 6), ['alpha', 'beta', 'alpha', 'beta', 'alpha', 'beta'])

  const threeEntries = [...twoEntries, { word: 'gamma', meaning: 'g' }]
  const threeMem = {
    ...twoMem,
    gamma: { state: 'review', stability: 4, difficulty: 5, lastAt: SWAP_NOW - 10 * DAY, dueAt: SWAP_NOW - 5_000, reps: 1, lapses: 1, mastered: false },
  }
  assert.deepEqual(runSwapSequence(threeEntries, threeMem, { swap: true }, 6), ['alpha', 'beta', 'gamma', 'alpha', 'beta', 'gamma'])

  // Only one candidate: nothing to swap to, still returns it.
  const single = pickWordSrs([twoEntries[0]], { alpha: twoMem.alpha }, { mode: 'review', recent: ['alpha'], now: SWAP_NOW, swap: true })
  assert.equal(single.entry.word, 'alpha')
})

test('pickWordSrs swap window ignores non-pool recent words and duplicate bank entries', () => {
  const entries = [...swapDueEntries, { word: 'w1', meaning: 'duplicate' }]
  const recent = ['mastered_word', 'upcoming_word']
  const seq = []
  for (let i = 0; i < 8; i += 1) {
    const pick = pickWordSrs(entries, swapDueMemory, { mode: 'review', recent, now: SWAP_NOW, swap: true })
    seq.push(pick.entry.word)
    recent.push(pick.entry.word)
  }
  assert.equal(new Set(seq).size, 8)
  assert.deepEqual(seq, ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8'])
})

test('pickWordSrs without swap keeps the short 3-word avoid window and urgency order', () => {
  // Answered flow: only the last 3 shown words are avoided, so a word due again after a few
  // answers (e.g. 5m short-term consolidation) comes back first.
  const afterThree = pickWordSrs(swapDueEntries, swapDueMemory, { mode: 'review', recent: ['w1', 'w2', 'w3'], now: SWAP_NOW })
  assert.equal(afterThree.entry.word, 'w4')
  const afterFour = pickWordSrs(swapDueEntries, swapDueMemory, { mode: 'review', recent: ['w1', 'w2', 'w3', 'w4'], now: SWAP_NOW })
  assert.equal(afterFour.entry.word, 'w1')

  // A relearning word shown 4 picks ago returns immediately in the answered flow (short-term first),
  // while an explicit swap defers it until the rest of the due pool has had a turn.
  const relearningMemory = { ...swapDueMemory, w1: { ...swapDueMemory.w1, state: 'relearning', stability: 0.212 } }
  const relearning = pickWordSrs(swapDueEntries, relearningMemory, {
    mode: 'review',
    recent: ['w1', 'w2', 'w3', 'w4'],
    now: SWAP_NOW,
  })
  assert.equal(relearning.entry.word, 'w1')
  const relearningSwap = pickWordSrs(swapDueEntries, relearningMemory, {
    mode: 'review',
    recent: ['w1', 'w2', 'w3', 'w4'],
    now: SWAP_NOW,
    swap: true,
  })
  assert.equal(relearningSwap.entry.word, 'w5')
})

test('createWordService nextWord with swap rotates due words without repeating', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-word-swap-'))
  try {
    const svc = createWordService({ dir })
    const content = ['alpha\t阿尔法', 'beta\t贝塔', 'gamma\t伽马', 'delta\t德尔塔', 'epsilon\t艾普西隆'].join('\n') + '\n'
    assert.equal(svc.importBank({ name: 'Swap Bank', content }).ok, true)
    const now = Date.now()
    for (const [i, word] of ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].entries()) {
      upsertWordMemory(dir, word, {
        state: 'review',
        stability: 2 + i,
        difficulty: 5,
        lastAt: now - (10 + i) * DAY,
        dueAt: now - (1000 + i * 1000),
        reps: 2,
        lapses: 0,
        mastered: false,
        fsrs: 6,
      })
    }

    const first = svc.nextWord({ mode: 'review' })
    assert.equal(first.srsStats.due, 5)
    const seen = [first.zh]
    for (let i = 0; i < 4; i += 1) seen.push(svc.nextWord({ mode: 'review', swap: true }).zh)
    assert.equal(new Set(seen).size, 5)
    // A full pass later the most urgent due word comes back around.
    assert.equal(svc.nextWord({ mode: 'review', swap: true }).zh, first.zh)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('createWordService end-to-end FSRS flow, rateWord adjustment without double-counting, and markMastered', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-word-fsrs-'))
  try {
    const svc = createWordService({ dir })
    const custom = svc.importBank({
      name: 'Test Bank',
      content: 'compact\t紧凑的\nlatency\t延迟\n',
    })
    assert.equal(custom.ok, true)

    // First word: miss -> retry stays at 5m consolidation with canRate=false
    const w1 = svc.nextWord({ mode: 'new' })
    assert.ok(w1.id)
    assert.equal(w1.srs.kind, 'new')
    assert.equal(w1.srsStats.total, 2)

    const missRes = svc.checkWord({ id: w1.id, answer: 'xxxxxxx' })
    assert.equal(missRes.correct, false)
    assert.equal(missRes.srs.nextIntervalMs, SHORT_TERM_MS)
    assert.equal(missRes.srs.canRate, false)

    const retryOk = svc.checkWord({ id: w1.id, answer: missRes.reference })
    assert.equal(retryOk.correct, true)
    assert.equal(retryOk.srs.canRate, false)
    assert.equal(retryOk.srs.nextReviewText, '5 分钟后再次巩固')
    assert.equal(retryOk.srsStats.learning, 1)

    // Second word: clean recall -> defaults to Good with ratingPreviews, then rateWord adjusts to Easy without double-counting
    const w2 = svc.nextWord({ mode: 'new' })
    const answer2 = w2.letters === 7 ? (missRes.reference === 'compact' ? 'latency' : 'compact') : 'latency'
    const cleanOk = svc.checkWord({ id: w2.id, answer: answer2 })
    assert.equal(cleanOk.correct, true)
    assert.equal(cleanOk.srs.canRate, true)
    assert.equal(cleanOk.srs.rating, FSRS_RATING.GOOD)
    assert.ok(cleanOk.srs.ratingPreviews.easy.intervalMs > cleanOk.srs.ratingPreviews.good.intervalMs)

    // Duplicate checkWord on already-checked pending id rejects with 409
    assert.throws(() => svc.checkWord({ id: w2.id, answer: answer2 }), (err) => err && err.status === 409)

    // rateWord adjusts interval cleanly
    const ratedEasy = svc.rateWord({ id: w2.id, rating: FSRS_RATING.EASY })
    assert.equal(ratedEasy.ok, true)
    assert.equal(ratedEasy.body.srs.rating, FSRS_RATING.EASY)
    assert.equal(ratedEasy.body.srs.nextIntervalMs, cleanOk.srs.ratingPreviews.easy.intervalMs)

    const ratedHard = svc.rateWord({ id: w2.id, rating: 'hard' })
    assert.equal(ratedHard.ok, true)
    assert.equal(ratedHard.body.srs.rating, FSRS_RATING.HARD)
    assert.equal(ratedHard.body.srs.nextIntervalMs, cleanOk.srs.ratingPreviews.hard.intervalMs)

    // Invalid rating -> 400; unknown id -> 409
    assert.equal(svc.rateWord({ id: w2.id, rating: 99 }).status, 400)
    assert.equal(svc.rateWord({ id: 'missing-id', rating: 4 }).status, 409)

    // markMastered works even after checkWord kept pending for rating
    const masterRes = svc.markMastered({ id: w2.id })
    assert.equal(masterRes.ok, true)
    assert.equal(masterRes.body.srsStats.mastered, 1)
    assert.equal(masterRes.body.srsStats.learning, 1)

    // Review mode has 0 due right now
    const reviewDone = svc.nextWord({ mode: 'review' })
    assert.equal(reviewDone.done, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('createSettingsService persists fsrsRetention and clamps out-of-range values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-fsrs-settings-'))
  try {
    const settingsSvc = createSettingsService({ dir, conf: { level: 'B1' } })
    const initial = settingsSvc.get()
    assert.equal(initial.settings.fsrsRetention, 0.9)
    assert.ok(Array.isArray(initial.retentions) && initial.retentions.length === 4)

    const updated = settingsSvc.update({ fsrsRetention: 0.95 })
    assert.equal(updated.settings.fsrsRetention, 0.95)

    const clampedHigh = settingsSvc.update({ fsrsRetention: 1.5 })
    assert.equal(clampedHigh.settings.fsrsRetention, 0.97)

    const clampedLow = settingsSvc.update({ fsrsRetention: 0.2 })
    assert.equal(clampedLow.settings.fsrsRetention, 0.75)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('pickBankCandidates prioritizes due and high-difficulty FSRS words over mastered words', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sample-srs-'))
  try {
    const svc = createWordService({ dir })
    svc.importBank({
      name: 'Sample Bank',
      content: 'alpha\t阿尔法\nbeta\t贝塔\ngamma\t伽马\ndelta\t德尔塔\n',
    })
    const now = Date.now()
    const state = {
      wordBankId: svc.listBanks().active,
      wordRecent: [],
      wordMemory: {
        alpha: { state: 'relearning', stability: 0.25, difficulty: 8.2, lastAt: now - 10_000, dueAt: now - 1000, reps: 2, lapses: 2, mastered: false },
        beta: markWordMastered(null, now),
      },
    }
    saveState(dir, state)
    const picked = pickBankCandidates(dir, state, 2)
    assert.ok(picked.some((p) => p.word === 'alpha'))
    assert.ok(!picked.some((p) => p.word === 'beta'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('formatMeaning normalizes punctuation, deduplicates glosses, and preserves parentheses', () => {
  assert.equal(
    formatMeaning('实施,执行,加强; 实施，生效，执行; 强迫，迫使'),
    '实施、执行、加强；生效；强迫、迫使',
  )
  assert.equal(formatMeaning('吸收（液体、气体等）'), '吸收（液体、气体等）')
  assert.equal(formatPos('n/v'), '名词 n. / 动词 v.')
})

test('createWordService accepts letters-only answers for hyphenated and apostrophe words', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-word-punct-'))
  try {
    const svc = createWordService({ dir })
    svc.importBank({
      name: 'Punctuation Bank',
      content: "e-mail\t电子邮件\no'clock\t点钟\n",
    })

    for (let i = 0; i < 2; i += 1) {
      const q = svc.nextWord({ mode: 'new' })
      if (q.letters === 5) {
        const res = svc.checkWord({ id: q.id, answer: 'email' })
        assert.equal(res.correct, true)
        assert.equal(res.reference, 'e-mail')
      } else {
        assert.equal(q.letters, 6)
        const res = svc.checkWord({ id: q.id, answer: 'oclock' })
        assert.equal(res.correct, true)
        assert.equal(res.reference, "o'clock")
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('pickBankCandidates fills quota 100% from due words sorted by FSRS urgency, and prioritizes unmastered words over mastered', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sample-due-prio-'))
  try {
    const svc = createWordService({ dir })
    svc.importBank({
      name: 'Due Priority Bank',
      content: [
        'alpha\t阿尔法',
        'beta\t贝塔',
        'gamma\t伽马',
        'delta\t德尔塔',
        'epsilon\t艾普西隆',
        'zeta\t泽塔',
      ].join('\n'),
    })
    const now = 1_750_000_000_000
    const bankId = svc.listBanks().active

    // Case 1: due words >= count -> 100% of picked are due words, sorted by FSRS urgency (short-term dueAt, then review lowest R)
    const stateFullDue = {
      wordBankId: bankId,
      wordRecent: ['zeta'],
      wordMemory: {
        // review with high retrievability (less urgent)
        alpha: { state: 'review', stability: 10, difficulty: 4, lastAt: now - 2 * DAY, dueAt: now - 1000, reps: 3, lapses: 0, mastered: false },
        // review with low retrievability (more urgent than alpha)
        beta: { state: 'review', stability: 1, difficulty: 6, lastAt: now - 5 * DAY, dueAt: now - 500, reps: 3, lapses: 0, mastered: false },
        // short-term relearning (most urgent, later dueAt than delta)
        gamma: { state: 'relearning', stability: 0.2, difficulty: 7, lastAt: now - 5000, dueAt: now - 1000, reps: 2, lapses: 1, mastered: false },
        // short-term learning (most urgent, earliest dueAt)
        delta: { state: 'learning', stability: 0.2, difficulty: 5, lastAt: now - 6000, dueAt: now - 2000, reps: 1, lapses: 0, mastered: false },
        epsilon: markWordMastered(null, now),
      },
    }
    saveState(dir, stateFullDue)
    const fullPicked = pickBankCandidates(dir, stateFullDue, 4, { now })
    assert.deepEqual(
      fullPicked.map((w) => w.word),
      ['delta', 'gamma', 'beta', 'alpha'],
    )
    assert.ok(fullPicked.every((w) => w.due === true))

    // Case 2: 0 < due words < count, with small bank containing mastered + unmastered words
    const statePartialDue = {
      wordBankId: bankId,
      wordRecent: ['zeta'],
      wordMemory: {
        alpha: { state: 'relearning', stability: 0.2, difficulty: 7, lastAt: now - 5000, dueAt: now - 1000, reps: 2, lapses: 1, mastered: false },
        beta: { state: 'review', stability: 8, difficulty: 4, lastAt: now - 1 * DAY, dueAt: now + 5 * DAY, reps: 2, lapses: 0, mastered: false },
        gamma: { state: 'review', stability: 3, difficulty: 8, lastAt: now - 1 * DAY, dueAt: now + 2 * DAY, reps: 2, lapses: 1, mastered: false },
        delta: markWordMastered(null, now),
        epsilon: markWordMastered(null, now),
      },
    }
    saveState(dir, statePartialDue)
    const partialPicked = pickBankCandidates(dir, statePartialDue, 4, { now })
    assert.equal(partialPicked.length, 4)
    assert.equal(partialPicked[0].word, 'alpha')
    assert.equal(partialPicked[0].due, true)
    assert.ok(partialPicked.slice(1).every((w) => w.due === false))
    // Must not pull mastered words when 4 unmastered words exist in the bank.
    assert.ok(!partialPicked.some((w) => w.word === 'delta' || w.word === 'epsilon'))

    // countDueBankWords counts unique due words case-insensitively and ignores non-due bank words
    assert.equal(countDueBankWords(['ALPHA', 'alpha', 'beta', 'zeta', 'unknown'], partialPicked), 1)
    assert.equal(countDueBankWords(['Alpha', 'BETA', 'gamma'], fullPicked), 3)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('createWordService.checkWord with giveUp marks wrong, reveals metadata, avoids double-counted lapses, and keeps pending for retry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-word-giveup-'))
  try {
    const svc = createWordService({ dir })
    svc.importBank({
      name: 'GiveUp Bank',
      content: JSON.stringify([
        {
          word: 'resilient',
          meaning: '有韧性的',
          pos: 'adj',
          uk: 'rɪˈzɪliənt',
          us: 'rɪˈzɪliənt',
          example: 'A resilient system recovers quickly.',
          exampleZh: '有韧性的系统能快速恢复。',
        },
      ]),
    })

    const q = svc.nextWord({ mode: 'new' })
    // Even if answer is blank or equals the target word, giveUp: true forces a miss.
    const res1 = svc.checkWord({ id: q.id, answer: 'resilient', revealed: true, giveUp: true })
    assert.equal(res1.correct, false)
    assert.equal(res1.revealed, true)
    assert.equal(res1.reference, 'resilient')
    assert.equal(res1.uk, 'rɪˈzɪliənt')
    assert.equal(res1.us, 'rɪˈzɪliənt')
    assert.equal(res1.example, 'A resilient system recovers quickly.')
    assert.equal(res1.exampleZh, '有韧性的系统能快速恢复。')
    assert.equal(res1.srs.rating, FSRS_RATING.AGAIN)
    assert.equal(res1.srs.clean, false)
    assert.equal(res1.srs.canRate, false)
    assert.equal(res1.srs.nextIntervalMs, SHORT_TERM_MS)

    let state = loadState(dir)
    assert.equal(state.wordMemory.resilient.lapses, 1)
    assert.ok(state.wordPending[q.id])

    // Calling giveUp a second time on the same pending word must not double-count lapses.
    const res2 = svc.checkWord({ id: q.id, answer: '', revealed: true, giveUp: true })
    assert.equal(res2.correct, false)
    assert.equal(res2.revealed, true)
    state = loadState(dir)
    assert.equal(state.wordMemory.resilient.lapses, 1)
    assert.ok(state.wordPending[q.id])

    // Retrying with the right spelling keeps 5m consolidation (clean: false, canRate: false) and clears pending.
    const retryOk = svc.checkWord({ id: q.id, answer: 'resilient', revealed: true })
    assert.equal(retryOk.correct, true)
    assert.equal(retryOk.revealed, false)
    assert.equal(retryOk.srs.clean, false)
    assert.equal(retryOk.srs.canRate, false)
    assert.equal(retryOk.srs.nextIntervalMs, SHORT_TERM_MS)
    state = loadState(dir)
    assert.equal(state.wordPending[q.id], undefined)
    assert.throws(() => svc.checkWord({ id: q.id, answer: 'resilient' }), (err) => err && err.status === 409)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('same-question retries and giveUp do not decay stability or inflate difficulty beyond first miss', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-word-retry-decay-'))
  try {
    const svc = createWordService({ dir })
    svc.importBank({
      name: 'Retry Decay Bank',
      content: 'desirable\t值得向往的；可取的\n',
    })

    const q = svc.nextWord({ mode: 'new' })
    svc.checkWord({ id: q.id, answer: 'desirabel' })
    const afterFirstMiss = { ...loadState(dir).wordMemory.desirable }

    svc.checkWord({ id: q.id, answer: 'desirabl' })
    svc.checkWord({ id: q.id, answer: 'desirble' })
    svc.checkWord({ id: q.id, answer: '', revealed: true, giveUp: true })
    const afterRetries = loadState(dir).wordMemory.desirable

    assert.equal(afterRetries.lapses, 1)
    assert.equal(afterRetries.stability, afterFirstMiss.stability)
    assert.equal(afterRetries.difficulty, afterFirstMiss.difficulty)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('graduating from 5m consolidation schedules >= 12h/1d/2d and recovers collapsed sub-day records', () => {
  const t0 = 1_700_000_000_000
  const miss = applyWordReview(null, { correct: false, clean: false, countLapse: true, now: t0 })
  const retry = applyWordReview(miss.memory, { correct: true, clean: false, now: t0 + 10_000 })
  const gradAt = retry.memory.dueAt

  const previews = previewWordRatings(retry.memory, { now: gradAt })
  assert.ok(previews)
  assert.ok(previews.hard.intervalMs >= MIN_HARD_REVIEW_MS)
  assert.ok(previews.good.intervalMs >= MIN_GOOD_REVIEW_MS)
  assert.ok(previews.easy.intervalMs >= 2 * DAY)

  for (const [k, rating] of [
    ['hard', FSRS_RATING.HARD],
    ['good', FSRS_RATING.GOOD],
    ['easy', FSRS_RATING.EASY],
  ]) {
    const applied = applyWordReview(retry.memory, { correct: true, clean: true, rating, now: gradAt })
    assert.equal(applied.nextIntervalMs, previews[k].intervalMs)
  }

  // Collapsed legacy/buggy record (e.g., S=0.017, D=9.6) escapes immediately on clean recall
  let collapsed = {
    state: 'review',
    stability: 0.017,
    difficulty: 9.6,
    dueAt: t0,
    lastAt: t0 - 25 * 60 * 1000,
    reps: 8,
    lapses: 3,
    mastered: false,
    fsrs: 6,
  }
  const escaped = applyWordReview(collapsed, { correct: true, clean: true, rating: FSRS_RATING.GOOD, now: t0 })
  assert.ok(escaped.nextIntervalMs >= MIN_GOOD_REVIEW_MS)
  assert.ok(escaped.stability >= FSRS_DEFAULT_WEIGHTS[0])

  let mem = escaped.memory
  let steps = 1
  while (!mem.mastered && steps < 16) {
    const next = applyWordReview(mem, { correct: true, clean: true, rating: FSRS_RATING.GOOD, now: mem.dueAt })
    assert.ok(next.mastered || next.nextIntervalMs >= MIN_GOOD_REVIEW_MS)
    mem = next.memory
    steps += 1
  }
  assert.equal(mem.mastered, true)
  assert.ok(steps <= 16)
})
