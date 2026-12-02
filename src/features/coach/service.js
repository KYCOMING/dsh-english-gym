import crypto from 'node:crypto'
import {
  clearCoachEntries,
  countUnreadCoachEntries,
  dayKey,
  deleteCoachEntry,
  getLatestCoachEntry,
  hasCoachDedupKey,
  insertCoachEntry,
  listCoachEntries,
  markCoachEntriesRead,
} from '../../core/store.js'
import { sendSse, startSse } from '../../host/http.js'
import { analyzeInstruction } from './analyze.js'
import { evaluateInstruction, extractUserMessageText } from './filter.js'

const MAX_QUEUE_SIZE = 3
const RECENT_DEDUP_MS = 15_000
const FALLBACK_POLL_MS = 2_500
const SSE_HEARTBEAT_MS = 25_000

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16)
}

function eventIdentifier(event, fallbackIndex) {
  if (event && (event.seq !== undefined && event.seq !== null)) return `seq:${event.seq}`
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
 * Live spoken-instruction coach service:
 * - Zero retroactive history analysis (uses per-session watermarks)
 * - Dual event capture: primary `ctx.on('session/event')` + fallback active-session poll
 * - Serial bounded LLM queue (`concurrency = 1`, `maxQueue = 3`)
 * - SSE broadcast to the composer pill & board tab
 */
export function createCoachService({ ctx, conf, dir, getSettings, shouldIgnoreSession }) {
  const watermarks = new Map() // sessionId -> { count: number, seenKeys: Set<string> }
  const seedingSessions = new Set() // sessionIds currently awaiting cold sessionQuery seeding
  const persistedChecked = new Set() // sessionIds already seeded from sessionQuery
  const recentHashes = new Map() // `${sessionId}\0${hash}` -> ts
  const queue = []
  const sseClients = new Set() // { res, sessionId, heartbeat, closed }

  let running = false
  let activeAbort = null
  let activePreview = null
  let closed = false
  let watcherDisposer = null
  let nativeEventsSeen = false
  let pollTimer = null
  let watchFloorMs = Date.now()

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

  function getLiveSessionEvents(sessionId) {
    if (!sessionId || !ctx || typeof ctx.get !== 'function') return null
    try {
      const sessions = ctx.get('sessions')
      const live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : null
      if (!live || typeof live.snapshotEvents !== 'function') return null
      const events = live.snapshotEvents()
      return Array.isArray(events) ? events : null
    } catch {
      return null
    }
  }

  function ensureWatermark(sessionId) {
    let wm = watermarks.get(sessionId)
    if (!wm) {
      wm = { count: 0, seenKeys: new Set() }
      watermarks.set(sessionId, wm)
    }
    return wm
  }

  function seedSessionWatermark(sessionId, forceReset = false) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!sid) return false
    if (!forceReset && watermarks.has(sid)) return true
    const events = getLiveSessionEvents(sid)
    if (!events) {
      // Cold/unloaded session: do NOT create a zero-count watermark, otherwise
      // hydrating history later would look like newly arrived live messages.
      if (forceReset) watermarks.delete(sid)
      return false
    }
    const wm = { count: events.length, seenKeys: new Set() }
    for (let i = 0; i < events.length; i += 1) {
      wm.seenKeys.add(eventIdentifier(events[i], i))
    }
    watermarks.set(sid, wm)
    return true
  }

  function seedFromSessionQuery(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!sid || closed || persistedChecked.has(sid) || seedingSessions.has(sid)) return
    const sessionQuery = ctx && typeof ctx.get === 'function' ? ctx.get('sessionQuery') : null
    if (!sessionQuery || typeof sessionQuery.readSurface !== 'function') return

    seedingSessions.add(sid)
    Promise.resolve()
      .then(() => sessionQuery.readSurface(sid))
      .then((snap) => {
        if (closed || !snap || !Array.isArray(snap.events) || snap.events.length === 0) return
        const prev = watermarks.get(sid)
        const wm = prev || { count: 0, seenKeys: new Set() }
        wm.count = Math.max(wm.count, snap.events.length)
        for (let i = 0; i < snap.events.length; i += 1) {
          wm.seenKeys.add(eventIdentifier(snap.events[i], i))
        }
        watermarks.set(sid, wm)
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
    for (const client of sseClients) {
      if (client.sessionId) seedSessionWatermark(client.sessionId, forceReset)
    }
    try {
      const sessions = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : null
      if (sessions && typeof sessions.list === 'function') {
        const list = sessions.list()
        if (Array.isArray(list)) {
          for (const item of list) {
            const sid = typeof item === 'string' ? item : item && (item.id || item.sessionId)
            if (sid) seedSessionWatermark(String(sid), forceReset)
          }
        }
      }
    } catch {
      /* ignore optional sessions.list */
    }
  }

  function broadcast(eventName, payload) {
    for (const client of Array.from(sseClients)) {
      if (client.closed || client.res.writableEnded || client.res.destroyed) {
        cleanupClient(client)
        continue
      }
      try {
        sendSse(client.res, eventName, payload)
      } catch {
        cleanupClient(client)
      }
    }
  }

  function cleanupClient(client) {
    if (!client || client.closed) return
    client.closed = true
    sseClients.delete(client)
    if (client.heartbeat) {
      clearInterval(client.heartbeat)
      client.heartbeat = null
    }
    if (!client.res.writableEnded && !client.res.destroyed) {
      try {
        client.res.end()
      } catch {
        /* ignore */
      }
    }
    if (sseClients.size === 0) stopPollTimer()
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
    const sessionIds = new Set()
    for (const client of sseClients) {
      if (client.sessionId) sessionIds.add(client.sessionId)
    }
    for (const sid of sessionIds) {
      if (seedingSessions.has(sid)) continue
      if (!watermarks.has(sid)) {
        seedSessionWatermark(sid, true)
        continue
      }
      const events = getLiveSessionEvents(sid)
      if (!events) continue
      const wm = ensureWatermark(sid)
      if (events.length < wm.count) {
        // Session events shrank/reset; re-seed safely without retroactive bursts.
        seedSessionWatermark(sid, true)
        continue
      }
      if (wm.count === 0 && events.length > 1) {
        // Cold session hydrated multiple messages in one batch: treat as history.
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
        wm.seenKeys.add(evKey)
        if (isHistoricalEvent(ev)) continue
        enqueueEvent(sid, ev, i)
      }
      wm.count = events.length
    }
  }

  function ensureFallbackPoll() {
    if (closed || nativeEventsSeen || pollTimer || sseClients.size === 0) return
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
    try {
      while (queue.length > 0 && !closed) {
        const settings = readSettings()
        if (!settings.liveCoach) {
          queue.length = 0
          break
        }
        const task = queue.shift()
        if (!task) continue

        activePreview = { sessionId: task.sessionId, mode: task.mode }
        broadcast('analyzing', { analyzing: true, sessionId: task.sessionId, mode: task.mode })

        const ac = new AbortController()
        activeAbort = ac
        try {
          const result = await analyzeInstruction(ctx, conf, {
            text: task.originalText,
            mode: task.mode,
            mixed: task.mixed,
            signal: ac.signal,
          })
          if (closed || ac.signal.aborted || !readSettings().liveCoach) continue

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
            const unread = countUnreadCoachEntries(dir)
            const latest = getLatestCoachEntry(dir, { sessionId: task.sessionId }) || inserted
            broadcast('entry', { entry: inserted, unread, latest })
          }
        } catch (err) {
          if (!ac.signal.aborted) {
            console.warn('[english-gym] coach analysis skipped:', (err && err.message) || String(err))
          }
        } finally {
          if (activeAbort === ac) activeAbort = null
        }
      }
    } finally {
      running = false
      activePreview = null
      if (!closed) {
        broadcast('analyzing', { analyzing: false })
      }
    }
  }

  function handleSessionEvent(arg1, arg2) {
    if (closed) return
    nativeEventsSeen = true
    stopPollTimer()
    const { sessionId, event } = resolveSessionArg(arg1, arg2)
    if (!event) return

    const sid = sessionId || ''
    if (sid) {
      const wm = ensureWatermark(sid)
      const evKey = eventIdentifier(event, wm.count)
      if (wm.seenKeys.has(evKey)) return
      wm.seenKeys.add(evKey)
      wm.count += 1
    }

    if (event.type !== 'user/message') return
    if (isHistoricalEvent(event)) return
    enqueueEvent(sid, event)
  }

  function startWatcher() {
    if (watcherDisposer) return watcherDisposer
    closed = false
    watchFloorMs = Date.now()
    if (readSettings().liveCoach) {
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

    watcherDisposer = () => {
      stopWatcher()
      if (typeof off === 'function') {
        try {
          off()
        } catch {
          /* ignore */
        }
      }
    }
    return watcherDisposer
  }

  function stopWatcher() {
    closed = true
    queue.length = 0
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
    for (const client of Array.from(sseClients)) {
      cleanupClient(client)
    }
    watcherDisposer = null
  }

  function onSettingsChange(nextSettings) {
    const enabled = Boolean(nextSettings && nextSettings.liveCoach === true)
    const mode = (nextSettings && nextSettings.liveCoachMode) || 'both'
    if (enabled) {
      watchFloorMs = Date.now()
      watermarks.clear()
      seedingSessions.clear()
      persistedChecked.clear()
      seedAllKnownSessions(true)
      ensureFallbackPoll()
      broadcast('init', {
        ...getSummary(),
        enabled: true,
        mode,
      })
    } else {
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
      broadcast('init', {
        ...getSummary(),
        enabled: false,
        mode,
        analyzing: false,
      })
    }
  }

  function getSummary({ sessionId = '' } = {}) {
    const settings = readSettings()
    return {
      enabled: settings.liveCoach,
      mode: settings.liveCoachMode,
      analyzing: Boolean(running || activePreview),
      unread: countUnreadCoachEntries(dir),
      latest: getLatestCoachEntry(dir, { sessionId }),
    }
  }

  function listEntries({ sessionId = '', scope = 'all', mode = 'all', limit = 50 } = {}) {
    const settings = readSettings()
    return {
      entries: listCoachEntries(dir, { sessionId, scope, mode, limit }),
      unread: countUnreadCoachEntries(dir),
      latest: getLatestCoachEntry(dir, { sessionId }),
      analyzing: Boolean(running || activePreview),
      enabled: settings.liveCoach,
      mode: settings.liveCoachMode,
    }
  }

  function markRead({ sessionId = '', scope = 'all' } = {}) {
    const changed = markCoachEntriesRead(dir, { sessionId, scope })
    const summary = getSummary({ sessionId })
    if (changed > 0) {
      broadcast('read', { unread: summary.unread, latest: summary.latest })
    }
    return { ok: true, changed, ...summary }
  }

  function removeEntry(entryUuid, { sessionId = '' } = {}) {
    const deleted = deleteCoachEntry(dir, entryUuid)
    const summary = getSummary({ sessionId })
    if (deleted) {
      broadcast('cleared', { unread: summary.unread, latest: summary.latest })
    }
    return { ok: true, deleted, ...summary }
  }

  function clearAll({ sessionId = '', scope = 'all' } = {}) {
    const removed = clearCoachEntries(dir, { sessionId, scope })
    const summary = getSummary({ sessionId })
    if (removed > 0) {
      broadcast('cleared', { unread: summary.unread, latest: summary.latest })
    }
    return { ok: true, removed, ...summary }
  }

  function notifyCleared() {
    const summary = getSummary()
    broadcast('cleared', { unread: summary.unread, latest: summary.latest })
  }

  function attachSse(req, res, sessionId = '') {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (sid && readSettings().liveCoach) {
      const seeded = seedSessionWatermark(sid, false)
      const wm = watermarks.get(sid)
      if (!seeded || !wm || wm.count === 0) {
        seedFromSessionQuery(sid)
      }
    }
    startSse(res)
    const client = {
      res,
      sessionId: sid,
      heartbeat: null,
      closed: false,
    }
    sseClients.add(client)

    sendSse(res, 'init', getSummary({ sessionId: sid }))

    client.heartbeat = setInterval(() => {
      if (client.closed || res.writableEnded || res.destroyed) {
        cleanupClient(client)
        return
      }
      try {
        res.write(': ping\n\n')
        if (typeof res.flush === 'function') res.flush()
      } catch {
        cleanupClient(client)
      }
    }, SSE_HEARTBEAT_MS)
    if (typeof client.heartbeat.unref === 'function') client.heartbeat.unref()

    const onClose = () => cleanupClient(client)
    if (typeof res.on === 'function') res.on('close', onClose)
    if (req && typeof req.on === 'function') req.on('close', onClose)

    ensureFallbackPoll()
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
    attachSse,
    // Exposed for unit testing & deterministic diagnostics:
    _handleSessionEvent: handleSessionEvent,
    _pollOnce: pollOnce,
    _seedSessionWatermark: seedSessionWatermark,
  }
}
