import { completeText, extractJson } from '#core/llm.js'

const HAS_CJK = /[\u4e00-\u9fff]/
const HAS_LATIN = /[A-Za-z]/
const VALID_KINDS = new Set(['prefix', 'root', 'suffix'])

function clean(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
}

function normalizeKind(raw) {
  const kind = clean(raw).toLowerCase()
  return VALID_KINDS.has(kind) ? kind : ''
}

function normalizeAffixKeyForKind(rawKey, kind) {
  const bare = String(rawKey == null ? '' : rawKey)
    .trim()
    .toLowerCase()
    .replace(/^-+|-+$/g, '')
    .replace(/[^a-z]/g, '')
  if (!bare) return ''
  if (kind === 'prefix') return `${bare}-`
  if (kind === 'suffix') return `-${bare}`
  return bare
}

const MORPHEME_SYSTEM =
  'You are an English etymology and morphology coach for Chinese learners. ' +
  'Analyze English word-building cleanly without inventing fake roots. Reply with JSON only.'

/**
 * Validate and normalize an LLM-generated word morpheme breakdown.
 *
 * @returns {{wordKey:string, splittable:boolean, parts:Array<{text:string, kind:string, affixKey:string, meaning:string}>, mnemonic:string, etymology:string, source:'llm'} | null}
 */
export function normalizeMorphemeResult(raw, wordKey) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const key = String(wordKey || '').trim().toLowerCase()
  if (!key) return null

  const splittable = raw.splittable === true || raw.splittable === 1
  const mnemonic = clean(raw.mnemonic).slice(0, 140)
  const etymology = clean(raw.etymology).slice(0, 120)
  if (!HAS_CJK.test(mnemonic)) return null

  if (!splittable) {
    return {
      wordKey: key,
      splittable: false,
      parts: [],
      mnemonic,
      etymology,
      source: 'llm',
    }
  }

  const parts = []
  for (const item of Array.isArray(raw.parts) ? raw.parts : []) {
    if (!item || typeof item !== 'object') continue
    if (parts.length >= 6) break
    const kind = normalizeKind(item.kind)
    if (!kind) continue
    const affixKey = normalizeAffixKeyForKind(item.affixKey ?? item.affix_key ?? item.text, kind)
    const text = clean(item.text).slice(0, 32) || affixKey
    const meaning = clean(item.meaning).slice(0, 32)
    if (!affixKey || !HAS_LATIN.test(text) || !HAS_CJK.test(meaning)) continue
    parts.push({ text, kind, affixKey, meaning })
  }

  if (parts.length < 1) return null
  return {
    wordKey: key,
    splittable: true,
    parts,
    mnemonic,
    etymology,
    source: 'llm',
  }
}

function formatCandidateAffixes(affixes) {
  return (Array.isArray(affixes) ? affixes : [])
    .map((a) => {
      const variants = Array.isArray(a.variants) && a.variants.length ? ` [${a.variants.join(', ')}]` : ''
      return `- ${a.affixKey} (${a.affixKind}): ${a.meaningZh || ''}${variants}`
    })
    .join('\n')
}

/**
 * Generate a structured morpheme breakdown & memory anchor for one English word.
 */
export async function generateWordMorpheme(
  ctx,
  config,
  { word, meaning = '', pos = '', candidateAffixes = [], reasoningEffort, signal } = {},
) {
  const targetWord = clean(word).slice(0, 64)
  const wordKey = targetWord.toLowerCase()
  if (!wordKey) throw new Error('缺少单词')

  const gloss = clean(meaning).slice(0, 200)
  const wordPos = clean(pos).slice(0, 24)
  const candidatesText = formatCandidateAffixes(candidateAffixes)

  let prompt = `Word: ${targetWord}\n`
  if (wordPos) prompt += `POS: ${wordPos}\n`
  if (gloss) prompt += `Chinese meaning: ${gloss}\n`
  if (candidatesText) {
    prompt += `\nCandidate canonical affixes (reuse the matching affixKey and kind when valid; ignore false surface matches):\n${candidatesText}\n`
  }

  prompt +=
    '\nRules:\n' +
    '- Decide honestly if the word has genuine English/Latin/Greek word-building parts (`splittable: true`) or is an unsplittable native/short/opaque word (`splittable: false`, `parts: []`). NEVER invent folk etymology or fake roots.\n' +
    '- For `splittable: true`, split into ordered `parts` (`prefix` -> `root` -> `suffix`), each with:\n' +
    '  - `text`: surface form in this word (e.g. "com-", "abs-", "tract", "-ible")\n' +
    '  - `kind`: "prefix" | "root" | "suffix"\n' +
    '  - `affixKey`: canonical lowercase key (prefix ends with "-", e.g. "con-", "ab-"; suffix starts with "-", e.g. "-able", "-tion"; root bare, e.g. "tract"). Normalize assimilation variants (com-/col-/cor- -> con-, il-/im-/ir- -> in-, -ible -> -able when matching).\n' +
    '  - `meaning`: single context-accurate Simplified Chinese gloss (<= 10 chars; NEVER dump multiple senses like "不/无/向内").\n' +
    '- `mnemonic`: 1-2 concise Simplified Chinese sentences (<= 80 chars) explaining how the parts combine into the meaning (or a brief honest whole-word memory tip when `splittable: false`).\n' +
    '- `etymology`: optional brief origin note in Simplified Chinese (e.g. "拉丁语 abstrahere", or "" if unnecessary).\n' +
    'Reply with ONLY this JSON:\n' +
    '{"splittable":true,"parts":[{"text":"abs-","kind":"prefix","affixKey":"ab-","meaning":"离开"},{"text":"tract","kind":"root","affixKey":"tract","meaning":"拉"}],"mnemonic":"1-2句简明中文构词助记","etymology":"可选简短词源"}'

  const text = await completeText(ctx, config, {
    system: MORPHEME_SYSTEM,
    prompt,
    temperature: 0.2,
    maxTokens: 800,
    purpose: 'english-gym-word-morpheme',
    reasoningEffort,
    signal,
  })

  const parsed = extractJson(text)
  const normalized = normalizeMorphemeResult(parsed, wordKey)
  if (!normalized) {
    throw new Error('构词拆解生成失败，请重试')
  }
  return normalized
}
