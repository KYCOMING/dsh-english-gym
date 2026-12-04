import { getDb, getMeta, syncBuiltinMorphemesToDb } from '#core/db.js'
import { readJson } from '#core/store.js'

/** Bump when affixes.json / morphemes.json change so existing DBs re-sync. */
export const BUILTIN_MORPHEMES_VERSION = 1

const AFFIX_FILE = './data/affixes.json'
const MORPHEME_FILE = './data/morphemes.json'

let sourceCache = null

function loadBuiltinMorphemeSources() {
  if (sourceCache) return sourceCache
  const affixData = readJson(new URL(AFFIX_FILE, import.meta.url), null)
  const morphemeData = readJson(new URL(MORPHEME_FILE, import.meta.url), null)
  sourceCache = {
    affixes: affixData && Array.isArray(affixData.entries) ? affixData.entries : [],
    morphemes: morphemeData && Array.isArray(morphemeData.entries) ? morphemeData.entries : [],
  }
  return sourceCache
}

export function getBuiltinMorphemesVersion(dir) {
  return Number(getMeta(getDb(dir), 'builtin_morphemes_version', 0)) || 0
}

/**
 * Seed affixes / word_morphemes / word_affix_links from the static JSON files.
 * Returns true when a sync ran, false when the DB was already up to date.
 */
export function ensureBuiltinMorphemes(dir) {
  const { affixes, morphemes } = loadBuiltinMorphemeSources()
  if (!affixes.length || !morphemes.length) return false

  const db = getDb(dir)
  const version = Number(getMeta(db, 'builtin_morphemes_version', 0)) || 0
  if (version === BUILTIN_MORPHEMES_VERSION) {
    const expectedLinks = morphemes.reduce(
      (sum, entry) => sum + (entry.splittable && Array.isArray(entry.parts) ? entry.parts.length : 0),
      0,
    )
    const counts = readBuiltinMorphemeCounts(db)
    if (
      counts.affixes === affixes.length &&
      counts.morphemes === morphemes.length &&
      counts.links === expectedLinks
    ) {
      return false
    }
  }

  syncBuiltinMorphemesToDb(db, affixes, morphemes, BUILTIN_MORPHEMES_VERSION)
  return true
}

function readBuiltinMorphemeCounts(db) {
  return {
    affixes: Number(db.prepare("SELECT COUNT(*) AS cnt FROM affixes WHERE source = 'builtin'").get().cnt) || 0,
    morphemes:
      Number(db.prepare("SELECT COUNT(*) AS cnt FROM word_morphemes WHERE source = 'builtin'").get().cnt) || 0,
    links:
      Number(
        db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM word_affix_links l
             JOIN word_morphemes m ON m.word_key = l.word_key
             WHERE m.source = 'builtin'`,
          )
          .get().cnt,
      ) || 0,
  }
}
