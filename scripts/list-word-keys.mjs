#!/usr/bin/env node
/**
 * List the deduplicated wordKey inventory of the four built-in word banks.
 *
 *   node scripts/list-word-keys.mjs                 # one key per line (stdout), stats (stderr)
 *   node scripts/list-word-keys.mjs --sort          # alphabetical instead of bank order
 *   node scripts/list-word-keys.mjs --json          # JSON array on stdout
 *   node scripts/list-word-keys.mjs --out tmp/keys.txt
 *   node scripts/list-word-keys.mjs --expect 12862  # exit 1 when the total differs
 *
 * Normalization mirrors wordBanks.normalizeEntry(): a row is valid only when it has
 * a non-empty word and meaning; the key is word.trim().toLowerCase().
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA_DIR = path.join(ROOT, 'src/features/word/data')

const BANKS = [
  { id: 'cet4', file: 'cet4.json' },
  { id: 'cet6', file: 'cet6.json' },
  { id: 'ielts', file: 'ielts.json' },
  { id: 'toefl', file: 'toefl.json' },
]

const args = parseArgs(process.argv.slice(2))
const keys = []
const seen = new Set()
const stats = []
let skipped = 0

for (const bank of BANKS) {
  const file = path.join(DATA_DIR, bank.file)
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  const rows = data && Array.isArray(data.entries) ? data.entries : []
  const inBank = new Set()
  let valid = 0
  let duplicates = 0
  let added = 0
  for (const row of rows) {
    const word = row && typeof row === 'object' ? String(row.word || '').trim() : ''
    const meaning = row && typeof row === 'object' ? String(row.meaning || '').trim() : ''
    if (!word || !meaning) {
      skipped += 1
      continue
    }
    valid += 1
    const key = word.toLowerCase()
    if (inBank.has(key)) {
      duplicates += 1
      continue
    }
    inBank.add(key)
    if (seen.has(key)) continue
    seen.add(key)
    keys.push(key)
    added += 1
  }
  stats.push({ id: bank.id, rows: rows.length, valid, duplicates, added })
}

if (args.sort) keys.sort()

const total = keys.length
for (const stat of stats) {
  process.stderr.write(
    `${stat.id.padEnd(6)} ${String(stat.rows).padStart(6)} rows  ` +
      `${String(stat.valid).padStart(6)} valid  ` +
      `${String(stat.duplicates).padStart(4)} in-bank dup  ` +
      `${String(stat.added).padStart(5)} new\n`,
  )
}
process.stderr.write(
  `total  ${stats.reduce((sum, s) => sum + s.rows, 0)} rows  ` +
    `${skipped} skipped  ${total} unique wordKeys\n`,
)

if (args.out) {
  const outFile = path.resolve(ROOT, args.out)
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, `${keys.join('\n')}\n`, 'utf8')
  process.stderr.write(`wrote ${total} keys -> ${path.relative(ROOT, outFile)}\n`)
}

if (args.json) {
  process.stdout.write(`${JSON.stringify(keys)}\n`)
} else {
  process.stdout.write(`${keys.join('\n')}\n`)
}

if (args.expect !== null && total !== args.expect) {
  console.error(`expected ${args.expect} unique wordKeys, got ${total}`)
  process.exit(1)
}

function parseArgs(argv) {
  const out = { sort: false, json: false, out: '', expect: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--sort') out.sort = true
    else if (arg === '--json') out.json = true
    else if (arg === '--out') out.out = argv[++i] || ''
    else if (arg === '--expect') out.expect = Number(argv[++i])
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/list-word-keys.mjs [--sort] [--json] [--out FILE] [--expect N]',
      )
      process.exit(0)
    } else {
      console.error(`unknown argument: ${arg}`)
      process.exit(1)
    }
  }
  if (out.expect !== null && (!Number.isInteger(out.expect) || out.expect < 0)) {
    console.error('--expect must be a non-negative integer')
    process.exit(1)
  }
  return out
}
