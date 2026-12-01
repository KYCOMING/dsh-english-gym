import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { explainPhraseTranslation, normalizePhraseAnalysis } from '../src/features/phrase/explain.js'
import { gradeAnswer } from '../src/features/phrase/grade.js'
import { createPhraseService } from '../src/features/phrase/service.js'
import { createEnglishGym } from '../src/host/plugin.js'
import { loadState } from '../src/core/store.js'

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

test('normalizePhraseAnalysis validates CJK/English blocks, drops single block, deduplicates and caps items', () => {
  assert.equal(normalizePhraseAnalysis(null), null)
  assert.equal(
    normalizePhraseAnalysis({
      orderNote: 'english only order note',
      blocks: [{ role: 'Subject', en: 'The announcement', zh: '公告' }],
      points: [{ focus: 'will be', note: 'english only note' }],
    }),
    null,
  )

  const singleBlockDropped = normalizePhraseAnalysis({
    orderNote: '先说主语和被动动作，再接目的语或补充说明。',
    blocks: [{ role: '主语', en: 'The announcement', zh: '公告' }],
    points: [],
  })
  assert.deepEqual(singleBlockDropped, {
    orderNote: '先说主语和被动动作，再接目的语或补充说明。',
    blocks: [],
    points: [],
  })

  const normalized = normalizePhraseAnalysis({
    orderNote: '  先搭主干再接方式与选择从句。  ',
    blocks: [
      { role: '主语', en: 'The announcement', zh: '公告' },
      { role: '主语', en: 'the announcement', zh: '重复项应去重' },
      { role: '谓语·被动', en: 'will be translated into', zh: '将被翻译成' },
      { role: 'bad', en: 'missing cjk role', zh: '缺中文标签' },
      { role: '宾语', en: 'six languages;', zh: '六种语言；' },
      { role: '祈使主干', en: 'please confirm', zh: '请确认' },
      { role: '选择结构', en: 'whether to use', zh: '是用……还是……' },
      { role: '宾语', en: 'a relative or absolute link.', zh: '相对地址还是绝对地址。' },
      { role: '补充', en: 'extra seventh block', zh: '超出六条应截断' },
    ],
    points: [
      { focus: 'be translated into', note: '表示“被翻译成……”，比 transfer 更地道。' },
      { focus: 'BE TRANSLATED INTO', note: '重复 focus 应去重' },
      { focus: 'whether to use A or B', note: '“确认是 A 还是 B”常用 whether to 结构。' },
      { focus: 'relative or absolute link', note: '“链接地址”直接用 link 即可。' },
      { focus: 'extra fourth point', note: '超出三条应截断。' },
    ],
  })

  assert.equal(normalized.orderNote, '先搭主干再接方式与选择从句。')
  assert.equal(normalized.blocks.length, 6)
  assert.equal(normalized.blocks[0].role, '主语')
  assert.equal(normalized.blocks[1].en, 'will be translated into')
  assert.equal(normalized.points.length, 3)
  assert.equal(normalized.points[0].focus, 'be translated into')
})

test('explainPhraseTranslation parses fenced JSON and throws on unparseable reply', async () => {
  const goodCtx = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async *stream() {
          yield {
            type: 'text-delta',
            text:
              '```json\n' +
              JSON.stringify({
                orderNote: '英语先立主干“公告将被翻译”，再用分号接“请确认是否使用……”。',
                blocks: [
                  { role: '主语', en: 'The announcement', zh: '公告' },
                  { role: '谓语·被动', en: 'will be translated into six languages;', zh: '需要/将被翻译成六种语言；' },
                  { role: '祈使主干', en: 'please confirm', zh: '请确认' },
                  { role: '选择结构', en: 'whether to use a relative or absolute link.', zh: '链接是用相对地址还是绝对地址。' },
                ],
                points: [
                  { focus: 'whether to use A or B', note: '表达“确认是 A 还是 B”时，用 confirm whether to use... 最紧凑自然。' },
                ],
              }) +
              '\n```',
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }

  const conf = { level: 'B1', provider: 'mock', model: 'mock-model' }
  const out = await explainPhraseTranslation(goodCtx, conf, {
    zh: '公告需要翻译成六种语言，请确认链接是用相对地址还是绝对地址。',
    reference: 'The announcement will be translated into six languages; please confirm whether to use a relative or absolute link.',
    answer: 'Announcement need to transfer to six differ language',
  })
  assert.equal(out.blocks.length, 4)
  assert.equal(out.blocks[2].en, 'please confirm')
  assert.equal(out.points.length, 1)

  const badCtx = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async *stream() {
          yield { type: 'text-delta', text: 'plain text not json' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  await assert.rejects(
    () =>
      explainPhraseTranslation(badCtx, conf, {
        zh: '测试中文。',
        reference: 'Test English.',
      }),
    /翻译解析失败/,
  )
})

test('gradeAnswer includes normalized analysis when provided and returns null on omitted/exact/fallback', async () => {
  const withAnalysisCtx = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async *stream() {
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              correct: false,
              score: 52,
              corrected: 'The announcement needs to be translated into six languages; please confirm whether to use a relative or absolute link.',
              tip: '注意被动语态与 whether to 结构。',
              highlights: [{ en: 'be translated into', zh: '被翻译成' }],
              analysis: {
                orderNote: '先说“公告将被翻译成六种语言”，再说“请确认是用相对还是绝对链接”。',
                blocks: [
                  { role: '主语', en: 'The announcement', zh: '公告' },
                  { role: '谓语·被动', en: 'will be translated into six languages;', zh: '将被翻译成六种语言；' },
                  { role: '宾语结构', en: 'please confirm whether to use a relative or absolute link.', zh: '请确认使用相对还是绝对链接。' },
                ],
                points: [{ focus: 'transfer -> translate', note: '“翻译语言”要用 translate，不用 transfer。' }],
              },
            }),
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }

  const conf = { provider: 'mock', model: 'mock-model', level: 'B1' }
  const graded = await gradeAnswer(withAnalysisCtx, conf, {
    zh: '公告需要翻译成六种语言。',
    reference: 'The announcement will be translated into six languages.',
    answer: 'Announcement transfer six language',
  })
  assert.equal(graded.correct, false)
  assert.equal(graded.score, 52)
  assert.ok(graded.analysis)
  assert.equal(graded.analysis.blocks.length, 3)

  const exactRes = await gradeAnswer(withAnalysisCtx, conf, {
    zh: '公告需要翻译成六种语言。',
    reference: 'The announcement will be translated into six languages.',
    answer: 'The announcement will be translated into six languages.',
  })
  assert.equal(exactRes.exact, true)
  assert.equal(exactRes.analysis, null)

  const noAnalysisCtx = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async *stream() {
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              correct: true,
              score: 95,
              corrected: 'We need to iterate faster.',
              tip: '很好。',
              highlights: [],
            }),
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const omitted = await gradeAnswer(noAnalysisCtx, conf, {
    zh: '我们需要更快迭代。',
    reference: 'We need to iterate faster.',
    answer: 'We should iterate faster.',
  })
  assert.equal(omitted.correct, true)
  assert.equal(omitted.analysis, null)
})

test('createPhraseService.explainPhrase and POST /phrase/explain cache per (id, answer), handle fallback, and never leak en on /next', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-phrase-explain-'))
  try {
    let explainCalls = 0
    const ctx = {
      get(name) {
        if (name !== 'llm') return null
        return {
          async *stream(opts) {
            const prompt = opts.messages[0].content[0].text
            if (prompt.includes('Help the Chinese learner understand how to arrange')) {
              explainCalls += 1
              yield {
                type: 'text-delta',
                text: JSON.stringify({
                  orderNote: `第${explainCalls}次拆解：先说主语和需要完成的动作，再接具体条件。`,
                  blocks: [
                    { role: '主语', en: 'We need to', zh: '我们需要' },
                    { role: '动作', en: 'run the tests', zh: '跑一遍测试' },
                    { role: '时间状语', en: 'before we deploy.', zh: '在部署之前。' },
                  ],
                  points: [{ focus: 'before we deploy', note: '英文常把时间状语从句放在句末。' }],
                }),
              }
              yield { type: 'finish', reason: { kind: 'stop' } }
              return
            }
            if (prompt.includes('Learner answer:')) {
              yield {
                type: 'text-delta',
                text: JSON.stringify({
                  correct: true,
                  score: 100,
                  corrected: 'We need to run the tests before we deploy.',
                  tip: '表达自然。',
                  highlights: [],
                }),
              }
              yield { type: 'finish', reason: { kind: 'stop' } }
              return
            }
            yield {
              type: 'text-delta',
              text: '我们需要在部署之前先跑一遍测试。\nEN: We need to run the tests before we deploy.\nHINT: run tests / before deploy',
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    }

    const gym = createEnglishGym(ctx, { dataDir: dir, provider: 'mock', model: 'mock', level: 'B1' })
    const peer = { id: 'owner' }

    // Turn off bankLink for single-shot question generation
    {
      const req = createMockReq('POST', '/api/english-gym/settings', { bankLink: false })
      const res = createMockRes()
      await gym.route.handler(req, res, peer)
      assert.equal(res.statusCode, 200)
    }

    // 1. /next never leaks en or analysis
    let card
    {
      const req = createMockReq('POST', '/api/english-gym/next', { sessionId: '' })
      const res = createMockRes()
      await gym.route.handler(req, res, peer)
      assert.equal(res.statusCode, 200)
      card = JSON.parse(res.chunks.join(''))
      assert.equal('en' in card, false)
      assert.equal('analysis' in card, false)
      assert.ok(card.id)
    }

    // 2. Rejects missing zh/reference when pending id is unknown
    {
      const req = createMockReq('POST', '/api/english-gym/phrase/explain', { id: 'missing-id' })
      const res = createMockRes()
      await gym.route.handler(req, res, peer)
      assert.equal(res.statusCode, 400)
    }

    // 3. First POST /phrase/explain uses pending[id] authoritatively and caches onto pending[id]
    {
      const req = createMockReq('POST', '/api/english-gym/phrase/explain', {
        id: card.id,
        answer: 'We need run test before deploy',
      })
      const res = createMockRes()
      await gym.route.handler(req, res, peer)
      assert.equal(res.statusCode, 200)
      const body = JSON.parse(res.chunks.join(''))
      assert.equal(body.cached, false)
      assert.equal(body.analysis.blocks.length, 3)
      assert.equal(explainCalls, 1)

      const persisted = loadState(dir).pending[card.id]
      assert.ok(persisted.analysis)
      assert.equal(persisted.analysisAnswerKey, 'we need run test before deploy')
    }

    // 4. Repeat call with same id and normalized answer hits cache without invoking LLM
    {
      const req = createMockReq('POST', '/api/english-gym/phrase/explain', {
        id: card.id,
        answer: '  We need run test before deploy  ',
      })
      const res = createMockRes()
      await gym.route.handler(req, res, peer)
      assert.equal(res.statusCode, 200)
      const body = JSON.parse(res.chunks.join(''))
      assert.equal(body.cached, true)
      assert.equal(explainCalls, 1)
    }

    // 5. Different answer invalidates cache and requests fresh analysis
    {
      const req = createMockReq('POST', '/api/english-gym/phrase/explain', {
        id: card.id,
        answer: 'Before deploy we need test',
      })
      const res = createMockRes()
      await gym.route.handler(req, res, peer)
      assert.equal(res.statusCode, 200)
      const body = JSON.parse(res.chunks.join(''))
      assert.equal(body.cached, false)
      assert.equal(explainCalls, 2)
    }

    // 6. Works even without pending[id] when zh and reference are provided directly
    {
      const phraseSvc = createPhraseService({ ctx, conf: { provider: 'mock', model: 'mock', level: 'B1' }, dir })
      const res = await phraseSvc.explainPhrase({
        zh: '她每天早上都会检查日志。',
        reference: 'She checks the logs every morning.',
        answer: '',
      })
      assert.equal(res.cached, false)
      assert.equal(res.analysis.blocks.length, 3)
      assert.equal(explainCalls, 3)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
