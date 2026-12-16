import { randomUUID } from 'node:crypto'
import { getDb, runInTransaction } from '#core/db.js'
import { HttpError } from '#core/errors.js'
import { normalize } from '#shared/text.js'
import { recordWordStudy } from '#features/activity/activityService.js'
import { readSettings } from '#features/settings/settingsRepo.js'
import { normalizeFsrsRetention, normalizeSettings } from '#features/settings/settingsService.js'
import {
  BUILTIN_BANK_ID,
  deleteWordBank,
  isBuiltinBankId,
  listWordBanks,
  loadWordBank,
  makeBankId,
  resolveActiveBank,
  saveWordBank,
} from './wordBanks.js'
import { parseWordBank, summarizeParse } from './wordImport.js'
import { generateWordMorpheme } from './wordMorphemeExplain.js'
import { ensureBuiltinMorphemes } from './wordMorphemes.js'
import {
  deletePendingWord,
  getAffix,
  getAllWordMemory,
  getPendingWord,
  getWordByKey,
  getWordMemory,
  getWordMorpheme,
  listMatchingAffixes,
  listWordFamilyByAffix,
  prunePendingWords,
  readWordBankId,
  readWordRecent,
  readWordReviewStreak,
  savePendingWord,
  saveWordMorpheme,
  upsertWordMemory,
  writeWordBankId,
  writeWordRecent,
  writeWordReviewStreak,
} from './wordRepo.js'
import {
  applyWordReview,
  FSRS_RATING,
  inspectWordMemory,
  markWordMastered,
  normalizeRating,
  normalizeWordKey,
  pickWordSrs,
  previewWordRatings,
  summarizeBankMemory,
} from './wordSrs.js'
import { scrubExample } from './wordText.js'

const spellingKey = (en) => normalize(en).replace(/[^a-z]/g, '')
const letterCount = (en) => spellingKey(en).length

const VALID_AFFIX_KINDS = new Set(['prefix', 'root', 'suffix'])

function buildWordFamilyPayload(dir, morpheme, { bankId, excludeWord } = {}) {
  const rootPart =
    morpheme && morpheme.splittable && Array.isArray(morpheme.parts)
      ? morpheme.parts.find((p) => p && p.kind === 'root' && p.affixKey)
      : null
  if (!rootPart) return null
  const affix = getAffix(dir, { affixKey: rootPart.affixKey, affixKind: 'root' })
  const excludeKey = normalizeWordKey(excludeWord || '')
  const rows = listWordFamilyByAffix(dir, {
    affixKey: rootPart.affixKey,
    affixKind: 'root',
    bankId,
    limit: 8,
  })
  const words = rows.filter((r) => r && normalizeWordKey(r.wordKey || r.word) !== excludeKey).slice(0, 6)
  return {
    affixKey: rootPart.affixKey,
    affixKind: 'root',
    affix,
    words,
  }
}

/** Word spelling drill + word-bank management (incremental SQLite persistence). */
export function createWordService({ dir, ctx = null, conf = null, getReasoningEffort = null }) {
  const morphemeInflight = new Map()
  function nextWord(options = {}) {
    const bank = resolveActiveBank(dir)
    if (!bank || !Array.isArray(bank.entries) || !bank.entries.length) {
      throw new HttpError(500, '词库数据缺失或为空，请检查词库文件或重新安装插件。')
    }
    const mode = options && (options.mode === 'review' || options.mode === 'new') ? options.mode : 'smart'
    const swap = Boolean(options && options.swap === true)
    const now = Date.now()
    const wordMemory = getAllWordMemory(dir)
    const wordRecent = readWordRecent(dir)
    const wordReviewStreak = readWordReviewStreak(dir)
    const srsStats = summarizeBankMemory(bank.entries, wordMemory, now)
    const pick = pickWordSrs(bank.entries, wordMemory, {
      mode,
      recent: wordRecent,
      reviewStreak: wordReviewStreak,
      now,
      swap,
    })

    if (!pick.entry) {
      return {
        done: true,
        reason: pick.reason || 'no_due',
        mode,
        bankSize: bank.entries.length,
        bankId: bank.id,
        bankName: bank.name,
        srsStats,
      }
    }

    const picked = pick.entry
    const id = randomUUID()
    const nextRecent = wordRecent.concat(picked.word).slice(-200)

    runInTransaction(getDb(dir), () => {
      savePendingWord(dir, id, {
        en: picked.word,
        zh: picked.meaning,
        pos: picked.pos || '',
        uk: picked.uk || '',
        us: picked.us || '',
        phonetic: picked.phonetic || '',
        example: picked.example || '',
        exampleZh: picked.exampleZh || '',
        bankId: bank.id,
        createdAt: new Date().toISOString(),
        hadMiss: false,
        missRecorded: false,
        studyRecorded: false,
        checked: false,
      })
      prunePendingWords(dir, 10)
      writeWordRecent(dir, nextRecent)
      writeWordReviewStreak(dir, pick.nextReviewStreak)
    })

    const mem = wordMemory[normalizeWordKey(picked.word)] || null
    const cleanLetters = spellingKey(picked.word)
    return {
      id,
      zh: picked.meaning,
      pos: picked.pos || '',
      letters: cleanLetters.length,
      firstLetter: cleanLetters.slice(0, 1),
      // The full sentence stays server-side until the answer is checked.
      example: scrubExample(picked.word, picked.example || ''),
      bankSize: bank.entries.length,
      bankId: bank.id,
      bankName: bank.name,
      mode,
      srsStats,
      srs: {
        kind: pick.kind,
        ...inspectWordMemory(mem, now),
      },
    }
  }

  function buildCheckSrsPayload(outcome, ratingPreviews) {
    return {
      rating: outcome.rating,
      state: outcome.state,
      stability: outcome.stability,
      difficulty: outcome.difficulty,
      retrievability: outcome.retrievability,
      familiarity: outcome.familiarity,
      maxFamiliarity: outcome.maxFamiliarity,
      mastered: outcome.mastered,
      nextIntervalMs: outcome.nextIntervalMs,
      nextReviewText: outcome.nextReviewText,
      clean: outcome.clean,
      early: Boolean(outcome.early),
      canRate: Boolean(ratingPreviews),
      ratingPreviews,
    }
  }

  function checkWord({ id, answer, revealed, giveUp } = {}) {
    const pending = getPendingWord(dir, id)
    if (!pending || pending.checked) {
      throw new HttpError(409, '题目已过期，请点“换一个”重新开始。')
    }
    const isGiveUp = giveUp === true
    const typed = isGiveUp ? '' : spellingKey(answer || '')
    const target = spellingKey(pending.en)
    const correct = !isGiveUp && typed === target && typed.length > 0
    const now = Date.now()
    const key = normalizeWordKey(pending.en)
    const clean = correct && !pending.hadMiss && !revealed && !isGiveUp
    const settings = readSettings(dir)
    const requestRetention = normalizeFsrsRetention(settings && settings.fsrsRetention)
    const existingMem = getWordMemory(dir, key)
    const beforeMem = existingMem ? { ...existingMem } : null
    const outcome = applyWordReview(beforeMem, {
      correct,
      clean,
      rating: correct && clean ? FSRS_RATING.GOOD : FSRS_RATING.AGAIN,
      countLapse: !correct && !pending.missRecorded,
      now,
      requestRetention,
    })

    const ratingPreviews =
      correct && clean && !outcome.early && !outcome.wasMastered
        ? previewWordRatings(beforeMem, { now, requestRetention })
        : null

    runInTransaction(getDb(dir), () => {
      upsertWordMemory(dir, key, outcome.memory)
      if (!pending.studyRecorded) {
        recordWordStudy(dir, { en: pending.en, zh: pending.zh, pos: pending.pos || '', ok: correct })
      }
      if (correct) {
        if (ratingPreviews) {
          savePendingWord(dir, id, {
            ...pending,
            checked: true,
            studyRecorded: true,
            beforeMem,
            checkedAt: now,
            retention: requestRetention,
            rating: outcome.rating,
          })
        } else {
          deletePendingWord(dir, id)
        }
      } else {
        savePendingWord(dir, id, {
          ...pending,
          hadMiss: true,
          missRecorded: true,
          studyRecorded: true,
        })
      }
    })

    const bank = resolveActiveBank(dir)
    const srsStats = summarizeBankMemory(bank ? bank.entries : [], getAllWordMemory(dir), now)

    return {
      correct,
      revealed: isGiveUp,
      reference: pending.en,
      zh: pending.zh,
      pos: pending.pos || '',
      uk: pending.uk || '',
      us: pending.us || '',
      phonetic: pending.phonetic || '',
      letters: letterCount(pending.en),
      example: pending.example || '',
      exampleZh: pending.exampleZh || '',
      srs: buildCheckSrsPayload(outcome, ratingPreviews),
      srsStats,
    }
  }

  function rateWord({ id, rating } = {}) {
    const normRating = normalizeRating(rating, 0)
    if (normRating !== FSRS_RATING.HARD && normRating !== FSRS_RATING.GOOD && normRating !== FSRS_RATING.EASY) {
      return { ok: false, status: 400, body: { error: '无效的评分档位' } }
    }
    const pending = getPendingWord(dir, id)
    if (!pending || !pending.checked) {
      return { ok: false, status: 409, body: { error: '当前题目已过期，无法调整评分' } }
    }
    const key = normalizeWordKey(pending.en)
    const now = Number.isFinite(Number(pending.checkedAt)) ? Number(pending.checkedAt) : Date.now()
    const requestRetention = normalizeFsrsRetention(
      pending.retention !== undefined ? pending.retention : readSettings(dir).fsrsRetention,
    )
    const outcome = applyWordReview(pending.beforeMem || null, {
      correct: true,
      clean: true,
      rating: normRating,
      now,
      requestRetention,
    })

    runInTransaction(getDb(dir), () => {
      upsertWordMemory(dir, key, outcome.memory)
      savePendingWord(dir, id, { ...pending, rating: normRating })
    })

    const ratingPreviews = previewWordRatings(pending.beforeMem || null, { now, requestRetention })
    const bank = resolveActiveBank(dir)
    const srsStats = summarizeBankMemory(bank ? bank.entries : [], getAllWordMemory(dir), Date.now())

    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        srs: buildCheckSrsPayload(outcome, ratingPreviews),
        srsStats,
      },
    }
  }

  function markMastered({ id, word } = {}) {
    const pending = getPendingWord(dir, id)
    const targetWord = (pending && pending.en) || String(word || '').trim()
    if (!targetWord) {
      return { ok: false, status: 400, body: { error: '缺少单词' } }
    }
    const now = Date.now()
    const key = normalizeWordKey(targetWord)
    const nextMem = markWordMastered(getWordMemory(dir, key), now)

    runInTransaction(getDb(dir), () => {
      upsertWordMemory(dir, key, nextMem)
      if (pending) deletePendingWord(dir, id)
    })

    const bank = resolveActiveBank(dir)
    const srsStats = summarizeBankMemory(bank ? bank.entries : [], getAllWordMemory(dir), now)
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        word: targetWord,
        srsStats,
      },
    }
  }

  function listBanks() {
    const active = resolveActiveBank(dir)
    return { active: active.id, banks: listWordBanks(dir) }
  }

  function previewImport(content) {
    return summarizeParse(parseWordBank(content))
  }

  function importBank({ name, filename, content }) {
    const parsed = parseWordBank(content)
    if (!parsed.entries.length) {
      return {
        ok: false,
        status: 400,
        body: { error: '没有识别到有效词条，请检查文件格式', report: summarizeParse(parsed) },
      }
    }
    const fallbackName = String(filename || '')
      .replace(/\.[^.]+$/, '')
      .trim()
    const bankName =
      String(name || fallbackName || '我的词库')
        .trim()
        .slice(0, 60) || '我的词库'
    const bank = {
      id: makeBankId(),
      name: bankName,
      source: String(filename || 'paste').slice(0, 200),
      createdAt: new Date().toISOString(),
      entries: parsed.entries,
    }
    runInTransaction(getDb(dir), () => {
      saveWordBank(dir, bank)
      writeWordBankId(dir, bank.id)
    })
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        bank: { id: bank.id, name: bank.name, count: bank.entries.length },
        report: summarizeParse(parsed, 8),
      },
    }
  }

  function setActiveBank(id) {
    if (!id) return { ok: false, status: 400, body: { error: '缺少词库 id' } }
    const bank = loadWordBank(dir, id)
    if (!bank) return { ok: false, status: 404, body: { error: '词库不存在' } }
    writeWordBankId(dir, bank.id)
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        active: bank.id,
        bank: { id: bank.id, name: bank.name, count: bank.entries.length },
      },
    }
  }

  function deleteBank(id) {
    if (!id || isBuiltinBankId(id)) return { ok: false, status: 400, body: { error: '内置词库不能删除' } }
    let activeId = readWordBankId(dir)
    const removed = deleteWordBank(dir, id)
    if (!removed) return { ok: false, status: 404, body: { error: '词库不存在' } }
    if (activeId === id) {
      activeId = BUILTIN_BANK_ID
      writeWordBankId(dir, activeId)
    }
    return { ok: true, status: 200, body: { ok: true, active: activeId, banks: listWordBanks(dir) } }
  }

  async function explainMorpheme({ word, meaning = '', pos = '', bankId = '', force = false } = {}) {
    const cleanWord = String(word || '').trim().slice(0, 64)
    const wordKey = normalizeWordKey(cleanWord)
    if (!wordKey) {
      throw new HttpError(400, '缺少单词，无法生成构词拆解。')
    }
    ensureBuiltinMorphemes(dir)
    const activeBankId =
      typeof bankId === 'string' && bankId.trim() ? bankId.trim() : readWordBankId(dir) || BUILTIN_BANK_ID

    if (!force) {
      const cached = getWordMorpheme(dir, wordKey)
      if (cached) {
        return {
          morpheme: cached,
          family: buildWordFamilyPayload(dir, cached, { bankId: activeBankId, excludeWord: wordKey }),
          cached: true,
        }
      }
    }

    if (!ctx) {
      throw new HttpError(503, '当前未配置可用模型，无法生成构词拆解。')
    }

    let job = morphemeInflight.get(wordKey)
    if (!job) {
      job = (async () => {
        const wordMeta = getWordByKey(dir, wordKey)
        const resolvedMeaning = String(meaning || (wordMeta && wordMeta.meaning) || '').trim()
        const resolvedPos = String(pos || (wordMeta && wordMeta.pos) || '').trim()
        const candidateAffixes = listMatchingAffixes(dir, wordKey)
        const reasoningEffort =
          typeof getReasoningEffort === 'function'
            ? getReasoningEffort()
            : normalizeSettings(readSettings(dir)).reasoningEffort
        const generated = await generateWordMorpheme(ctx, conf, {
          word: cleanWord,
          meaning: resolvedMeaning,
          pos: resolvedPos,
          candidateAffixes,
          reasoningEffort,
        })
        saveWordMorpheme(dir, generated)
        return getWordMorpheme(dir, wordKey) || generated
      })()
      morphemeInflight.set(wordKey, job)
    }

    try {
      const saved = await job
      return {
        morpheme: saved,
        family: buildWordFamilyPayload(dir, saved, { bankId: activeBankId, excludeWord: wordKey }),
        cached: false,
      }
    } finally {
      if (morphemeInflight.get(wordKey) === job) morphemeInflight.delete(wordKey)
    }
  }

  function getAffixFamily({ affixKey, affixKind = 'root', bankId = '', excludeWord = '', limit = 30 } = {}) {
    const key = String(affixKey || '').trim().toLowerCase()
    const kind = String(affixKind || 'root').trim().toLowerCase()
    if (!key || !VALID_AFFIX_KINDS.has(kind)) {
      throw new HttpError(400, '无效的词缀参数。')
    }
    ensureBuiltinMorphemes(dir)
    const activeBankId = typeof bankId === 'string' ? bankId.trim() : ''
    const excludeKey = normalizeWordKey(excludeWord || '')
    const cap = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 30)))
    const rows = listWordFamilyByAffix(dir, {
      affixKey: key,
      affixKind: kind,
      bankId: activeBankId,
      limit: excludeKey ? cap + 1 : cap,
    })
    const words = excludeKey
      ? rows.filter((r) => r && normalizeWordKey(r.wordKey || r.word) !== excludeKey).slice(0, cap)
      : rows.slice(0, cap)
    return {
      affix: getAffix(dir, { affixKey: key, affixKind: kind }),
      words,
    }
  }

  return {
    nextWord,
    checkWord,
    rateWord,
    markMastered,
    listBanks,
    previewImport,
    importBank,
    setActiveBank,
    deleteBank,
    explainMorpheme,
    getAffixFamily,
  }
}
