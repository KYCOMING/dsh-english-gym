import { randomUUID } from 'node:crypto'
import { dayKey, loadState, saveState } from '../../core/store.js'
import { gradeAnswer } from './grade.js'
import { explainPhraseTranslation, normalizePhraseAnalysis } from './explain.js'
import { generateQuestion } from './generate.js'
import { readSessionExcerpt } from './session.js'
import { recordStudy } from '../activity/service.js'
import { normalizeSettings } from '../settings/service.js'
import { countDueBankWords, pickBankCandidates } from '../word/sample.js'

function prunePending(state) {
  const entries = Object.entries(state.pending || {})
  if (entries.length <= 30) return
  entries.sort((a, b) => String(a[1].createdAt || '').localeCompare(String(b[1].createdAt || '')))
  const remove = entries.length - 30
  for (let i = 0; i < remove; i += 1) delete state.pending[entries[i][0]]
}

function pruneDaily(state) {
  const keys = Object.keys(state.daily || {}).sort()
  const excess = keys.length - 120
  for (let i = 0; i < excess; i += 1) delete state.daily[keys[i]]
}

function recordAnswer(state, correct) {
  const day = dayKey()
  const daily = state.daily[day] || { answered: 0, correct: 0 }
  daily.answered += 1
  if (correct) daily.correct += 1
  state.daily[day] = daily

  state.totals.answered += 1
  if (correct) state.totals.correct += 1
}

function recentPrompts(state, limit = 6) {
  const seen = new Set()
  const out = []
  const pending = Object.values(state.pending || {}).sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
  )
  for (const item of pending) {
    const zh = String((item && item.zh) || '').trim()
    if (!zh || seen.has(zh)) continue
    seen.add(zh)
    out.push(zh)
    if (out.length >= limit) return out
  }
  const todayBucket = state.log && state.log[dayKey()]
  const phrases = todayBucket && Array.isArray(todayBucket.phrases) ? todayBucket.phrases : []
  for (let i = phrases.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const zh = String((phrases[i] && phrases[i].zh) || '').trim()
    if (!zh || seen.has(zh)) continue
    seen.add(zh)
    out.push(zh)
  }
  return out
}

/** Phrase translation drill: generate one prompt, grade one answer. */
export function createPhraseService({ ctx, conf, dir, getTopic, getReasoningEffort }) {
  const explainInflight = new Map()

  async function nextQuestion(input) {
    const optsInput = typeof input === 'object' && input ? input : {}
    const sessionId = optsInput.sessionId || ''
    const signal = optsInput.signal
    const onZh = typeof optsInput.onZh === 'function' ? optsInput.onZh : undefined
    const onSource = typeof optsInput.onSource === 'function' ? optsInput.onSource : undefined
    const onThinking = typeof optsInput.onThinking === 'function' ? optsInput.onThinking : undefined
    const checkAborted = () => {
      if (signal && signal.aborted) throw new Error('model call aborted')
    }
    checkAborted()

    const snapshot = loadState(dir)
    const opts = normalizeSettings(snapshot.settings)
    const reasoningEffort = typeof getReasoningEffort === 'function' ? getReasoningEffort() : opts.reasoningEffort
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
        avoid: recentPrompts(snapshot, 6),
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
      const words = opts.bankLink ? pickBankCandidates(dir, snapshot, 24) : []
      const hasDueWords = words.some((w) => w && w.due)
      const retries = opts.bankLink ? opts.bankRetries : 0
      let best = null
      let bestDueCount = -1
      let bestCount = -1
      let last = null
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        checkAborted()
        const q = await generateQuestion(ctx, conf, {
          level: conf.level,
          topic,
          words,
          reasoningEffort,
          signal,
          onZh: attempt === 0 ? onZh : undefined,
          onThinking: attempt === 0 ? onThinking : undefined,
        })
        last = q
        if (!q || q.fallback) break
        const usedCount = Array.isArray(q.used) ? q.used.length : 0
        const dueCount = hasDueWords ? countDueBankWords(q.used, words) : 0
        if (!best || dueCount > bestDueCount || (dueCount === bestDueCount && usedCount > bestCount)) {
          best = q
          bestDueCount = dueCount
          bestCount = usedCount
        }
        if (!words.length || (hasDueWords ? dueCount > 0 : usedCount > 0)) break
      }
      const chosen = best || last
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
    // Re-read state after async LLM calls so concurrent word/settings writes are never overwritten.
    const state = loadState(dir)
    state.pending[id] = {
      zh: picked.zh,
      en: picked.en,
      hint: picked.hint,
      bankWords: picked.bankWords || [],
      source: picked.source || 'topic',
      createdAt: new Date().toISOString(),
    }
    prunePending(state)
    saveState(dir, state)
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
      const error = new Error('请先输入英文译文。')
      error.status = 400
      throw error
    }
    const snapshot = loadState(dir)
    const pending = id ? snapshot.pending[id] : null
    if (!pending) {
      const error = new Error('题目已过期，请点“下一题”重新开始。')
      error.status = 409
      throw error
    }
    const reasoningEffort =
      typeof getReasoningEffort === 'function' ? getReasoningEffort() : normalizeSettings(snapshot.settings).reasoningEffort
    const result = await gradeAnswer(ctx, conf, { zh: pending.zh, reference: pending.en, answer, reasoningEffort })
    const answerKey = String(answer || '').trim().toLowerCase()
    const cachedAnalysis =
      pending.analysis && pending.analysisAnswerKey === answerKey ? normalizePhraseAnalysis(pending.analysis) : null
    const analysis = result.analysis || cachedAnalysis || null
    // Reload state after awaiting the grader so concurrent updates to state.json survive.
    const state = loadState(dir)
    if (state.pending[id]) {
      recordAnswer(state, result.correct)
      if (result.analysis) {
        state.pending[id].analysis = result.analysis
        state.pending[id].analysisAnswerKey = answerKey
      }
      // Keep the prompt pending (capped by prunePending) so “再试一次” can re-check the same sentence.
      recordStudy(state, 'phrase', {
        zh: pending.zh,
        en: pending.en,
        answer,
        ok: result.correct,
        score: result.score,
      })
      pruneDaily(state)
      saveState(dir, state)
    }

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
    const snapshot = loadState(dir)
    const pending = id && snapshot.pending ? snapshot.pending[id] : null
    const zh = String((pending && pending.zh) || payload.zh || '').trim().slice(0, 500)
    const reference = String((pending && pending.en) || payload.reference || '').trim().slice(0, 500)
    if (!zh || !reference) {
      const error = new Error('缺少原句或参考译文，无法生成解析。')
      error.status = 400
      throw error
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
        const reasoningEffort =
          typeof getReasoningEffort === 'function'
            ? getReasoningEffort()
            : normalizeSettings(loadState(dir).settings).reasoningEffort
        const analysis = await explainPhraseTranslation(ctx, conf, {
          zh,
          reference,
          answer,
          level: conf.level,
          reasoningEffort,
        })
        const latest = loadState(dir)
        if (id && latest.pending && latest.pending[id]) {
          latest.pending[id].analysis = analysis
          latest.pending[id].analysisAnswerKey = answerKey
          saveState(dir, latest)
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

  return { nextQuestion, checkAnswer, explainPhrase }
}
