#!/usr/bin/env node
/**
 * Seed the built-in affix dictionary and morpheme breakdowns into a SQLite DB.
 *
 *   node scripts/sync-morphemes-db.mjs
 *   node scripts/sync-morphemes-db.mjs --dir /path/to/english-gym
 *
 * The plugin also runs this lazily on first word-bank use; the script is for
 * existing installations that were created before the morpheme data shipped.
 */
import { closeDb, getDb } from '#core/db.js'
import { resolveDataDir } from '#core/store.js'
import { ensureBuiltinMorphemes, getBuiltinMorphemesVersion } from '#features/word/wordMorphemes.js'

const args = parseArgs(process.argv.slice(2))
const dir = args.dir ? args.dir : resolveDataDir()
const started = Date.now()

console.log(`data dir: ${dir}`)
const synced = ensureBuiltinMorphemes(dir)
const db = getDb(dir)
const counts = {
  affixes: Number(db.prepare('SELECT COUNT(*) AS cnt FROM affixes').get().cnt) || 0,
  morphemes: Number(db.prepare('SELECT COUNT(*) AS cnt FROM word_morphemes').get().cnt) || 0,
  links: Number(db.prepare('SELECT COUNT(*) AS cnt FROM word_affix_links').get().cnt) || 0,
}
console.log(`${synced ? 'synced' : 'up-to-date'} in ${Date.now() - started}ms`)
console.log(
  `affixes ${counts.affixes} / word_morphemes ${counts.morphemes} / word_affix_links ${counts.links}`,
)
console.log(`builtin_morphemes_version ${getBuiltinMorphemesVersion(dir)}`)
closeDb(dir)

function parseArgs(argv) {
  const out = { dir: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dir') out.dir = argv[++i] || ''
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/sync-morphemes-db.mjs [--dir DIR]')
      process.exit(0)
    } else {
      console.error(`unknown argument: ${arg}`)
      process.exit(1)
    }
  }
  return out
}
