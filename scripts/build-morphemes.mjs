#!/usr/bin/env node
/**
 * Build src/features/word/data/morphemes.json for every built-in wordKey.
 *
 * The generator is deliberately conservative: a word is only split when its
 * whole spelling can be covered by known affixes/roots from affixes.json.
 * Everything else stays splittable=false with a short honest note.
 *
 *   node scripts/build-morphemes.mjs --analyze            # stats + samples, write nothing
 *   node scripts/build-morphemes.mjs --analyze --sample 120
 *   node scripts/build-morphemes.mjs --write              # write morphemes.json
 *   node scripts/build-morphemes.mjs --write --limit 500  # first N words only (debug)
 *   node scripts/build-morphemes.mjs --write --out tmp/morphemes.json
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA_DIR = path.join(ROOT, 'src/features/word/data')
const BANK_FILES = ['cet4.json', 'cet6.json', 'ielts.json', 'toefl.json']
const MORPHEME_FILE = path.join(DATA_DIR, 'morphemes.json')

const args = parseArgs(process.argv.slice(2))

// Roots that are too ambiguous for automatic segmentation. Manual overrides may
// still use them (the 50-word sample does), but the generator will not guess.
const WEAK_ROOTS = new Set([
  'son', 'leg', 'man', 'par',
])

// Known false positives from surface patterns; reviewed manually.
const BLOCKLIST = new Set([
  // --- 同形词根造成的误拆 ---
  'miner', 'mineral', 'minerals', 'mining', 'mine', 'mines',
  'imminent', 'eminent', 'eminence', 'prominent', 'prominence',
  'oblige', 'obligate', 'obligation', 'obligatory', 'obliging', 'ligament',
  'center', 'centre', 'central', 'centered', 'centers', 'centenary',
  'decent', 'decency', 'recent', 'recently', 'accent', 'accents', 'incentive', 'incentives',
  'portrait', 'portion', 'portions', 'portal', 'portray', 'proportion', 'proportional',
  'terrific', 'terrify', 'terrified', 'terror', 'terrorism', 'terrorist', 'terrible',
  'deterrent', 'deter', 'deterrence', 'termite', 'termites',
  'deliberate', 'deliberately', 'deliberation',
  'facial', 'feral', 'tenth', 'tenfold', 'venous', 'seventy', 'seven', 'seventeen', 'seventh',
  'delectable', 'mandible', 'mortar', 'mortise', 'crater', 'craters',
  'compaction', 'compact', 'compacted', 'placental', 'placenta', 'postcard', 'postcards',
  'mandan', 'obsidian', 'officious', 'pancreas', 'suffragist', 'suffrage',
  // --- 偶然匹配造成的误拆 ---
  'archive', 'archives', 'archival', 'anarchist', 'anarchy', 'anarchism',
  'determine', 'determined', 'determines', 'determining',
  'emergence', 'emergency', 'emerge', 'emerges', 'emerging', 'emergent',
  'fitness', 'fitting', 'fitted',
  'recover', 'recovery', 'recoverable', 'recovering',
  'cover', 'covers', 'covered', 'covering', 'coverage',
  'discover', 'discovery', 'discoverable', 'discovering', 'uncover', 'uncovered',
  'undermine', 'undermines', 'undermined',
  'theory', 'theories', 'theorem', 'theoretical', 'theoretically',
  'consider', 'consideration', 'considerable', 'considerate', 'considered', 'considering',
  'discard', 'discards', 'discarded', 'definite', 'definitely',
  'equality', 'equal', 'equalize', 'equalise', 'equally',
  'criterion', 'criteria', 'segregate', 'segregation', 'segregated',
  'evening', 'evenly', 'even', 'evenness',
  'experiment', 'experiments', 'experimental',
  'often', 'passport', 'passports', 'policy', 'policies', 'princess', 'prince', 'princes',
  'reality', 'real', 'realise', 'realize', 'realistic', 'really',
  'summarize', 'summarise', 'summary', 'summaries',
  'tender', 'tenderly', 'temper', 'temperate', 'temperature', 'temperament',
  'senator', 'senators', 'senate', 'seminar', 'seminars', 'seminary',
  'autonomous', 'autonomy', 'autonomic', 'astronomy', 'astronomer', 'astronomical',
  'economy', 'economic', 'economics', 'agronomy', 'gastronomy',
  'coalition', 'coalitions', 'coalesce', 'easter',
  'invitation', 'invite', 'invited', 'inviting', 'invites',
  'peasant', 'peasants', 'ferry', 'ferries',
  'intellect', 'intelligent', 'intelligence', 'intellectual', 'intelligible',
  'locality', 'local', 'locally', 'localize', 'localise',
  'vitality', 'vital', 'vitals',
  'decipher', 'deciphered', 'severity', 'severe', 'severely',
  'detriment', 'detrimental', 'credential', 'credentials', 'fluency', 'provenance', 'potency',
  'hydroponic', 'hydroponics', 'hydroponically', 'imperfect', 'imperfection',
  'performer', 'perform', 'performance', 'performed', 'performing',
  'researcher', 'research', 'search', 'searching', 'searched',
  'unanimity', 'unanimous', 'person', 'personal', 'personality', 'personnel',
  'personify', 'impersonal', 'reason', 'reasonable', 'reasoning', 'season', 'seasonal',
  'treason', 'sister', 'sisters', 'sisterly', 'mentor', 'mentors', 'mentoring',
  'anticipate', 'anticipation', 'anticipatory', 'commensal', 'commensalism',
  'religion', 'religious', 'outside', 'outsider', 'outsiders',
  'month', 'monthly', 'compelling', 'compellingly',
  'common', 'commonly', 'commonplace', 'commons', 'demon', 'demonic',
  'monster', 'monstrous', 'summit', 'hermit', 'interval', 'rival', 'potion', 'amount',
  'office', 'officer', 'official', 'officially',
  'former', 'formerly', 'formula', 'separate', 'separation', 'prepare', 'preparation',
  'apparatus', 'apparent', 'possess', 'possession', 'possessive', 'possesses',
  'semitic', 'eleven',
])

const PREFIX_MIN = 2
const SUFFIX_MIN = 2
const ROOT_MIN = 3
const MIN_WORD_LEN = 5
const MAX_PREFIXES = 2
const MAX_SUFFIXES = 2
const MAX_ROOTS = 3
const MAX_PARTS = 6
const SCORE_LIMIT = 3
const SAFE_SHORT_ROOTS = new Set([
  'act', 'cap', 'dic', 'fac', 'fer', 'fin', 'gen', 'log', 'min', 'mit',
  'pos', 'reg', 'sci', 'ten', 'vit', 'voc', 'vol', 'vor', 'bio', 'geo',
  'eco', 'zoo', 'zo',
])
const NATIVE_PREFIXES = new Set(['out-', 'over-', 'under-', 'fore-', 'mis-', 'non-', 'un-', 'be-'])
const RARE_SUFFIXES = new Set([
  '-ling', '-aceous', '-esque', '-ese', '-ess', '-fold', '-form', '-gen',
  '-genous', '-gram', '-itis', '-let', '-like', '-most', '-oid', '-some',
  '-ster', '-th', '-ward', '-wise',
])

const affixes = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'affixes.json'), 'utf8')).entries
const SEED_FILE = path.join(ROOT, 'scripts/morphemes-seed.json')
const manual = new Map()
if (fs.existsSync(SEED_FILE)) {
  for (const entry of JSON.parse(fs.readFileSync(SEED_FILE, 'utf8')).entries) {
    manual.set(entry.wordKey, entry)
  }
}
const banks = loadBanks()
const words = [...banks.keys()]

const index = buildIndex(affixes)
const report = {
  total: words.length,
  manual: 0,
  split: 0,
  native: 0,
  byParts: new Map(),
  byPattern: new Map(),
  failures: [],
}
const generated = new Map()

for (const [indexNum, word] of words.entries()) {
  if (args.limit && indexNum >= args.limit) break
  if (manual.has(word)) {
    generated.set(word, manual.get(word))
    report.manual += 1
    continue
  }
  const result = analyzeWord(word, index)
  if (result) {
    generated.set(word, result.entry)
    report.split += 1
    report.byParts.set(result.entry.parts.length, (report.byParts.get(result.entry.parts.length) || 0) + 1)
    const pattern = result.entry.parts.map((part) => part.kind[0]).join('')
    report.byPattern.set(pattern, (report.byPattern.get(pattern) || 0) + 1)
  } else {
    generated.set(word, makeNativeEntry(word))
    report.native += 1
  }
}

printReport()

if (args.dump) {
  const lines = [...generated.values()]
    .filter((entry) => entry.splittable)
    .map((entry) => `${entry.wordKey}:${entry.parts.map((part) => part.text).join('+')}`)
  const target = path.resolve(ROOT, args.dump)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, `${lines.join('\n')}\n`)
  console.log(`\ndumped ${lines.length} split words -> ${path.relative(ROOT, target)}`)
}

if (args.write) {
  const entries = [...generated.values()]
  const body = entries.map((entry) => `    ${JSON.stringify(entry)}`).join(',\n')
  const out = `{\n  "version": 1,\n  "entries": [\n${body}\n  ]\n}\n`
  const target = args.out ? path.resolve(ROOT, args.out) : MORPHEME_FILE
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, out)
  console.log(`\nwrote ${entries.length} entries -> ${path.relative(ROOT, target)} (${out.length} bytes)`)
}

// ---------------------------------------------------------------------------
// segmentation
// ---------------------------------------------------------------------------

function analyzeWord(word, idx) {
  if (word.length < MIN_WORD_LEN) return null
  if (BLOCKLIST.has(word)) return null
  if (!/^[a-z]+$/.test(word)) return null

  const prefixChains = collectPrefixChains(word, idx)
  const suffixChains = collectSuffixChains(word, idx)
  const candidates = []

  for (const prefix of prefixChains) {
    for (const suffix of suffixChains) {
      const middle = word.slice(prefix.end, suffix.start)
      if (middle.length < ROOT_MIN) continue
      for (const roots of collectRootChains(middle, idx)) {
        const parts = [...prefix.parts, ...roots, ...suffix.parts]
        const candidate = scoreCandidate(word, parts)
        if (candidate) candidates.push(candidate)
      }
    }
  }

  if (!candidates.length) return null
  candidates.sort(compareCandidates)
  const best = candidates[0]
  if (best.score > SCORE_LIMIT) return null
  return { entry: buildSplitEntry(word, best.parts), score: best.score }
}

function collectPrefixChains(word, idx) {
  const results = [{ parts: [], end: 0 }]
  let frontier = [{ parts: [], end: 0 }]
  for (let depth = 0; depth < MAX_PREFIXES; depth += 1) {
    const next = []
    for (const state of frontier) {
      for (const [surface, entries] of idx.prefixes) {
        if (entries.length !== 1) continue
        if (!word.startsWith(surface, state.end)) continue
        const end = state.end + surface.length
        if (end > word.length - ROOT_MIN) continue
        const chain = {
          parts: [...state.parts, { text: `${surface}-`, entry: entries[0] }],
          end,
        }
        results.push(chain)
        next.push(chain)
      }
    }
    frontier = next
  }
  return results
}

function collectSuffixChains(word, idx) {
  const results = [{ parts: [], start: word.length }]
  let frontier = [{ parts: [], start: word.length }]
  for (let depth = 0; depth < MAX_SUFFIXES; depth += 1) {
    const next = []
    for (const state of frontier) {
      for (const [surface, entries] of idx.suffixes) {
        if (entries.length !== 1) continue
        const start = state.start - surface.length
        if (start < ROOT_MIN) continue
        if (word.slice(start, state.start) !== surface) continue
        const chain = {
          parts: [{ text: `-${surface}`, entry: entries[0] }, ...state.parts],
          start,
        }
        results.push(chain)
        next.push(chain)
      }
    }
    frontier = next
  }
  return results
}

function collectRootChains(middle, idx) {
  const results = []
  function dfs(pos, parts) {
    if (pos === middle.length) {
      if (parts.length > 0) results.push(parts)
      return
    }
    if (parts.length >= MAX_ROOTS) return
    const pool = idx.rootsByFirst.get(middle[pos]) || []
    for (const [surface, entry] of pool) {
      if (!middle.startsWith(surface, pos)) continue
      dfs(pos + surface.length, [...parts, { text: surface, entry }])
    }
  }
  dfs(0, [])
  return results
}

function scoreCandidate(word, parts) {
  if (parts.length < 2 || parts.length > MAX_PARTS) return null
  const roots = parts.filter((part) => part.entry.affixKind === 'root')
  if (!roots.length) return null
  if (roots.some((part) => WEAK_ROOTS.has(part.entry.affixKey))) return null
  if (roots.some((part) => part.text.length < ROOT_MIN)) return null
  const affixCount = parts.length - roots.length
  if (parts.length >= 3 && affixCount === 0) return null

  const rootLetters = roots.reduce((sum, part) => sum + part.text.length, 0)
  const ratio = rootLetters / word.length

  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i].entry.affixKind !== 'prefix') continue
    if (!NATIVE_PREFIXES.has(parts[i].entry.affixKey)) continue
    const next = parts[i + 1]
    if (next.entry.affixKind === 'prefix') return null
    if (next.entry.affixKind === 'root' && next.text.length === 3) return null
  }

  if (parts.length === 2) {
    const root = roots[0]
    if (root.text.length < 4) {
      if (root.text.length !== 3) return null
      if (!SAFE_SHORT_ROOTS.has(root.entry.affixKey)) return null
      if (affixCount !== 1) return null
    }
    if (affixCount === 0 && roots.some((part) => part.text.length < 4)) return null
    if (parts[1].text === '-y' && root.text.length < 4) return null
  }

  let score = 0
  score += parts.length - 2
  if (roots.some((part) => part.text.length === 3)) score += 1
  if (ratio < 0.4) score += 2
  else if (ratio < 0.55) score += 1
  if (roots.length > 1) score += roots.length - 1
  if (affixCount === 0) score += 2
  if (parts.some((part) => part.entry.affixKind === 'suffix' && RARE_SUFFIXES.has(part.entry.affixKey))) score += 2
  if (parts.length === 3 && parts[0].entry.affixKind === 'prefix' && parts[2].entry.affixKind === 'suffix') score -= 1
  if (roots.some((part) => part.text.length >= 5)) score -= 1
  if (parts.length === 2 && affixCount === 1 && roots[0].text.length >= 4) score -= 1

  return { score, parts }
}

function compareCandidates(a, b) {
  if (a.score !== b.score) return a.score - b.score
  if (a.parts.length !== b.parts.length) return a.parts.length - b.parts.length
  const aRoot = Math.max(...a.parts.filter((p) => p.entry.affixKind === 'root').map((p) => p.text.length))
  const bRoot = Math.max(...b.parts.filter((p) => p.entry.affixKind === 'root').map((p) => p.text.length))
  return bRoot - aRoot
}

function buildSplitEntry(word, parts) {
  const core = coreMeaning(word)
  return {
    wordKey: word,
    splittable: true,
    parts: parts.map((part) => ({
      text: part.text,
      kind: part.entry.affixKind,
      affixKey: part.entry.affixKey,
      meaning: partMeaning(part.entry),
    })),
    mnemonic: makeSplitMnemonic(word, parts, core),
    etymology: '',
    source: 'builtin',
  }
}

// ---------------------------------------------------------------------------
// mnemonics
// ---------------------------------------------------------------------------

function makeSplitMnemonic(word, parts, core) {
  const full = parts.map((part) => `${part.text}(${partMeaning(part.entry)})`).join(' + ')
  const compact = parts.map((part) => `${part.text}(${trimTo(partMeaning(part.entry), 4)})`).join('+')
  const zhOnly = parts.map((part) => partMeaning(part.entry)).join(' + ')
  const candidates = [
    `由 ${full} 组合而成，表示“${core}”。`,
    `由 ${compact} 组合而成，表示“${core}”。`,
    `由“${zhOnly}”等部件组合而成，表示“${core}”。`,
    `由 ${parts.length} 个部件组合而成，表示“${core}”。`,
  ]
  for (const candidate of candidates) {
    if (charLen(candidate) <= 80 && latinRatio(candidate) <= 0.45) return candidate
  }
  return trimTo(candidates[candidates.length - 1], 80)
}

function makeNativeEntry(word) {
  const core = coreMeaning(word)
  const templates = [
    `直接记：${word} = ${core}，属于整体记忆词。`,
    `${word} 属整体记忆词，核心意思是“${core}”，不建议强行拆解。`,
    `把 ${word} 与“${core}”直接挂钩记忆，本词典暂未收录其构词部件。`,
    `${word} 按整体记忆即可，核心意思是“${core}”。`,
    `${word} 是本词典暂未收录构词部件的词，整体记作“${core}”。`,
    `${word} 属于本词典暂未收录构词部件的词，建议整体记忆，核心意思是“${core}”。`,
  ]
  const start = hash(word) % templates.length
  for (let offset = 0; offset < templates.length; offset += 1) {
    const candidate = templates[(start + offset) % templates.length]
    if (charLen(candidate) <= 80 && latinRatio(candidate) <= 0.45) {
      return {
        wordKey: word,
        splittable: false,
        parts: [],
        mnemonic: candidate,
        etymology: '',
        source: 'builtin',
      }
    }
  }
  return {
    wordKey: word,
    splittable: false,
    parts: [],
    mnemonic: trimTo(templates[templates.length - 1], 80),
    etymology: '',
    source: 'builtin',
  }
}

function coreMeaning(word) {
  const entry = banks.get(word)
  if (!entry) return word
  const raw = String(entry.meaning || '').trim()
  if (!raw) return word
  let first = raw.split(/[；;，,、]/)[0].replace(/^\[[^\]]*\]\s*/, '').trim()
  first = first.replace(/^[（(][^）)]*[）)]\s*/, '')
  first = first.replace(/[（(][^）)]*[）)]/g, '')
  first = first.replace(/[（(].*$/, '').replace(/[）)]/g, '')
  first = first.replace(/[。.!！?？\s]+$/g, '').trim()
  return trimTo(first || raw, 14)
}

function partMeaning(entry) {
  const raw = String(entry.meaningZh || '').trim()
  const senses = raw.split(/[；;]/).map((sense) => sense.trim()).filter(Boolean)
  if (entry.affixKind === 'prefix' && senses.length > 1) {
    let out = senses[0]
    for (const sense of senses.slice(1)) {
      const next = `${out}/${sense}`
      if (charLen(next) > 8) break
      out = next
    }
    return out
  }
  return trimTo(senses[0] || raw, 8)
}

function shortMeaning(text, max = 8) {
  const raw = String(text || '').trim()
  const first = raw.split(/[；;，,、]/)[0].trim() || raw
  return trimTo(first, max)
}

function charLen(value) {
  return Array.from(String(value || '')).length
}

function latinRatio(text) {
  const letters = (String(text || '').match(/[A-Za-z]/g) || []).length
  const total = charLen(text)
  return total ? letters / total : 0
}

function trimTo(text, max) {
  const chars = Array.from(String(text || ''))
  if (chars.length <= max) return chars.join('')
  return `${chars.slice(0, max - 1).join('')}…`
}

function hash(text) {
  let value = 0
  for (const ch of text) value = (value * 31 + ch.codePointAt(0)) >>> 0
  return value
}

// ---------------------------------------------------------------------------
// reporting
// ---------------------------------------------------------------------------

function printReport() {
  const processed = report.split + report.native + report.manual
  console.log(`words: ${report.total} (processed ${processed})`)
  console.log(`manual kept: ${report.manual}`)
  console.log(`split: ${report.split} (${pct(report.split, processed)})`)
  console.log(`native: ${report.native} (${pct(report.native, processed)})`)
  console.log(`parts: ${formatCounts(report.byParts)}`)
  console.log(`patterns: ${formatCounts(report.byPattern)}`)
  if (args.sample) printSamples(args.sample)
}

function printSamples(limit) {
  const splitEntries = [...generated.values()].filter((entry) => entry.splittable)
  const nativeEntries = [...generated.values()].filter((entry) => !entry.splittable)
  console.log(`\nsplit sample (${Math.min(limit, splitEntries.length)}):`)
  for (const entry of pickEvenly(splitEntries, limit)) {
    console.log(`  ${entry.wordKey.padEnd(18)} ${entry.parts.map((p) => `${p.text}[${p.affixKey}]`).join(' + ')}`)
    console.log(`  ${''.padEnd(18)} ${entry.mnemonic}`)
  }
  console.log(`\nnative sample (10):`)
  for (const entry of pickEvenly(nativeEntries, 10)) {
    console.log(`  ${entry.wordKey.padEnd(18)} ${entry.mnemonic}`)
  }
}

function pickEvenly(list, count) {
  if (list.length <= count) return list
  const out = []
  for (let i = 0; i < count; i += 1) {
    out.push(list[Math.floor((i * list.length) / count)])
  }
  return out
}

function formatCounts(map) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key, value]) => `${key}:${value}`)
    .join('  ')
}

function pct(part, total) {
  return total ? `${((part / total) * 100).toFixed(1)}%` : '0%'
}

// ---------------------------------------------------------------------------
// loading
// ---------------------------------------------------------------------------

function loadBanks() {
  const map = new Map()
  for (const file of BANK_FILES) {
    const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'))
    for (const row of data.entries || []) {
      const word = String(row.word || '').trim().toLowerCase()
      const meaning = String(row.meaning || '').trim()
      if (!word || !meaning) continue
      if (!map.has(word)) map.set(word, row)
    }
  }
  return map
}

function buildIndex(entries) {
  const prefixes = new Map()
  const suffixes = new Map()
  const roots = new Map()
  const add = (map, surface, entry) => {
    if (!map.has(surface)) map.set(surface, [])
    map.get(surface).push(entry)
  }
  for (const entry of entries) {
    for (const variant of entry.variants || []) {
      if (entry.affixKind === 'prefix') {
        const surface = variant.replace(/-$/, '')
        const isExE = variant === 'e-' && entry.affixKey === 'ex-'
        if (surface.length < PREFIX_MIN && !isExE) continue
        add(prefixes, surface, entry)
      } else if (entry.affixKind === 'suffix') {
        const surface = variant.replace(/^-/, '')
        if (surface.length < SUFFIX_MIN) continue
        add(suffixes, surface, entry)
      } else {
        if (variant.length < ROOT_MIN) continue
        add(roots, variant, entry)
      }
    }
  }
  const rootsByFirst = new Map()
  for (const [surface, list] of roots) {
    if (list.length !== 1) continue
    const first = surface[0]
    if (!rootsByFirst.has(first)) rootsByFirst.set(first, [])
    rootsByFirst.get(first).push([surface, list[0]])
  }
  for (const list of rootsByFirst.values()) {
    list.sort((a, b) => b[0].length - a[0].length)
  }
  return { prefixes, suffixes, roots, rootsByFirst }
}

function parseArgs(argv) {
  const out = { analyze: false, write: false, sample: 0, limit: 0, out: '', dump: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--analyze') out.analyze = true
    else if (arg === '--write') out.write = true
    else if (arg === '--sample') out.sample = Number(argv[++i]) || 0
    else if (arg === '--limit') out.limit = Number(argv[++i]) || 0
    else if (arg === '--out') out.out = argv[++i] || ''
    else if (arg === '--dump') out.dump = argv[++i] || ''
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/build-morphemes.mjs (--analyze | --write) [--sample N] [--limit N] [--out FILE]',
      )
      process.exit(0)
    } else {
      console.error(`unknown argument: ${arg}`)
      process.exit(1)
    }
  }
  if (!out.analyze && !out.write) out.analyze = true
  return out
}
