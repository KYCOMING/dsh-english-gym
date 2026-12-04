#!/usr/bin/env node
/**
 * Structural + linguistic sanity check for the built-in morpheme data.
 *
 *   node scripts/verify-morphemes.mjs
 *   node scripts/verify-morphemes.mjs --no-db                 # skip the temp-SQLite round-trip
 *   node scripts/verify-morphemes.mjs --allow-unknown-words   # skip built-in lexicon membership
 *
 * Checks:
 *   1. affixes.json / morphemes.json top-level shape
 *   2. affix required fields, affixKey format (prefix ends "-", suffix starts "-", root bare)
 *   3. variants are normalized to the same affixKey and keep the canonical form
 *   4. morpheme required fields, unique lowercase wordKey, splittable/parts contract
 *   5. every part references a defined (affixKey, kind) and uses a declared surface variant
 *   6. parts concatenate back to the whole wordKey
 *   7. mnemonic is simplified Chinese and <= 80 characters
 *   8. wordKey exists in the four built-in word banks (12,862 unique keys)
 *   9. writeAffixToDb / writeWordMorphemeToDb round-trip in a throwaway SQLite database
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeDb, getDb, writeAffixToDb, writeWordMorphemeToDb } from '#core/db.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = parseArgs(process.argv.slice(2))
const DATA_DIR = args.dataDir ? path.resolve(ROOT, args.dataDir) : path.join(ROOT, 'src/features/word/data')
const BANK_FILES = ['cet4.json', 'cet6.json', 'ielts.json', 'toefl.json']
const VALID_KINDS = ['prefix', 'root', 'suffix']
const KIND_RULES = {
  prefix: { re: /^[a-z]+-$/, label: '前缀须以小写字母加 - 结尾' },
  root: { re: /^[a-z]+$/, label: '词根须为纯小写字母、不带连字符' },
  suffix: { re: /^-[a-z]+$/, label: '后缀须以 - 开头后接小写字母' },
}
const VALID_SOURCES = new Set(['builtin', 'llm'])
const VALID_ORIGINS = new Set(['latin', 'greek', 'old_english', 'french', 'germanic'])
// 高频繁体字，用于粗略拦截非简体中文的助记句。
const TRADITIONAL_CHARS = new Set(
  '個這說學詞綴記憶開關發現義麼樣們時間來過還進動體點線語讀寫聽講話讓對從會與為無數據庫標準結構'.split(''),
)
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/

const checks = []
const state = { affixMap: new Map(), affixes: [], morphemes: [] }

section('读取数据文件')
const affixesData = readJson(path.join(DATA_DIR, 'affixes.json'), 'affixes.json')
const morphemesData = readJson(path.join(DATA_DIR, 'morphemes.json'), 'morphemes.json')

if (affixesData && morphemesData) {
  checkTopLevel(affixesData, morphemesData)
  validateAffixes(Array.isArray(affixesData.entries) ? affixesData.entries : [])
  validateMorphemes(Array.isArray(morphemesData.entries) ? morphemesData.entries : [])
  reportUnusedAffixes()
  if (!args.noDb) runSqliteSmoke()
}

printReport()
process.exit(hasErrors() ? 1 : 0)

// ---------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------

function checkTopLevel(affixes, morphemes) {
  const c = addCheck('JSON 结构（version / entries）')
  if (!Number.isInteger(affixes.version) || affixes.version < 1) {
    c.errors.push('affixes.json: version 必须是正整数')
  }
  if (!Array.isArray(affixes.entries) || affixes.entries.length === 0) {
    c.errors.push('affixes.json: entries 必须是非空数组')
  }
  if (!Number.isInteger(morphemes.version) || morphemes.version < 1) {
    c.errors.push('morphemes.json: version 必须是正整数')
  }
  if (!Array.isArray(morphemes.entries) || morphemes.entries.length === 0) {
    c.errors.push('morphemes.json: entries 必须是非空数组')
  }
  state.affixes = Array.isArray(affixes.entries) ? affixes.entries : []
  state.morphemes = Array.isArray(morphemes.entries) ? morphemes.entries : []
}

function validateAffixes(entries) {
  const cFields = addCheck('词缀必填字段与 affixKey 格式')
  const cVariants = addCheck('同化变体归一（variants 与 affixKey 一致）')
  const seen = new Map()
  let prefix = 0
  let root = 0
  let suffix = 0

  entries.forEach((entry, index) => {
    const at = `affixes#${index + 1}`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      cFields.errors.push(`${at}: 不是对象`)
      return
    }
    const affixKey = typeof entry.affixKey === 'string' ? entry.affixKey.trim() : ''
    const kind = typeof entry.affixKind === 'string' ? entry.affixKind.trim() : ''
    const label = `${at} (${affixKey || '?'}/${kind || '?'})`

    if (!affixKey) cFields.errors.push(`${label}: 缺少 affixKey`)
    if (!VALID_KINDS.includes(kind)) {
      cFields.errors.push(`${label}: affixKind 必须是 prefix / root / suffix`)
      return
    }
    if (kind === 'prefix') prefix += 1
    else if (kind === 'root') root += 1
    else suffix += 1

    if (affixKey && !KIND_RULES[kind].re.test(affixKey)) {
      cFields.errors.push(`${label}: affixKey 格式错误，${KIND_RULES[kind].label}`)
    }
    if (affixKey && affixKey !== affixKey.toLowerCase()) {
      cFields.errors.push(`${label}: affixKey 必须全小写`)
    }
    const pair = `${affixKey}|${kind}`
    if (seen.has(pair)) {
      cFields.errors.push(`${label}: 重复词缀，首次出现在 ${seen.get(pair)}`)
    } else {
      seen.set(pair, at)
    }

    if (typeof entry.display !== 'string' || !entry.display.trim()) {
      cFields.errors.push(`${label}: 缺少 display`)
    }
    if (typeof entry.meaningZh !== 'string' || !entry.meaningZh.trim()) {
      cFields.errors.push(`${label}: 缺少 meaningZh`)
    } else {
      if (!CJK_RE.test(entry.meaningZh)) cFields.errors.push(`${label}: meaningZh 必须是中文`)
      if (charLen(entry.meaningZh) > 40) cFields.errors.push(`${label}: meaningZh 超过 40 字`)
    }
    if (typeof entry.origin !== 'string' || !VALID_ORIGINS.has(entry.origin)) {
      cFields.errors.push(`${label}: origin 必须是 ${[...VALID_ORIGINS].join(' / ')}`)
    }
    if (entry.note !== undefined && typeof entry.note !== 'string') {
      cFields.errors.push(`${label}: note 必须是字符串`)
    } else if (entry.note && charLen(entry.note) > 120) {
      cFields.errors.push(`${label}: note 超过 120 字`)
    }
    if (!VALID_SOURCES.has(entry.source)) {
      cFields.errors.push(`${label}: source 必须是 builtin / llm`)
    }

    if (!Array.isArray(entry.variants) || entry.variants.length === 0) {
      cVariants.errors.push(`${label}: variants 必须是非空数组`)
      return
    }
    const variants = entry.variants.map((v) => (typeof v === 'string' ? v.trim() : ''))
    if (variants.some((v) => !v)) cVariants.errors.push(`${label}: variants 含空值或非字符串`)
    if (new Set(variants).size !== variants.length) {
      cVariants.errors.push(`${label}: variants 有重复项`)
    }
    if (!variants.includes(affixKey)) {
      cVariants.errors.push(`${label}: variants 必须包含规范形式 ${affixKey}`)
    }
    for (const variant of variants) {
      if (variant && !KIND_RULES[kind].re.test(variant)) {
        cVariants.errors.push(`${label}: 变体 ${variant} 不符合 ${kind} 格式（${KIND_RULES[kind].label}）`)
      }
    }

    if (affixKey && kind) state.affixMap.set(pair, entry)
  })

  const cCount = addCheck('词缀规模（建议 250–400 条）')
  const total = entries.length
  if (total < 250 || total > 400) {
    cCount.errors.push(`词缀条目 ${total} 条，超出建议范围 250–400（仅提示）`)
  }
  cCount.info = `prefix ${prefix} / root ${root} / suffix ${suffix}`
}

function validateMorphemes(entries) {
  const cFields = addCheck('拆解必填字段与 wordKey 唯一性')
  const cParts = addCheck('parts 引用、表面拼写与顺序')
  const cCoverage = addCheck('parts 完整覆盖 wordKey')
  const cMnemonic = addCheck('mnemonic 简体中文与长度')
  const cLexicon = addCheck('wordKey 属于内置词库')
  const lexicon = args.allowUnknownWords ? null : loadBuiltinLexicon()
  const seen = new Set()
  let splittable = 0
  let native = 0
  let partCount = 0

  entries.forEach((entry, index) => {
    const at = `morphemes#${index + 1}`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      cFields.errors.push(`${at}: 不是对象`)
      return
    }
    const wordKey = typeof entry.wordKey === 'string' ? entry.wordKey.trim() : ''
    const label = `${at} (${wordKey || '?'})`
    if (!wordKey) {
      cFields.errors.push(`${label}: 缺少 wordKey`)
    } else {
      if (!/^[a-z]+$/.test(wordKey)) cFields.errors.push(`${label}: wordKey 必须是纯小写字母`)
      if (charLen(wordKey) < 2 || charLen(wordKey) > 40) {
        cFields.errors.push(`${label}: wordKey 长度异常`)
      }
      if (seen.has(wordKey)) cFields.errors.push(`${label}: 重复 wordKey`)
      seen.add(wordKey)
      if (lexicon && !lexicon.has(wordKey)) {
        cLexicon.errors.push(`${label}: 不在 12,862 个内置 wordKey 中`)
      }
    }
    if (typeof entry.splittable !== 'boolean') {
      cFields.errors.push(`${label}: splittable 必须是布尔值`)
      return
    }
    if (!Array.isArray(entry.parts)) {
      cFields.errors.push(`${label}: parts 必须是数组`)
      return
    }
    if (!VALID_SOURCES.has(entry.source)) {
      cFields.errors.push(`${label}: source 必须是 builtin / llm`)
    }
    if (entry.etymology !== undefined && typeof entry.etymology !== 'string') {
      cFields.errors.push(`${label}: etymology 必须是字符串`)
    } else if (entry.etymology && charLen(entry.etymology) > 120) {
      cFields.errors.push(`${label}: etymology 超过 120 字`)
    }

    if (!entry.splittable) {
      native += 1
      if (entry.parts.length !== 0) {
        cFields.errors.push(`${label}: splittable=false 时 parts 必须为空数组`)
      }
    } else {
      splittable += 1
      if (entry.parts.length < 1 || entry.parts.length > 6) {
        cFields.errors.push(`${label}: splittable=true 时 parts 数量应为 1–6，实际 ${entry.parts.length}`)
      }
      partCount += entry.parts.length
      validateParts(entry, label, cParts)
      if (entry.parts.length > 0) {
        const joined = entry.parts
          .map((part) => (part && typeof part.text === 'string' ? surfaceOf(part.text) : ''))
          .join('')
        if (joined !== wordKey) {
          cCoverage.errors.push(`${label}: parts 拼接为 "${joined}"，与 wordKey 不一致`)
        }
      }
    }

    validateMnemonic(entry, label, cMnemonic)
  })

  state.splittable = splittable
  state.native = native
  state.partCount = partCount
}

function validateParts(entry, label, check) {
  const orderRank = { prefix: 0, root: 1, suffix: 2 }
  let lastRank = -1
  entry.parts.forEach((part, index) => {
    const at = `${label} parts[${index}]`
    if (!part || typeof part !== 'object' || Array.isArray(part)) {
      check.errors.push(`${at}: 不是对象`)
      return
    }
    const text = typeof part.text === 'string' ? part.text.trim() : ''
    const kind = typeof part.kind === 'string' ? part.kind.trim() : ''
    const affixKey = typeof part.affixKey === 'string' ? part.affixKey.trim() : ''
    const meaning = typeof part.meaning === 'string' ? part.meaning.trim() : ''
    if (!text) check.errors.push(`${at}: 缺少 text`)
    if (!affixKey) check.errors.push(`${at}: 缺少 affixKey`)
    if (!meaning) check.errors.push(`${at}: 缺少 meaning`)
    else {
      if (!CJK_RE.test(meaning)) check.errors.push(`${at}: meaning 必须是中文`)
      if (charLen(meaning) > 20) check.errors.push(`${at}: meaning 超过 20 字`)
    }
    if (!VALID_KINDS.includes(kind)) {
      check.errors.push(`${at}: kind 必须是 prefix / root / suffix`)
      return
    }
    if (affixKey && !KIND_RULES[kind].re.test(affixKey)) {
      check.errors.push(`${at}: affixKey ${affixKey} 不符合 ${kind} 格式`)
    }
    const affix = state.affixMap.get(`${affixKey}|${kind}`)
    if (!affix) {
      check.errors.push(`${at}: (${affixKey}, ${kind}) 未在 affixes.json 中定义`)
    } else if (text && !affix.variants.includes(text)) {
      check.errors.push(`${at}: text "${text}" 不在 ${affixKey} 的 variants 中`)
    }
    const rank = orderRank[kind]
    if (rank < lastRank) {
      check.errors.push(`${at}: 部件顺序应为 prefix → root → suffix`)
    }
    lastRank = rank
  })
}

function validateMnemonic(entry, label, check) {
  const mnemonic = typeof entry.mnemonic === 'string' ? entry.mnemonic.trim() : ''
  if (entry.splittable && !mnemonic) {
    check.errors.push(`${label}: splittable=true 时 mnemonic 不能为空`)
    return
  }
  if (!mnemonic) return
  if (!CJK_RE.test(mnemonic)) {
    check.errors.push(`${label}: mnemonic 必须是简体中文`)
    return
  }
  if (charLen(mnemonic) > 80) {
    check.errors.push(`${label}: mnemonic ${charLen(mnemonic)} 字，超过 80 字`)
  }
  if (/[\r\n]/.test(mnemonic)) {
    check.errors.push(`${label}: mnemonic 不能换行`)
  }
  const letters = (mnemonic.match(/[A-Za-z]/g) || []).length
  if (letters / charLen(mnemonic) > 0.5) {
    check.errors.push(`${label}: mnemonic 英文字母占比过高，需以中文说明`)
  }
  const traditional = [...mnemonic].filter((ch) => TRADITIONAL_CHARS.has(ch))
  if (traditional.length > 0) {
    check.errors.push(`${label}: mnemonic 含繁体字 ${[...new Set(traditional)].join('')}`)
  }
}

function reportUnusedAffixes() {
  const used = new Set()
  for (const entry of state.morphemes) {
    if (!entry || !Array.isArray(entry.parts)) continue
    for (const part of entry.parts) {
      if (part && part.affixKey && part.kind) used.add(`${part.affixKey}|${part.kind}`)
    }
  }
  const unused = [...state.affixMap.keys()].filter((pair) => !used.has(pair))
  const c = addCheck('词缀覆盖率（信息项）')
  c.info = `已引用 ${state.affixMap.size - unused.length}/${state.affixMap.size}，未引用 ${unused.length} 条（试跑阶段属正常）`
}

// ---------------------------------------------------------------------------
// SQLite round-trip
// ---------------------------------------------------------------------------

function runSqliteSmoke() {
  const cWrite = addCheck('SQLite 写入（writeAffixToDb / writeWordMorphemeToDb）')
  const cLinks = addCheck('SQLite 关联完整性（word_affix_links）')
  const cRoundTrip = addCheck('SQLite 字段回读一致性')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'english-gym-morphemes-'))
  try {
    const db = getDb(dir)
    let affixWrites = 0
    for (const affix of state.affixes) {
      if (writeAffixToDb(db, affix)) affixWrites += 1
      else cWrite.errors.push(`affix 写入失败: ${affix && affix.affixKey}`)
    }
    let morphemeWrites = 0
    for (const record of state.morphemes) {
      if (writeWordMorphemeToDb(db, record)) morphemeWrites += 1
      else cWrite.errors.push(`morpheme 写入失败: ${record && record.wordKey}`)
    }

    const affixRows = Number(db.prepare('SELECT COUNT(*) AS c FROM affixes').get().c)
    const morphemeRows = Number(db.prepare('SELECT COUNT(*) AS c FROM word_morphemes').get().c)
    const linkRows = Number(db.prepare('SELECT COUNT(*) AS c FROM word_affix_links').get().c)
    const expectedLinks = state.morphemes.reduce(
      (sum, entry) => sum + (entry.splittable && Array.isArray(entry.parts) ? entry.parts.length : 0),
      0,
    )
    if (affixWrites !== state.affixes.length) {
      cWrite.errors.push(`affix 写入 ${affixWrites}/${state.affixes.length}`)
    }
    if (morphemeWrites !== state.morphemes.length) {
      cWrite.errors.push(`morpheme 写入 ${morphemeWrites}/${state.morphemes.length}`)
    }
    if (affixRows !== state.affixes.length) {
      cWrite.errors.push(`affixes 表 ${affixRows} 行，期望 ${state.affixes.length}`)
    }
    if (morphemeRows !== state.morphemes.length) {
      cWrite.errors.push(`word_morphemes 表 ${morphemeRows} 行，期望 ${state.morphemes.length}`)
    }
    if (linkRows !== expectedLinks) {
      cWrite.errors.push(`word_affix_links 表 ${linkRows} 行，期望 ${expectedLinks}`)
    }

    const orphanLinks = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS c
           FROM word_affix_links l
           LEFT JOIN affixes a ON a.affix_key = l.affix_key AND a.affix_kind = l.affix_kind
           WHERE a.id IS NULL`,
        )
        .get().c,
    )
    if (orphanLinks > 0) cLinks.errors.push(`${orphanLinks} 条 link 找不到对应词缀定义`)

    const emptySplittable = Number(
      db.prepare("SELECT COUNT(*) AS c FROM word_morphemes WHERE splittable = 1 AND parts_json = '[]'").get().c,
    )
    if (emptySplittable > 0) cLinks.errors.push(`${emptySplittable} 条 splittable=1 记录 parts 为空`)

    const affixRowMap = new Map(
      db
        .prepare('SELECT affix_key, affix_kind, display, variants_json, meaning_zh, origin, note, source FROM affixes')
        .all()
        .map((row) => [`${row.affix_key}|${row.affix_kind}`, row]),
    )
    for (const affix of state.affixes) {
      const row = affixRowMap.get(`${affix.affixKey}|${affix.affixKind}`)
      if (!row) {
        cRoundTrip.errors.push(`回读缺少词缀 ${affix.affixKey}/${affix.affixKind}`)
        continue
      }
      if (row.display !== (affix.display || affix.affixKey).trim()) {
        cRoundTrip.errors.push(`${affix.affixKey}: display 回读不一致`)
      }
      if (JSON.stringify(JSON.parse(row.variants_json)) !== JSON.stringify(affix.variants)) {
        cRoundTrip.errors.push(`${affix.affixKey}: variants 回读不一致`)
      }
      if (row.meaning_zh !== affix.meaningZh.trim()) {
        cRoundTrip.errors.push(`${affix.affixKey}: meaning_zh 回读不一致`)
      }
      if (row.origin !== String(affix.origin || '').trim().toLowerCase()) {
        cRoundTrip.errors.push(`${affix.affixKey}: origin 回读不一致`)
      }
      if (row.note !== String(affix.note || '').trim()) {
        cRoundTrip.errors.push(`${affix.affixKey}: note 回读不一致`)
      }
      if (row.source !== 'builtin') {
        cRoundTrip.errors.push(`${affix.affixKey}: source 回读为 ${row.source}`)
      }
    }

    const morphemeRowMap = new Map(
      db
        .prepare('SELECT word_key, splittable, parts_json, mnemonic, etymology, source FROM word_morphemes')
        .all()
        .map((row) => [row.word_key, row]),
    )
    for (const entry of state.morphemes) {
      const row = morphemeRowMap.get(entry.wordKey)
      if (!row) {
        cRoundTrip.errors.push(`回读缺少拆解 ${entry.wordKey}`)
        continue
      }
      if (Boolean(row.splittable) !== entry.splittable) {
        cRoundTrip.errors.push(`${entry.wordKey}: splittable 回读不一致`)
      }
      const parts = JSON.parse(row.parts_json)
      const expected = entry.parts.map((part) => ({
        text: String(part.text || '').trim(),
        kind: part.kind,
        affixKey: String(part.affixKey || '').trim().toLowerCase(),
        meaning: String(part.meaning || '').trim(),
      }))
      if (JSON.stringify(parts) !== JSON.stringify(expected)) {
        cRoundTrip.errors.push(`${entry.wordKey}: parts_json 回读不一致`)
      }
      if (row.mnemonic !== String(entry.mnemonic || '').trim()) {
        cRoundTrip.errors.push(`${entry.wordKey}: mnemonic 回读不一致`)
      }
      if (row.etymology !== String(entry.etymology || '').trim()) {
        cRoundTrip.errors.push(`${entry.wordKey}: etymology 回读不一致`)
      }
      if (row.source !== 'builtin') {
        cRoundTrip.errors.push(`${entry.wordKey}: source 回读为 ${row.source}`)
      }
    }

    cWrite.info = `affixes ${affixRows} / word_morphemes ${morphemeRows} / word_affix_links ${linkRows}`
  } catch (error) {
    cWrite.errors.push(`SQLite 冒烟测试异常: ${error.message}`)
  } finally {
    closeDb(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function loadBuiltinLexicon() {
  const keys = new Set()
  for (const file of BANK_FILES) {
    const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'))
    const rows = data && Array.isArray(data.entries) ? data.entries : []
    for (const row of rows) {
      const word = row && typeof row === 'object' ? String(row.word || '').trim() : ''
      const meaning = row && typeof row === 'object' ? String(row.meaning || '').trim() : ''
      if (word && meaning) keys.add(word.toLowerCase())
    }
  }
  addCheck('内置词库清单').info = `${keys.size} 个去重 wordKey`
  return keys
}

function surfaceOf(text) {
  const value = String(text || '').trim().toLowerCase()
  if (value.startsWith('-')) return value.slice(1)
  if (value.endsWith('-')) return value.slice(0, -1)
  return value
}

function charLen(value) {
  return Array.from(String(value || '')).length
}

function readJson(file, name) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    addCheck(`读取 ${name}`).errors.push(error.message)
    return null
  }
}

function section(title) {
  console.log(`\n${title}`)
}

function addCheck(label) {
  const check = { label, errors: [], info: '' }
  checks.push(check)
  return check
}

function hasErrors() {
  return checks.some((check) => check.errors.length > 0)
}

function printReport() {
  console.log('')
  for (const check of checks) {
    const ok = check.errors.length === 0
    const suffix = check.info ? `  ${check.info}` : ''
    console.log(`${ok ? '✓' : '✗'} ${check.label}${suffix}`)
    if (!ok) {
      for (const error of check.errors.slice(0, 30)) console.log(`    - ${error}`)
      if (check.errors.length > 30) console.log(`    … 另有 ${check.errors.length - 30} 条`)
    }
  }
  const affixCount = state.affixes.length
  const morphCount = state.morphemes.length
  console.log(
    `\n汇总: affixes ${affixCount} 条，morphemes ${morphCount} 条` +
      (Number.isInteger(state.splittable)
        ? `（可拆 ${state.splittable} / 原生 ${state.native}，共 ${state.partCount} 个部件）`
        : ''),
  )
  console.log(hasErrors() ? '结果: FAIL' : '结果: PASS')
}

function parseArgs(argv) {
  const out = { noDb: false, allowUnknownWords: false, dataDir: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--no-db') out.noDb = true
    else if (arg === '--allow-unknown-words') out.allowUnknownWords = true
    else if (arg === '--data-dir') out.dataDir = argv[++i] || ''
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/verify-morphemes.mjs [--no-db] [--allow-unknown-words] [--data-dir DIR]',
      )
      process.exit(0)
    } else {
      console.error(`unknown argument: ${arg}`)
      process.exit(1)
    }
  }
  return out
}
