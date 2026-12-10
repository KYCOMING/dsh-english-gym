import { randomUUID } from 'node:crypto'
import { DAY_MS } from '#core/date.js'
import { getDb, runInTransaction } from '#core/db.js'
import { HttpError } from '#core/errors.js'
import { normalize } from '#shared/text.js'
import { recordPhraseStudy } from '#features/activity/activityService.js'
import { readSettings } from '#features/settings/settingsRepo.js'
import { normalizeSettings } from '#features/settings/settingsService.js'
import {
  applyWordReview,
  ensureFsrsMemory,
  formatIntervalZh,
  FSRS_RATING,
  nextIntervalDays,
  SHORT_TERM_MS,
} from '#features/word/wordFsrs.js'
import { categoryLabel, getSpokenChunkById, loadSpokenChunks } from './phraseChunkBank.js'
import {
  deleteChunkMemoryByKey,
  getAllChunkMemory,
  getChunkMemory,
  getPendingChunk,
  prunePendingChunks,
  readRecentChunkKeys,
  saveChunkMemory,
  savePendingChunk,
  writeRecentChunkKeys,
} from './phraseChunkRepo.js'

function pickRandom(items) {
  if (!items.length) return null
  return items[Math.floor(Math.random() * items.length)]
}

function shuffle(items) {
  const arr = [...items]
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

/** Forgiving normalization for typed chunk blanks (`can't` === `cant`, punctuation/case ignored). */
export function normalizeChunkAnswer(text) {
  return normalize(text)
    .replace(/['"\u2018\u2019\u201c\u201d]/g, '')
    .replace(/[.,!?;:()\-—]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function countWords(text) {
  return String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length
}

/**
 * Pick the next local spoken-chunk cloze drill with zero LLM latency.
 * Silent FSRS-6 priority: due reviews -> unseen -> early consolidation fallback.
 */
export function nextChunkDrill(dir, { excludeChunkKey = '', category = 'all', now = Date.now() } = {}) {
  const all = loadSpokenChunks()
  const cat = typeof category === 'string' && category.trim() ? category.trim().toLowerCase() : 'all'
  const scoped = cat === 'all' ? all : all.filter((item) => item.category === cat)
  const targetCatalog = scoped.length ? scoped : all

  const memMap = getAllChunkMemory(dir)
  const masteredCount = targetCatalog.filter((item) => memMap[item.id] && memMap[item.id].mastered).length
  const unmastered = targetCatalog.filter((item) => !(memMap[item.id] && memMap[item.id].mastered))

  if (!unmastered.length) {
    return {
      done: true,
      category: cat,
      categoryLabel: categoryLabel(cat),
      masteredCount,
      totalCount: targetCatalog.length,
    }
  }

  const recentKeys = readRecentChunkKeys(dir).slice(0, 3)
  const excludeSet = new Set(
    [String(excludeChunkKey || '').trim().toLowerCase(), ...recentKeys].filter(Boolean),
  )
  const filtered = unmastered.filter((item) => !excludeSet.has(item.id))
  const pool = filtered.length ? filtered : unmastered

  const dueReviews = pool
    .filter((item) => {
      const mem = memMap[item.id]
      return mem && !mem.mastered && Number.isFinite(Number(mem.dueAt)) && Number(mem.dueAt) <= now
    })
    .sort((a, b) => Number(memMap[a.id].dueAt) - Number(memMap[b.id].dueAt))

  let chosen = null
  if (dueReviews.length) {
    chosen = pickRandom(dueReviews.slice(0, 3))
  } else {
    const unseen = pool.filter((item) => !memMap[item.id] || !memMap[item.id].reps)
    if (unseen.length) {
      chosen = pickRandom(unseen)
    } else {
      const fallback = [...pool].sort((a, b) => {
        const aDue = memMap[a.id] && Number.isFinite(Number(memMap[a.id].dueAt)) ? Number(memMap[a.id].dueAt) : Number.MAX_SAFE_INTEGER
        const bDue = memMap[b.id] && Number.isFinite(Number(memMap[b.id].dueAt)) ? Number(memMap[b.id].dueAt) : Number.MAX_SAFE_INTEGER
        return aDue - bDue
      })
      chosen = pickRandom(fallback.slice(0, 3))
    }
  }

  const mem = memMap[chosen.id] || null
  const prevSceneIdx = mem && Number.isInteger(mem.lastSceneIndex) ? mem.lastSceneIndex : -1
  const sceneIndex = prevSceneIdx >= 0 ? (prevSceneIdx + 1) % chosen.scenes.length : 0
  const scene = chosen.scenes[sceneIndex]
  const options = shuffle([scene.answer, ...scene.distractors])

  const id = randomUUID()
  runInTransaction(getDb(dir), () => {
    savePendingChunk(dir, id, {
      chunkKey: chosen.id,
      sceneIndex,
      graded: false,
      createdAt: new Date(now).toISOString(),
    })
    prunePendingChunks(dir, 30)
  })

  return {
    done: false,
    id,
    chunkKey: chosen.id,
    category: chosen.category,
    categoryLabel: chosen.categoryLabel,
    status: mem && mem.reps > 0 ? 'review' : 'new',
    before: scene.before,
    after: scene.after,
    zh: scene.zh,
    blankHintZh: chosen.zh,
    wordCount: countWords(scene.answer),
    options,
  }
}

/**
 * Grade a local spoken-chunk micro-drill attempt (0ms, zero LLM), update silent
 * FSRS-6 progress once per card, and return instant explanation + alternate scene.
 */
export function checkChunkDrill(dir, { id, answer = '', inputMode = 'choice', giveUp = false, now = Date.now() } = {}) {
  const pending = getPendingChunk(dir, id)
  if (!pending) {
    throw new HttpError(409, '题目已过期，请点“下一题”继续。')
  }
  const chunk = getSpokenChunkById(pending.chunkKey)
  if (!chunk || !chunk.scenes[pending.sceneIndex]) {
    throw new HttpError(404, '未找到对应语块题目。')
  }

  const scene = chunk.scenes[pending.sceneIndex]
  const submitted = String(answer || '').trim()
  const isGiveUp = Boolean(giveUp)
  if (!isGiveUp && !submitted) {
    throw new HttpError(400, '请先选择或输入答案。')
  }

  const accepted = [scene.answer, ...(Array.isArray(scene.aliases) ? scene.aliases : [])].map(normalizeChunkAnswer)
  const ok = !isGiveUp && accepted.includes(normalizeChunkAnswer(submitted))
  const fullSentence = `${scene.before}${scene.answer}${scene.after}`

  let nextReviewText = pending.nextReviewText || ''
  let mastered = Boolean(pending.mastered)

  runInTransaction(getDb(dir), () => {
    const latestPending = getPendingChunk(dir, id)
    if (!latestPending) return
    if (!latestPending.graded) {
      const { memory: prevMem } = getChunkMemory(dir, chunk.id)
      const opts = normalizeSettings(readSettings(dir))
      const rating = ok ? (inputMode === 'type' ? FSRS_RATING.EASY : FSRS_RATING.GOOD) : FSRS_RATING.AGAIN
      const fsrsRes = applyWordReview(prevMem, {
        correct: ok,
        clean: true,
        rating,
        now,
        requestRetention: opts.fsrsRetention,
      })

      saveChunkMemory(dir, chunk.id, fsrsRes.memory, pending.sceneIndex, new Date(now).toISOString())
      const prevRecent = readRecentChunkKeys(dir)
      writeRecentChunkKeys(dir, [chunk.id, ...prevRecent.filter((k) => k !== chunk.id)].slice(0, 5))

      nextReviewText = fsrsRes.nextReviewText || ''
      mastered = Boolean(fsrsRes.mastered)

      savePendingChunk(dir, id, {
        ...latestPending,
        graded: true,
        nextReviewText,
        mastered,
      })

      recordPhraseStudy(dir, {
        zh: scene.zh,
        en: fullSentence,
        answer: isGiveUp ? '' : submitted,
        ok,
        score: ok ? 100 : 0,
      })
    }
  })

  const altScene =
    chunk.scenes.length > 1 ? chunk.scenes[(pending.sceneIndex + 1) % chunk.scenes.length] : null

  return {
    ok,
    giveUp: isGiveUp,
    submitted,
    correctAnswer: scene.answer,
    before: scene.before,
    after: scene.after,
    fullSentence,
    zh: scene.zh,
    chunk: {
      key: chunk.id,
      en: chunk.en,
      zh: chunk.zh,
      category: chunk.category,
      categoryLabel: chunk.categoryLabel,
      tip: chunk.tip,
    },
    altExample: altScene
      ? {
          before: altScene.before,
          answer: altScene.answer,
          after: altScene.after,
          zh: altScene.zh,
        }
      : null,
    nextReviewText,
    mastered,
  }
}

/** Toggle a spoken chunk's mastered flag directly from the feedback card. */
export function masterChunkDrill(dir, { key, mastered = true, now = Date.now() } = {}) {
  const chunk = getSpokenChunkById(key)
  if (!chunk) {
    throw new HttpError(404, '未找到对应语块。')
  }
  const { memory: prevMem, lastSceneIndex } = getChunkMemory(dir, chunk.id)
  if (mastered) {
    const prev = prevMem ? ensureFsrsMemory(prevMem) : null
    const nextMem = prev
      ? { ...prev, dueAt: null, lastAt: now, mastered: true, fsrs: 6 }
      : {
          state: 'learning',
          stability: 0.212,
          difficulty: 5.0,
          dueAt: null,
          lastAt: now,
          reps: 0,
          lapses: 0,
          mastered: true,
          fsrs: 6,
        }
    saveChunkMemory(dir, chunk.id, nextMem, lastSceneIndex, new Date(now).toISOString())
    return { ok: true, key: chunk.id, mastered: true, nextReviewText: '已掌握' }
  }

  if (!prevMem || !prevMem.reps) {
    deleteChunkMemoryByKey(dir, chunk.id)
    return { ok: true, key: chunk.id, mastered: false, nextReviewText: '待重新学习' }
  }

  const normalized = ensureFsrsMemory(prevMem)
  const opts = normalizeSettings(readSettings(dir))
  let intervalMs = SHORT_TERM_MS
  let nextReviewText = '5 分钟后再次巩固'
  if (normalized.state !== 'learning' && normalized.state !== 'relearning') {
    const days = nextIntervalDays(normalized.stability, opts.fsrsRetention)
    intervalMs = Math.max(DAY_MS, Math.round(days) * DAY_MS)
    nextReviewText = formatIntervalZh(intervalMs, false)
  }
  saveChunkMemory(
    dir,
    chunk.id,
    {
      ...normalized,
      dueAt: now + intervalMs,
      mastered: false,
    },
    lastSceneIndex,
    new Date(now).toISOString(),
  )
  return { ok: true, key: chunk.id, mastered: false, nextReviewText }
}
