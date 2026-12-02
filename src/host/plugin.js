import { closeDb, countUnreadCoachEntries, dayKey, getLatestCoachEntry, loadState, resolveDataDir } from '../core/store.js'
import { hasLlm } from '../core/llm.js'
import { gradeAnswer } from '../features/phrase/grade.js'
import { generateQuestion } from '../features/phrase/generate.js'
import { createPhraseService } from '../features/phrase/service.js'
import { createWordService } from '../features/word/service.js'
import { createReportService } from '../features/report/service.js'
import { createSettingsService, normalizeSettings } from '../features/settings/service.js'
import { createCoachService } from '../features/coach/service.js'
import { createWeeklyService } from '../features/weekly/service.js'
import { buildDashboard, currentStreak } from '../features/activity/service.js'
import { executeCleanup, previewCleanup } from '../features/activity/cleanup.js'
import { resolveActiveBank } from '../features/word/banks.js'
import { summarizeBankMemory } from '../features/word/srs.js'
import { readBody, sendJson, sendSse, startSse } from './http.js'

const API_PREFIX = '/api/english-gym'

const DEFAULTS = {
  level: 'B1',
  reportHour: 9,
  provider: '',
  model: '',
  topic: 'AI and technology',
  dataDir: '',
}

function summarize(state, conf, dir, weeklySvc) {
  const today = state.daily[dayKey()] || { answered: 0, correct: 0 }
  const answered = state.totals.answered
  const correct = state.totals.correct
  const word = state.word || { answered: 0, correct: 0 }
  const bank = resolveActiveBank(dir, state)
  const bankEntries = bank && Array.isArray(bank.entries) ? bank.entries : []
  const bankCount = bankEntries.length
  const wordSrs = summarizeBankMemory(bankEntries, state.wordMemory, Date.now())
  const normSettings = normalizeSettings(state.settings, conf && conf.level)
  return {
    level: conf.level,
    streakDays: currentStreak(state),
    totals: { answered, correct },
    accuracy: answered ? Math.round((correct / answered) * 100) : 0,
    reviewCount: wordSrs.due,
    wordSrs,
    today: { answered: today.answered || 0, correct: today.correct || 0 },
    word: {
      answered: word.answered || 0,
      correct: word.correct || 0,
      accuracy: word.answered ? Math.round((word.correct / word.answered) * 100) : 0,
      firstLetterHint: normSettings.wordFirstLetterHint,
    },
    wordBankSize: bankCount,
    wordBank: { id: (bank && bank.id) || 'builtin', name: (bank && bank.name) || '单词', count: bankCount },
    coach: {
      enabled: normSettings.liveCoach,
      mode: normSettings.liveCoachMode,
      unread: countUnreadCoachEntries(dir),
      latest: getLatestCoachEntry(dir),
    },
    ...(weeklySvc ? { weekly: weeklySvc.getQuickSummary() } : {}),
  }
}

/**
 * Compose the English Gym host: feature services + one HTTP route + optional tools.
 * The widget only needs this object; all business logic lives under features/.
 */
export function createEnglishGym(ctx, rawConfig) {
  const conf = { ...DEFAULTS, ...(rawConfig || {}) }
  const dir = resolveDataDir(conf)
  const settings = createSettingsService({ dir, conf })
  const getTopic = () => settings.getTopic()
  const getReportLevel = () => settings.getReportLevel()
  const getReasoningEffort = () => settings.getReasoningEffort()
  const phrase = createPhraseService({ ctx, conf, dir, getTopic, getReasoningEffort })
  const word = createWordService({ dir })
  const report = createReportService({ ctx, conf, dir, getTopic, getReportLevel, getReasoningEffort })
  const weekly = createWeeklyService({ ctx, conf, dir, getReasoningEffort })
  const coach = createCoachService({
    ctx,
    conf,
    dir,
    getSettings: () => settings.get().settings,
    shouldIgnoreSession: weekly.isWeeklySession,
  })

  /**
   * Admit one HTTP request against the DSH Connection service.
   *
   * DSH 0.2.3+ authenticates a route before invoking its handler and passes the
   * admitted Peer as the third argument. DSH 0.2.2-rc.5 predates route-level
   * `auth` declarations: its WebRoute handler only receives `(req, res)`, so the
   * route must call `connection.admit()` itself. Keep both paths fail-closed.
   *
   * @returns {{ peer: object } | { rejection: number }}
   */
  function admitRequest(req, peer) {
    if (peer) return { peer }
    const connection = ctx.get('connection')
    if (!connection || typeof connection.admit !== 'function') return { rejection: 401 }
    try {
      const admission = connection.admit(req)
      if (admission && admission.peer) return { peer: admission.peer }
      return { rejection: (admission && admission.rejection) || 401 }
    } catch {
      return { rejection: 401 }
    }
  }

  async function handler(req, res, peer) {
    // Defense in depth: with route auth 'required' the webServer only invokes this
    // handler after a live owner Peer is verified; on older DSH versions the
    // handler admits the request through Connection itself.
    const admission = admitRequest(req, peer)
    if (admission.rejection) return sendJson(res, admission.rejection, { error: 'unauthorized' })
    const url = new URL(req.url || '/', 'http://localhost')
    let sub = url.pathname.slice(API_PREFIX.length) || '/'
    if (sub.length > 1 && sub.endsWith('/')) sub = sub.slice(0, -1)
    try {
      if (req.method === 'GET' && (sub === '/' || sub === '/health')) {
        return sendJson(res, 200, { ok: true, llm: hasLlm(ctx), level: conf.level })
      }
      if (req.method === 'GET' && sub === '/state') {
        return sendJson(res, 200, summarize(loadState(dir), conf, dir, weekly))
      }
      if (req.method === 'GET' && sub === '/dashboard') {
        return sendJson(res, 200, buildDashboard(loadState(dir)))
      }
      if (req.method === 'POST' && sub === '/data/preview') {
        const body = await readBody(req)
        return sendJson(res, 200, previewCleanup(dir, body || {}))
      }
      if (req.method === 'POST' && sub === '/data/clear') {
        const body = await readBody(req)
        const result = executeCleanup(dir, body || {})
        if (result && result.removed && result.removed.coachEntries > 0) {
          coach.notifyCleared()
        }
        if (result && result.removed && result.removed.weeklyReports > 0) {
          weekly.notifyCleared()
        }
        return sendJson(res, 200, { ...result, summary: summarize(loadState(dir), conf, dir, weekly) })
      }
      if (req.method === 'GET' && sub === '/settings') {
        return sendJson(res, 200, settings.get())
      }
      if (req.method === 'POST' && sub === '/settings') {
        const body = await readBody(req)
        if (body && typeof body.weeklyReport === 'boolean') {
          const curEnabled = Boolean(settings.get().settings.weeklyReport)
          if (body.weeklyReport !== curEnabled) {
            await weekly.setSubscribed(body.weeklyReport)
          }
        }
        const updated = settings.update(body || {})
        coach.onSettingsChange(updated.settings)
        return sendJson(res, 200, { ...updated, weekly: weekly.getQuickSummary() })
      }
      if (req.method === 'GET' && sub === '/report') {
        return sendJson(res, 200, await report.getReport(false))
      }
      if (req.method === 'POST' && sub === '/report/refresh') {
        return sendJson(res, 200, await report.getReport(true))
      }
      if (req.method === 'POST' && sub === '/report/enrich') {
        const body = await readBody(req)
        return sendJson(res, 200, await report.enrichReport(body || {}))
      }
      if (req.method === 'POST' && sub === '/report/explain') {
        const body = await readBody(req)
        return sendJson(res, 200, await report.explainSentence(body || {}))
      }
      if (req.method === 'POST' && sub === '/next') {
        const body = await readBody(req)
        return sendJson(res, 200, await phrase.nextQuestion({ sessionId: body && body.sessionId }))
      }
      if (req.method === 'POST' && sub === '/next/stream') {
        const body = await readBody(req)
        const ac = new AbortController()
        const onClose = () => {
          if (!res.writableEnded) ac.abort()
        }
        if (typeof res.on === 'function') res.on('close', onClose)
        startSse(res)
        try {
          const card = await phrase.nextQuestion({
            sessionId: body && body.sessionId,
            signal: ac.signal,
            onThinking: () => {
              if (!ac.signal.aborted) sendSse(res, 'status', { stage: 'thinking' })
            },
            onSource: (source) => {
              if (!ac.signal.aborted) sendSse(res, 'meta', { source })
            },
            onZh: (zh, done) => {
              if (!ac.signal.aborted) sendSse(res, 'zh', { zh, done: !!done })
            },
          })
          if (!ac.signal.aborted && !res.writableEnded && !res.destroyed) {
            sendSse(res, 'done', card)
          }
        } catch (err) {
          if (!ac.signal.aborted && !res.writableEnded && !res.destroyed) {
            sendSse(res, 'error', { error: (err && err.message) || String(err) })
          }
        } finally {
          if (typeof res.off === 'function') res.off('close', onClose)
          else if (typeof res.removeListener === 'function') res.removeListener('close', onClose)
          if (!res.writableEnded && !res.destroyed) res.end()
        }
        return
      }
      if (req.method === 'POST' && sub === '/check') {
        const body = await readBody(req)
        const result = await phrase.checkAnswer(body || {})
        return sendJson(res, 200, { ...result, summary: summarize(loadState(dir), conf, dir, weekly) })
      }
      if (req.method === 'POST' && sub === '/phrase/explain') {
        const body = await readBody(req)
        return sendJson(res, 200, await phrase.explainPhrase(body || {}))
      }
      if (req.method === 'GET' && sub === '/wordbanks') {
        return sendJson(res, 200, word.listBanks())
      }
      if (req.method === 'POST' && sub === '/wordbanks/preview') {
        const body = await readBody(req)
        return sendJson(res, 200, word.previewImport(body && body.content))
      }
      if (req.method === 'POST' && sub === '/wordbanks/import') {
        const body = await readBody(req)
        const result = word.importBank({ name: body && body.name, filename: body && body.filename, content: body && body.content })
        if (!result.ok) return sendJson(res, result.status, result.body)
        return sendJson(res, 200, { ...result.body, summary: summarize(loadState(dir), conf, dir, weekly) })
      }
      if (req.method === 'POST' && sub === '/wordbanks/active') {
        const body = await readBody(req)
        const result = word.setActiveBank(body && body.id)
        if (!result.ok) return sendJson(res, result.status, result.body)
        return sendJson(res, 200, { ...result.body, summary: summarize(loadState(dir), conf, dir, weekly) })
      }
      if (req.method === 'POST' && sub === '/wordbanks/delete') {
        const body = await readBody(req)
        const result = word.deleteBank(body && body.id)
        if (!result.ok) return sendJson(res, result.status, result.body)
        return sendJson(res, 200, { ...result.body, summary: summarize(loadState(dir), conf, dir, weekly) })
      }
      if (req.method === 'POST' && sub === '/word/next') {
        const body = await readBody(req)
        return sendJson(res, 200, word.nextWord({ mode: body && body.mode }))
      }
      if (req.method === 'POST' && sub === '/word/check') {
        const body = await readBody(req)
        const result = word.checkWord(body || {})
        return sendJson(res, 200, { ...result, summary: summarize(loadState(dir), conf, dir, weekly) })
      }
      if (req.method === 'POST' && sub === '/word/rate') {
        const body = await readBody(req)
        const result = word.rateWord(body || {})
        if (!result.ok) return sendJson(res, result.status, result.body)
        return sendJson(res, 200, { ...result.body, summary: summarize(loadState(dir), conf, dir, weekly) })
      }
      if (req.method === 'POST' && sub === '/word/master') {
        const body = await readBody(req)
        const result = word.markMastered(body || {})
        if (!result.ok) return sendJson(res, result.status, result.body)
        return sendJson(res, 200, { ...result.body, summary: summarize(loadState(dir), conf, dir, weekly) })
      }
      if (req.method === 'GET' && sub === '/coach/entries') {
        const sessionId = url.searchParams.get('sessionId') || ''
        const scope = url.searchParams.get('scope') || 'all'
        const mode = url.searchParams.get('mode') || 'all'
        const limit = Number(url.searchParams.get('limit') || 50)
        return sendJson(res, 200, coach.listEntries({ sessionId, scope, mode, limit }))
      }
      if (req.method === 'GET' && sub === '/coach/stream') {
        const sessionId = url.searchParams.get('sessionId') || ''
        coach.attachSse(req, res, sessionId)
        return
      }
      if (req.method === 'POST' && sub === '/coach/read') {
        const body = await readBody(req)
        return sendJson(
          res,
          200,
          coach.markRead({
            sessionId: (body && body.sessionId) || '',
            scope: (body && body.scope) || 'all',
          }),
        )
      }
      if (req.method === 'POST' && sub === '/coach/delete') {
        const body = await readBody(req)
        if (body && body.id) {
          return sendJson(
            res,
            200,
            coach.removeEntry(body.id, { sessionId: (body && body.sessionId) || '' }),
          )
        }
        return sendJson(
          res,
          200,
          coach.clearAll({
            sessionId: (body && body.sessionId) || '',
            scope: (body && body.scope) || 'all',
          }),
        )
      }
      if (req.method === 'GET' && sub === '/weekly/status') {
        return sendJson(res, 200, await weekly.getStatus({ sync: true }))
      }
      if (req.method === 'GET' && sub === '/weekly/reports') {
        const limit = Number(url.searchParams.get('limit') || 20)
        return sendJson(res, 200, await weekly.listReports({ limit }))
      }
      if (req.method === 'GET' && sub === '/weekly/report') {
        const id = url.searchParams.get('id') || ''
        return sendJson(res, 200, weekly.getReport(id))
      }
      if (req.method === 'GET' && sub === '/weekly/stream') {
        weekly.attachSse(req, res)
        return
      }
      if (req.method === 'POST' && sub === '/weekly/subscribe') {
        return sendJson(res, 200, await weekly.subscribe())
      }
      if (req.method === 'POST' && sub === '/weekly/unsubscribe') {
        return sendJson(res, 200, await weekly.unsubscribe())
      }
      if (req.method === 'POST' && sub === '/weekly/generate') {
        const body = await readBody(req)
        return sendJson(
          res,
          200,
          await weekly.generateReport({
            trigger: 'manual',
            days: body && body.days,
          }),
        )
      }
      if (req.method === 'POST' && sub === '/weekly/enrich') {
        const body = await readBody(req)
        return sendJson(res, 200, await weekly.enrichReport(body && body.id))
      }
      if (req.method === 'POST' && sub === '/weekly/read') {
        const body = await readBody(req)
        return sendJson(res, 200, weekly.markRead({ id: (body && body.id) || '' }))
      }
      if (req.method === 'POST' && sub === '/weekly/delete') {
        const body = await readBody(req)
        if (body && body.id) {
          return sendJson(res, 200, weekly.removeReport(body.id))
        }
        return sendJson(res, 200, weekly.clearAll())
      }
      return sendJson(res, 404, { error: 'not found', sub })
    } catch (error) {
      const status = error && error.status ? error.status : 500
      return sendJson(res, status, { error: (error && error.message) || String(error) })
    }
  }

  // Host authentication is enforced by the webServer + connection before this
  // handler runs: the Host/Origin fence plus a live owner Peer (the desktop
  // session cookie) must verify, and the route fails closed otherwise. This route
  // reads/writes progress files and can trigger host model calls, so it must
  // never be anonymous.
  const route = {
    kind: 'prefix',
    path: API_PREFIX,
    auth: 'required',
    handler,
  }

  function registerTools() {
    const tools = ctx.get('tools')
    if (!tools || typeof tools.register !== 'function') return null
    const disposers = []

    disposers.push(
      tools.register(
        {
          name: 'english_drill',
          description:
            'English practice: get ONE Chinese sentence for the user to translate into English. Returns the Chinese prompt and a short hint. Do NOT reveal the English answer; let the user try first.',
          parameters: {
            type: 'object',
            properties: {
              level: { type: 'string', description: 'CEFR level such as A2, B1, B2, C1. Optional.' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: { zh: { type: 'string' }, hint: { type: 'string' } },
              required: ['zh'],
              additionalProperties: true,
            },
            render(_args, value) {
              return [{ type: 'text', text: `中文：${value.zh}\n提示：${value.hint || '—'}\n请把这个句子翻译成英文。` }]
            },
          },
          async execute(args) {
            const q = await generateQuestion(ctx, conf, {
              level: (args && args.level) || conf.level,
              topic: settings.getTopic(),
              reasoningEffort: getReasoningEffort(),
            })
            return { zh: q.zh, hint: q.hint }
          },
        },
        {},
      ),
    )

    disposers.push(
      tools.register(
        {
          name: 'english_grade',
          description:
            'English practice: grade a Chinese→English translation answer. Provide the Chinese sentence and the learner answer; optionally the reference English. Returns correctness, a 0-100 score, the reference and a short tip.',
          parameters: {
            type: 'object',
            properties: {
              zh: { type: 'string', description: 'The original Chinese sentence.' },
              answer: { type: 'string', description: "The learner's English translation." },
              reference: { type: 'string', description: 'Optional reference English translation.' },
            },
            required: ['zh', 'answer'],
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                correct: { type: 'boolean' },
                score: { type: 'number' },
                reference: { type: 'string' },
                tip: { type: 'string' },
              },
              additionalProperties: true,
            },
            render(_args, value) {
              return [
                {
                  type: 'text',
                  text: `${value.correct ? '✅ 正确' : '❌ 再试试'}（${value.score} 分）\n参考：${value.reference}\n提示：${value.tip}`,
                },
              ]
            },
          },
          async execute(args) {
            const r = await gradeAnswer(ctx, conf, {
              zh: args.zh,
              reference: args.reference || '',
              answer: args.answer,
              reasoningEffort: getReasoningEffort(),
            })
            return { correct: r.correct, score: r.score, reference: r.reference || r.corrected || '', tip: r.tip }
          },
        },
        {},
      ),
    )

    disposers.push(
      tools.register(
        {
          name: 'english_weekly_report',
          description:
            'English Gym: generate and archive a 7-day learning weekly report covering word training, phrase training, and live spoken coach.',
          parameters: {
            type: 'object',
            properties: {
              trigger: { type: 'string', enum: ['scheduled', 'manual'], description: 'Report trigger kind.' },
              days: { type: 'number', description: 'Number of days to aggregate (default 7).' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                empty: { type: 'boolean' },
                message: { type: 'string' },
                reportId: { type: 'string' },
                headline: { type: 'string' },
                aiStatus: { type: 'string' },
                markdown: { type: 'string' },
              },
              additionalProperties: true,
            },
            render(_args, value) {
              return [{ type: 'text', text: value.empty ? value.message : value.markdown || value.headline || '' }]
            },
          },
          async execute(args) {
            const trigger = args && args.trigger === 'manual' ? 'manual' : 'scheduled'
            const res = await weekly.generateReport({ trigger, days: args && args.days })
            if (res.empty) {
              return {
                empty: true,
                message: res.message,
                period: res.period,
                markdown: res.message,
              }
            }
            const r = res.report
            return {
              empty: false,
              reportId: r.id,
              headline: r.headline,
              aiStatus: r.aiStatus,
              period: r.period,
              overview: r.stats && r.stats.overview,
              word: r.stats && r.stats.word,
              phrase: r.stats && r.stats.phrase,
              coach: r.stats && r.stats.coach,
              ai: r.ai,
              markdown: res.markdown,
            }
          },
        },
        {},
      ),
    )

    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* ignore */
        }
      }
    }
  }

  return {
    route,
    registerTools,
    startCoachWatcher: coach.startWatcher,
    startDailyReporter: report.startDailyReporter,
    getReport: report.getReport,
    enrichReport: report.enrichReport,
    weekly,
    summarize: (state, c, d) => summarize(state, c, d, weekly),
    close: () => {
      coach.stopWatcher()
      weekly.close()
      closeDb(dir)
    },
  }
}
