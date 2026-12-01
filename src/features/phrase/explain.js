import { completeText, extractJson } from '../../core/llm.js'

const HAS_CJK = /[\u4e00-\u9fff]/
const HAS_LATIN = /[A-Za-z]/

function clean(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
}

const EXPLAIN_SYSTEM =
  'You are a concise Chinese-to-English sentence-building coach for Chinese learners. ' +
  'Explain how to arrange English word order (backbone first, modifiers and clauses in natural English order) in Simplified Chinese. ' +
  'Reply with JSON only.'

/**
 * Validate and normalize a phrase translation & word-order analysis.
 *
 * @returns {{orderNote:string, blocks:Array<{role:string, en:string, zh:string}>, points:Array<{focus:string, note:string}>} | null}
 */
export function normalizePhraseAnalysis(raw) {
  if (!raw || typeof raw !== 'object') return null

  const rawOrderNote = clean(raw.orderNote || raw.structure || raw.wordOrder)
  const orderNote = HAS_CJK.test(rawOrderNote) ? rawOrderNote.slice(0, 260) : ''

  const rawBlocks = Array.isArray(raw.blocks) ? raw.blocks : Array.isArray(raw.chunks) ? raw.chunks : []
  let blocks = []
  const seenBlocks = new Set()
  for (const item of rawBlocks) {
    if (!item || typeof item !== 'object') continue
    if (blocks.length >= 6) break
    const role = clean(item.role).slice(0, 24)
    const en = clean(item.en).slice(0, 120)
    const zh = clean(item.zh).slice(0, 80)
    if (!HAS_CJK.test(role) || !HAS_LATIN.test(en) || !HAS_CJK.test(zh)) continue
    const key = `${role.toLowerCase()}\0${en.toLowerCase()}`
    if (seenBlocks.has(key)) continue
    seenBlocks.add(key)
    blocks.push({ role, en, zh })
  }
  if (blocks.length < 2) blocks = []

  const points = []
  const seenPoints = new Set()
  for (const item of Array.isArray(raw.points) ? raw.points : []) {
    if (!item || typeof item !== 'object') continue
    if (points.length >= 3) break
    const focus = clean(item.focus || item.phrase).slice(0, 80)
    const note = clean(item.note).slice(0, 180)
    if (!focus || !HAS_CJK.test(note)) continue
    const key = focus.toLowerCase()
    if (seenPoints.has(key)) continue
    seenPoints.add(key)
    points.push({ focus, note })
  }

  if (!orderNote && !blocks.length && !points.length) return null
  return { orderNote, blocks, points }
}

/**
 * Request an on-demand Chinese→English word-order and translation analysis.
 */
export async function explainPhraseTranslation(ctx, config, { zh, reference, answer, level, reasoningEffort } = {}) {
  const lvl = (typeof level === 'string' && level.trim()) || (config && config.level) || 'B1'
  const sentenceZh = clean(zh).slice(0, 500)
  const sentenceRef = clean(reference).slice(0, 500)
  const learnerAns = clean(answer).slice(0, 500)

  let prompt =
    `Target CEFR level: ${lvl}\n` +
    `Chinese sentence: ${sentenceZh}\n` +
    `Reference English: ${sentenceRef}\n`
  if (learnerAns) {
    prompt += `Learner answer: ${learnerAns}\n`
  }
  prompt +=
    '\nHelp the Chinese learner understand how to arrange the English sentence from the Chinese meaning. No greetings or filler.\n' +
    'Requirements:\n' +
    '- "blocks": split the Reference English in EXACT English order into 2-5 logical building blocks, each with a short Chinese grammar role ("role", e.g. "主语", "谓语·被动", "状语", "宾语从句"), the English chunk ("en"), and its corresponding Chinese meaning ("zh").\n' +
    '- "orderNote": 1-2 concise Simplified Chinese sentences explaining the core Chinese→English word-order strategy (e.g. backbone first, post-modifiers, passive voice, or clause placement).\n' +
    '- "points": 1-3 concise items with "focus" (key structure or word-order point) and "note" (brief Simplified Chinese explanation, contrasting with the learner answer when helpful).\n' +
    'Reply with ONLY this JSON:\n' +
    '{"orderNote":"1-2句中文说明英文语序与句型组织思路","blocks":[{"role":"成分标签","en":"按英文顺序拆分的语块","zh":"对应中文"}],"points":[{"focus":"关键语序/句型点","note":"简明中文解析"}]}'

  const text = await completeText(ctx, config, {
    system: EXPLAIN_SYSTEM,
    prompt,
    temperature: 0.2,
    maxTokens: 1200,
    purpose: 'english-gym-phrase-explain',
    reasoningEffort,
  })

  const parsed = extractJson(text)
  const normalized = normalizePhraseAnalysis(parsed)
  if (!normalized) {
    throw new Error('翻译解析失败，请重试')
  }
  return normalized
}
