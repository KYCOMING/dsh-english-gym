import { readJson } from '#core/store.js'
import { cleanStr } from '#shared/text.js'

export const CHUNK_CATEGORIES = [
  { id: 'all', label: '全部' },
  { id: 'phrasal', label: '短语动词' },
  { id: 'frame', label: '句型框架' },
  { id: 'collocation', label: '高频搭配' },
  { id: 'marker', label: '口语过渡' },
]

const VALID_CATEGORY_IDS = new Set(['phrasal', 'frame', 'collocation', 'marker'])

let catalogCache = null
let catalogByIdCache = null

export function categoryLabel(id) {
  const hit = CHUNK_CATEGORIES.find((c) => c.id === id)
  return hit ? hit.label : '口语语块'
}

/** Load and normalize the curated local spoken-chunk catalog. */
export function loadSpokenChunks() {
  if (catalogCache) return catalogCache
  const raw = readJson(new URL('./data/spokenChunks.json', import.meta.url), null)
  const rawEntries = raw && Array.isArray(raw.entries) ? raw.entries : []
  const out = []
  const seen = new Set()

  for (const row of rawEntries) {
    if (!row || typeof row !== 'object') continue
    const id = cleanStr(row.id, 80).toLowerCase()
    const en = cleanStr(row.en, 120)
    const zh = cleanStr(row.zh, 120)
    const category = VALID_CATEGORY_IDS.has(row.category) ? row.category : 'collocation'
    const tip = cleanStr(row.tip, 240)
    if (!id || !en || !zh || seen.has(id) || !Array.isArray(row.scenes) || !row.scenes.length) continue

    const scenes = []
    for (const sc of row.scenes) {
      if (!sc || typeof sc !== 'object') continue
      const before = typeof sc.before === 'string' ? sc.before : ''
      const after = typeof sc.after === 'string' ? sc.after : ''
      const answer = cleanStr(sc.answer, 80)
      const scZh = cleanStr(sc.zh, 200)
      const distractors = Array.isArray(sc.distractors)
        ? sc.distractors.map((d) => cleanStr(d, 80)).filter(Boolean)
        : []
      const aliases = Array.isArray(sc.aliases)
        ? sc.aliases.map((a) => cleanStr(a, 80)).filter(Boolean)
        : []
      if (!answer || !scZh || (!before && !after) || distractors.length < 3) continue
      scenes.push({
        before,
        answer,
        after,
        zh: scZh,
        aliases,
        distractors: distractors.slice(0, 3),
      })
    }

    if (!scenes.length) continue
    seen.add(id)
    out.push({
      id,
      en,
      zh,
      category,
      categoryLabel: categoryLabel(category),
      tip,
      scenes,
    })
  }

  catalogCache = out
  catalogByIdCache = new Map(out.map((item) => [item.id, item]))
  return out
}

export function getSpokenChunkById(id) {
  if (!catalogByIdCache) loadSpokenChunks()
  const key = String(id || '').trim().toLowerCase()
  return key ? catalogByIdCache.get(key) || null : null
}
