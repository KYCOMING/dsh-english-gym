import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { closeDb, dayKey, loadState, saveState } from '#core/store.js'
import { insertCoachEntry } from '#features/coach/coachRepo.js'
import { aggregateWeeklyData, DAY_MS, WEEK_MS } from '#features/weekly/weeklyAggregate.js'
import { analyzeWeeklyData, normalizeWeeklyAi } from '#features/weekly/weeklyAnalyze.js'
import { createWeeklyService, resolveAnchorParts } from '#features/weekly/weeklyService.js'
import { executeCleanup, previewCleanup } from '#features/maintenance/maintenanceService.js'
import { createEnglishGym } from '#host/plugin.js'

function makeConf(overrides = {}) {
  return { provider: 'mock', model: 'mock-fast', level: 'B1', ...overrides }
}

function makeMockSchedule() {
  const tasks = new Map()
  const calls = []
  let seq = 0
  return {
    tasks,
    calls,
    async create(req) {
      calls.push({ op: 'create', req })
      seq += 1
      const id = `schedule-mock-${seq}`
      const sessionId = `session-weekly-${seq}`
      const now = new Date().toISOString()
      const entry = {
        id,
        kind: req.timing.kind,
        title: req.title,
        prompt: req.prompt,
        time: req.timing.weekly.time,
        timeZone: req.timing.weekly.time_zone,
        weekdays: req.timing.weekly.weekdays.slice(),
        target: { kind: req.target.kind, sessionId },
        involvedSessionIds: [sessionId],
        status: 'active',
        createdAt: now,
        updatedAt: now,
      }
      tasks.set(id, entry)
      return entry
    },
    async view({ id }) {
      calls.push({ op: 'view', id })
      const task = tasks.get(id)
      return task || { id, code: 'schedule_not_found' }
    },
    async edit(req) {
      calls.push({ op: 'edit', req })
      if (req.action === 'delete') {
        const existed = tasks.delete(req.id)
        if (!existed) return { id: req.id, code: 'schedule_not_found' }
        return { id: req.id, deleted: true }
      }
      const task = tasks.get(req.id)
      if (!task) return { id: req.id, code: 'schedule_not_found' }
      const next = { ...task, ...(req.patch || {}), updatedAt: new Date().toISOString() }
      tasks.set(req.id, next)
      return next
    },
  }
}

function makeMockCtx({ schedule = makeMockSchedule(), onLlmCall, eventsBySession = {} } = {}) {
  const listeners = new Map()
  const registeredTools = new Map()
  return {
    schedule,
    registeredTools,
    emitSessionEvent(session, event) {
      const list = listeners.get('session/event') || []
      for (const fn of list) fn(session, event)
    },
    on(name, fn) {
      const list = listeners.get(name) || []
      list.push(fn)
      listeners.set(name, list)
      return () => {
        const cur = listeners.get(name) || []
        listeners.set(name, cur.filter((x) => x !== fn))
      }
    },
    get(name) {
      if (name === 'schedule') return schedule
      if (name === 'sessions') {
        return {
          get(id) {
            const arr = eventsBySession[id]
            if (!arr) return null
            return { snapshotEvents: () => arr.slice() }
          },
          list() {
            return Object.keys(eventsBySession)
          },
        }
      }
      if (name === 'llm') {
        return {
          async *stream(opts) {
            const reply = onLlmCall
              ? await onLlmCall(opts)
              : JSON.stringify({
                  headline: '本周三线齐进，短语与口语稳步提升',
                  overallSummary: '近 7 天累计活跃 4 天，单词正确率提升，短语均分达到 82 分。',
                  wordInsight: '本周巩固了 3 个核心词汇，仍需重点突破 persistent 等双写词。',
                  phraseInsight: '技术语境句子语序清晰，少数复杂从句需注意时态一致。',
                  coachInsight: '口语实战指令中多处使用了地道动词短语，表达更自然。',
                  weakPatterns: [
                    {
                      tag: '中式语序与冠词',
                      source: 'phrase',
                      detail: '复杂宾语从句偶发遗漏冠词与时态呼应。',
                      example: 'Please check why the token expired too fast.',
                    },
                  ],
                  topExpressions: [
                    {
                      en: 'times out intermittently',
                      zh: '偶发超时',
                      source: 'coach',
                      note: '比 sometimes fails 更地道准确',
                    },
                  ],
                  nextWeekPlan: [
                    {
                      title: '清空到期复习队列',
                      detail: '优先完成本周遗忘的 persistent 等薄弱词拼写巩固。',
                    },
                    {
                      title: '针对性短语拆解',
                      detail: '每天练 2 句并对照语序解析检查冠词与时态。',
                    },
                  ],
                })
            yield { type: 'text-delta', text: reply }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }
      if (name === 'tools') {
        return {
          register(def) {
            registeredTools.set(def.name, def)
            return () => registeredTools.delete(def.name)
          },
        }
      }
      if (name === 'connection') {
        return {
          admit() {
            return { peer: { id: 'owner' } }
          },
        }
      }
      return null
    },
  }
}

function makeMockHttpReq(method, url, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:60160' }
  queueMicrotask(() => {
    if (body !== undefined) req.emit('data', JSON.stringify(body))
    req.emit('end')
  })
  return req
}

function makeMockHttpRes() {
  const res = new EventEmitter()
  res.statusCode = 200
  res.headers = {}
  res.body = ''
  res.writableEnded = false
  res.destroyed = false
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v
  }
  res.write = (chunk) => {
    res.body += String(chunk)
    return true
  }
  res.end = (chunk) => {
    if (chunk !== undefined) res.body += String(chunk)
    res.writableEnded = true
  }
  return res
}

test('aggregateWeeklyData computes 7-day word/phrase/coach stats, deltas, weak words, and forecast', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-weekly-agg-'))
  try {
    const endMs = new Date('2026-12-02T14:30:00.000Z').getTime()
    const d1 = new Date(endMs - 5 * DAY_MS)
    const d2 = new Date(endMs - 2 * DAY_MS)
    const dPrev = new Date(endMs - 9 * DAY_MS)

    const state = loadState(dir)
    state.streak = { count: 4, lastActiveDay: dayKey(new Date(endMs)) }
    state.log = {
      [dayKey(dPrev)]: {
        words: [{ en: 'legacy', zh: '遗产', ok: true, at: dPrev.toISOString() }],
        phrases: [{ zh: '检查日志', en: 'Check the logs.', answer: 'Check log.', ok: false, score: 55, at: dPrev.toISOString() }],
      },
      [dayKey(d1)]: {
        words: [
          { en: 'persistent', zh: '持续的', pos: 'adj', ok: false, at: d1.toISOString() },
          { en: 'resilient', zh: '有弹性的', pos: 'adj', ok: true, at: d1.toISOString() },
        ],
        phrases: [
          { zh: '这个接口偶发超时。', en: 'This endpoint times out intermittently.', answer: 'This API sometimes timeout.', ok: false, score: 58, at: d1.toISOString() },
        ],
      },
      [dayKey(d2)]: {
        words: [
          { en: 'elegant', zh: '优雅的', pos: 'adj', ok: true, at: d2.toISOString() },
        ],
        phrases: [
          { zh: '请保持向后兼容。', en: 'Please keep backward compatibility.', answer: 'Please keep backward compatibility.', ok: true, score: 96, at: d2.toISOString() },
        ],
      },
    }
    state.wordMemory = {
      persistent: { state: 'relearning', stability: 0.4, difficulty: 8.2, dueAt: endMs - 1000, lastAt: d1.getTime(), reps: 3, lapses: 2, mastered: false, fsrs: 6 },
      resilient: { state: 'review', stability: 95, difficulty: 3.0, dueAt: null, lastAt: d1.getTime(), reps: 6, lapses: 0, mastered: true, fsrs: 6 },
      upcomingone: { state: 'review', stability: 4.5, difficulty: 4.0, dueAt: endMs + 2 * DAY_MS, lastAt: d1.getTime(), reps: 2, lapses: 0, mastered: false, fsrs: 6 },
    }
    saveState(dir, state)

    insertCoachEntry(dir, {
      id: 'c-1',
      sessionId: 's-1',
      day: dayKey(d1),
      mode: 'zh2en',
      mixed: false,
      dedupKey: 'k-1',
      originalText: '帮我看下为什么连接池一直超时',
      summaryZh: '排查连接池超时',
      spokenEn: 'Could you check why the connection pool keeps **timing out**?',
      casualEn: 'Check why the pool keeps timing out?',
      highlights: [{ en: 'timing out', zh: '超时' }, { en: 'connection pool', zh: '连接池' }],
      createdAt: d1.toISOString(),
    })
    insertCoachEntry(dir, {
      id: 'c-2',
      sessionId: 's-1',
      day: dayKey(d2),
      mode: 'en2zh',
      mixed: true,
      dedupKey: 'k-2',
      originalText: 'Why does the cash keep missing',
      summaryZh: '为什么缓存总是未命中',
      spokenEn: 'Why does the **cache** keep **missing**?',
      score: 78,
      verdict: '清楚但略中式',
      tip: '注意 cache 与 cash 的发音和拼写区别。',
      asrHint: 'cash 疑似 cache 同音误识',
      highlights: [{ en: 'timing out', zh: '超时' }],
      createdAt: d2.toISOString(),
    })

    const stats = aggregateWeeklyData(dir, { startMs: endMs - WEEK_MS, endMs, days: 7 })
    assert.equal(stats.overview.activeDays, 2)
    assert.equal(stats.overview.prevActiveDays, 1)
    assert.equal(stats.overview.activeDaysDelta, 1)
    assert.equal(stats.overview.totalActions, 7) // 3 words + 2 phrases + 2 coach
    assert.equal(stats.overview.dailyBreakdown.length, 7)

    assert.equal(stats.word.count, 3)
    assert.equal(stats.word.correctCount, 2)
    assert.equal(stats.word.accuracy, 67)
    assert.equal(stats.word.countDelta, 2)
    assert.equal(stats.word.newlyMasteredCount, 1)
    assert.equal(stats.word.newlyMastered[0].en, 'resilient')
    assert.equal(stats.word.weakWords[0].en, 'persistent')
    assert.equal(stats.word.weakWords[0].lapses, 2)
    assert.equal(stats.word.reviewForecast.overdueNow, 1)
    assert.equal(stats.word.reviewForecast.dueNext7Days, 1)

    assert.equal(stats.phrase.count, 2)
    assert.equal(stats.phrase.avgScore, 77)
    assert.equal(stats.phrase.scoreBuckets.high, 1)
    assert.equal(stats.phrase.scoreBuckets.low, 1)
    assert.equal(stats.phrase.weakSamples.length, 1)
    assert.equal(stats.phrase.highlightSamples.length, 1)

    assert.equal(stats.coach.total, 2)
    assert.equal(stats.coach.zh2enCount, 1)
    assert.equal(stats.coach.en2zhCount, 1)
    assert.equal(stats.coach.mixedCount, 1)
    assert.equal(stats.coach.en2zhAvgScore, 78)
    assert.equal(stats.coach.asrHints.length, 1)
    assert.equal(stats.coach.topHighlights[0].en, 'timing out')
    assert.equal(stats.coach.topHighlights[0].count, 2)
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('analyzeWeeklyData normalizes AI JSON and generateReport falls back + enriches gracefully', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-weekly-ai-'))
  try {
    const now = Date.now()
    const state = loadState(dir)
    state.log[dayKey(new Date(now))] = {
      words: [{ en: 'resilient', zh: '有弹性的', ok: true, at: new Date(now - 1000).toISOString() }],
      phrases: [],
    }
    saveState(dir, state)

    assert.equal(normalizeWeeklyAi({ headline: '' }), null)

    let failLlm = true
    const ctx = makeMockCtx({
      onLlmCall() {
        if (failLlm) throw new Error('upstream down')
        return JSON.stringify({
          headline: 'AI 补全成功',
          overallSummary: '本周保持稳定练习节奏。',
          wordInsight: '单词拼写稳定。',
          phraseInsight: 'should be stripped because 0 phrases',
          coachInsight: 'should be stripped because 0 coach',
          weakPatterns: [{ tag: '拼写巩固', source: 'word', detail: '保持每日回顾', example: 'resilient' }],
          topExpressions: [{ en: 'resilient', zh: '有弹性的', source: 'word', note: '核心词' }],
          nextWeekPlan: [{ title: '每日拼写', detail: '继续保持。' }],
        })
      },
    })

    const weekly = createWeeklyService({ ctx, conf: makeConf(), dir, nowFn: () => now })
    const fallbackRes = await weekly.generateReport({ trigger: 'manual' })
    assert.equal(fallbackRes.empty, false)
    assert.equal(fallbackRes.report.aiStatus, 'fallback')
    assert.equal(fallbackRes.report.ai, null)
    assert.equal(fallbackRes.report.seen, true)

    failLlm = false
    const enriched = await weekly.enrichReport(fallbackRes.report.id)
    assert.equal(enriched.report.aiStatus, 'ready')
    assert.equal(enriched.report.headline, 'AI 补全成功')
    assert.equal(enriched.report.ai.wordInsight, '单词拼写稳定。')
    assert.equal(enriched.report.ai.phraseInsight, '')
    assert.equal(enriched.report.ai.coachInsight, '')

    // Direct analyzer test
    const directAi = await analyzeWeeklyData(ctx, makeConf(), fallbackRes.report.stats)
    assert.equal(directAi.headline, 'AI 补全成功')
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('DSH built-in schedule integration: subscribe, unrelated settings stability, unsubscribe, external delete sync, and missing schedule error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-weekly-sched-'))
  try {
    const fixedAnchor = new Date('2026-12-02T09:30:15.000Z')
    const anchorParts = resolveAnchorParts(fixedAnchor)
    assert.match(anchorParts.time, /^\d{2}:\d{2}:\d{2}$/)
    assert.ok(anchorParts.weekday >= 1 && anchorParts.weekday <= 7)

    const ctx = makeMockCtx()
    const gym = createEnglishGym(ctx, makeConf({ dataDir: dir }))

    // Subscribe via HTTP POST /weekly/subscribe
    const subRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('POST', '/api/english-gym/weekly/subscribe', {}), subRes)
    assert.equal(subRes.statusCode, 200)
    const subBody = JSON.parse(subRes.body)
    assert.equal(subBody.enabled, true)
    assert.ok(subBody.scheduleId)
    assert.equal(ctx.schedule.tasks.size, 1)

    const createdCall = ctx.schedule.calls.find((c) => c.op === 'create')
    assert.equal(createdCall.req.timing.kind, 'weekly')
    assert.equal(createdCall.req.target.kind, 'new_once')
    assert.equal(createdCall.req.timing.weekly.weekdays.length, 1)

    // Unrelated settings update must NOT recreate or delete the DSH scheduled task
    const setRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('POST', '/api/english-gym/settings', { confetti: false }), setRes)
    assert.equal(setRes.statusCode, 200)
    assert.equal(ctx.schedule.calls.filter((c) => c.op === 'create').length, 1)
    assert.equal(ctx.schedule.calls.filter((c) => c.op === 'edit').length, 0)

    // Simulate user deleting the task directly in DSH schedule UI
    ctx.schedule.tasks.delete(subBody.scheduleId)
    const statusRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('GET', '/api/english-gym/weekly/status'), statusRes)
    assert.equal(statusRes.statusCode, 200)
    const syncedBody = JSON.parse(statusRes.body)
    assert.equal(syncedBody.enabled, false)
    assert.equal(syncedBody.scheduleId, '')
    assert.equal(loadState(dir).settings.weeklyReport, false)

    // Re-subscribe via POST /settings { weeklyReport: true } and unsubscribe cleanly
    const resubRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('POST', '/api/english-gym/settings', { weeklyReport: true }), resubRes)
    assert.equal(resubRes.statusCode, 200)
    assert.equal(ctx.schedule.tasks.size, 1)

    const unsubRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('POST', '/api/english-gym/weekly/unsubscribe', {}), unsubRes)
    assert.equal(unsubRes.statusCode, 200)
    assert.equal(JSON.parse(unsubRes.body).enabled, false)
    assert.equal(ctx.schedule.tasks.size, 0)

    gym.close()

    // Environment without DSH schedule service must fail cleanly with 503 (no fallback timer)
    const dirNoSched = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-weekly-nosched-'))
    try {
      const ctxNoSched = makeMockCtx({ schedule: null })
      const gymNoSched = createEnglishGym(ctxNoSched, makeConf({ dataDir: dirNoSched }))
      const failRes = makeMockHttpRes()
      await gymNoSched.route.handler(
        makeMockHttpReq('POST', '/api/english-gym/settings', { weeklyReport: true }),
        failRes,
      )
      assert.equal(failRes.statusCode, 503)
      assert.equal(loadState(dirNoSched).settings.weeklyReport, false)
      gymNoSched.close()
    } finally {
      fs.rmSync(dirNoSched, { recursive: true, force: true })
    }
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('english_weekly_report tool, SSE push, /state summary, coach isolation, and data cleanup integration', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-weekly-e2e-'))
  try {
    const ctx = makeMockCtx()
    const gym = createEnglishGym(ctx, makeConf({ dataDir: dir }))
    const stopTools = gym.registerTools()
    const stopCoach = gym.startCoachWatcher()
    const tool = ctx.registeredTools.get('english_weekly_report')
    assert.ok(tool, 'english_weekly_report tool must be registered')

    // Subscribe so a dedicated targetSessionId is created
    const subRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('POST', '/api/english-gym/weekly/subscribe', {}), subRes)
    const subBody = JSON.parse(subRes.body)
    assert.ok(subBody.targetSessionId)

    // Coach watcher must ignore events inside the dedicated weekly report session
    const statePre = loadState(dir)
    statePre.settings.liveCoach = true
    saveState(dir, statePre)
    await gym.weekly.syncScheduleState()
    ctx.emitSessionEvent(
      { id: subBody.targetSessionId },
      { type: 'user/message', id: 'ev-ignore', data: { content: 'Please generate my weekly report now.' } },
    )
    await new Promise((r) => setTimeout(r, 30))
    const coachListRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('GET', '/api/english-gym/coach/entries'), coachListRes)
    assert.equal(JSON.parse(coachListRes.body).entries.length, 0)

    // Empty 7-day window -> returns empty: true, writes nothing, unread stays 0
    const emptyResult = await tool.execute({ trigger: 'scheduled' })
    assert.equal(emptyResult.empty, true)
    const stateAfterEmpty = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('GET', '/api/english-gym/state'), stateAfterEmpty)
    assert.equal(JSON.parse(stateAfterEmpty.body).weekly.unread, 0)

    // Open stream directly via GET /weekly/stream
    const streamReq = new EventEmitter()
    streamReq.method = 'GET'
    streamReq.url = '/api/english-gym/weekly/stream'
    streamReq.headers = { host: '127.0.0.1:60160' }
    const streamRes = makeMockHttpRes()
    await gym.route.handler(streamReq, streamRes)
    assert.match(streamRes.body, /event: init/)

    // Seed real activity and invoke scheduled tool
    const now = new Date()
    const st = loadState(dir)
    st.log[dayKey(now)] = {
      words: [{ en: 'streamline', zh: '精简', ok: true, at: now.toISOString() }],
      phrases: [{ zh: '精简构建流程。', en: 'Streamline the build pipeline.', answer: 'Streamline the build pipeline.', ok: true, score: 100, at: now.toISOString() }],
    }
    saveState(dir, st)

    const toolRes = await tool.execute({ trigger: 'scheduled' })
    assert.equal(toolRes.empty, false)
    assert.ok(toolRes.reportId)
    assert.match(toolRes.markdown, /English Gym 学习周报/)
    assert.match(streamRes.body, /event: report/)

    // /state shows unread = 1
    const stateAfterGen = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('GET', '/api/english-gym/state'), stateAfterGen)
    assert.equal(JSON.parse(stateAfterGen.body).weekly.unread, 1)

    // Mark read via POST /weekly/read -> unread becomes 0 and SSE emits read
    const readRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('POST', '/api/english-gym/weekly/read', {}), readRes)
    assert.equal(JSON.parse(readRes.body).unread, 0)
    assert.match(streamRes.body, /event: read/)

    // GET /weekly/reports & GET /weekly/report?id=...
    const listHttpRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('GET', '/api/english-gym/weekly/reports?limit=10'), listHttpRes)
    const listed = JSON.parse(listHttpRes.body)
    assert.equal(listed.reports.length, 1)
    assert.equal(listed.reports[0].id, toolRes.reportId)

    const singleHttpRes = makeMockHttpRes()
    await gym.route.handler(
      makeMockHttpReq('GET', `/api/english-gym/weekly/report?id=${encodeURIComponent(toolRes.reportId)}`),
      singleHttpRes,
    )
    assert.equal(singleHttpRes.statusCode, 200)
    assert.equal(JSON.parse(singleHttpRes.body).report.id, toolRes.reportId)

    // POST /weekly/generate (manual preview) & POST /weekly/delete
    const manualRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('POST', '/api/english-gym/weekly/generate', {}), manualRes)
    assert.equal(manualRes.statusCode, 200)
    const manualBody = JSON.parse(manualRes.body)
    assert.equal(manualBody.empty, false)
    assert.equal(manualBody.report.trigger, 'manual')
    assert.equal(manualBody.report.seen, true)

    const delRes = makeMockHttpRes()
    await gym.route.handler(
      makeMockHttpReq('POST', '/api/english-gym/weekly/delete', { id: manualBody.report.id }),
      delRes,
    )
    assert.equal(delRes.statusCode, 200)
    assert.equal(JSON.parse(delRes.body).deleted, true)

    // Cleanup preview & execute includes weeklyReports
    const prevClean = previewCleanup(dir, { range: 'all', clearMemory: false })
    assert.equal(prevClean.weeklyReports, 1)
    const execClean = executeCleanup(dir, { range: 'all', clearMemory: false })
    assert.equal(execClean.removed.weeklyReports, 1)

    // Fail-closed 401 when connection rejects
    const dirAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-weekly-auth-'))
    try {
      const ctxAuth = {
        on: () => () => {},
        get(name) {
          if (name === 'connection') return { admit: () => ({ rejection: 401 }) }
          return null
        },
      }
      const gymAuth = createEnglishGym(ctxAuth, makeConf({ dataDir: dirAuth }))
      const unauthRes = makeMockHttpRes()
      await gymAuth.route.handler(makeMockHttpReq('GET', '/api/english-gym/weekly/status'), unauthRes)
      assert.equal(unauthRes.statusCode, 401)
      gymAuth.close()
    } finally {
      fs.rmSync(dirAuth, { recursive: true, force: true })
    }

    streamReq.emit('close')
    stopCoach()
    stopTools()
    gym.close()
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('analyzeWeeklyData handles high token budgets, truncated JSON retries, max-tokens fallback, and wrapper normalization', async () => {
  const sampleStats = {
    period: { startDay: '2026-12-02', endDay: '2026-12-09', days: 7 },
    overview: { activeDays: 7, prevActiveDays: 6, totalActions: 222, prevTotalActions: 150, streakDays: 7 },
    word: { count: 113, accuracy: 98, prevCount: 75, prevAccuracy: 95, newlyMasteredCount: 50, reviewForecast: { overdueNow: 3, dueNext7Days: 12 }, weakWords: [] },
    phrase: { count: 20, accuracy: 90, avgScore: 86, prevCount: 15, prevAvgScore: 82, scoreBuckets: { high: 12, mid: 6, low: 2 }, weakSamples: [], highlightSamples: [] },
    coach: { total: 89, zh2enCount: 50, en2zhCount: 39, mixedCount: 5, en2zhAvgScore: 88, prevTotal: 32, prevEn2zhAvgScore: 85, verdictDistribution: [], asrHints: [], topHighlights: [], lowScoreSamples: [], zh2enSamples: [] },
  }

  // 1. Attempt 1 uses maxTokens >= 6000; truncated JSON triggers attempt 2 with maxTokens >= 10000
  const truncAttempts = []
  const truncCtx = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async *stream(opts) {
          truncAttempts.push({ maxTokens: opts.maxTokens, reasoningEffort: opts.reasoningEffort })
          if (truncAttempts.length === 1) {
            yield { type: 'text-delta', text: '{"headline":"本周保持连续打卡","overallSummary":"截断了' }
            yield { type: 'finish', reason: { kind: 'max-tokens' } }
            return
          }
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              headline: '全勤稳步推进',
              overallSummary: '本周活跃 7 天，三线均有产出。',
              wordInsight: '单词正确率 98%。',
              phraseInsight: '短语均分 86。',
              coachInsight: '口语伴随 89 条。',
              weakPatterns: [{ tag: '时态细节', source: 'phrase', detail: '注意从句时态。', example: '' }],
              topExpressions: [{ en: 'backward compatibility', zh: '向后兼容', source: 'phrase', note: '' }],
              nextWeekPlan: [{ title: '清理到期词', detail: '优先复习到期 3 词。' }],
            }),
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const recovered = await analyzeWeeklyData(truncCtx, makeConf(), sampleStats, { reasoningEffort: 'high' })
  assert.equal(recovered.headline, '全勤稳步推进')
  assert.equal(truncAttempts.length, 2)
  assert.ok(truncAttempts[0].maxTokens >= 6000)
  assert.ok(truncAttempts[1].maxTokens >= 10000)

  // 2. Persistent max-tokens empty reasoning falls back to reasoningEffort='off' on attempt 2; if still exhausted throws clear error
  const emptyMaxAttempts = []
  const recoverOffCtx = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async *stream(opts) {
          emptyMaxAttempts.push({ maxTokens: opts.maxTokens, reasoningEffort: opts.reasoningEffort })
          if (opts.reasoningEffort !== 'off') {
            yield { type: 'reasoning-delta', text: 'thinking forever...' }
            yield { type: 'finish', reason: { kind: 'max-tokens' } }
            return
          }
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              headline: '关闭推理后顺利生成',
              overallSummary: '本周稳定打卡。',
              nextWeekPlan: [{ title: '继续保持', detail: '每日 15 分钟。' }],
            }),
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const offRecovered = await analyzeWeeklyData(recoverOffCtx, makeConf(), sampleStats, { reasoningEffort: 'high' })
  assert.equal(offRecovered.headline, '关闭推理后顺利生成')
  assert.equal(emptyMaxAttempts.at(-1).reasoningEffort, 'off')

  const alwaysMaxEmptyCtx = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async *stream() {
          yield { type: 'reasoning-delta', text: 'thinking...' }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
        },
      }
    },
  }
  await assert.rejects(
    () => analyzeWeeklyData(alwaysMaxEmptyCtx, makeConf(), sampleStats, { reasoningEffort: 'high' }),
    /模型思考消耗了全部输出额度/,
  )

  // 3. Persistent truncated JSON throws friendly Chinese truncation error
  const alwaysTruncCtx = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async *stream() {
          yield { type: 'text-delta', text: '{"headline":"半截' }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
        },
      }
    },
  }
  await assert.rejects(
    () => analyzeWeeklyData(alwaysTruncCtx, makeConf(), sampleStats, { reasoningEffort: 'off' }),
    /输出被截断/,
  )

  // 4. Generic upstream error fails fast on 1 attempt without retrying
  let errCalls = 0
  const errCtx = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async *stream() {
          errCalls += 1
          throw new Error('upstream network down')
        },
      }
    },
  }
  await assert.rejects(() => analyzeWeeklyData(errCtx, makeConf(), sampleStats), /upstream network down/)
  assert.equal(errCalls, 1)

  // 5. normalizeWeeklyAi wrapper + title + fallback headline checks
  assert.equal(normalizeWeeklyAi({ headline: '' }), null)
  assert.equal(normalizeWeeklyAi({ headline: '' }, sampleStats), null)
  const wrapped = normalizeWeeklyAi({ data: { title: '包裹标题', overallSummary: '总结内容' } }, sampleStats)
  assert.equal(wrapped.headline, '包裹标题')
  assert.equal(wrapped.overallSummary, '总结内容')
  const synthesized = normalizeWeeklyAi({ headline: '', overallSummary: '仅返回正文总结' }, sampleStats)
  assert.match(synthesized.headline, /活跃 7\/7 天/)
  assert.equal(synthesized.overallSummary, '仅返回正文总结')
})
