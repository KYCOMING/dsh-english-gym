import crypto from 'node:crypto'
import { dayKey } from '#core/date.js'
import { getLiveSessionEvents, hasSessionQuery, listLiveSessionIds, readPersistedSessionEvents } from '#core/session.js'
import { analyzeInstruction } from './coachAnalyze.js'
import { evaluateInstruction, extractUserMessageText } from './coachFilter.js'
import {
  clearCoachEntries,
  countUnreadCoachEntries,
  deleteCoachEntry,
  getCoachEntrySessionId,
  getLatestCoachEntry,
  hasCoachDedupKey,
  insertCoachEntry,
  listCoachEntries,
  markCoachEntriesRead,
} from './coachRepo.js'

const MAX_QUEUE_SIZE = 3
const RECENT_DEDUP_MS = 15_000
const FALLBACK_POLL_MS = 2_500
const MAX_WATERMARK_SESSIONS = 64
const MAX_SEEN_KEYS_PER_SESSION = 500

function isModeAllowed(taskMode, liveCoachMode) {
  return !liveCoachMode || liveCoachMode === 'both' || taskMode === liveCoachMode
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16)
}

function eventIdentifier(event, fallbackIndex) {
  if (event && event.seq !== undefined && event.seq !== null) return `seq:${event.seq}`
  if (event && typeof event.id === 'string' && event.id) return `id:${event.id}`
  if (fallbackIndex !== undefined && fallbackIndex !== null) return `idx:${fallbackIndex}`
  return `ts:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
}

function extractEventTimestampMs(event) {
  if (!event || typeof event !== 'object') return null
  const candidates = [
    event.timestamp,
    event.ts,
    event.createdAt,
    event.at,
    event.data && event.data.timestamp,
    event.data && event.data.createdAt,
  ]
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      if (val >= 1e12) return val
      if (val > 1e9) return val * 1000
    } else if (typeof val === 'string' && val.trim()) {
      const parsed = Date.parse(val)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

function resolveSessionArg(arg1, arg2) {
  if (arg2 && typeof arg2 === 'object') {
    const sid = (arg1 && (arg1.id || arg1.sessionId)) || arg2.sessionId || ''
    return { sessionId: String(sid || ''), event: arg2 }
  }
  if (arg1 && typeof arg1 === 'object' && arg1.event && typeof arg1.event === 'object') {
    const sid = (arg1.session && (arg1.session.id || arg1.session.sessionId)) || arg1.sessionId || arg1.event.sessionId || ''
    return { sessionId: String(sid || ''), event: arg1.event }
  }
  if (arg1 && typeof arg1 === 'object' && arg1.type) {
    return { sessionId: String(arg1.sessionId || ''), event: arg1 }
  }
  return { sessionId: '', event: null }
}

/**
 * Live spoken-instruction coach domain service:
 * - Zero retroactive history analysis (uses per-session watermarks)
 * - Dual event capture: primary `ctx.on('session/event')` + fallback active-session poll
 * - Serial bounded LLM queue (`concurrency = 1`, `maxQueue = 3`)
 * - Pure event emitter (`subscribe(fn)`) decoupled from HTTP/SSE transport
 */
export function createCoachService({ ctx, conf, dir, getSettings, shouldIgnoreSession }) {
  const watermarks = new Map() // sessionId -> { count: number, seenKeys: Set<string> }
  const seedingSessions = new Set() // sessionIds currently awaiting cold sessionQuery seeding
  const persistedChecked = new Set() // sessionIds already seeded from sessionQuery
  const recentHashes = new Map() // `${sessionId}\0${hash}` -> ts
  const activeSessions = new Map() // sessionId -> refCount of connected observers
  const listeners = new Set() // (eventName, payload) => void
  const queue = []

  let trackedClients = 0
  let running = false
  let activeAbort = null
  let activePreview = null
  let closed = false
  let watcherDisposer = null
  let sessionEventOff = null
  let nativeEventsSeen = false
  let pollTimer = null
  let watchFloorMs = Date.now()
  let lastKnownEnabled = false
  let lastKnownMode = 'both'

  function emit(eventName, payload) {
    for (const fn of Array.from(listeners)) {
      try {
        fn(eventName, payload)
      } catch {
        /* listener errors must not break coach queue */
      }
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function isHistoricalEvent(event) {
    const ts = extractEventTimestampMs(event)
    return Number.isFinite(ts) && ts < watchFloorMs - 2_000
  }

  function readSettings() {
    try {
      const s = typeof getSettings === 'function' ? getSettings() : null
      return {
        liveCoach: Boolean(s && s.liveCoach === true),
        liveCoachMode: (s && s.liveCoachMode) || 'both',
      }
    } catch {
      return { liveCoach: false, liveCoachMode: 'both' }
    }
  }

  function ensureWatermark(sessionId) {
    let wm = watermarks.get(sessionId)
    if (!wm) {
      wm = { count: 0, seenKeys: new Set() }
      watermarks.set(sessionId, wm)
      pruneWatermarks()
    }
    return wm
  }

  function rememberSeenKey(wm, key) {
    if (!wm || !key) return
    if (wm.seenKeys.has(key)) {
      wm.seenKeys.delete(key)
    }
    wm.seenKeys.add(key)
    while (wm.seenKeys.size > MAX_SEEN_KEYS_PER_SESSION) {
      const oldest = wm.seenKeys.values().next().value
      if (oldest === undefined) break
      wm.seenKeys.delete(oldest)
    }
  }

  function pruneWatermarks() {
    if (watermarks.size <= MAX_WATERMARK_SESSIONS) return
    for (const sid of Array.from(watermarks.keys())) {
      if (watermarks.size <= MAX_WATERMARK_SESSIONS) break
      if (activeSessions.has(sid)) continue
      watermarks.delete(sid)
      persistedChecked.delete(sid)
    }
  }

  function seedSessionWatermark(sessionId, forceReset = false) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!sid) return false
    if (!forceReset && watermarks.has(sid)) return true
    const events = getLiveSessionEvents(ctx, sid)
    if (!events) {
      // Cold/unloaded session: do NOT create a zero-count watermark, otherwise
      // hydrating history later would look like newly arrived live messages.
      if (forceReset) watermarks.delete(sid)
      return false
    }
    const wm = { count: events.length, seenKeys: new Set() }
    const startIdx = Math.max(0, events.length - MAX_SEEN_KEYS_PER_SESSION)
    for (let i = startIdx; i < events.length; i += 1) {
      rememberSeenKey(wm, eventIdentifier(events[i], i))
    }
    watermarks.set(sid, wm)
    pruneWatermarks()
    return true
  }

  function seedFromSessionQuery(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!sid || closed || persistedChecked.has(sid) || seedingSessions.has(sid)) return
    if (!hasSessionQuery(ctx)) return

    seedingSessions.add(sid)
    readPersistedSessionEvents(ctx, sid)
      .then((events) => {
        if (closed || !events || events.length === 0) return
        const prev = watermarks.get(sid)
        const wm = prev || { count: 0, seenKeys: new Set() }
        wm.count = Math.max(wm.count, events.length)
        const startIdx = Math.max(0, events.length - MAX_SEEN_KEYS_PER_SESSION)
        for (let i = startIdx; i < events.length; i += 1) {
          rememberSeenKey(wm, eventIdentifier(events[i], i))
        }
        watermarks.set(sid, wm)
        pruneWatermarks()
      })
      .catch(() => {
        /* ignore unavailable sessionQuery */
      })
      .finally(() => {
        seedingSessions.delete(sid)
        persistedChecked.add(sid)
      })
  }

  function seedAllKnownSessions(forceReset = false) {
    for (const sid of activeSessions.keys()) {
      seedSessionWatermark(sid, forceReset)
    }
    for (const sid of listLiveSessionIds(ctx)) {
      seedSessionWatermark(sid, forceReset)
    }
  }

  function stopPollTimer() {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function pollOnce() {
    if (closed || nativeEventsSeen) {
      stopPollTimer()
      return
    }
    const settings = readSettings()
    if (!settings.liveCoach) return
    for (const sid of activeSessions.keys()) {
      if (seedingSessions.has(sid)) continue
      if (!watermarks.has(sid)) {
        seedSessionWatermark(sid, true)
        continue
      }
      const events = getLiveSessionEvents(ctx, sid)
      if (!events) continue
      const wm = ensureWatermark(sid)
      if (events.length < wm.count) {
        seedSessionWatermark(sid, true)
        continue
      }
      if (wm.count === 0 && events.length > 1) {
        let userMsgCount = 0
        for (let i = 0; i < events.length; i += 1) {
          if (events[i] && events[i].type === 'user/message') userMsgCount += 1
        }
        if (userMsgCount >= 2) {
          seedSessionWatermark(sid, true)
          continue
        }
      }
      for (let i = wm.count; i < events.length; i += 1) {
        const ev = events[i]
        const evKey = eventIdentifier(ev, i)
        if (wm.seenKeys.has(evKey)) continue
        rememberSeenKey(wm, evKey)
        if (isHistoricalEvent(ev)) continue
        enqueueEvent(sid, ev, i)
      }
      wm.count = events.length
    }
  }

  function ensureFallbackPoll() {
    if (closed || nativeEventsSeen || pollTimer || trackedClients === 0) return
    if (!readSettings().liveCoach) return
    pollTimer = setInterval(pollOnce, FALLBACK_POLL_MS)
    if (typeof pollTimer.unref === 'function') pollTimer.unref()
  }

  function pruneRecentHashes(now) {
    for (const [k, ts] of recentHashes.entries()) {
      if (now - ts > RECENT_DEDUP_MS) recentHashes.delete(k)
    }
  }

  function enqueueEvent(sessionId, event, fallbackIndex) {
    if (closed) return false
    if (typeof shouldIgnoreSession === 'function' && sessionId && shouldIgnoreSession(sessionId)) {
      return false
    }
    if (isHistoricalEvent(event)) return false
    const settings = readSettings()
    if (!settings.liveCoach) return false

    const rawText = extractUserMessageText(event)
    if (!rawText) return false

    const evalRes = evaluateInstruction(rawText, { liveCoachMode: settings.liveCoachMode })
    if (evalRes.skip) return false

    const textHash = hashText(evalRes.text)
    const now = Date.now()
    pruneRecentHashes(now)
    const recentKey = `${sessionId || ''}\0${textHash}`
    if (recentHashes.has(recentKey)) return false
    recentHashes.set(recentKey, now)

    const evId = eventIdentifier(event, fallbackIndex)
    const dedupKey = `${sessionId || 'global'}:${evId}:${textHash}`
    if (hasCoachDedupKey(dir, dedupKey)) return false

    if (queue.length >= MAX_QUEUE_SIZE) {
      queue.shift()
    }
    queue.push({
      sessionId: sessionId || '',
      dedupKey,
      originalText: evalRes.text,
      mode: evalRes.mode,
      mixed: evalRes.mixed,
    })

    drainQueue()
    return true
  }

  async function drainQueue() {
    if (running || closed) return
    running = true
    let lastSessionId = ''
    try {
      while (queue.length > 0 && !closed) {
        const settings = readSettings()
        if (!settings.liveCoach) {
          queue.length = 0
          break
        }
        const task = queue.shift()
        if (!task) continue
        if (!isModeAllowed(task.mode, settings.liveCoachMode)) continue
        lastSessionId = task.sessionId || ''

        activePreview = { sessionId: task.sessionId, mode: task.mode }
        emit('analyzing', { analyzing: true, sessionId: task.sessionId, mode: task.mode })

        const ac = new AbortController()
        activeAbort = ac
        try {
          const result = await analyzeInstruction(ctx, conf, {
            text: task.originalText,
            mode: task.mode,
            mixed: task.mixed,
            signal: ac.signal,
          })
          const latestSettings = readSettings()
          if (
            closed ||
            ac.signal.aborted ||
            !latestSettings.liveCoach ||
            !isModeAllowed(task.mode, latestSettings.liveCoachMode)
          ) {
            continue
          }

          const createdAt = new Date().toISOString()
          const inserted = insertCoachEntry(dir, {
            id: `coach-${crypto.randomUUID()}`,
            sessionId: task.sessionId,
            day: dayKey(),
            mode: result.mode,
            mixed: result.mixed,
            dedupKey: task.dedupKey,
            originalText: task.originalText,
            summaryZh: result.summaryZh,
            spokenEn: result.spokenEn,
            casualEn: result.casualEn,
            score: result.score,
            verdict: result.verdict,
            tip: result.tip,
            asrHint: result.asrHint,
            highlights: result.highlights,
            seen: false,
            createdAt,
          })

          if (inserted) {
            const target = resolveSummaryScope(task.sessionId)
            const unread = countUnreadCoachEntries(dir, target)
            const latest = getLatestCoachEntry(dir, target) || inserted
            emit('entry', { entry: inserted, sessionId: task.sessionId || '', unread, latest })
          }
        } catch (err) {
          if (!ac.signal.aborted) {
            console.warn('[english-gym] coach analysis skipped:', (err && err.message) || String(err))
          }
        } finally {
          if (activeAbort === ac) activeAbort = null
          if (!closed && queue.length > 0 && task.sessionId && (queue[0].sessionId || '') !== task.sessionId) {
            emit('analyzing', { analyzing: false, sessionId: task.sessionId, scopedOnly: true })
          }
        }
      }
    } finally {
      running = false
      activePreview = null
      if (!closed) {
        emit('analyzing', { analyzing: false, sessionId: lastSessionId })
      }
    }
  }

  function handleSessionEvent(arg1, arg2) {
    if (closed) return
    nativeEventsSeen = true
    stopPollTimer()
    const { sessionId, event } = resolveSessionArg(arg1, arg2)
    if (!event || event.type !== 'user/message') return
    if (!readSettings().liveCoach) return

    const sid = sessionId || ''
    let fallbackIndex
    if (sid) {
      const wm = ensureWatermark(sid)
      fallbackIndex = wm.count
      const evKey = eventIdentifier(event, fallbackIndex)
      if (wm.seenKeys.has(evKey)) return
      rememberSeenKey(wm, evKey)
      wm.count += 1
    }

    if (isHistoricalEvent(event)) return
    enqueueEvent(sid, event, fallbackIndex)
  }

  function startWatcher() {
    if (watcherDisposer) return watcherDisposer
    closed = false
    watchFloorMs = Date.now()
    const initSettings = readSettings()
    lastKnownEnabled = initSettings.liveCoach
    lastKnownMode = initSettings.liveCoachMode
    if (initSettings.liveCoach) {
      seedAllKnownSessions(true)
    }

    let off = null
    if (ctx && typeof ctx.on === 'function') {
      try {
        off = ctx.on('session/event', handleSessionEvent)
      } catch (err) {
        console.warn('[english-gym] session/event listener skipped:', err && err.message)
      }
    }
    sessionEventOff = typeof off === 'function' ? off : null

    watcherDisposer = () => {
      stopWatcher()
    }
    return watcherDisposer
  }

  function stopWatcher() {
    closed = true
    queue.length = 0
    watermarks.clear()
    recentHashes.clear()
    seedingSessions.clear()
    persistedChecked.clear()
    activeSessions.clear()
    trackedClients = 0
    stopPollTimer()
    if (sessionEventOff) {
      try {
        sessionEventOff()
      } catch {
        /* ignore */
      }
      sessionEventOff = null
    }
    if (activeAbort) {
      try {
        activeAbort.abort()
      } catch {
        /* ignore */
      }
      activeAbort = null
    }
    watcherDisposer = null
  }

  function onSettingsChange(nextSettings) {
    const enabled = Boolean(nextSettings && nextSettings.liveCoach === true)
    const mode = (nextSettings && nextSettings.liveCoachMode) || 'both'
    const wasEnabled = lastKnownEnabled
    const prevMode = lastKnownMode
    lastKnownEnabled = enabled
    lastKnownMode = mode

    if (enabled) {
      if (!wasEnabled) {
        watchFloorMs = Date.now()
        watermarks.clear()
        seedingSessions.clear()
        persistedChecked.clear()
        seedAllKnownSessions(true)
        ensureFallbackPoll()
        emit('init', {
          ...getSummary(),
          enabled: true,
          mode,
        })
        return
      }
      if (mode !== prevMode) {
        for (let i = queue.length - 1; i >= 0; i -= 1) {
          if (!isModeAllowed(queue[i].mode, mode)) {
            queue.splice(i, 1)
          }
        }
        emit('init', {
          ...getSummary(),
          enabled: true,
          mode,
        })
      }
      return
    }

    const hadRuntime =
      wasEnabled || queue.length > 0 || watermarks.size > 0 || Boolean(activeAbort) || Boolean(pollTimer)
    queue.length = 0
    watermarks.clear()
    seedingSessions.clear()
    persistedChecked.clear()
    stopPollTimer()
    if (activeAbort) {
      try {
        activeAbort.abort()
      } catch {
        /* ignore */
      }
      activeAbort = null
    }
    if (hadRuntime) {
      emit('init', {
        ...getSummary(),
        enabled: false,
        mode,
        analyzing: false,
      })
    }
  }

  function resolveSummaryScope(sessionId = '', scope = '') {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (scope === 'session') return { scope: 'session', sessionId: sid }
    if (scope === 'all') return { scope: 'all', sessionId: '' }
    return sid ? { scope: 'session', sessionId: sid } : { scope: 'all', sessionId: '' }
  }

  function isAnalyzingFor(target) {
    if (target.scope === 'session') {
      return Boolean(target.sessionId && activePreview && activePreview.sessionId === target.sessionId)
    }
    return Boolean(running || activePreview)
  }

  function getSummary({ sessionId = '', scope = '' } = {}) {
    const settings = readSettings()
    const target = resolveSummaryScope(sessionId, scope)
    return {
      enabled: settings.liveCoach,
      mode: settings.liveCoachMode,
      analyzing: isAnalyzingFor(target),
      unread: countUnreadCoachEntries(dir, target),
      latest: getLatestCoachEntry(dir, target),
    }
  }

  function listEntries({ sessionId = '', scope = 'all', mode = 'all', limit = 50 } = {}) {
    const settings = readSettings()
    const target = resolveSummaryScope(sessionId, scope)
    return {
      entries: listCoachEntries(dir, { sessionId, scope, mode, limit }),
      unread: countUnreadCoachEntries(dir, target),
      latest: getLatestCoachEntry(dir, target),
      analyzing: isAnalyzingFor(target),
      enabled: settings.liveCoach,
      mode: settings.liveCoachMode,
    }
  }

  function markRead({ sessionId = '', scope = 'all' } = {}) {
    const target = resolveSummaryScope(sessionId, scope)
    const changed = markCoachEntriesRead(dir, { sessionId, scope })
    const summary = getSummary(target)
    if (changed > 0) {
      emit('read', { unread: summary.unread, latest: summary.latest, scope: target.scope, sessionId: target.sessionId })
    }
    return { ok: true, changed, ...summary }
  }

  function removeEntry(entryUuid, { sessionId = '' } = {}) {
    const entrySessionId = getCoachEntrySessionId(dir, entryUuid)
    const deleted = deleteCoachEntry(dir, entryUuid)
    const summary = getSummary({ sessionId })
    if (deleted) {
      emit('cleared', {
        unread: summary.unread,
        latest: summary.latest,
        scope: entrySessionId ? 'session' : 'all',
        sessionId: entrySessionId,
      })
    }
    return { ok: true, deleted, ...summary }
  }

  function clearAll({ sessionId = '', scope = 'all' } = {}) {
    const target = resolveSummaryScope(sessionId, scope)
    const removed = clearCoachEntries(dir, { sessionId, scope })
    const summary = getSummary(target)
    if (removed > 0) {
      emit('cleared', { unread: summary.unread, latest: summary.latest, scope: target.scope, sessionId: target.sessionId })
    }
    return { ok: true, removed, ...summary }
  }

  function notifyCleared() {
    const summary = getSummary()
    emit('cleared', { unread: summary.unread, latest: summary.latest, scope: 'all', sessionId: '' })
  }

  function projectEvent(eventName, payload, clientSessionId = '') {
    const clientSid = typeof clientSessionId === 'string' ? clientSessionId.trim() : ''
    const p = payload && typeof payload === 'object' ? payload : {}
    if (eventName === 'init') {
      const summary = getSummary({ sessionId: clientSid })
      return {
        ...summary,
        enabled: p.enabled !== undefined ? p.enabled : summary.enabled,
        mode: p.mode !== undefined ? p.mode : summary.mode,
        ...(p.analyzing === false ? { analyzing: false } : {}),
      }
    }
    if (eventName === 'analyzing') {
      if (p.scopedOnly && !clientSid) return undefined
      if (clientSid && p.sessionId && p.sessionId !== clientSid) return undefined
      return {
        analyzing: Boolean(p.analyzing),
        ...(p.sessionId ? { sessionId: p.sessionId } : {}),
        ...(p.mode ? { mode: p.mode } : {}),
      }
    }
    if (eventName === 'entry') {
      const entrySid = (p.entry && p.entry.sessionId) || p.sessionId || ''
      if (clientSid && entrySid !== clientSid) return undefined
      const summary = getSummary({ sessionId: clientSid })
      return { entry: p.entry, unread: summary.unread, latest: summary.latest || p.entry }
    }
    if (eventName === 'read' || eventName === 'cleared') {
      if (clientSid && p.scope === 'session' && p.sessionId !== clientSid) return undefined
      const summary = getSummary({ sessionId: clientSid })
      return {
        unread: summary.unread,
        latest: summary.latest,
      }
    }
    return payload
  }

  /**
   * Register an active observer for `sessionId`, seeding history watermarks safely
   * and enabling fallback polling while observers remain connected.
   * Returns an idempotent disposer for the host SSE hub to call on disconnect.
   */
  function trackClient(sessionId = '') {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (sid) {
      activeSessions.set(sid, (activeSessions.get(sid) || 0) + 1)
      if (readSettings().liveCoach) {
        const seeded = seedSessionWatermark(sid, false)
        const wm = watermarks.get(sid)
        if (!seeded || !wm || wm.count === 0) {
          seedFromSessionQuery(sid)
        }
      }
    }
    trackedClients += 1
    ensureFallbackPoll()

    let released = false
    return () => {
      if (released) return
      released = true
      trackedClients = Math.max(0, trackedClients - 1)
      if (sid) {
        const nextCount = (activeSessions.get(sid) || 0) - 1
        if (nextCount <= 0) activeSessions.delete(sid)
        else activeSessions.set(sid, nextCount)
      }
      if (trackedClients === 0) stopPollTimer()
    }
  }

  return {
    startWatcher,
    stopWatcher,
    onSettingsChange,
    getSummary,
    listEntries,
    markRead,
    removeEntry,
    clearAll,
    notifyCleared,
    projectEvent,
    trackClient,
    subscribe,
    // Exposed for unit testing & deterministic diagnostics:
    _handleSessionEvent: handleSessionEvent,
    _pollOnce: pollOnce,
    _seedSessionWatermark: seedSessionWatermark,
  }
}
