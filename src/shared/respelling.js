/**
 * Isomorphic Chinese Pinyin-style pronunciation respelling converter.
 *
 * Converts IPA transcriptions into plain ASCII syllable-hyphenated respelling
 * aligned with Pinyin intuition (e.g. `e-KA-me-deit`, `NEI-shen`, `AI-lend`),
 * with primary stress in UPPERCASE so Chinese speakers can read silently at a glance.
 */

export const RESPELLING_GUIDE = [
  // Vowels / Rhymes (16)
  { group: 'vowel', code: 'a', eg: 'car', note: '拼音 啊（car / cat / cup）' },
  { group: 'vowel', code: 'o', eg: 'water', note: '拼音 哦（hot / water / law）' },
  { group: 'vowel', code: 'e', eg: 'about', note: '拼音 额（about / bed）' },
  { group: 'vowel', code: 'i', eg: 'see', note: '拼音 衣（see / sit）' },
  { group: 'vowel', code: 'u', eg: 'food', note: '拼音 乌（food / book）' },
  { group: 'vowel', code: 'er', eg: 'bird', note: '拼音 儿·卷舌（bird / water）' },
  { group: 'vowel', code: 'ei', eg: 'day', note: '拼音 ei（day / nation）' },
  { group: 'vowel', code: 'ai', eg: 'island', note: '拼音 ai（eye / island）' },
  { group: 'vowel', code: 'ou', eg: 'go', note: '拼音 ou（go / ocean）' },
  { group: 'vowel', code: 'ao', eg: 'now', note: '拼音 ao（now / doubt）' },
  { group: 'vowel', code: 'oi', eg: 'boy', note: '拼音 o+i（boy / coin）' },
  { group: 'vowel', code: 'ar', eg: 'car', note: '啊+卷舌（car / star）' },
  { group: 'vowel', code: 'or', eg: 'more', note: '哦+卷舌（more / door）' },
  { group: 'vowel', code: 'air', eg: 'care', note: '爱+卷舌（care / air）' },
  { group: 'vowel', code: 'ier', eg: 'here', note: '衣+卷舌（here / ear）' },
  { group: 'vowel', code: 'uer', eg: 'pure', note: '乌+卷舌（pure / tour）' },
  // Consonants (23)
  { group: 'consonant', code: 'th', eg: 'think', note: '咬舌轻/浊音（think / this）' },
  { group: 'consonant', code: 'zh', eg: 'vision', note: '浊音 日（vision / genre）' },
  { group: 'consonant', code: 'sh', eg: 'she', note: '拼音 sh 嘘（she / nation）' },
  { group: 'consonant', code: 'ch', eg: 'church', note: '拼音 ch 吃（church / chair）' },
  { group: 'consonant', code: 'j', eg: 'judge', note: '类似“吉”（judge / job）' },
  { group: 'consonant', code: 'ng', eg: 'sing', note: '后鼻音 嗯（sing / king）' },
  { group: 'consonant', code: 'v', eg: 'vision', note: '上齿轻咬下唇（very / vision）' },
  { group: 'consonant', code: 'r', eg: 'red', note: '卷舌轻读 r（red / right）' },
  { group: 'consonant', code: 'y', eg: 'yes', note: '拼音 y 衣（yes / queue）' },
  { group: 'consonant', code: 'w', eg: 'water', note: '拼音 w 乌（water / we）' },
  { group: 'consonant', code: 'p', eg: 'pen', note: '拼音 p 轻送气（pen / map）' },
  { group: 'consonant', code: 'b', eg: 'book', note: '拼音 b（book / big）' },
  { group: 'consonant', code: 't', eg: 'time', note: '拼音 t 轻读（time / cat）' },
  { group: 'consonant', code: 'd', eg: 'day', note: '拼音 d（day / good）' },
  { group: 'consonant', code: 'k', eg: 'key', note: '拼音 k（key / back）' },
  { group: 'consonant', code: 'g', eg: 'go', note: '拼音 g（go / big）' },
  { group: 'consonant', code: 'f', eg: 'food', note: '拼音 f（food / off）' },
  { group: 'consonant', code: 's', eg: 'see', note: '拼音 s（see / bus）' },
  { group: 'consonant', code: 'z', eg: 'zoo', note: '浊音 z（zoo / is）' },
  { group: 'consonant', code: 'h', eg: 'hat', note: '拼音 h 轻呼气（hat / hi）' },
  { group: 'consonant', code: 'm', eg: 'map', note: '拼音 m 闭唇（map / time）' },
  { group: 'consonant', code: 'n', eg: 'no', note: '拼音 n 鼻音（no / sun）' },
  { group: 'consonant', code: 'l', eg: 'law', note: '拼音 l（law / all）' },
]

/** Filter and rank RESPELLING_GUIDE items by symbol code, example word, or Chinese note. */
export function filterRespellingGuide(query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return RESPELLING_GUIDE

  const scored = []
  RESPELLING_GUIDE.forEach((item, index) => {
    const code = item.code.toLowerCase()
    const eg = item.eg.toLowerCase()
    const note = item.note.toLowerCase()
    let rank = 99
    if (code === q) rank = 0
    else if (code.startsWith(q)) rank = 1
    else if (code.includes(q)) rank = 2
    else if (eg.includes(q) || note.includes(q)) rank = 3
    if (rank < 99) scored.push({ item, rank, index })
  })

  scored.sort((a, b) => a.rank - b.rank || a.index - b.index)
  return scored.map((entry) => entry.item)
}

const ONSETS_3 = new Set(['spr', 'str', 'skr', 'spl', 'skw', 'skj', 'spj', 'stj'])
const ONSETS_2 = new Set([
  'pr', 'br', 'tr', 'dr', 'kr', 'gr', 'fr', 'θr', 'ʃr',
  'pl', 'bl', 'kl', 'gl', 'fl', 'sl',
  'tw', 'dw', 'kw', 'gw', 'sw', 'θw',
  'sp', 'st', 'sk', 'sm', 'sn', 'sf',
  'pj', 'bj', 'tj', 'dj', 'kj', 'gj', 'fj', 'vj', 'mj', 'nj', 'hj', 'lj', 'sj', 'zj', 'θj',
])

// Ordered longest-match-first within each group.
const TRIPHTHONGS = [
  ['aɪə', 'ai', 'e'],
  ['aɪɝ', 'ai', 'er'],
  ['aɪɚ', 'ai', 'er'],
  ['aʊə', 'ao', 'e'],
  ['aʊɝ', 'ao', 'er'],
  ['aʊɚ', 'ao', 'er'],
  ['eɪə', 'ei', 'e'],
  ['əʊə', 'ou', 'e'],
  ['oʊə', 'ou', 'e'],
]

const VOWELS = [
  // Diphthongs
  ['eɪ', 'ei'],
  ['aɪ', 'ai'],
  ['ɔɪ', 'oi'],
  ['oɪ', 'oi'],
  ['aʊ', 'ao'],
  ['əʊ', 'ou'],
  ['əu', 'ou'],
  ['oʊ', 'ou'],
  ['ɪə', 'ier'],
  ['iə', 'ier'],
  ['ɛə', 'air'],
  ['eə', 'air'],
  ['ʊə', 'uer'],
  ['uə', 'uer'],
  // Long / r-colored / US tense vowels
  ['iː', 'i'],
  ['uː', 'u'],
  ['ɑː', 'a'],
  ['ɔː', 'o'],
  ['ɜː', 'er'],
  ['ɝ', 'er'],
  ['ɚ', 'er'],
  ['i', 'i'],
  ['u', 'u'],
  ['ɑ', 'a'],
  ['ɔ', 'o'],
  ['o', 'o'],
  ['ɜ', 'er'],
  // Short / lax vowels
  ['æ', 'a'],
  ['ɛ', 'e'],
  ['e', 'e'],
  ['ɪ', 'i'],
  ['ɒ', 'o'],
  ['ʌ', 'a'],
  ['ʊ', 'u'],
  ['a', 'a'],
  // Schwa / near-open central
  ['ə', 'e'],
  ['ɐ', 'e'],
]

const CONSONANTS = [
  ['tʃ', 'ch'],
  ['dʒ', 'j'],
  ['ʃ', 'sh'],
  ['ʒ', 'zh'],
  ['θ', 'th'],
  ['ð', 'th'],
  ['ŋ', 'ng'],
  ['j', 'y'],
  ['p', 'p'],
  ['b', 'b'],
  ['t', 't'],
  ['d', 'd'],
  ['k', 'k'],
  ['g', 'g'],
  ['f', 'f'],
  ['v', 'v'],
  ['s', 's'],
  ['z', 'z'],
  ['h', 'h'],
  ['m', 'm'],
  ['n', 'n'],
  ['l', 'l'],
  ['r', 'r'],
  ['w', 'w'],
]

const R_MERGE = new Map([
  ['ɑ', 'ar'],
  ['ɑː', 'ar'],
  ['ɔ', 'or'],
  ['ɔː', 'or'],
  ['ɛ', 'air'],
  ['e', 'air'],
  ['i', 'ier'],
  ['iː', 'ier'],
  ['ɪ', 'ier'],
  ['ʊ', 'uer'],
  ['u', 'uer'],
  ['uː', 'uer'],
])

const CENTRING_DIPHTHONGS = new Set(['ɪə', 'iə', 'ɛə', 'eə', 'ʊə', 'uə'])

/** Strip outer delimiters, POS annotations, optional (r), and normalize IPA variants. */
export function cleanIpaForRespelling(ipa) {
  let s = String(ipa == null ? '' : ipa).trim()
  if (!s) return ''
  s = s.replace(/\(for\s+[^)]+\)/gi, '')
  s = s.replace(/^[/[\]\s]+|[/[\]\s]+$/g, '')
  s = s.replace(/\(r\)(?=\s|$)/g, '')
  s = s.replace(/[()]/g, '')
  s = s
    .replace(/\u03b5/g, '\u025b')
    .replace(/\u0279/g, 'r')
    .replace(/\u026b/g, 'l')
    .replace(/\u0261/g, 'g')
    .replace(/'/g, '\u02c8')
    .replace(/:/g, '\u02d0')
    .replace(/[.\s]+/g, '')
  return s.trim()
}

/** Tokenize cleaned IPA into V/C tokens with stress propagated from pre-onset markers. */
export function tokenizeIpa(cleaned) {
  const s = String(cleaned || '')
  const tokens = []
  let i = 0
  let pendingStress = 0

  while (i < s.length) {
    const ch = s[i]
    if (ch === '\u02c8') {
      pendingStress = 1
      i += 1
      continue
    }
    if (ch === '\u02cc') {
      if (pendingStress !== 1) pendingStress = 2
      i += 1
      continue
    }
    if (ch === '\u02d0') {
      i += 1
      continue
    }

    let matched = false
    for (const [pat, firstPart, secondPart] of TRIPHTHONGS) {
      if (s.startsWith(pat, i)) {
        tokens.push({
          kind: 'V',
          ipa: pat.slice(0, 2),
          rep: firstPart,
          splitSecond: secondPart,
          stress: pendingStress,
        })
        pendingStress = 0
        i += pat.length
        matched = true
        break
      }
    }
    if (matched) continue

    for (const [pat, rep] of VOWELS) {
      // Avoid stealing the schwa of `əʊ`/`əu` when `i` precedes it (e.g. `ontario`).
      if (pat === 'iə' && (s.startsWith('\u0259\u028a', i + 1) || s.startsWith('\u0259u', i + 1))) {
        continue
      }
      if (s.startsWith(pat, i)) {
        tokens.push({
          kind: 'V',
          ipa: pat,
          rep,
          splitSecond: '',
          stress: pendingStress,
        })
        pendingStress = 0
        i += pat.length
        matched = true
        break
      }
    }
    if (matched) continue

    for (const [pat, rep] of CONSONANTS) {
      if (s.startsWith(pat, i)) {
        tokens.push({
          kind: 'C',
          ipa: pat,
          rep,
          preStress: pendingStress,
        })
        pendingStress = 0
        i += pat.length
        matched = true
        break
      }
    }
    if (!matched) i += 1
  }

  // Propagate pre-consonant stress (US CMU style) forward to the next vowel nucleus.
  let carry = 0
  for (const tok of tokens) {
    if (tok.kind === 'C') {
      if (tok.preStress) {
        carry = tok.preStress === 1 || carry === 1 ? 1 : 2
      }
    } else if (tok.kind === 'V' && carry) {
      tok.stress = tok.stress === 1 || carry === 1 ? 1 : 2
      carry = 0
    }
  }
  return tokens
}

function isValidOnset(cs) {
  if (cs.length === 0) return true
  if (cs.length === 1) return cs[0].ipa !== 'ŋ'
  const key = cs.map((c) => c.ipa).join('')
  if (cs.length === 2) return ONSETS_2.has(key)
  if (cs.length === 3) return ONSETS_3.has(key)
  return false
}

function splitConsonants(cs) {
  let split = cs.length
  for (let k = 0; k <= cs.length; k += 1) {
    if (isValidOnset(cs.slice(k))) {
      split = k
      break
    }
  }
  return [cs.slice(0, split), cs.slice(split)]
}

/**
 * Convert an IPA string into structured syllables: [{ text, stress }].
 * Returns [] if the input has no valid vowel or looks truncated against `word`.
 */
export function ipaToSyllables(ipa, options = {}) {
  const cleaned = cleanIpaForRespelling(ipa)
  if (!cleaned) return []

  const word = String(options.word || '').trim()
  if (word.length >= 4 && cleaned.replace(/[ˈˌː]/g, '').length <= 1) {
    return []
  }

  const tokens = tokenizeIpa(cleaned)
  const vowelIndexes = []
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].kind === 'V') vowelIndexes.push(i)
  }
  if (!vowelIndexes.length) return []

  const syls = vowelIndexes.map(() => ({ onset: [], vowel: null, coda: [], stress: 0 }))
  syls[0].onset = tokens.slice(0, vowelIndexes[0])

  for (let s = 0; s < vowelIndexes.length; s += 1) {
    const v = tokens[vowelIndexes[s]]
    syls[s].vowel = v
    syls[s].stress = v.stress
    if (s + 1 < vowelIndexes.length) {
      const between = tokens.slice(vowelIndexes[s] + 1, vowelIndexes[s + 1])
      const [coda, onset] = splitConsonants(between)
      syls[s].coda = coda
      syls[s + 1].onset = onset
    } else {
      syls[s].coda = tokens.slice(vowelIndexes[s] + 1)
    }
  }

  const expanded = []
  for (let s = 0; s < syls.length; s += 1) {
    const syl = syls[s]
    const v = syl.vowel
    const onsetStr = syl.onset.map((c) => c.rep).join('')
    let codaArr = syl.coda.slice()

    if (v.splitSecond) {
      expanded.push({ rawText: onsetStr + v.rep, stress: syl.stress === 1 ? 1 : syl.stress })
      const codaStr = codaArr.map((c) => c.rep).join('')
      expanded.push({ rawText: v.splitSecond + codaStr, stress: 0 })
      continue
    }

    let vStr = v.rep
    if (codaArr.length > 0 && codaArr[0].ipa === 'r' && R_MERGE.has(v.ipa)) {
      vStr = R_MERGE.get(v.ipa)
      codaArr = codaArr.slice(1)
    } else if (
      CENTRING_DIPHTHONGS.has(v.ipa) &&
      codaArr.length === 0 &&
      syls[s + 1] &&
      syls[s + 1].onset.length > 0 &&
      syls[s + 1].onset[0].ipa === 'r'
    ) {
      // Avoid double r across syllable boundary (e.g. `FE-bruer-i`, `on-TAIR-i-ou`).
      syls[s + 1].onset = syls[s + 1].onset.slice(1)
    } else if ((v.ipa === 'ə' || v.ipa === 'ɐ') && v.stress === 1) {
      // CMU US marks stressed /ʌ/ as `ˈə` (e.g. `subtle` -> `SA-tel`, `tough` -> `taf`).
      vStr = 'a'
    }

    const codaStr = codaArr.map((c) => c.rep).join('')
    const rawText = onsetStr + vStr + codaStr
    if (rawText) {
      expanded.push({ rawText, stress: syl.stress })
    }
  }

  if (!expanded.length) return []

  const isMulti = expanded.length > 1
  return expanded
    .map((item) => {
      const isPrimary = isMulti && item.stress === 1
      const cleanText = item.rawText.replace(/[^A-Za-z]/g, '')
      return {
        text: isPrimary ? cleanText.toUpperCase() : cleanText.toLowerCase(),
        stress: isPrimary ? 1 : item.stress === 2 ? 2 : 0,
      }
    })
    .filter((item) => item.text.length > 0)
}

/** Convert an IPA string into plain hyphenated respelling text (or ''). */
export function ipaToRespelling(ipa, options = {}) {
  const syllables = ipaToSyllables(ipa, options)
  if (!syllables.length) return ''
  return syllables.map((s) => s.text).join('-')
}

/**
 * Build display-ready respelling structure from uk / us / generic phonetic fields.
 * Automatically deduplicates UK and US when their respelling matches.
 */
export function buildRespellingDisplay({ uk, us, phonetic, word } = {}) {
  const ukSyllables = uk ? ipaToSyllables(uk, { accent: 'uk', word }) : []
  const usSyllables = us ? ipaToSyllables(us, { accent: 'us', word }) : []
  const genericSyllables = !uk && !us && phonetic ? ipaToSyllables(phonetic, { accent: 'us', word }) : []

  const ukText = ukSyllables.map((s) => s.text).join('-')
  const usText = usSyllables.map((s) => s.text).join('-')
  const genericText = genericSyllables.map((s) => s.text).join('-')

  if (ukSyllables.length && usSyllables.length) {
    if (ukText.toLowerCase() === usText.toLowerCase()) {
      return { kind: 'merged', syllables: usSyllables, text: usText }
    }
    return {
      kind: 'dual',
      uk: { syllables: ukSyllables, text: ukText },
      us: { syllables: usSyllables, text: usText },
    }
  }
  if (ukSyllables.length) {
    return { kind: 'single', tag: '英', syllables: ukSyllables, text: ukText }
  }
  if (usSyllables.length) {
    return { kind: 'single', tag: '美', syllables: usSyllables, text: usText }
  }
  if (genericSyllables.length) {
    return { kind: 'single', tag: '', syllables: genericSyllables, text: genericText }
  }
  return null
}
