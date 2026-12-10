import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { DAY_MS } from '#core/date.js'
import { closeDb, dayKey, loadState, saveState } from '#core/store.js'
import { cleanSessionText } from '#core/session.js'
import { cleanupActivityBefore, queryStudyLogRange } from '#features/activity/activityRepo.js'
import { createCoachService } from '#features/coach/coachService.js'
import { checkChunkDrill, masterChunkDrill, nextChunkDrill } from '#features/phrase/phraseChunks.js'
import { getChunkMemory, saveChunkMemory } from '#features/phrase/phraseChunkRepo.js'
import { createPhraseService } from '#features/phrase/phraseService.js'
import { generateReport } from '#features/report/reportGenerate.js'
import { loadReport } from '#features/report/reportRepo.js'
import { createReportService } from '#features/report/reportService.js'
import { createSettingsService, normalizeFsrsRetention } from '#features/settings/settingsService.js'
import { aggregateWeeklyData } from '#features/weekly/weeklyAggregate.js'
import { applyWordReview, ensureFsrsMemory, FSRS_RATING, inspectWordMemory, normalizeRetention } from '#features/word/wordFsrs.js'
import { parseWordBank } from '#features/word/wordImport.js'
import { createWordService } from '#features/word/wordService.js'
import { readBody } from '#host/http.js'
import { createEnglishGym } from '#host/plugin.js'
import { isEditableElement } from '#client/core/text.js'
import { GEOM_KEY, loadGeom } from '#client/shell/geom.js'

function makeMockReq(method, url, body) {
  const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : [])
  req.method = method
  req.url = url
  return req
}

function makeMockRes() {
  const res = new EventEmitter()
  res.statusCode = 200
  res.headers = {}
  res.writableEnded = false
  res.destroyed = false
  res.chunks = []
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v
  }
  res.flushHeaders = () => {}
  res.write = (chunk) => {
    res.chunks.push(String(chunk))
    return true
  }
  res.end = (chunk) => {
    if (chunk !== undefined) res.chunks.push(String(chunk))
    res.writableEnded = true
    res.emit('finish')
  }
  return res
}

test('Bug #1 & #2: coach watcher isolation, no disabled leak, stopWatcher unsubscribes, dedup without seq/id, and secret redaction', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-audit-coach-'))
  try {
    let llmCalls = 0
    let unsubscribed = false
    const listeners = []
    const sessions = new Map([
      ['s-live', [{ type: 'user/message', id: 'old-1', data: { content: 'Old message before enable' } }]],
    ])
    const ctx = {
      on(ev, fn) {
        if (ev === 'session/event') listeners.push(fn)
        return () => {
          unsubscribed = true
        }
      },
      get(name) {
        if (name === 'connection') return { admit: () => ({ peer: { id: 'owner' } }) }
        if (name === 'sessions') {
          return {
            get: (id) => (sessions.has(id) ? { snapshotEvents: () => sessions.get(id).slice() } : null),
            list: () => Array.from(sessions.keys()),
          }
        }
        if (name === 'llm') {
          return {
            async *stream() {
              llmCalls += 1
              yield {
                type: 'text-delta',
                text: JSON.stringify({
                  summaryZh: '请检查连接池超时',
                  spokenEn: 'Could you **check** the connection pool timeout?',
                  casualEn: 'Check the pool timeout?',
                  score: 88,
                  verdict: '地道自然',
                  tip: '表达清晰。',
                }),
              }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        }
        return null
      },
    }

    const gym = createEnglishGym(ctx, { dataDir: dir, provider: 'mock', model: 'mock', level: 'B1' })
    const peer = { id: 'owner' }
    gym.startCoachWatcher()

    // While liveCoach is disabled, non-user and user events must NOT trigger LLM or pollute coach entries
    for (const fn of listeners) {
      fn({ id: 's-live' }, { type: 'assistant/message', data: { message: { content: 'assistant noise' } } })
      fn({ id: 's-live' }, { type: 'user/message', data: { content: '帮我看看为什么一直超时' } })
    }
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(llmCalls, 0)

    // Enable liveCoach
    {
      const res = makeMockRes()
      await gym.route.handler(makeMockReq('POST', '/api/english-gym/settings', { liveCoach: true }), res, peer)
      assert.equal(res.statusCode, 200)
    }

    // Event without seq/id in s-live triggers once, and identical replay is deduplicated
    const noIdEv = { type: 'user/message', data: { content: '帮我看看为什么这个接口总是超时' } }
    for (const fn of listeners) {
      fn({ id: 's-live' }, noIdEv)
      fn({ id: 's-live' }, noIdEv)
    }
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(llmCalls, 1)

    // Unrelated settings update must NOT reset coach watermarks or drop subsequent live messages
    {
      const res = makeMockRes()
      await gym.route.handler(makeMockReq('POST', '/api/english-gym/settings', { confetti: false }), res, peer)
      assert.equal(res.statusCode, 200)
    }
    const newEv = { type: 'user/message', id: 'm-2', data: { content: 'Please check why the cache keeps missing today' } }
    for (const fn of listeners) fn({ id: 's-live' }, newEv)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(llmCalls, 2)

    // stopWatcher (via gym.close) must invoke session/event disposer
    gym.close()
    assert.equal(unsubscribed, true)

    // cleanSessionText redacts Base64 ending in '=' / '==', DB URIs, Bearer, and inline passwords
    const dirty = [
      'Check postgres://admin:s3cr3t@db.internal:5432/prod and redis://:pw@10.0.0.2:6379/0',
      'with Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'token YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWE==',
      'and password=mySecretValue123 sk_live_1234567890abcdef',
    ].join(' ')
    const cleaned = cleanSessionText(dirty)
    assert.equal(cleaned.includes('s3cr3t'), false)
    assert.equal(cleaned.includes('10.0.0.2'), false)
    assert.equal(cleaned.includes('eyJhbGciOi'), false)
    assert.equal(cleaned.includes('YWFhYWFh'), false)
    assert.equal(cleaned.includes('mySecretValue123'), false)
    assert.equal(cleaned.includes('sk_live_'), false)

    // Direct coachService mode change filters queued items of disallowed mode
    const settingsSvc = createSettingsService({ dir, conf: { level: 'B1' } })
    settingsSvc.update({ liveCoach: true, liveCoachMode: 'both' })
    let releaseSlow = null
    let modeCalls = 0
    const modeCtx = {
      get(name) {
        if (name !== 'llm') return null
        return {
          async *stream() {
            modeCalls += 1
            if (modeCalls === 1) {
              await new Promise((r) => {
                releaseSlow = r
              })
            }
            yield { type: 'text-delta', text: '{"summaryZh":"ok","spokenEn":"Let us check it."}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    }
    const coachSvc = createCoachService({
      ctx: modeCtx,
      conf: { provider: 'mock', model: 'mock' },
      dir,
      getSettings: () => settingsSvc.get().settings,
    })
    coachSvc._handleSessionEvent({ id: 's-mode' }, { seq: 1, type: 'user/message', data: { content: '请帮我看下第一个中文问题' } })
    coachSvc._handleSessionEvent({ id: 's-mode' }, { seq: 2, type: 'user/message', data: { content: '请帮我看下第二个中文问题' } })
    const updated = settingsSvc.update({ liveCoachMode: 'en2zh' })
    coachSvc.onSettingsChange(updated.settings)
    if (releaseSlow) releaseSlow()
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(modeCalls, 1)
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Bug #3 & #4: weekly 7-day calendar window never exceeds 7 active days, avoids legacy boundary double-count, and /state preserves paused status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-audit-weekly-'))
  try {
    // End at 20:00 local time; 8 days ago at 21:00 is within 7*24h but is the 8th calendar day
    const end = new Date(2026, 11, 10, 20, 0, 0, 0)
    const endMs = end.getTime()
    const state = loadState(dir)
    for (let offset = 0; offset <= 7; offset += 1) {
      const d = new Date(end.getFullYear(), end.getMonth(), end.getDate() - offset, 21, 0, 0, 0)
      const k = dayKey(d)
      state.log[k] = {
        words: [{ en: `word${offset}`, zh: '词', ok: true, at: offset === 7 ? '' : d.toISOString() }],
        phrases: [],
      }
    }
    saveState(dir, state)

    const stats = aggregateWeeklyData(dir, { startMs: endMs - 7 * DAY_MS, endMs, days: 7 })
    assert.ok(stats.overview.activeDays <= 7)
    assert.equal(stats.overview.dailyBreakdown.length, 7)
    const breakdownSum = stats.overview.dailyBreakdown.reduce((s, b) => s + b.words, 0)
    assert.equal(breakdownSum, stats.word.count)

    // Legacy row (studied_at='') on boundary day must not be counted in both cur and prev
    const curRows = queryStudyLogRange(dir, {
      startIso: new Date(endMs - 6 * DAY_MS).toISOString(),
      endIso: end.toISOString(),
      startDay: stats.period.startDay,
      endDay: stats.period.endDay,
      inclusiveEnd: true,
    })
    const prevRows = queryStudyLogRange(dir, {
      startIso: new Date(endMs - 14 * DAY_MS).toISOString(),
      endIso: new Date(endMs - 6 * DAY_MS).toISOString(),
      startDay: '2026-11-27',
      endDay: stats.period.startDay,
      inclusiveEnd: false,
    })
    assert.equal(prevRows.some((r) => r.day === stats.period.startDay), false)
    assert.ok(curRows.length > 0)

    // Bug #4: /state preserves synced paused dshStatus and lastDeliveryAt
    const task = {
      id: 'sched-1',
      status: 'active',
      time: '20:00:00',
      timeZone: 'Asia/Shanghai',
      weekdays: [4],
      target: { kind: 'new_once', sessionId: 'sess-w' },
      lastDelivery: { deliveredAt: '2026-12-03T12:00:00.000Z' },
    }
    const ctx = {
      get(name) {
        if (name === 'connection') return { admit: () => ({ peer: { id: 'owner' } }) }
        if (name === 'schedule') {
          return {
            create: async () => task,
            view: async () => task,
            edit: async () => ({ deleted: true }),
          }
        }
        return null
      },
    }
    const gym = createEnglishGym(ctx, { dataDir: dir, provider: 'mock', model: 'mock' })
    const peer = { id: 'owner' }

    await gym.route.handler(makeMockReq('POST', '/api/english-gym/weekly/subscribe', {}), makeMockRes(), peer)
    task.status = 'paused'
    await gym.route.handler(makeMockReq('GET', '/api/english-gym/weekly/status'), makeMockRes(), peer)

    const stateRes = makeMockRes()
    await gym.route.handler(makeMockReq('GET', '/api/english-gym/state'), stateRes, peer)
    const stateBody = JSON.parse(stateRes.chunks.join(''))
    assert.equal(stateBody.weekly.dshStatus, 'paused')
    assert.equal(stateBody.weekly.lastDeliveryAt, '2026-12-03T12:00:00.000Z')
    gym.close()
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Bug #5: phrase/word retries do not double-count totals or downgrade passed log, and partial cleanup zeros word_totals', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-audit-retry-'))
  try {
    let nextScore = 30
    let nextCorrect = false
    const ctx = {
      get(name) {
        if (name !== 'llm') return null
        return {
          async *stream(opts) {
            const prompt = opts.messages[0].content[0].text
            if (prompt.includes('Learner answer:')) {
              yield {
                type: 'text-delta',
                text: JSON.stringify({
                  correct: nextCorrect,
                  score: nextScore,
                  corrected: 'Keep latency low.',
                  tip: '提示',
                  highlights: [],
                }),
              }
            } else {
              yield { type: 'text-delta', text: '保持低延迟。\nEN: Keep latency low.\nHINT: latency' }
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    }
    const settingsSvc = createSettingsService({ dir, conf: { level: 'B1' } })
    settingsSvc.update({ bankLink: false })
    const phraseSvc = createPhraseService({ ctx, conf: { provider: 'm', model: 'm', level: 'B1' }, dir })

    const q = await phraseSvc.nextQuestion({})
    await phraseSvc.checkAnswer({ id: q.id, answer: 'wrong one' })
    nextCorrect = true
    nextScore = 92
    await phraseSvc.checkAnswer({ id: q.id, answer: 'Keep the latency low.' })
    // Retrying with a worse answer after passing must not downgrade study_log or increment totals
    nextCorrect = false
    nextScore = 50
    await phraseSvc.checkAnswer({ id: q.id, answer: 'worse try' })

    const afterPhrase = loadState(dir)
    assert.equal(afterPhrase.totals.answered, 1)
    assert.equal(afterPhrase.daily[dayKey()].answered, 1)
    const loggedPhrase = afterPhrase.log[dayKey()].phrases[0]
    assert.equal(loggedPhrase.ok, true)
    assert.equal(loggedPhrase.score, 92)

    // Word giveUp + retry right does not double-count word_totals or overwrite study_log.ok
    const wordSvc = createWordService({ dir })
    wordSvc.importBank({ name: 'Retry Bank', content: 'compact\t紧凑的\n' })
    const w = wordSvc.nextWord({ mode: 'new' })
    wordSvc.checkWord({ id: w.id, answer: '', revealed: true, giveUp: true })
    wordSvc.checkWord({ id: w.id, answer: 'compact', revealed: true })

    const afterWord = loadState(dir)
    assert.equal(afterWord.word.answered, 1)
    assert.equal(afterWord.word.correct, 0)
    assert.equal(afterWord.log[dayKey()].words[0].ok, false)

    // Partial cleanup deleting all word rows while phrase rows remain must zero word_totals
    const oldDay = '2025-01-01'
    const st = loadState(dir)
    st.log[oldDay] = { words: st.log[dayKey()].words, phrases: [] }
    delete st.log[dayKey()].words
    st.word = { answered: 5, correct: 3 }
    saveState(dir, st)
    cleanupActivityBefore(dir, '2026-01-01')
    assert.deepEqual(loadState(dir).word, { answered: 0, correct: 0 })
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Bug #6 & #7: phrase /next/stream emits retrying status & spoken chunk unmaster preserves stability and review text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-audit-chunk-'))
  try {
    // Bug #7
    const card = nextChunkDrill(dir, { category: 'phrasal' })
    const miss = checkChunkDrill(dir, { id: card.id, giveUp: true, now: 1_700_000_000_000 })
    assert.equal(miss.ok, false)
    const beforeMaster = getChunkMemory(dir, card.chunkKey).memory
    assert.ok(beforeMaster.stability < 1)

    const mastered = masterChunkDrill(dir, { key: card.chunkKey, mastered: true, now: 1_700_000_010_000 })
    assert.equal(mastered.mastered, true)
    assert.equal(mastered.nextReviewText, '已掌握')

    const unmastered = masterChunkDrill(dir, { key: card.chunkKey, mastered: false, now: 1_700_000_020_000 })
    assert.equal(unmastered.mastered, false)
    assert.notEqual(unmastered.nextReviewText, '已掌握')
    assert.equal(getChunkMemory(dir, card.chunkKey).memory.stability, beforeMaster.stability)

    // Bug #6
    createWordService({ dir }).importBank({ name: 'Ret Bank', content: 'latency\t延迟\n' })
    createSettingsService({ dir, conf: { level: 'B1' } }).update({ bankLink: true, bankRetries: 1, sessionLink: false })
    let call = 0
    const ctx = {
      get(name) {
        if (name === 'connection') return { admit: () => ({ peer: { id: 'owner' } }) }
        if (name !== 'llm') return null
        return {
          async *stream() {
            call += 1
            if (call === 1) {
              yield { type: 'text-delta', text: '普通句子。\nEN: Regular sentence.\nHINT: regular' }
            } else {
              yield { type: 'text-delta', text: '降低延迟。\nEN: Reduce latency.\nHINT: latency' }
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    }
    const gym = createEnglishGym(ctx, { dataDir: dir, provider: 'mock', model: 'mock', level: 'B1' })
    const streamRes = makeMockRes()
    await gym.route.handler(makeMockReq('POST', '/api/english-gym/next/stream', {}), streamRes, { id: 'owner' })
    const raw = streamRes.chunks.join('')
    assert.ok(raw.includes('"stage":"retrying"'))
    assert.ok(raw.includes('降低延迟。'))
    gym.close()
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Bug #8: reportService prevents stale settings generation from overwriting newer report', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-audit-report-'))
  try {
    let releaseB1 = null
    const b1Started = new Promise((resolve) => {
      releaseB1 = resolve
    })
    let finishB1 = null
    const settingsSvc = createSettingsService({ dir, conf: { level: 'B1' } })
    settingsSvc.update({ bankLink: false, reportLevel: 'B1' })

    const ctx = {
      get(name) {
        if (name !== 'llm') return null
        return {
          async *stream(opts) {
            const prompt = opts.messages[0].content[0].text
            if (prompt.includes('CEFR B1')) {
              releaseB1()
              await new Promise((r) => {
                finishB1 = r
              })
              yield {
                type: 'text-delta',
                text: JSON.stringify({
                  title: 'Stale B1 Report',
                  summary_zh: '旧B1。',
                  paragraphs: [['B1 paragraph one.']],
                  highlights: [],
                }),
              }
            } else {
              yield {
                type: 'text-delta',
                text: JSON.stringify({
                  title: 'Fresh C1 Report',
                  summary_zh: '新C1。',
                  paragraphs: [['C1 paragraph one.']],
                  highlights: [],
                }),
              }
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    }

    const reportSvc = createReportService({
      ctx,
      conf: { provider: 'mock', model: 'mock', level: 'B1', topic: 'AI' },
      dir,
      getTopic: () => settingsSvc.getTopic(),
      getReportLevel: () => settingsSvc.getReportLevel(),
    })

    const pB1 = reportSvc.getReport(false)
    await b1Started
    settingsSvc.update({ reportLevel: 'C1' })
    const rC1 = await reportSvc.getReport(false)
    assert.equal(rC1.title, 'Fresh C1 Report')

    finishB1()
    await pB1
    const persisted = loadReport(dir, dayKey())
    assert.equal(persisted.title, 'Fresh C1 Report')
    assert.equal(persisted.level, 'C1')

    // Direct generateReport uses local dayKey() when date is omitted
    const rDirect = await generateReport(ctx, { provider: 'mock', model: 'mock', level: 'C1' })
    assert.equal(rDirect.date, dayKey())
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Bug #9: FSRS early consolidation preserves lastAt, null coercion does not corrupt legacy/retention, and learning misses avoid premature isHardWord', () => {
  const t0 = 1_700_000_000_000
  const first = applyWordReview(null, { correct: true, clean: true, rating: FSRS_RATING.GOOD, now: t0 }).memory
  const early = applyWordReview(first, { correct: true, clean: true, now: t0 + 3600_000 })
  assert.equal(early.early, true)
  assert.equal(early.memory.lastAt, t0)

  // Legacy Ebbinghaus record with SQLite null stability/difficulty/dueAt
  const legacy = ensureFsrsMemory({
    stage: 4,
    stability: null,
    difficulty: null,
    dueAt: null,
    lastAt: t0,
    reps: 5,
    lapses: 0,
    mastered: false,
  })
  assert.equal(legacy.stability, 2)
  assert.equal(legacy.dueAt, null)
  assert.equal(legacy.state, 'review')

  assert.equal(normalizeRetention(null), 0.9)
  assert.equal(normalizeRetention(''), 0.9)
  assert.equal(normalizeFsrsRetention(null), 0.9)
  assert.equal(normalizeFsrsRetention(''), 0.9)

  // Learning state with 2 lapses is not prematurely stamped isHardWord
  const miss1 = applyWordReview(null, { correct: false, clean: false, countLapse: true, now: t0 }).memory
  const miss2 = applyWordReview(miss1, { correct: false, clean: false, countLapse: true, now: t0 + 1000 }).memory
  assert.equal(miss2.state, 'learning')
  assert.equal(inspectWordMemory(miss2, t0 + 2000).isHardWord, false)
})

test('Bug #10, #11 & #12: editable guard, geom NaN guard, TXT gloss comma/semicolon import, mid-field quotes, and readBody limits', async () => {
  // Editable element checks
  assert.equal(isEditableElement({ isContentEditable: true }), true)
  assert.equal(isEditableElement({ isContentEditable: false, closest: (sel) => sel.includes('[contenteditable') }), true)
  assert.equal(isEditableElement({ isContentEditable: false, closest: () => null }), false)

  // Geom NaN guard
  const prevStorage = globalThis.localStorage
  try {
    globalThis.localStorage = {
      getItem: (k) => (k === GEOM_KEY ? JSON.stringify({ x: NaN, y: 10, w: 400, h: 440 }) : null),
    }
    assert.equal(loadGeom(), null)
  } finally {
    globalThis.localStorage = prevStorage
  }

  // Space-separated TXT with commas/semicolons in meanings
  const txt = 'abandon 放弃, 抛弃\nability 能力; 本领\n'
  const txtParsed = parseWordBank(txt)
  assert.equal(txtParsed.entries.length, 2)
  assert.equal(txtParsed.entries[0].word, 'abandon')
  assert.equal(txtParsed.entries[0].meaning, '放弃, 抛弃')
  assert.equal(txtParsed.entries[1].word, 'ability')
  assert.equal(txtParsed.entries[1].meaning, '能力; 本领')

  // CSV with mid-field quotes in example sentence
  const csv = 'word,meaning,example\nscreen,屏幕,It uses a 5" screen.\ncompact,紧凑的,A compact design.\n'
  const csvParsed = parseWordBank(csv)
  assert.equal(csvParsed.entries.length, 2)
  assert.equal(csvParsed.entries[0].example, 'It uses a 5" screen.')

  // readBody 400 on invalid JSON and 413 on oversized body
  await assert.rejects(
    () => readBody(Readable.from([Buffer.from('{bad-json', 'utf8')])),
    (err) => err && err.status === 400,
  )
  await assert.rejects(
    () => readBody(Readable.from([Buffer.alloc(5_000_001, 'a')])),
    (err) => err && err.status === 413,
  )
})
