/** Text & phonetic validation helpers scoped to word banks and drills. */

import { escapeRegExp } from '#shared/text.js'

function targetTokenRegex(word) {
  return new RegExp(`(?<![A-Za-z0-9'’-])${escapeRegExp(word)}(?![A-Za-z0-9'’-])`, 'gi')
}

function countSubstring(text, needle) {
  if (!needle) return 0
  let count = 0
  let from = 0
  while (true) {
    const index = text.indexOf(needle, from)
    if (index < 0) return count
    count += 1
    from = index + needle.length
  }
}

/**
 * Replace every standalone occurrence of `word` with "____".
 * Only safe when the word does not also appear inside other tokens
 * (abandoned / unhappy / counterexample) — those would leak the spelling.
 */
export function blankTarget(text, word) {
  const sentence = String(text || '')
  const target = String(word || '').trim()
  if (!sentence || !target) return { text: '', ok: false }
  const tokens = sentence.match(targetTokenRegex(target)) || []
  if (!tokens.length) return { text: '', ok: false }
  const substringCount = countSubstring(sentence.toLowerCase(), target.toLowerCase())
  if (substringCount !== tokens.length) return { text: '', ok: false }
  return { text: sentence.replace(targetTokenRegex(target), '____'), ok: true }
}

/** Pre-answer payload: the sentence with the target blanked, or '' when unsafe. */
export function scrubExample(word, example) {
  const result = blankTarget(example, word)
  return result.ok ? result.text : ''
}

/** Quality gate used by the generator/verifier. */
export function isCleanExample(word, example, exampleZh) {
  const en = String(example || '').trim()
  const zh = String(exampleZh || '').trim()
  if (en.length < 10 || en.length > 200) return false
  if (!/^[\x20-\x7E]+$/.test(en)) return false
  if (!/^[A-Z"']/.test(en)) return false
  if (!/[.?!]["']?$/.test(en)) return false
  if (!blankTarget(en, word).ok) return false
  if (zh.length < 4 || zh.length > 160) return false
  if (!/[\u4e00-\u9fff]/.test(zh)) return false
  if (/[A-Za-z]/.test(zh)) return false
  return true
}

/** Normalize an IPA transcription (strip outer slashes/brackets, unify IPA symbols). */
export function normalizePhonetic(value) {
  const raw = String(value == null ? '' : value)
    .trim()
    .replace(/^[/[\]\s]+|[/[\]\s]+$/g, '')
    .replace(/\u03b5/g, '\u025b')
    .replace(/\u0279/g, 'r')
    .replace(/\u026b/g, 'l')
    .replace(/\u0261/g, 'g')
    .replace(/'/g, '\u02c8')
    .replace(/:/g, '\u02d0')
    .replace(/\s+/g, ' ')
    .trim()
  if (!raw) return ''
  return raw.slice(0, 64).trim()
}

/** Validate a normalized IPA string for safe offline storage and UI display. */
export function isCleanPhonetic(value) {
  if (typeof value !== 'string') return false
  if (!value || value.length > 64) return false
  if (/^[/[\]]|[/[\]]$/.test(value)) return false
  if (/[\x00-\x1f\x7f]/.test(value)) return false
  if (/[\u4e00-\u9fff]/.test(value)) return false
  if (/[0-9]/.test(value)) return false
  if (/[<>]/.test(value)) return false
  return true
}
