import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { closeDb, getDb } from '#core/db.js'
import { normalizeMorphemeResult } from '#features/word/wordMorphemeExplain.js'
import { getWordMorpheme } from '#features/word/wordRepo.js'
import { createWordService } from '#features/word/wordService.js'
import { createWordRoutes } from '#host/routes/wordRoutes.js'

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
  res.chunks = []
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v
  }
  res.end = (chunk) => {
    if (chunk !== undefined) res.chunks.push(String(chunk))
    res.writableEnded = true
    res.emit('finish')
  }
  return res
}

test('normalizeMorphemeResult validates splittable/native shapes, normalizes affixKeys, and rejects malformed output', () => {
  assert.equal(normalizeMorphemeResult(null, 'abstract'), null)
  assert.equal(normalizeMorphemeResult({ splittable: true, parts: [], mnemonic: '缺失部件' }, 'abstract'), null)
  assert.equal(normalizeMorphemeResult({ splittable: false, parts: [], mnemonic: 'English only tip' }, 'coffee'), null)

  const split = normalizeMorphemeResult(
    {
      splittable: true,
      parts: [
        { text: 'com-', kind: 'prefix', affixKey: 'con', meaning: '共同' },
        { text: 'bine', kind: 'root', affixKey: '-bin-', meaning: '两个' },
        { text: '-tion', kind: 'suffix', affixKey: 'tion', meaning: '行为' },
      ],
      mnemonic: '  把两个(bin)放到一起(com-)的行为(-tion)。  ',
      etymology: '拉丁语 combinare',
    },
    'Combination',
  )
  assert.deepEqual(split, {
    wordKey: 'combination',
    splittable: true,
    parts: [
      { text: 'com-', kind: 'prefix', affixKey: 'con-', meaning: '共同' },
      { text: 'bine', kind: 'root', affixKey: 'bin', meaning: '两个' },
      { text: '-tion', kind: 'suffix', affixKey: '-tion', meaning: '行为' },
    ],
    mnemonic: '把两个(bin)放到一起(com-)的行为(-tion)。',
    etymology: '拉丁语 combinare',
    source: 'llm',
  })

  const native = normalizeMorphemeResult(
    {
      splittable: false,
      parts: [{ text: 'cof', kind: 'root', affixKey: 'cof', meaning: '假词根' }],
      mnemonic: 'coffee 源自阿拉伯语 qahwa 的音译外来词，不宜强拆。',
      etymology: '阿拉伯语 qahwa',
    },
    'coffee',
  )
  assert.deepEqual(native, {
    wordKey: 'coffee',
    splittable: false,
    parts: [],
    mnemonic: 'coffee 源自阿拉伯语 qahwa 的音译外来词，不宜强拆。',
    etymology: '阿拉伯语 qahwa',
    source: 'llm',
  })
})

test('createWordService.explainMorpheme serves curated cache, generates via LLM on miss, deduplicates concurrent calls, and supports force/affix-family', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-word-morpheme-'))
  try {
    const prompts = []
    let llmCalls = 0
    let delayMs = 0
    let nextReply = () => ({
      splittable: true,
      parts: [
        { text: 'inter-', kind: 'prefix', affixKey: 'inter-', meaning: '在…之间' },
        { text: 'nat', kind: 'root', affixKey: 'nat', meaning: '出生，国家' },
        { text: '-ion', kind: 'suffix', affixKey: '-ion', meaning: '行为，结果' },
        { text: '-al', kind: 'suffix', affixKey: '-al', meaning: '…的' },
      ],
      mnemonic: '在各个国家(nat)之间(inter-)建立联系的(-al)，即“国际的”。',
      etymology: 'inter-（在…之间）+ nation（国家）+ -al',
    })

    const ctx = {
      get(name) {
        if (name !== 'llm') return null
        return {
          defaultModel: () => ({ provider: 'mock', model: 'mock-model' }),
          async *stream(opts) {
            llmCalls += 1
            const text = opts && opts.messages && opts.messages[0] && opts.messages[0].content && opts.messages[0].content[0] && opts.messages[0].content[0].text
            prompts.push(String(text || ''))
            if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
            yield { type: 'text-delta', text: JSON.stringify(nextReply()) }
          },
        }
      },
    }

    const svc = createWordService({
      dir,
      ctx,
      conf: { level: 'B1', provider: 'mock', model: 'mock-model' },
      getReasoningEffort: () => 'off',
    })
    // Ensure built-in word banks are in SQLite so word-family queries can join words/word_bank_items
    svc.listBanks()

    // 1. Curated built-in seed cache hit ('abstract') -> 0 LLM calls, returns tract word family
    const curated = await svc.explainMorpheme({ word: 'abstract' })
    assert.equal(llmCalls, 0)
    assert.equal(curated.cached, true)
    assert.equal(curated.morpheme.source, 'builtin')
    assert.equal(curated.morpheme.splittable, true)
    assert.equal(curated.family.affixKey, 'tract')
    assert.ok(curated.family.affix && curated.family.affix.meaningZh)
    const familyKeys = curated.family.words.map((w) => w.wordKey)
    assert.ok(!familyKeys.includes('abstract'))
    assert.ok(familyKeys.some((k) => ['attract', 'extract', 'subtract'].includes(k)))

    // 2. Cache miss ('international') -> calls LLM once with matched candidate affixes, persists source='llm'
    const first = await svc.explainMorpheme({ word: 'international' })
    assert.equal(llmCalls, 1)
    assert.equal(first.cached, false)
    assert.equal(first.morpheme.source, 'llm')
    assert.equal(first.morpheme.parts.length, 4)
    assert.match(prompts[0], /inter-/)
    assert.ok(getWordMorpheme(dir, 'international'))
    const db = getDb(dir)
    assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM word_affix_links WHERE word_key = 'international'").get().cnt, 4)

    // 3. Second call hits SQLite cache with 0 LLM calls
    const second = await svc.explainMorpheme({ word: 'international' })
    assert.equal(llmCalls, 1)
    assert.equal(second.cached, true)
    assert.equal(second.morpheme.mnemonic, first.morpheme.mnemonic)

    // 4. Native unsplittable word ('coffee') persists splittable=false and 0 links
    nextReply = () => ({
      splittable: false,
      parts: [],
      mnemonic: 'coffee 为音译外来基础词，无拉丁词缀拆解，整体记忆即可。',
      etymology: '阿拉伯语 qahwa',
    })
    const nativeRes = await svc.explainMorpheme({ word: 'coffee' })
    assert.equal(llmCalls, 2)
    assert.equal(nativeRes.morpheme.splittable, false)
    assert.deepEqual(nativeRes.morpheme.parts, [])
    assert.equal(nativeRes.family, null)
    assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM word_affix_links WHERE word_key = 'coffee'").get().cnt, 0)

    // 5. Concurrent in-flight calls for the same uncached word deduplicate into a single LLM call
    delayMs = 25
    nextReply = () => ({
      splittable: true,
      parts: [
        { text: 'de-', kind: 'prefix', affixKey: 'de-', meaning: '向下，完全' },
        { text: 'velop', kind: 'root', affixKey: 'velop', meaning: '包裹，展开' },
        { text: '-ment', kind: 'suffix', affixKey: '-ment', meaning: '行为，结果' },
      ],
      mnemonic: '把包着的东西揭开(de-)展开(velop)的过程(-ment)，即“发展”。',
      etymology: '法语 développer',
    })
    const [concA, concB] = await Promise.all([
      svc.explainMorpheme({ word: 'development' }),
      svc.explainMorpheme({ word: 'development' }),
    ])
    assert.equal(llmCalls, 3)
    assert.equal(concA.morpheme.mnemonic, concB.morpheme.mnemonic)

    // 6. force=true regenerates and overwrites existing cache
    delayMs = 0
    nextReply = () => ({
      splittable: true,
      parts: [
        { text: 'de-', kind: 'prefix', affixKey: 'de-', meaning: '去掉' },
        { text: 'velop', kind: 'root', affixKey: 'velop', meaning: '遮盖' },
        { text: '-ment', kind: 'suffix', affixKey: '-ment', meaning: '结果' },
      ],
      mnemonic: '去掉(de-)遮盖(velop)而展开成长(-ment)，即“发展”。',
      etymology: '法语 développer',
    })
    const forced = await svc.explainMorpheme({ word: 'development', force: true })
    assert.equal(llmCalls, 4)
    assert.equal(forced.cached, false)
    assert.equal(forced.morpheme.mnemonic, '去掉(de-)遮盖(velop)而展开成长(-ment)，即“发展”。')

    // 7. getAffixFamily returns affix metadata + bank-scoped matching words
    const fam = svc.getAffixFamily({ affixKey: 'tract', affixKind: 'root', bankId: 'builtin', excludeWord: 'abstract' })
    assert.equal(fam.affix.affixKey, 'tract')
    assert.ok(fam.words.length >= 2)
    assert.ok(!fam.words.some((w) => w.wordKey === 'abstract'))

    // 8. HTTP route handlers work via createWordRoutes
    const routes = createWordRoutes({ word: svc, getSummary: () => ({}) })
    const morphRoute = routes.find((r) => r.method === 'POST' && r.path === '/word/morpheme')
    const famRoute = routes.find((r) => r.method === 'POST' && r.path === '/word/affix-family')
    assert.ok(morphRoute && famRoute)

    const res1 = createMockRes()
    await morphRoute.handler({ req: createMockReq('POST', '/word/morpheme', { word: 'international' }), res: res1 })
    assert.equal(res1.statusCode, 200)
    const body1 = JSON.parse(res1.chunks.join(''))
    assert.equal(body1.cached, true)
    assert.equal(body1.morpheme.wordKey, 'international')
    assert.equal(llmCalls, 4)

    const res2 = createMockRes()
    await famRoute.handler({
      req: createMockReq('POST', '/word/affix-family', { affixKey: 'tract', affixKind: 'root', bankId: 'builtin' }),
      res: res2,
    })
    assert.equal(res2.statusCode, 200)
    const body2 = JSON.parse(res2.chunks.join(''))
    assert.equal(body2.affix.affixKey, 'tract')
    assert.ok(body2.words.length >= 3)
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
