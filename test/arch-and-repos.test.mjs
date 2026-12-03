import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkArchitecture } from '../scripts/check-arch.mjs'
import { closeDb } from '#core/db.js'
import { upsertStudyLog } from '#features/activity/activityRepo.js'
import { createSettingsService } from '#features/settings/settingsService.js'
import { getWordMemory, upsertWordMemory } from '#features/word/wordRepo.js'
import { createSseHub } from '#host/sseHub.js'

function makeMockSseReqRes() {
  const req = new EventEmitter()
  const chunks = []
  const headers = {}
  const res = new EventEmitter()
  res.statusCode = null
  res.writableEnded = false
  res.destroyed = false
  res.setHeader = (k, v) => {
    headers[String(k).toLowerCase()] = v
  }
  res.write = (chunk) => {
    chunks.push(String(chunk))
    return true
  }
  res.end = () => {
    res.writableEnded = true
  }
  return {
    req,
    res,
    headers,
    getOutput: () => chunks.join(''),
  }
}

test('architecture boundaries and dependency graph pass without cycles or violations', () => {
  const { fileCount, violations } = checkArchitecture()
  assert.ok(fileCount > 40, `expected >40 modules, got ${fileCount}`)
  assert.deepEqual(violations, [])
})

test('incremental settings writes preserve concurrent word_memory and study_log rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-arch-'))
  try {
    const settingsSvc = createSettingsService({ dir })
    settingsSvc.update({ confetti: false, reportLevel: 'C1' })

    const mem = {
      word: 'abandon',
      meaning: '放弃',
      due: '2026-12-10T00:00:00.000Z',
      stability: 3.5,
      difficulty: 4.2,
      reps: 2,
      lapses: 0,
      state: 'review',
      lastReview: '2026-12-02T00:00:00.000Z',
      mastered: false,
    }
    upsertWordMemory(dir, 'abandon', mem)
    upsertStudyLog(dir, '2026-12-02', 'words', { en: 'abandon', zh: '放弃', ok: true, bankId: 'builtin' })

    // A subsequent settings mutation must not rewrite or clobber unrelated tables.
    const saved = settingsSvc.update({ topicId: 'software' })
    assert.equal(saved.settings.topicId, 'software')
    assert.equal(saved.settings.reportLevel, 'C1')
    assert.equal(saved.settings.confetti, false)

    const persistedMem = getWordMemory(dir, 'abandon')
    assert.ok(persistedMem)
    assert.equal(persistedMem.stability, 3.5)
    assert.equal(persistedMem.reps, 2)
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('createSseHub attaches clients, broadcasts events, invokes onDisconnect, and cleans up', () => {
  const disconnects = []
  const hub = createSseHub({ heartbeatMs: 60_000 })

  const c1 = makeMockSseReqRes()
  const c2 = makeMockSseReqRes()
  hub.attach(c1.req, c1.res, {
    initialEvent: 'init',
    initialData: { ok: true, id: 1 },
    meta: { sessionId: 's1' },
    onDisconnect: () => disconnects.push(1),
  })
  hub.attach(c2.req, c2.res, {
    initialEvent: 'init',
    initialData: { ok: true, id: 2 },
    meta: { sessionId: 's2' },
    onDisconnect: () => disconnects.push(2),
  })

  assert.equal(hub.size(), 2)
  assert.equal(c1.res.statusCode, 200)
  assert.match(c1.getOutput(), /event: init\ndata: \{"ok":true,"id":1\}\n\n/)

  hub.broadcast('entry', { text: 'hello' })
  assert.match(c1.getOutput(), /event: entry\ndata: \{"text":"hello"\}\n\n/)
  assert.match(c2.getOutput(), /event: entry\ndata: \{"text":"hello"\}\n\n/)

  hub.broadcast('scoped', (meta) => (meta && meta.sessionId === 's1' ? { only: 's1' } : undefined))
  assert.match(c1.getOutput(), /event: scoped\ndata: \{"only":"s1"\}\n\n/)
  assert.equal(c2.getOutput().includes('event: scoped'), false)

  c1.req.emit('close')
  assert.equal(hub.size(), 1)
  assert.deepEqual(disconnects, [1])

  hub.close()
  assert.equal(hub.size(), 0)
  assert.equal(c2.res.writableEnded, true)
  assert.deepEqual(disconnects, [1, 2])
})

test('client.js renders Pill and all 6 Board tabs in an isolated VM without global React or ReferenceErrors', () => {
  const bundleCode = fs.readFileSync(path.resolve('client.js'), 'utf8')
  assert.equal(/\bReact\./.test(bundleCode), false, 'client.js must not contain bare React.* references')

  let loadedModule = null
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    Fragment: Symbol('Fragment'),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useReducer: (_r, init) => [init, () => {}],
  }

  function walkRender(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 30) return
    if (Array.isArray(node)) {
      for (const child of node) walkRender(child, depth)
      return
    }
    if (typeof node.type === 'function') {
      walkRender(node.type(node.props || {}), depth + 1)
      return
    }
    if (node.props && node.props.children) {
      walkRender(node.props.children, depth + 1)
    }
  }

  const ctx = vm.createContext({
    window: {
      __ModuleLoader__: { load(def) { loadedModule = def } },
      addEventListener() {},
      removeEventListener() {},
      innerWidth: 1200,
      innerHeight: 800,
      matchMedia: () => ({ matches: false }),
    },
    document: {
      getElementById: () => null,
      createElement: () => ({ setAttribute() {}, style: {} }),
      head: { appendChild() {} },
      body: { appendChild() {}, removeChild() {} },
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      visibilityState: 'visible',
    },
    navigator: {},
    localStorage: { getItem: () => null, setItem() {} },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    AbortController,
    URLSearchParams,
    TextDecoder,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Set,
    Map,
    RegExp,
    Error,
    Promise,
    encodeURIComponent,
    decodeURIComponent,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
  })

  vm.runInContext(bundleCode, ctx)
  assert.ok(loadedModule && typeof loadedModule.factory === 'function')
  const clientExports = loadedModule.factory((id) => {
    if (id === 'react') return mockReact
    throw new Error(`Unexpected external require: ${id}`)
  })

  const components = []
  clientExports.apply({
    slots: {
      inject(_, fn) { fn() },
      register(meta, comp) { components.push({ slot: meta.name, comp }) },
    },
  })

  const pill = components.find((c) => c.comp.name === 'EnglishGymPill')
  const board = components.find((c) => c.comp.name === 'EnglishGymBoard')
  assert.ok(pill && board)

  walkRender(pill.comp({ sessionId: 's1' }))

  const scenarios = [
    { tab: 'word', dashView: 'heatmap' },
    { tab: 'drill', dashView: 'heatmap' },
    { tab: 'coach', dashView: 'heatmap' },
    { tab: 'report', dashView: 'heatmap' },
    { tab: 'dashboard', dashView: 'heatmap' },
    { tab: 'dashboard', dashView: 'weekly' },
    { tab: 'settings', dashView: 'heatmap' },
  ]
  for (const { tab, dashView } of scenarios) {
    let idx = 0
    mockReact.useState = (init) => {
      const callIdx = idx++
      const val = typeof init === 'function' ? init() : init
      if (val === 'word') return [tab, () => {}]
      if (callIdx === 1 && val === false) return [true, () => {}] // mounted = true
      if (tab === 'dashboard' && val === 'heatmap') return [dashView, () => {}]
      if ((tab === 'dashboard' || tab === 'settings') && val === true) return [false, () => {}] // loading = false
      return [val, () => {}]
    }
    walkRender(board.comp({}))
  }
})
