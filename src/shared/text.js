/** Pure text & normalization helpers shared across host and client. */

/** Normalize an English answer for a cheap exact/fuzzy comparison. */
export function normalize(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[.!?,;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function words(text) {
  return normalize(text)
    .replace(/[^a-z0-9' ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
}

/** Jaccard-ish token overlap in [0,1]. */
export function tokenOverlap(a, b) {
  const A = new Set(words(a))
  const B = new Set(words(b))
  if (A.size === 0 || B.size === 0) return 0
  let inter = 0
  for (const w of A) if (B.has(w)) inter += 1
  return inter / Math.max(A.size, B.size)
}

export function escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function cleanStr(val, maxLen = 200) {
  if (typeof val !== 'string') return ''
  const collapsed = val.replace(/\s+/g, ' ').trim()
  return Number.isFinite(maxLen) && maxLen > 0 ? collapsed.slice(0, maxLen) : collapsed
}

/** Normalize an array of `{en, zh}` expression highlights, deduplicating by `en`. */
export function normalizeHighlights(raw, { maxItems = 4, maxEn = 60, maxZh = 40 } = {}) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const en = cleanStr(item.en, maxEn)
    const zh = cleanStr(item.zh, maxZh)
    if (!en || !zh) continue
    const key = en.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ en, zh })
    if (out.length >= maxItems) break
  }
  return out
}
