import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
    onDisconnect: () => disconnects.push(1),
  })
  hub.attach(c2.req, c2.res, {
    initialEvent: 'init',
    initialData: { ok: true, id: 2 },
    onDisconnect: () => disconnects.push(2),
  })

  assert.equal(hub.size(), 2)
  assert.equal(c1.res.statusCode, 200)
  assert.match(c1.getOutput(), /event: init\ndata: \{"ok":true,"id":1\}\n\n/)

  hub.broadcast('entry', { text: 'hello' })
  assert.match(c1.getOutput(), /event: entry\ndata: \{"text":"hello"\}\n\n/)
  assert.match(c2.getOutput(), /event: entry\ndata: \{"text":"hello"\}\n\n/)

  c1.req.emit('close')
  assert.equal(hub.size(), 1)
  assert.deepEqual(disconnects, [1])

  hub.close()
  assert.equal(hub.size(), 0)
  assert.equal(c2.res.writableEnded, true)
  assert.deepEqual(disconnects, [1, 2])
})
