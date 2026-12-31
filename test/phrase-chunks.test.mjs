import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { closeDb, dbPath, getDb } from '#core/db.js'
import { DAY_MS } from '#core/date.js'
import { loadState } from '#core/store.js'
import { executeCleanup, previewCleanup } from '#features/maintenance/maintenanceService.js'
import { getSpokenChunkById, loadSpokenChunks } from '#features/phrase/phraseChunkBank.js'
import { getChunkMemory, saveChunkMemory } from '#features/phrase/phraseChunkRepo.js'
import {
  checkChunkDrill,
  masterChunkDrill,
  nextChunkDrill,
  normalizeChunkAnswer,
} from '#features/phrase/phraseChunks.js'
import { DEFAULT_SETTINGS } from '#shared/constants.js'
import { createSettingsService } from '#features/settings/settingsService.js'
import { createEnglishGym } from '#host/plugin.js'

function createMockReq(method, url, body) {
  const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : [])
  req.method = method
  req.url = url
  return req
}

function createMockRes() {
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

test('loadSpokenChunks returns >= 100 multi-scene chunks with valid distractors', () => {
  const catalog = loadSpokenChunks()
  assert.ok(catalog.length >= 100, `expected >= 100 chunks, got ${catalog.length}`)
  for (const item of catalog) {
    assert.ok(item.id && item.en && item.zh && item.tip)
    assert.ok(item.scenes.length >= 2, `${item.id} should have >= 2 scenes`)
    for (const sc of item.scenes) {
      assert.equal(sc.distractors.length, 3)
      const lower = new Set(sc.distractors.map((d) => d.toLowerCase()))
      assert.equal(lower.size, 3)
      assert.equal(lower.has(sc.answer.toLowerCase()), false)
    }
  }
})

test('nextChunkDrill prioritizes due reviews -> unseen, rotates scenes, and handles category mastery', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-chunk-drill-'))
  try {
    const now = Date.now()
    const target = getSpokenChunkById('end-up-doing')
    assert.ok(target)

    // Schedule 'end-up-doing' as due review with last_scene_index = 0
    saveChunkMemory(
      dir,
      'end-up-doing',
      {
        state: 'review',
        stability: 1.5,
        difficulty: 5.0,
        dueAt: now - 1000,
        lastAt: now - DAY_MS,
        reps: 1,
        lapses: 0,
        mastered: false,
        fsrs: 6,
      },
      0,
    )

    // Next drill in 'phrasal' must pick due review 'end-up-doing' and rotate to scene 1
    const card1 = nextChunkDrill(dir, { category: 'phrasal', now })
    assert.equal(card1.done, false)
    assert.equal(card1.chunkKey, 'end-up-doing')
    assert.equal(card1.status, 'review')
    assert.equal(card1.zh, target.scenes[1].zh)
    assert.equal(card1.options.length, 4)
    assert.ok(card1.options.includes(target.scenes[1].answer))

    // Answering correctly advances FSRS once and avoids double-counting retries
    const check1 = checkChunkDrill(dir, {
      id: card1.id,
      answer: target.scenes[1].answer,
      inputMode: 'choice',
      now,
    })
    assert.equal(check1.ok, true)
    assert.equal(check1.altExample.zh, target.scenes[0].zh)
    const mem1 = getChunkMemory(dir, 'end-up-doing')
    assert.equal(mem1.memory.reps, 2)
    assert.equal(mem1.lastSceneIndex, 1)

    // Re-checking the same pending id does not increment reps again
    checkChunkDrill(dir, {
      id: card1.id,
      answer: target.scenes[1].answer,
      inputMode: 'choice',
      now,
    })
    assert.equal(getChunkMemory(dir, 'end-up-doing').memory.reps, 2)

    // Exclude current chunk rotates to another unseen phrasal chunk
    const card2 = nextChunkDrill(dir, { category: 'phrasal', excludeChunkKey: 'end-up-doing', now })
    assert.equal(card2.done, false)
    assert.notEqual(card2.chunkKey, 'end-up-doing')
    assert.equal(card2.status, 'new')

    // Master all 'marker' chunks -> returns done: true
    const markers = loadSpokenChunks().filter((c) => c.category === 'marker')
    for (const m of markers) {
      masterChunkDrill(dir, { key: m.id, mastered: true, now })
    }
    const doneCard = nextChunkDrill(dir, { category: 'marker', now })
    assert.equal(doneCard.done, true)
    assert.equal(doneCard.masteredCount, markers.length)
    assert.equal(doneCard.totalCount, markers.length)
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('checkChunkDrill supports forgiving typed matching, giveUp, study_log, and zero-LLM HTTP endpoints', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-chunk-http-'))
  try {
    let llmCalled = false
    const ctx = {
      get(name) {
        if (name === 'llm') {
          return {
            async *stream() {
              llmCalled = true
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        }
        return null
      },
    }

    // Forgiving normalization helper check
    assert.equal(normalizeChunkAnswer("  You'd   Better! "), normalizeChunkAnswer('youd better'))

    const gym = createEnglishGym(ctx, { dataDir: dir, provider: 'mock', model: 'mock', level: 'B1' })
    const peer = { id: 'owner' }

    // 1. POST /phrase/chunk/next
    let card
    {
      const req = createMockReq('POST', '/api/english-gym/phrase/chunk/next', { category: 'frame' })
      const res = createMockRes()
      await gym.route.handler(req, res, peer)
      assert.equal(res.statusCode, 200)
      card = JSON.parse(res.chunks.join(''))
      assert.equal(card.done, false)
      assert.equal(card.category, 'frame')
    }

    const chunk = getSpokenChunkById(card.chunkKey)
    const scene0 = chunk.scenes[0]
    const forgivingAnswer = scene0.answer.replace(/'/g, '').toUpperCase() + '!'

    // 2. POST /phrase/chunk/check in 'type' mode with forgiving input
    {
      const req = createMockReq('POST', '/api/english-gym/phrase/chunk/check', {
        id: card.id,
        answer: forgivingAnswer,
        inputMode: 'type',
      })
      const res = createMockRes()
      await gym.route.handler(req, res, peer)
      assert.equal(res.statusCode, 200)
      const checked = JSON.parse(res.chunks.join(''))
      assert.equal(checked.ok, true)
      assert.equal(checked.correctAnswer, scene0.answer)
      assert.ok(checked.summary)
      assert.equal(checked.summary.totals.answered, 1)
      assert.equal(checked.summary.totals.correct, 1)
    }

    assert.equal(llmCalled, false, 'local chunk micro-drill must never call ctx.get("llm")')
    assert.equal(loadState(dir).totals.answered, 1)

    // 3. giveUp marks ok=false and still reveals answer + tip
    const nextRes = createMockRes()
    await gym.route.handler(
      createMockReq('POST', '/api/english-gym/phrase/chunk/next', { category: 'collocation', excludeChunkKey: card.chunkKey }),
      nextRes,
      peer,
    )
    const card2 = JSON.parse(nextRes.chunks.join(''))
    const giveUpRes = createMockRes()
    await gym.route.handler(
      createMockReq('POST', '/api/english-gym/phrase/chunk/check', {
        id: card2.id,
        giveUp: true,
      }),
      giveUpRes,
      peer,
    )
    const gaveUp = JSON.parse(giveUpRes.chunks.join(''))
    assert.equal(gaveUp.ok, false)
    assert.equal(gaveUp.giveUp, true)
    assert.ok(gaveUp.correctAnswer && gaveUp.chunk.tip)

    // 4. POST /phrase/chunk/master toggles mastered on/off
    const mRes = createMockRes()
    await gym.route.handler(
      createMockReq('POST', '/api/english-gym/phrase/chunk/master', { key: card.chunkKey, mastered: true }),
      mRes,
      peer,
    )
    assert.equal(JSON.parse(mRes.chunks.join('')).mastered, true)
    assert.equal(getChunkMemory(dir, card.chunkKey).memory.mastered, true)

    // 5. maintenanceService clears unmastered old chunk_memory on 30d cleanup and preserves mastered
    const now = new Date()
    getDb(dir)
      .prepare('UPDATE chunk_memory SET last_at = ? WHERE chunk_key = ?')
      .run(now.getTime() - 60 * DAY_MS, card2.chunkKey)

    const preview = previewCleanup(dir, { range: '30d', clearMemory: true, now })
    assert.equal(preview.memoryChunks, 1)
    const cleanup = executeCleanup(dir, { range: '30d', clearMemory: true, now })
    assert.equal(cleanup.removed.memoryChunks, 1)
    assert.equal(getChunkMemory(dir, card2.chunkKey).memory, null)
    assert.equal(getChunkMemory(dir, card.chunkKey).memory.mastered, true)

    gym.close()
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('getDb heals pre-existing chunk_memory missing last_scene_index even when schema_version is already 4', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-chunk-heal-'))
  try {
    const file = dbPath(dir)
    const raw = new DatabaseSync(file)
    const now = new Date().toISOString()
    raw.exec(`
      CREATE TABLE kv_meta (id INTEGER PRIMARY KEY AUTOINCREMENT, meta_key TEXT NOT NULL UNIQUE, value_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE chunk_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chunk_key TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL DEFAULT '',
        stability REAL,
        difficulty REAL,
        due_at INTEGER,
        last_at INTEGER NOT NULL DEFAULT 0,
        reps INTEGER NOT NULL DEFAULT 0,
        lapses INTEGER NOT NULL DEFAULT 0,
        mastered INTEGER NOT NULL DEFAULT 0,
        fsrs_version INTEGER,
        recent_scenes_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );
    `)
    raw.prepare('INSERT INTO kv_meta (meta_key, value_json, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
      'schema_version',
      '4',
      now,
      now,
    )
    raw.close()

    const db = getDb(dir)
    const cols = db.prepare('PRAGMA table_info(chunk_memory)').all()
    assert.equal(cols.some((c) => c.name === 'last_scene_index'), true)

    const card = nextChunkDrill(dir)
    assert.equal(card.done, false)
    const res = checkChunkDrill(dir, { id: card.id, answer: card.options[0], inputMode: 'choice' })
    assert.ok(res.correctAnswer)
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('phraseChunkHideZh setting defaults to true, persists across updates, and syncs via /state and /settings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-chunk-hide-zh-'))
  try {
    assert.equal(DEFAULT_SETTINGS.phraseChunkHideZh, true)

    const settingsSvc = createSettingsService({ dir, conf: { level: 'B1' } })
    assert.equal(settingsSvc.get().settings.phraseChunkHideZh, true)

    // Existing persisted settings lacking the new key must default to true.
    const db = getDb(dir)
    const now = new Date().toISOString()
    db.prepare(
      'INSERT INTO kv_meta (meta_key, value_json, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(meta_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
    ).run('settings', JSON.stringify({ confetti: true }), now, now)
    assert.equal(settingsSvc.get().settings.phraseChunkHideZh, true)

    const updatedOff = settingsSvc.update({ phraseChunkHideZh: false })
    assert.equal(updatedOff.settings.phraseChunkHideZh, false)
    assert.equal(settingsSvc.get().settings.phraseChunkHideZh, false)

    const updatedOn = settingsSvc.update({ phraseChunkHideZh: true })
    assert.equal(updatedOn.settings.phraseChunkHideZh, true)
    assert.equal(settingsSvc.get().settings.phraseChunkHideZh, true)

    const ctx = { get: () => null, on: () => () => {} }
    const gym = createEnglishGym(ctx, { dataDir: dir, provider: 'mock', model: 'mock', level: 'B1' })
    const peer = { id: 'owner' }

    const getState = async () => {
      const res = createMockRes()
      await gym.route.handler(createMockReq('GET', '/api/english-gym/state'), res, peer)
      assert.equal(res.statusCode, 200)
      return JSON.parse(res.chunks.join(''))
    }
    const postSettings = async (body) => {
      const res = createMockRes()
      await gym.route.handler(createMockReq('POST', '/api/english-gym/settings', body), res, peer)
      assert.equal(res.statusCode, 200)
      return JSON.parse(res.chunks.join(''))
    }

    assert.equal((await getState()).phrase.chunkHideZh, true)
    assert.equal((await postSettings({ phraseChunkHideZh: false })).settings.phraseChunkHideZh, false)
    assert.equal((await getState()).phrase.chunkHideZh, false)
    assert.equal((await postSettings({ phraseChunkHideZh: true })).settings.phraseChunkHideZh, true)
    assert.equal((await getState()).phrase.chunkHideZh, true)

    gym.close()
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

