import { completeText, extractJson } from '../../core/llm.js'
import { normalize } from '../../shared/text.js'

const ZH2EN_SYSTEM =
  'You are a native-English senior software engineer coaching a Chinese developer on spoken workplace English. ' +
  'Respond with JSON only.'

const EN2ZH_SYSTEM =
  'You are a pragmatic native-English senior software engineer coaching a Chinese developer on spoken workplace English. ' +
  'Respond with JSON only.'

function cleanStr(val, maxLen) {
  if (typeof val !== 'string') return ''
  return val.replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

function normalizeHighlights(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const en = cleanStr(item.en, 60)
    const zh = cleanStr(item.zh, 40)
    if (!en || !zh) continue
    const key = en.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ en, zh })
    if (out.length >= 3) break
  }
  return out
}

function stripStressMarkers(text) {
  return String(text || '').replace(/\*\*([^*]+)\*\*/g, '$1')
}

function buildZh2EnPrompt(text) {
  return (
    `The developer just sent this real Chinese work prompt to their AI coding assistant:\n"""${text}"""\n\n` +
    'Turn it into 1-2 natural, idiomatic SPOKEN English sentences the developer could say aloud to a colleague or voice-input into an AI assistant.\n' +
    'Rules:\n' +
    '- Distill long or multi-clause requests into clear, natural spoken intent (do NOT translate word-for-word into stiff written prose).\n' +
    '- Preserve technical nouns/identifiers when essential (e.g. API, token, SQLite, hook).\n' +
    '- Wrap 2-4 key stressed content words in **word** (e.g. **intermittently**, **connection** pool) to guide silent rhythm reading.\n' +
    '- Provide `casualEn` only if a noticeably shorter, super-casual 1-line spoken phrasing makes sense; otherwise empty string "".\n' +
    '- Extract 2-3 useful spoken English chunks/collocations from your `spokenEn` with concise Simplified Chinese glosses.\n\n' +
    'Reply with ONLY this JSON:\n' +
    '{"summaryZh": "原句核心意图概括（不超过60字）", "spokenEn": "natural spoken English with **stressed** words", "casualEn": "optional shorter casual phrasing or empty string", "highlights": [{"en": "spoken chunk", "zh": "简短中文"}]}'
  )
}

function buildEn2ZhPrompt(text, mixed) {
  const mixedNote = mixed
    ? '- The user mixed in a few Chinese words where they got stuck; smoothly replace those Chinese gaps with idiomatic spoken English in `spokenEn`.\n'
    : ''
  return (
    `The developer just sent this real English${mixed ? ' (with a few Chinese words)' : ''} work prompt (possibly via speech-to-text):\n"""${text}"""\n\n` +
    'Evaluate it as spoken workplace English and provide a faithful Chinese back-translation so they can verify what a listener actually hears.\n' +
    'Rules:\n' +
    '- Ignore missing punctuation or capitalization artifacts from speech-to-text.\n' +
    mixedNote +
    '- `summaryZh`: Faithful Simplified Chinese back-translation of what the user\'s input actually conveys to a native listener (reflect any ambiguity or awkwardness honestly).\n' +
    '- `score`: 0-100 pragmatic spoken naturalness & clarity score.\n' +
    '- `verdict`: Short 4-8 Chinese char tag (e.g. "地道自然", "清楚但略中式", "意思模糊", "语法有小瑕疵").\n' +
    '- `spokenEn`: Natural spoken rewrite by a native engineer with 2-4 stressed content words wrapped in **word**. If score >= 92 and the original is already natural, keep `spokenEn` very close to the original (just adding **stress** markers) instead of forcing unnecessary synonyms.\n' +
    '- `tip`: 1-2 concise sentences of practical feedback in Simplified Chinese.\n' +
    '- `asrHint`: If a word looks like an obvious speech-recognition homophone error (e.g. "catch" instead of "cache", "suit" instead of "suite"), give a brief Chinese note; otherwise "".\n' +
    '- `highlights`: 2-3 useful spoken chunks from `spokenEn` with concise Chinese glosses.\n\n' +
    'Reply with ONLY this JSON:\n' +
    '{"summaryZh": "忠实中文回译", "score": 82, "verdict": "清楚但略中式", "spokenEn": "natural rewrite with **stress**", "tip": "1-2句中文点评", "asrHint": "", "highlights": [{"en": "chunk", "zh": "简短中文"}]}'
  )
}

/**
 * Run one lightweight LLM analysis for a filtered user work instruction.
 * Always forces `reasoningEffort: 'off'` for low latency and low token cost.
 */
export async function analyzeInstruction(ctx, conf, { text, mode, mixed = false, signal } = {}) {
  const cleanText = cleanStr(text, 500)
  if (!cleanText) throw new Error('empty instruction text')
  const isZh2En = mode === 'zh2en'

  const raw = await completeText(ctx, conf, {
    system: isZh2En ? ZH2EN_SYSTEM : EN2ZH_SYSTEM,
    prompt: isZh2En ? buildZh2EnPrompt(cleanText) : buildEn2ZhPrompt(cleanText, mixed),
    temperature: 0.2,
    maxTokens: 700,
    purpose: 'english-gym-coach',
    reasoningEffort: 'off',
    signal,
  })

  const parsed = extractJson(raw)
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('coach analysis returned invalid JSON')
  }

  const spokenEn = cleanStr(parsed.spokenEn, 400)
  if (!spokenEn || !/[A-Za-z]{2,}/.test(spokenEn)) {
    throw new Error('coach analysis missing spokenEn')
  }

  const highlights = normalizeHighlights(parsed.highlights)

  if (isZh2En) {
    const summaryZh = cleanStr(parsed.summaryZh, 140) || cleanStr(cleanText, 80)
    let casualEn = cleanStr(parsed.casualEn, 240)
    if (casualEn && normalize(stripStressMarkers(casualEn)) === normalize(stripStressMarkers(spokenEn))) {
      casualEn = ''
    }
    return {
      mode: 'zh2en',
      mixed: false,
      summaryZh,
      spokenEn,
      casualEn,
      score: null,
      verdict: '',
      tip: '',
      asrHint: '',
      highlights,
    }
  }

  const summaryZh = cleanStr(parsed.summaryZh, 240)
  if (!summaryZh) {
    throw new Error('coach analysis missing summaryZh')
  }
  const rawScore = Number(parsed.score)
  const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(100, Math.round(rawScore))) : 80
  const verdict = cleanStr(parsed.verdict, 32) || (score >= 88 ? '地道自然' : score >= 70 ? '表达清楚' : '建议调整')
  const tip = cleanStr(parsed.tip, 280) || (score >= 90 ? '表达清晰自然，可以直接这样说。' : '核心意思明确，对照上方地道改写顺一遍会更自然。')
  const asrHint = cleanStr(parsed.asrHint, 180)

  return {
    mode: 'en2zh',
    mixed: Boolean(mixed),
    summaryZh,
    spokenEn,
    casualEn: '',
    score,
    verdict,
    tip,
    asrHint,
    highlights,
  }
}
