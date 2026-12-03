import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { closeDb, loadState, saveState } from '#core/store.js'
import { createSettingsService } from '#features/settings/settingsService.js'
import { executeCleanup, previewCleanup } from '#features/maintenance/maintenanceService.js'
import { cleanCoachInstruction, evaluateInstruction, extractUserMessageText } from '#features/coach/coachFilter.js'
import { analyzeInstruction } from '#features/coach/coachAnalyze.js'
import { createCoachService } from '#features/coach/coachService.js'
import { createEnglishGym } from '#host/plugin.js'
import { createSseHub } from '#host/sseHub.js'

function attachMockCoachSse(coach, res, sessionId) {
  const hub = createSseHub()
  const offSub = coach.subscribe((event, payload) => hub.broadcast(event, payload))
  const release = coach.trackClient(sessionId)
  hub.attach(null, res, {
    initialEvent: 'init',
    initialData: coach.getSummary({ sessionId }),
    onDisconnect: () => {
      release()
      offSub()
      hub.close()
    },
  })
}

function makeConf(overrides = {}) {
  return { provider: 'mock', model: 'mock-fast', level: 'B1', ...overrides }
}

function makeMockCtx({ eventsBySession = {}, onLlmCall } = {}) {
  const listeners = new Map()
  return {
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
      if (name === 'sessions') {
        return {
          get(id) {
            const arr = eventsBySession[id]
            if (!arr) return null
            return {
              snapshotEvents() {
                return arr.slice()
              },
            }
          },
          list() {
            return Object.keys(eventsBySession)
          },
        }
      }
      if (name === 'llm') {
        return {
          async *stream(opts) {
            const reply = onLlmCall ? await onLlmCall(opts) : '{"summaryZh":"测试","spokenEn":"Let us **check** this."}'
            yield { type: 'text-delta', text: reply }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }
      if (name === 'agentDefaultModel') return null
      if (name === 'tools') return null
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
    if (body !== undefined) {
      req.emit('data', JSON.stringify(body))
    }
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

test('coach filter: cleans mentions/code, skips boilerplate/non-user, and classifies developer Chinese vs English', () => {
  assert.equal(
    extractUserMessageText({ type: 'user/message', data: { source: { kind: 'timer' }, content: 'Check the logs' } }),
    '',
  )
  assert.equal(
    extractUserMessageText({ type: 'user/message', data: { content: [{ type: 'text', text: '帮我看下接口' }] } }),
    '帮我看下接口',
  )

  assert.equal(evaluateInstruction('好的！').skip, true)
  assert.equal(evaluateInstruction('LGTM').skip, true)
  assert.equal(evaluateInstruction('/plan').skip, true)
  assert.equal(evaluateInstruction('```js\nconst x = 1\n```').skip, true)
  assert.equal(evaluateInstruction('{"a":1,"b":2}').skip, true)

  const zhWithTech = evaluateInstruction('@[conversation:"prev"] /plan 帮我看下这个 API 为什么 token 过期后总是重定向失败？')
  assert.equal(zhWithTech.skip, false)
  assert.equal(zhWithTech.mode, 'zh2en')
  assert.equal(zhWithTech.mixed, false)
  assert.ok(!zhWithTech.text.includes('/plan'))

  const pureEn = evaluateInstruction('Help me check why login always jump back after refresh maybe token expire too fast')
  assert.equal(pureEn.skip, false)
  assert.equal(pureEn.mode, 'en2zh')
  assert.equal(pureEn.mixed, false)

  const mixedEn = evaluateInstruction('Could you check why the connection pool keeps 泄漏 after timeout?')
  assert.equal(mixedEn.skip, false)
  assert.equal(mixedEn.mode, 'en2zh')
  assert.equal(mixedEn.mixed, true)

  assert.equal(evaluateInstruction('帮我看下这个接口为什么超时', { liveCoachMode: 'en2zh' }).skip, true)
  assert.equal(evaluateInstruction('Check why this request failed immediately', { liveCoachMode: 'zh2en' }).skip, true)

  const longCleaned = cleanCoachInstruction('a '.repeat(320))
  assert.ok(longCleaned.length <= 481)
})

test('coach analyzer: forces reasoningEffort off and normalizes zh2en & en2zh responses', async () => {
  const seenOpts = []
  const ctx = makeMockCtx({
    onLlmCall(opts) {
      seenOpts.push(opts)
      if (seenOpts.length === 1) {
        return JSON.stringify({
          summaryZh: '接口偶发超时排查',
          spokenEn: 'Could you check why this endpoint times out **intermittently**?',
          casualEn: 'Could you check why this endpoint times out **intermittently**?',
          highlights: [
            { en: 'times out', zh: '超时' },
            { en: 'Times Out', zh: '重复' },
            { en: 'intermittently', zh: '偶发地' },
          ],
        })
      }
      return JSON.stringify({
        summaryZh: '帮我查一下为什么刷新后登录页总是跳回去，可能是 token 过期太快了。',
        score: 105,
        verdict: '清楚但略中式',
        spokenEn: 'Check why the login page keeps **redirecting** back after a refresh.',
        tip: '这里用 keeps redirecting 比 always jump back 更地道。',
        asrHint: '如果原意是 cache，注意和 catch 的发音区分。',
        highlights: [{ en: 'keeps redirecting', zh: '一直跳转' }],
      })
    },
  })

  const zhRes = await analyzeInstruction(ctx, makeConf(), {
    text: '帮我看下这个接口为什么偶发超时',
    mode: 'zh2en',
  })
  assert.equal(seenOpts[0].reasoningEffort, 'off')
  assert.equal(seenOpts[0].purpose, 'english-gym-coach')
  assert.equal(zhRes.mode, 'zh2en')
  assert.equal(zhRes.casualEn, '') // deduplicated against spokenEn
  assert.equal(zhRes.highlights.length, 2)

  const enRes = await analyzeInstruction(ctx, makeConf(), {
    text: 'Help me check why login always jump back after refresh',
    mode: 'en2zh',
    mixed: false,
  })
  assert.equal(seenOpts[1].reasoningEffort, 'off')
  assert.equal(enRes.score, 100)
  assert.equal(enRes.asrHint, '如果原意是 cache，注意和 catch 的发音区分。')
  assert.ok(enRes.summaryZh.includes('刷新后'))
})

test('coach service: zero retroactive history, real-time session/event, polling fallback, dedup, queue cap, zero pollution', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-coach-svc-'))
  try {
    const settingsSvc = createSettingsService({ dir, conf: makeConf() })
    let llmCalls = 0
    const eventsBySession = {
      'sess-1': [
        { seq: 1, type: 'user/message', data: { content: '帮我看下这个历史旧问题为什么报错' } },
        { seq: 2, type: 'user/message', data: { content: 'Check this old historical message please' } },
      ],
    }
    const ctx = makeMockCtx({
      eventsBySession,
      onLlmCall: async (opts) => {
        llmCalls += 1
        await new Promise((r) => setTimeout(r, 10))
        const promptText = (opts && opts.messages && opts.messages[0] && opts.messages[0].content && opts.messages[0].content[0] && opts.messages[0].content[0].text) || ''
        if (promptText.includes('Chinese work prompt')) {
          return JSON.stringify({
            summaryZh: '查接口超时原因',
            spokenEn: 'Could you check why this **endpoint** is timing out?',
            casualEn: 'Why is this **endpoint** timing out?',
            highlights: [{ en: 'timing out', zh: '超时' }],
          })
        }
        return JSON.stringify({
          summaryZh: '帮我确认一下登录重定向问题。',
          score: 84,
          verdict: '表达清楚',
          spokenEn: 'Help me **verify** why the login redirect happens.',
          tip: '句意清晰，注意单复数。',
          asrHint: '',
          highlights: [{ en: 'verify', zh: '核实' }],
        })
      },
    })

    const coach = createCoachService({
      ctx,
      conf: makeConf(),
      dir,
      getSettings: () => settingsSvc.get().settings,
    })
    const stop = coach.startWatcher()

    // 1. Disabled by default: events are ignored
    ctx.emitSessionEvent({ id: 'sess-1' }, { seq: 3, type: 'user/message', data: { content: '帮我看下为什么构建一直失败' } })
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(llmCalls, 0)
    assert.equal(coach.listEntries().entries.length, 0)

    // 2. Enable liveCoach: existing history in sess-1 must NOT be analyzed retroactively
    const enabled = settingsSvc.update({ liveCoach: true })
    coach.onSettingsChange(enabled.settings)
    coach._pollOnce()
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(llmCalls, 0)

    // 3. New real-time Chinese prompt triggers zh2en
    const newEv = { seq: 4, type: 'user/message', data: { content: '帮我看下这个接口为什么总是超时？' } }
    eventsBySession['sess-1'].push(newEv)
    ctx.emitSessionEvent({ id: 'sess-1' }, newEv)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(llmCalls, 1)

    // Duplicate emission is ignored
    ctx.emitSessionEvent({ id: 'sess-1' }, newEv)
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(llmCalls, 1)

    const list1 = coach.listEntries({ sessionId: 'sess-1', scope: 'session' })
    assert.equal(list1.entries.length, 1)
    assert.equal(list1.entries[0].mode, 'zh2en')
    assert.equal(list1.unread, 1)

    // 4. Verify zero pollution of existing study_log, daily_stats, streak, word_memory
    const state = loadState(dir)
    assert.deepEqual(state.daily, {})
    assert.deepEqual(state.log, {})
    assert.deepEqual(state.wordMemory, {})
    assert.equal(state.streak.count, 0)
    assert.equal(state.totals.answered, 0)

    // 5. Fallback polling path when session/event has not fired on another instance
    const coachPoll = createCoachService({
      ctx,
      conf: makeConf(),
      dir,
      getSettings: () => settingsSvc.get().settings,
    })
    const sseRes = makeMockHttpRes()
    attachMockCoachSse(coachPoll, sseRes, 'sess-1')
    assert.ok(sseRes.body.includes('event: init'))
    eventsBySession['sess-1'].push({
      seq: 5,
      type: 'user/message',
      data: { content: 'Please check why the login page redirects back' },
    })
    coachPoll._pollOnce()
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(llmCalls, 2)
    assert.equal(coachPoll.listEntries().entries.length, 2)
    sseRes.emit('close')
    coachPoll.stopWatcher()

    // 6. Queue cap (max 3) drops oldest pending when flooded
    const slowCtx = makeMockCtx({
      onLlmCall: async (opts) => {
        await new Promise((r) => setTimeout(r, 25))
        const promptText = (opts && opts.messages && opts.messages[0] && opts.messages[0].content && opts.messages[0].content[0] && opts.messages[0].content[0].text) || ''
        return JSON.stringify({ summaryZh: 'ok', spokenEn: promptText.slice(0, 20) + ' **done**.' })
      },
    })
    const coachCap = createCoachService({
      ctx: slowCtx,
      conf: makeConf(),
      dir,
      getSettings: () => settingsSvc.get().settings,
    })
    coachCap.startWatcher()
    for (let i = 1; i <= 5; i += 1) {
      coachCap._handleSessionEvent(
        { id: 'sess-cap' },
        { seq: 100 + i, type: 'user/message', data: { content: `帮我排查第${i}个独立接口超时报错问题` } },
      )
    }
    await new Promise((r) => setTimeout(r, 150))
    const capEntries = coachCap.listEntries({ sessionId: 'sess-cap', scope: 'session' }).entries
    assert.equal(capEntries.length, 4) // 1 active + 3 queued max
    coachCap.stopWatcher()

    stop()
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('coach HTTP routes, SSE push, mark read, delete, and cleanup integration', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-coach-http-'))
  const ctx = makeMockCtx({
    onLlmCall: async () =>
      JSON.stringify({
        summaryZh: '确认数据库连接池是否泄露',
        spokenEn: 'Could you check if there is a connection pool **leak**?',
        casualEn: '',
        highlights: [{ en: 'connection pool leak', zh: '连接池泄露' }],
      }),
  })
  const gym = createEnglishGym(ctx, { dataDir: dir, ...makeConf() })
  const stopWatcher = gym.startCoachWatcher()

  try {
    // 1. Unauthorized fails closed
    const unauth = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('GET', '/api/english-gym/coach/entries'), unauth)
    assert.equal(unauth.statusCode, 401)

    // 2. Enable via /settings
    const peer = { id: 'owner' }
    const setRes = makeMockHttpRes()
    await gym.route.handler(
      makeMockHttpReq('POST', '/api/english-gym/settings', { liveCoach: true, liveCoachMode: 'both' }),
      setRes,
      peer,
    )
    assert.equal(setRes.statusCode, 200)
    const setBody = JSON.parse(setRes.body)
    assert.equal(setBody.settings.liveCoach, true)
    assert.equal(setBody.settings.liveCoachMode, 'both')

    // 3. Connect SSE & emit user/message
    const sseReq = new EventEmitter()
    const sseRes = makeMockHttpRes()
    await gym.route.handler(
      { method: 'GET', url: '/api/english-gym/coach/stream?sessionId=sess-http', headers: { host: '127.0.0.1:60160' }, on: sseReq.on.bind(sseReq) },
      sseRes,
      peer,
    )
    assert.ok(sseRes.body.includes('event: init'))

    ctx.emitSessionEvent(
      { id: 'sess-http' },
      { seq: 1, type: 'user/message', data: { content: '帮我查一下是不是数据库连接池没有释放' } },
    )
    await new Promise((r) => setTimeout(r, 35))
    assert.ok(sseRes.body.includes('event: entry'))

    // 4. List & /state summary
    const listRes = makeMockHttpRes()
    await gym.route.handler(
      makeMockHttpReq('GET', '/api/english-gym/coach/entries?sessionId=sess-http&scope=session'),
      listRes,
      peer,
    )
    const listJson = JSON.parse(listRes.body)
    assert.equal(listJson.entries.length, 1)
    assert.equal(listJson.unread, 1)

    const stateRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('GET', '/api/english-gym/state'), stateRes, peer)
    const stateJson = JSON.parse(stateRes.body)
    assert.equal(stateJson.coach.enabled, true)
    assert.equal(stateJson.coach.unread, 1)

    // 5. Mark read
    const readRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('POST', '/api/english-gym/coach/read', { scope: 'all' }), readRes, peer)
    assert.equal(JSON.parse(readRes.body).unread, 0)

    // 6. Cleanup preview & execute with older entry
    const st = loadState(dir)
    saveState(dir, st)
    const oldDate = new Date(Date.now() - 40 * 86400 * 1000)
    const oldDay = `${oldDate.getFullYear()}-${String(oldDate.getMonth() + 1).padStart(2, '0')}-${String(oldDate.getDate()).padStart(2, '0')}`
    const { insertCoachEntry } = await import('#features/coach/coachRepo.js')
    insertCoachEntry(dir, {
      id: 'coach-old-1',
      sessionId: 'sess-http',
      day: oldDay,
      mode: 'zh2en',
      dedupKey: 'old-key-1',
      originalText: '旧的记录需要按时间清理',
      summaryZh: '旧记录',
      spokenEn: 'This old **entry** should be cleaned.',
      seen: true,
    })

    const preview = previewCleanup(dir, { range: '30d' })
    assert.equal(preview.coachEntries, 1)
    const cleared = executeCleanup(dir, { range: '30d' })
    assert.equal(cleared.removed.coachEntries, 1)

    // 7. Delete remaining entry via HTTP
    const delRes = makeMockHttpRes()
    await gym.route.handler(
      makeMockHttpReq('POST', '/api/english-gym/coach/delete', { id: listJson.entries[0].id }),
      delRes,
      peer,
    )
    assert.equal(JSON.parse(delRes.body).deleted, true)

    sseReq.emit('close')
    sseRes.emit('close')
  } finally {
    stopWatcher()
    gym.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('coach filter: blocks raw un-fenced code, logs, diffs, SQL, CSS, HTML, CLI, and configs', () => {
  const reactSnippetMultiline = [
    "import React, { useEffect, useState } from 'react'",
    "import { clamp, prefersReducedMotion } from './motion.js'",
    '',
    'export function ScoreRing({ score, displayScore }) {',
    '  const clamped = clamp(Number(score) || 0, 0, 100)',
    '  const [drawn, setDrawn] = useState(() => (prefersReducedMotion() ? clamped : 0))',
    '  useEffect(() => {',
    '    if (prefersReducedMotion()) {',
    '      setDrawn(clamped)',
    '      return undefined',
    '    }',
    '    let raf = 0',
    '    raf = requestAnimationFrame(() => {',
    '      setDrawn(clamped)',
    '    })',
    '    return () => cancelAnimationFrame(raf)',
    '  }, [clamped])',
    '  return <div className="eg-ring">{displayScore}</div>',
    '}',
  ].join('\n')

  const reactSnippetSingleLine =
    "import React, { useEffect, useState } from 'react' import { clamp, prefersReducedMotion } from './motion.js' export function ScoreRing({ score, displayScore }) { const clamped = clamp(Number(score) || 0, 0, 100); return drawn }"

  const jsWithChinese = [
    '// 计算分数并限制在 0 到 100 之间',
    'const clampScore = (val) => {',
    "  const label = '当前得分汇总结果'",
    '  return Math.max(0, Math.min(100, val))',
    '}',
  ].join('\n')

  const unclosedFence = [
    '```tsx',
    'export const Widget = ({ title }: { title: string }) => {',
    '  return <section>{title}</section>',
    '}',
  ].join('\n')

  const pythonSnippet = [
    'from dataclasses import dataclass',
    '',
    '# Compute retry delay with exponential backoff',
    '@dataclass',
    'class RetryPolicy:',
    '    max_retries: int = 3',
    '    def next_delay(self, attempt: int) -> float:',
    '        if attempt <= 0:',
    '            return 0.5',
    '        return min(30.0, 2 ** attempt)',
  ].join('\n')

  const goSnippet = [
    'package main',
    '',
    'import "fmt"',
    '',
    'func handleHealth(w http.ResponseWriter, r *http.Request) {',
    '    fmt.Fprintln(w, "ok")',
    '}',
  ].join('\n')

  const rustSnippet = [
    'use std::collections::HashMap;',
    '',
    'pub fn count_words(input: &str) -> HashMap<String, usize> {',
    '    let mut map = HashMap::new();',
    '    map',
    '}',
  ].join('\n')

  const javaSnippet = [
    'package com.example.demo;',
    '',
    '@Service',
    'public class UserService {',
    '    private final UserRepo repo;',
    '    public String findName(Long id) {',
    '        return repo.findById(id).orElse("unknown");',
    '    }',
    '}',
  ].join('\n')

  const cssSnippet = [
    '.eg-pill {',
    '  display: inline-flex;',
    '  align-items: center;',
    '  border-radius: 999px;',
    '  background: var(--eg-bg);',
    '}',
  ].join('\n')

  const htmlSnippet = [
    '<div className="eg-coach-card">',
    '  <header className="eg-coach-head">',
    '    <span>口语伴随复盘卡片</span>',
    '  </header>',
    '</div>',
  ].join('\n')

  const sqlSnippet = [
    'SELECT u.id, u.email, COUNT(o.id) AS total_orders',
    'FROM users u',
    'LEFT JOIN orders o ON o.user_id = u.id',
    "WHERE u.status = 'active'",
    'GROUP BY u.id',
    'ORDER BY total_orders DESC;',
  ].join('\n')

  const cliDollar = '$ npm run build:client && node --test test/*.test.mjs'
  const cliBare = 'git commit -m "fix: filter bare code blocks"'
  const cliShort = 'npm run build:client'
  const envSnippet = ['NODE_ENV=production', 'API_PORT=60160', 'ENABLE_LIVE_COACH=true'].join('\n')

  const diffSnippet = [
    'diff --git a/src/features/coach/filter.js b/src/features/coach/filter.js',
    'index 1111111..2222222 100644',
    '--- a/src/features/coach/filter.js',
    '+++ b/src/features/coach/filter.js',
    '@@ -10,3 +10,4 @@ export function evaluateInstruction(raw) {',
    '   const text = cleanCoachInstruction(raw)',
    '+  if (!text) return { skip: true }',
    '   return { skip: false, text }',
  ].join('\n')

  const stackAndLogs = [
    'TypeError: Cannot read properties of undefined (reading "map")',
    '    at ScoreRing (/app/src/ScoreRing.jsx:18:12)',
    '    at renderWithHooks (/app/node_modules/react-dom/cjs/react-dom.js:14985:18)',
  ].join('\n')

  const pythonTraceback = [
    'Traceback (most recent call last):',
    '  File "/app/main.py", line 42, in handle_request',
    '    return parse_payload(data)',
    'ValueError: invalid literal for int() with base 10',
  ].join('\n')

  const serverLogs = [
    '2026-11-30T13:44:02.120Z INFO  [http] POST /api/english-gym/settings 200 4ms',
    '[WARN] cache miss for session sess-42, retrying upstream',
    '✔ coach filter handles logs cleanly (3.2ms)',
    'ℹ tests 94',
  ].join('\n')

  const httpHeaders = [
    'POST /api/english-gym/coach/read HTTP/1.1',
    'Host: 127.0.0.1:60160',
    'Content-Type: application/json',
    'Authorization: Bearer demo-token',
  ].join('\n')

  const jsonWithChinese = JSON.stringify({
    title: '口语伴随测试配置',
    enabled: true,
    modes: ['中译英', '英译中'],
  }, null, 2)

  const yamlConfig = [
    'service: english-gym',
    'port: 60160',
    'features:',
    '  live_coach: true',
    '  retention: 0.9',
  ].join('\n')

  const blockedSamples = [
    ['react multiline', reactSnippetMultiline],
    ['react single-line', reactSnippetSingleLine],
    ['js with Chinese', jsWithChinese],
    ['unclosed fence', unclosedFence],
    ['python', pythonSnippet],
    ['go', goSnippet],
    ['rust', rustSnippet],
    ['java', javaSnippet],
    ['css', cssSnippet],
    ['html/jsx', htmlSnippet],
    ['sql', sqlSnippet],
    ['cli $', cliDollar],
    ['cli bare', cliBare],
    ['cli short', cliShort],
    ['env', envSnippet],
    ['git diff', diffSnippet],
    ['js stack', stackAndLogs],
    ['python traceback', pythonTraceback],
    ['server logs', serverLogs],
    ['http headers', httpHeaders],
    ['json with Chinese', jsonWithChinese],
    ['yaml config', yamlConfig],
  ]

  for (const [label, sample] of blockedSamples) {
    const res = evaluateInstruction(sample)
    assert.equal(res.skip, true, `expected ${label} to be skipped, got: ${JSON.stringify(res)}`)
    assert.equal(res.reason, 'empty_or_code', `expected empty_or_code for ${label}`)
  }
})

test('coach filter: strips pasted bare code/logs from mixed prompts and preserves natural language', () => {
  const zhWithCode = [
    '帮我看下这个组件为什么首次渲染没有动画效果？',
    '',
    "import React, { useEffect, useState } from 'react'",
    'export function ScoreRing({ score }) {',
    '  const [drawn, setDrawn] = useState(0)',
    '  return <div>{drawn}</div>',
    '}',
  ].join('\n')
  const zhRes = evaluateInstruction(zhWithCode)
  assert.equal(zhRes.skip, false)
  assert.equal(zhRes.mode, 'zh2en')
  assert.equal(zhRes.text, '帮我看下这个组件为什么首次渲染没有动画效果？')

  const enWithStack = [
    'Why does this component throw a runtime error right after login?',
    'TypeError: Cannot read properties of undefined (reading "token")',
    '    at AuthProvider (/app/src/auth.jsx:14:9)',
  ].join('\n')
  const enStackRes = evaluateInstruction(enWithStack)
  assert.equal(enStackRes.skip, false)
  assert.equal(enStackRes.mode, 'en2zh')
  assert.equal(enStackRes.text, 'Why does this component throw a runtime error right after login?')

  const enWithSql = [
    'Could you optimize this slow query before we release?',
    'SELECT id, email FROM users WHERE active = 1 ORDER BY created_at DESC;',
  ].join('\n')
  const enSqlRes = evaluateInstruction(enWithSql)
  assert.equal(enSqlRes.skip, false)
  assert.equal(enSqlRes.mode, 'en2zh')
  assert.equal(enSqlRes.text, 'Could you optimize this slow query before we release?')

  const zhWithDiff = [
    '看看这段补丁会不会影响原有接口兼容性。',
    'diff --git a/src/host/plugin.js b/src/host/plugin.js',
    '--- a/src/host/plugin.js',
    '+++ b/src/host/plugin.js',
    '@@ -40,2 +40,3 @@ function summarize(state) {',
    '+  const extra = true',
  ].join('\n')
  const zhDiffRes = evaluateInstruction(zhWithDiff)
  assert.equal(zhDiffRes.skip, false)
  assert.equal(zhDiffRes.mode, 'zh2en')
  assert.equal(zhDiffRes.text, '看看这段补丁会不会影响原有接口兼容性。')
})

test('coach filter: spares natural developer spoken English and Chinese containing technical terms', () => {
  const spokenSamples = [
    {
      text: 'Why does ScoreRing call prefersReducedMotion inside useEffect?',
      mode: 'en2zh',
      mixed: false,
    },
    {
      text: 'Please check if EnglishGymPill updates when reviewCount changes.',
      mode: 'en2zh',
      mixed: false,
    },
    {
      text: 'Return the cached response if the upstream service times out.',
      mode: 'en2zh',
      mixed: false,
    },
    {
      text: 'Export the monthly report after filtering out inactive accounts.',
      mode: 'en2zh',
      mixed: false,
    },
    {
      text: 'Select the target folder from the sidebar before starting the build.',
      mode: 'en2zh',
      mixed: false,
    },
    {
      text: 'Import the updated word bank from the settings panel first.',
      mode: 'en2zh',
      mixed: false,
    },
    {
      text: 'For example: we could adjust border-radius so the pill looks cleaner.',
      mode: 'en2zh',
      mixed: false,
    },
    {
      text: 'npm run build fails because esbuild crashes inside the sandbox.',
      mode: 'en2zh',
      mixed: false,
    },
    {
      text: 'Note: check why the websocket reconnects twice on startup.',
      mode: 'en2zh',
      mixed: false,
    },
    {
      text: '请帮我查一下为什么 ScoreRing 在减少动效开启时还是会闪烁？',
      mode: 'zh2en',
      mixed: false,
    },
    {
      text: 'Could you help me check why the 词库关联 retry logic runs twice?',
      mode: 'en2zh',
      mixed: true,
    },
  ]

  for (const item of spokenSamples) {
    const res = evaluateInstruction(item.text)
    assert.equal(res.skip, false, `expected spoken prompt not to be skipped: ${item.text} (got ${JSON.stringify(res)})`)
    assert.equal(res.mode, item.mode, `mode mismatch for: ${item.text}`)
    assert.equal(res.mixed, item.mixed, `mixed mismatch for: ${item.text}`)
  }
})

test('coach service: ignores bare pasted code without invoking LLM or creating entries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-coach-code-'))
  let stop = () => {}
  try {
    const settingsSvc = createSettingsService({ dir, conf: makeConf() })
    const enabled = settingsSvc.update({ liveCoach: true })
    let llmCalls = 0
    const ctx = makeMockCtx({
      onLlmCall: async () => {
        llmCalls += 1
        return '{"summaryZh":"不应调用","spokenEn":"Should not run."}'
      },
    })
    const coach = createCoachService({
      ctx,
      conf: makeConf(),
      dir,
      getSettings: () => settingsSvc.get().settings,
    })
    stop = coach.startWatcher()
    coach.onSettingsChange(enabled.settings)

    const bareReact = [
      "import React, { useEffect, useState } from 'react'",
      "import { clamp, prefersReducedMotion } from './motion.js'",
      'export function ScoreRing({ score, displayScore }) {',
      '  const clamped = clamp(Number(score) || 0, 0, 100)',
      '  return <div>{clamped}</div>',
      '}',
    ].join('\n')

    ctx.emitSessionEvent({ id: 'sess-code' }, { seq: 1, type: 'user/message', data: { content: bareReact } })
    await new Promise((r) => setTimeout(r, 40))

    assert.equal(llmCalls, 0)
    assert.equal(coach.listEntries({ sessionId: 'sess-code', scope: 'session' }).entries.length, 0)
  } finally {
    stop()
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('coach service: cold session hydration, sessionQuery seeding, historical timestamp, and cross-restart dedup never analyze old messages', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-coach-cold-'))
  try {
    const settingsSvc = createSettingsService({ dir, conf: makeConf() })
    settingsSvc.update({ liveCoach: true })

    // 1. Cold session: sessions.get(sid) returns null at attachSse, then hydrates with 3 historical messages
    let llmCalls = 0
    const eventsBySession = {}
    const ctx1 = makeMockCtx({
      eventsBySession,
      onLlmCall: async () => {
        llmCalls += 1
        return JSON.stringify({
          summaryZh: '新消息分析',
          spokenEn: 'Let us **check** this new message.',
        })
      },
    })

    const coach1 = createCoachService({
      ctx: ctx1,
      conf: makeConf(),
      dir,
      getSettings: () => settingsSvc.get().settings,
    })
    const stop1 = coach1.startWatcher()
    const sse1 = makeMockHttpRes()
    attachMockCoachSse(coach1, sse1, 'sess-cold')

    // Hydrate cold session history AFTER attachSse
    eventsBySession['sess-cold'] = [
      { seq: 1, type: 'user/message', data: { content: '帮我看下昨天那个登录报错怎么回事' } },
      { seq: 2, type: 'assistant/message', data: { message: { content: '好的，我看一下。' } } },
      { seq: 3, type: 'user/message', data: { content: '顺便把连接池超时配置也检查一下' } },
    ]
    coach1._pollOnce()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(llmCalls, 0, 'hydrating cold session history must not trigger LLM')

    // Subsequent brand-new message DOES trigger LLM
    eventsBySession['sess-cold'].push({ seq: 4, type: 'user/message', data: { content: '再帮我看下为什么刷新后页面空白' } })
    coach1._pollOnce()
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(llmCalls, 1)

    sse1.emit('close')
    stop1()

    // 2. Async hydration with sessionQuery.readSurface when sessions.get(sid) starts empty []
    let llmCalls2 = 0
    const eventsBySession2 = { 'sess-sq': [] }
    const persistedEvents = [
      { seq: 1, type: 'user/message', data: { content: '帮我查一下数据库索引为什么没有命中' } },
      { seq: 2, type: 'user/message', data: { content: '顺便看下慢查询日志里的这条语句' } },
    ]
    const ctx2 = {
      ...makeMockCtx({
        eventsBySession: eventsBySession2,
        onLlmCall: async () => {
          llmCalls2 += 1
          return JSON.stringify({ summaryZh: '新指令', spokenEn: 'Check the **query** plan.' })
        },
      }),
      get(name) {
        if (name === 'sessionQuery') {
          return {
            async readSurface(id) {
              assert.equal(id, 'sess-sq')
              await new Promise((r) => setTimeout(r, 10))
              return { events: persistedEvents }
            },
          }
        }
        return makeMockCtx({
          eventsBySession: eventsBySession2,
          onLlmCall: async () => {
            llmCalls2 += 1
            return JSON.stringify({ summaryZh: '新指令', spokenEn: 'Check the **query** plan.' })
          },
        }).get(name)
      },
    }

    const coach2 = createCoachService({
      ctx: ctx2,
      conf: makeConf(),
      dir,
      getSettings: () => settingsSvc.get().settings,
    })
    const stop2 = coach2.startWatcher()
    const sse2 = makeMockHttpRes()
    attachMockCoachSse(coach2, sse2, 'sess-sq')
    await new Promise((r) => setTimeout(r, 25))
    eventsBySession2['sess-sq'].push(...persistedEvents)
    coach2._pollOnce()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(llmCalls2, 0, 'sessionQuery-seeded history must not trigger LLM after hydration')

    eventsBySession2['sess-sq'].push({ seq: 3, type: 'user/message', data: { content: '现在帮我看下最新报错堆栈' } })
    coach2._pollOnce()
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(llmCalls2, 1)

    // 3. Historical timestamp guard on session/event
    coach2._handleSessionEvent(
      { id: 'sess-sq' },
      {
        seq: 99,
        type: 'user/message',
        timestamp: Date.now() - 60_000,
        data: { content: '这是一条一分钟前的历史遗留消息，不应该被分析' },
      },
    )
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(llmCalls2, 1, 'historical timestamp event must be ignored')

    sse2.emit('close')
    stop2()

    // 4. Cross-restart SQLite dedup_key guard
    let llmCalls3 = 0
    const ctx3 = makeMockCtx({
      onLlmCall: async () => {
        llmCalls3 += 1
        return JSON.stringify({ summaryZh: '重复', spokenEn: 'Duplicate.' })
      },
    })
    const coach3 = createCoachService({
      ctx: ctx3,
      conf: makeConf(),
      dir,
      getSettings: () => settingsSvc.get().settings,
    })
    const stop3 = coach3.startWatcher()
    // Re-emit exact same seq 4 from sess-cold across a simulated restart
    coach3._handleSessionEvent(
      { id: 'sess-cold' },
      { seq: 4, type: 'user/message', data: { content: '再帮我看下为什么刷新后页面空白' } },
    )
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(llmCalls3, 0, 'already-persisted dedupKey must skip LLM on fresh restart')
    stop3()
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('coach session isolation: session-scoped entries, /state, /coach/read, and SSE never leak another session latest', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-coach-iso-'))
  const ctx = makeMockCtx({
    onLlmCall: async () =>
      JSON.stringify({
        summaryZh: '请检查接口超时原因',
        spokenEn: 'Could you check why the endpoint **times out**?',
        casualEn: 'Can you see why this endpoint is timing out?',
        highlights: [{ en: 'times out', zh: '超时' }],
      }),
  })
  const gym = createEnglishGym(ctx, { dataDir: dir, ...makeConf() })
  const stopWatcher = gym.startCoachWatcher()
  const peer = { id: 'owner' }
  const sseReqs = []
  const sseRess = []

  try {
    const setRes = makeMockHttpRes()
    await gym.route.handler(
      makeMockHttpReq('POST', '/api/english-gym/settings', { liveCoach: true, liveCoachMode: 'both' }),
      setRes,
      peer,
    )
    assert.equal(setRes.statusCode, 200)

    // 1. Produce one unread entry in session s1
    ctx.emitSessionEvent(
      { id: 's1' },
      { seq: 1, type: 'user/message', data: { content: '帮我查一下接口为什么会超时' } },
    )
    await new Promise((r) => setTimeout(r, 40))

    // 2. Session-scoped list on empty s2 must return latest=null and unread=0
    const scopedS2Res = makeMockHttpRes()
    await gym.route.handler(
      makeMockHttpReq('GET', '/api/english-gym/coach/entries?scope=session&sessionId=s2'),
      scopedS2Res,
      peer,
    )
    const scopedS2 = JSON.parse(scopedS2Res.body)
    assert.equal(scopedS2.entries.length, 0)
    assert.equal(scopedS2.unread, 0)
    assert.equal(scopedS2.latest, null)

    // 3. scope=all with sessionId=s2 must still return global entries/unread/latest
    const allWithS2Res = makeMockHttpRes()
    await gym.route.handler(
      makeMockHttpReq('GET', '/api/english-gym/coach/entries?scope=all&sessionId=s2'),
      allWithS2Res,
      peer,
    )
    const allWithS2 = JSON.parse(allWithS2Res.body)
    assert.equal(allWithS2.entries.length, 1)
    assert.equal(allWithS2.unread, 1)
    assert.equal(allWithS2.latest.sessionId, 's1')

    // 4. /state with sessionId=s2 vs sessionId=s1 vs global
    const stateS2Res = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('GET', '/api/english-gym/state?sessionId=s2'), stateS2Res, peer)
    const stateS2 = JSON.parse(stateS2Res.body)
    assert.equal(stateS2.coach.unread, 0)
    assert.equal(stateS2.coach.latest, null)

    const stateS1Res = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('GET', '/api/english-gym/state?sessionId=s1'), stateS1Res, peer)
    const stateS1 = JSON.parse(stateS1Res.body)
    assert.equal(stateS1.coach.unread, 1)
    assert.equal(stateS1.coach.latest.sessionId, 's1')

    const stateGlobalRes = makeMockHttpRes()
    await gym.route.handler(makeMockHttpReq('GET', '/api/english-gym/state'), stateGlobalRes, peer)
    const stateGlobal = JSON.parse(stateGlobalRes.body)
    assert.equal(stateGlobal.coach.unread, 1)
    assert.equal(stateGlobal.coach.latest.sessionId, 's1')

    // 5. Scoped /coach/read on s2 returns unread=0 and latest=null
    const readS2Res = makeMockHttpRes()
    await gym.route.handler(
      makeMockHttpReq('POST', '/api/english-gym/coach/read', { scope: 'session', sessionId: 's2' }),
      readS2Res,
      peer,
    )
    const readS2 = JSON.parse(readS2Res.body)
    assert.equal(readS2.changed, 0)
    assert.equal(readS2.unread, 0)
    assert.equal(readS2.latest, null)

    // 6. Dual SSE streams: s2 init has unread=0/latest=null and never receives s1 live events
    const sseReq1 = new EventEmitter()
    const sseRes1 = makeMockHttpRes()
    const sseReq2 = new EventEmitter()
    const sseRes2 = makeMockHttpRes()
    sseReqs.push(sseReq1, sseReq2)
    sseRess.push(sseRes1, sseRes2)

    await gym.route.handler(
      { method: 'GET', url: '/api/english-gym/coach/stream?sessionId=s1', headers: { host: '127.0.0.1:60160' }, on: sseReq1.on.bind(sseReq1) },
      sseRes1,
      peer,
    )
    await gym.route.handler(
      { method: 'GET', url: '/api/english-gym/coach/stream?sessionId=s2', headers: { host: '127.0.0.1:60160' }, on: sseReq2.on.bind(sseReq2) },
      sseRes2,
      peer,
    )
    assert.ok(sseRes1.body.includes('"unread":1'))
    assert.ok(sseRes2.body.includes('"unread":0'))
    assert.ok(sseRes2.body.includes('"latest":null'))
    const s2AfterInitLen = sseRes2.body.length

    ctx.emitSessionEvent(
      { id: 's1' },
      { seq: 2, type: 'user/message', data: { content: '再帮我看一下数据库连接池配置' } },
    )
    await new Promise((r) => setTimeout(r, 40))

    assert.ok(sseRes1.body.includes('event: entry'))
    const s2Delta = sseRes2.body.slice(s2AfterInitLen)
    assert.equal(s2Delta.includes('event: entry'), false, 's2 stream must not receive s1 entry events')
    assert.equal(s2Delta.includes('event: analyzing'), false, 's2 stream must not receive s1 analyzing events')
  } finally {
    for (const r of sseReqs) r.emit('close')
    for (const r of sseRess) r.emit('close')
    stopWatcher()
    gym.close()
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
