import { randomUUID } from 'node:crypto'
import { dayKey } from '#core/date.js'
import { getDb, runInTransaction } from '#core/db.js'
import { HttpError } from '#core/errors.js'
import { readSessionExcerpt } from '#core/session.js'
import { recordPhraseStudy, updatePhraseStudyLog } from '#features/activity/activityService.js'
import { readSettings } from '#features/settings/settingsRepo.js'
import { normalizeSettings } from '#features/settings/settingsService.js'
import { pickBankCandidates, pickBestBankGeneration } from '#features/word/wordSample.js'
import { explainPhraseTranslation, normalizePhraseAnalysis } from './phraseExplain.js'
import { generateQuestion } from './phraseGenerate.js'
import { gradeAnswer } from './phraseGrade.js'
import { checkChunkDrill, masterChunkDrill, nextChunkDrill } from './phraseChunks.js'
import {
  getPendingPhrase,
  listRecentPendingPhrases,
  listStudyPhrasesForDay,
  prunePendingPhrases,
  savePendingPhrase,
} from './phraseRepo.js'

function recentPrompts(dir, limit = 6) {
  const seen = new Set()
  const out = []
  for (const item of listRecentPendingPhrases(dir, limit)) {
    const zh = String((item && item.zh) || '').trim()
    if (!zh || seen.has(zh)) continue
    seen.add(zh)
    out.push(zh)
    if (out.length >= limit) return out
  }
  for (const rawZh of listStudyPhrasesForDay(dir, dayKey(), limit * 2)) {
    const zh = String(rawZh || '').trim()
    if (!zh || seen.has(zh)) continue
    seen.add(zh)
    out.push(zh)
    if (out.length >= limit) break
  }
  return out
}

/** Phrase translation drill: generate one prompt, grade one answer. */
export function createPhraseService({ ctx, conf, dir, getTopic, getReasoningEffort }) {
  const explainInflight = new Map()

  const resolveReasoningEffort = (rawSettings) =>
    typeof getReasoningEffort === 'function'
      ? getReasoningEffort()
      : normalizeSettings(rawSettings !== undefined ? rawSettings : readSettings(dir)).reasoningEffort

  async function nextQuestion(input) {
    const optsInput = typeof input === 'object' && input ? input : {}
    const sessionId = optsInput.sessionId || ''
    const signal = optsInput.signal
    const onZh = typeof optsInput.onZh === 'function' ? optsInput.onZh : undefined
    const onSource = typeof optsInput.onSource === 'function' ? optsInput.onSource : undefined
    const onThinking = typeof optsInput.onThinking === 'function' ? optsInput.onThinking : undefined
    const onRetrying = typeof optsInput.onRetrying === 'function' ? optsInput.onRetrying : undefined
    const checkAborted = () => {
      if (signal && signal.aborted) throw new Error('model call aborted')
    }
    checkAborted()

    const opts = normalizeSettings(readSettings(dir))
    const reasoningEffort = resolveReasoningEffort(opts)
    const sessionExcerpt = opts.sessionLink && sessionId ? await readSessionExcerpt(ctx, sessionId) : ''
    checkAborted()

    let picked
    if (sessionExcerpt) {
      if (onSource) {
        try {
          onSource('session')
        } catch {
          /* ignore */
        }
      }
      // Session-linked mode ignores topic and word-bank coupling so the sentence stays focused on the active conversation.
      const q = await generateQuestion(ctx, conf, {
        level: conf.level,
        sessionContext: sessionExcerpt,
        avoid: recentPrompts(dir, 6),
        reasoningEffort,
        signal,
        onZh,
        onThinking,
      })
      picked = {
        zh: q.zh,
        en: q.en,
        hint: q.hint || '',
        bankWords: [],
        source: q.fallback ? 'fallback' : 'session',
      }
    } else {
      if (onSource) {
        try {
          onSource('topic')
        } catch {
          /* ignore */
        }
      }
      const topic = typeof getTopic === 'function' ? getTopic() : conf.topic
      const words = opts.bankLink ? pickBankCandidates(dir, null, 24) : []
      const retries = opts.bankLink ? opts.bankRetries : 0
      const chosen = await pickBestBankGeneration({
        words,
        retries,
        signal,
        isFallback: (q) => Boolean(q && q.fallback),
        getUsed: (q) => (q && Array.isArray(q.used) ? q.used : []),
        minUsed: 1,
        generate: (attempt) => {
          if (attempt > 0 && onRetrying) {
            try {
              onRetrying(attempt)
            } catch {
              /* ignore */
            }
          }
          return generateQuestion(ctx, conf, {
            level: conf.level,
            topic,
            words,
            reasoningEffort,
            signal,
            onZh: attempt === 0 ? onZh : undefined,
            onThinking: attempt === 0 ? onThinking : undefined,
          })
        },
      })
      picked = {
        zh: chosen.zh,
        en: chosen.en,
        hint: chosen.hint || '',
        bankWords: chosen.used || [],
        source: chosen.fallback ? 'fallback' : 'topic',
      }
    }
    checkAborted()
    const id = randomUUID()
    runInTransaction(getDb(dir), () => {
      savePendingPhrase(dir, id, {
        zh: picked.zh,
        en: picked.en,
        hint: picked.hint,
        bankWords: picked.bankWords || [],
        source: picked.source || 'topic',
        graded: false,
        passedOnce: false,
        bestScore: -1,
        createdAt: new Date().toISOString(),
      })
      prunePendingPhrases(dir, 30)
    })
    return {
      id,
      zh: picked.zh,
      hint: picked.hint,
      bankWords: picked.bankWords || [],
      source: picked.source || 'topic',
    }
  }

  async function checkAnswer({ id, answer }) {
    if (!String(answer || '').trim()) {
      throw new HttpError(400, '请先输入英文译文。')
    }
    const pending = getPendingPhrase(dir, id)
    if (!pending) {
      throw new HttpError(409, '题目已过期，请点“下一题”重新开始。')
    }
    const reasoningEffort = resolveReasoningEffort()
    const result = await gradeAnswer(ctx, conf, { zh: pending.zh, reference: pending.en, answer, reasoningEffort })
    const answerKey = String(answer || '').trim().toLowerCase()
    const cachedAnalysis =
      pending.analysis && pending.analysisAnswerKey === answerKey ? normalizePhraseAnalysis(pending.analysis) : null
    const analysis = result.analysis || cachedAnalysis || null

    runInTransaction(getDb(dir), () => {
      const latestPending = getPendingPhrase(dir, id)
      const scoreVal = Number.isFinite(Number(result.score)) ? Number(result.score) : 0
      if (!latestPending) {
        recordPhraseStudy(dir, {
          zh: pending.zh,
          en: pending.en,
          answer,
          ok: result.correct,
          score: scoreVal,
        })
        return
      }

      if (!latestPending.graded) {
        savePendingPhrase(dir, id, {
          ...latestPending,
          graded: true,
          passedOnce: Boolean(result.correct),
          bestScore: scoreVal,
          ...(result.analysis ? { analysis: result.analysis, analysisAnswerKey: answerKey } : {}),
        })
        recordPhraseStudy(dir, {
          zh: pending.zh,
          en: pending.en,
          answer,
          ok: result.correct,
          score: scoreVal,
        })
        return
      }

      const prevBest = Number.isFinite(Number(latestPending.bestScore)) ? Number(latestPending.bestScore) : -1
      const prevPassed = Boolean(latestPending.passedOnce)
      const improved =
        (!prevPassed && result.correct) ||
        (result.correct && scoreVal > prevBest) ||
        (!prevPassed && !result.correct && scoreVal > prevBest)

      if (improved || result.analysis) {
        savePendingPhrase(dir, id, {
          ...latestPending,
          passedOnce: prevPassed || Boolean(result.correct),
          bestScore: improved ? Math.max(prevBest, scoreVal) : prevBest,
          ...(result.analysis ? { analysis: result.analysis, analysisAnswerKey: answerKey } : {}),
        })
      }
      if (improved) {
        updatePhraseStudyLog(dir, {
          zh: pending.zh,
          en: pending.en,
          answer,
          ok: result.correct,
          score: scoreVal,
        })
      }
    })

    return {
      correct: result.correct,
      exact: !!result.exact,
      score: result.score,
      zh: pending.zh,
      reference: result.reference,
      tip: result.tip,
      corrected: result.corrected,
      highlights: Array.isArray(result.highlights) ? result.highlights : [],
      analysis,
      bankWords: Array.isArray(pending.bankWords) ? pending.bankWords : [],
      source: pending.source || 'topic',
    }
  }

  async function explainPhrase(payload = {}) {
    const id = typeof payload.id === 'string' ? payload.id.trim() : ''
    const answer = String(payload.answer || '').trim().slice(0, 500)
    const pending = id ? getPendingPhrase(dir, id) : null
    const zh = String((pending && pending.zh) || payload.zh || '').trim().slice(0, 500)
    const reference = String((pending && pending.en) || payload.reference || '').trim().slice(0, 500)
    if (!zh || !reference) {
      throw new HttpError(400, '缺少原句或参考译文，无法生成解析。')
    }

    const answerKey = answer.toLowerCase()
    if (pending && pending.analysis && pending.analysisAnswerKey === answerKey) {
      const cached = normalizePhraseAnalysis(pending.analysis)
      if (cached) return { analysis: cached, cached: true }
    }

    const key = `${zh}\0${reference}\0${answerKey}`
    let job = explainInflight.get(key)
    if (!job) {
      job = (async () => {
        const analysis = await explainPhraseTranslation(ctx, conf, {
          zh,
          reference,
          answer,
          level: conf.level,
          reasoningEffort: resolveReasoningEffort(),
        })
        if (id) {
          const latest = getPendingPhrase(dir, id)
          if (latest) {
            savePendingPhrase(dir, id, {
              ...latest,
              analysis,
              analysisAnswerKey: answerKey,
            })
          }
        }
        return analysis
      })()
      explainInflight.set(key, job)
    }

    try {
      const analysis = await job
      return { analysis, cached: false }
    } finally {
      if (explainInflight.get(key) === job) explainInflight.delete(key)
    }
  }

  const nextChunk = (opts = {}) => nextChunkDrill(dir, opts)
  const checkChunk = (opts = {}) => checkChunkDrill(dir, opts)
  const masterChunk = (opts = {}) => masterChunkDrill(dir, opts)

  return { nextQuestion, checkAnswer, explainPhrase, nextChunk, checkChunk, masterChunk }
}
