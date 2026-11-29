import { resolveActiveBank } from './banks.js'
import { computeRetrievability, ensureFsrsMemory } from './srs.js'

const DAY_MS = 24 * 60 * 60 * 1000

const WORD_RE = /^[A-Za-z][A-Za-z' -]{1,23}$/

function clean(word) {
  return String(word || '').trim()
}

function shuffle(list) {
  const arr = list.slice()
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

function toCandidate(entry, due = false) {
  return {
    word: clean(entry.word),
    meaning: String(entry.meaning || '').trim().slice(0, 40),
    pos: String(entry.pos || '').trim(),
    due: Boolean(due),
  }
}

function dueRetrievability(fsrs, now) {
  if (fsrs.lastAt > 0) {
    return computeRetrievability(Math.max(0, (now - fsrs.lastAt) / DAY_MS), fsrs.stability)
  }
  const overdueDays = Number.isFinite(fsrs.dueAt) ? Math.max(0, (now - fsrs.dueAt) / DAY_MS) : 0
  return computeRetrievability(overdueDays + fsrs.stability, fsrs.stability)
}

/**
 * Pick a handful of words from the learner's active word bank, for prompts that
 * should softly incorporate current vocabulary. Strongly prioritizes words due
 * for review (ordered by FSRS urgency) and fills remaining slots with weak/learning,
 * recently studied, and unseen bank words.
 *
 * @returns {Array<{word:string, meaning:string, pos:string, due:boolean}>}
 */
export function pickBankCandidates(dir, state, count = 24, options = {}) {
  const bank = resolveActiveBank(dir, state)
  const entries = bank && Array.isArray(bank.entries) ? bank.entries : []
  const wanted = Math.max(1, Math.min(60, Number(count) || 24))

  const byWord = new Map()
  for (const entry of entries) {
    const word = clean(entry && entry.word)
    if (!word || !WORD_RE.test(word)) continue
    if (word.length < 2 || word.length > 24) continue
    const key = word.toLowerCase()
    if (byWord.has(key)) continue
    byWord.set(key, toCandidate(entry, false))
  }
  const all = Array.from(byWord.values())
  if (!all.length) return []

  const memMap = state && state.wordMemory && typeof state.wordMemory === 'object' ? state.wordMemory : {}
  const now = Number.isFinite(Number(options && options.now)) ? Number(options.now) : Date.now()
  const recent = new Set((state && Array.isArray(state.wordRecent) ? state.wordRecent : []).map((w) => String(w).toLowerCase()))

  const duePool = []
  const weakPool = []
  const learningPool = []
  const recentPool = []
  const restPool = []

  for (const item of all) {
    const key = item.word.toLowerCase()
    const fsrs = ensureFsrsMemory(memMap[key])
    if (fsrs) {
      if (fsrs.mastered === true) continue
      const isDue = Number.isFinite(fsrs.dueAt) && fsrs.dueAt <= now
      if (isDue) {
        duePool.push({
          item: { ...item, due: true },
          fsrs,
          r: dueRetrievability(fsrs, now),
        })
      } else {
        const elapsedDays = fsrs.lastAt > 0 ? Math.max(0, (now - fsrs.lastAt) / DAY_MS) : 0
        const r = fsrs.lastAt > 0 ? computeRetrievability(elapsedDays, fsrs.stability) : 1
        if (fsrs.lapses > 0 || fsrs.difficulty >= 7 || r < 0.85) weakPool.push(item)
        else learningPool.push(item)
      }
    } else if (recent.has(key)) {
      recentPool.push(item)
    } else {
      restPool.push(item)
    }
  }

  // Match pickWordSrs urgency: short-term consolidation (learning/relearning) by dueAt,
  // then review cards by lowest retrievability R first, then earlier dueAt.
  duePool.sort((a, b) => {
    const aShort = a.fsrs.state === 'learning' || a.fsrs.state === 'relearning' ? 0 : 1
    const bShort = b.fsrs.state === 'learning' || b.fsrs.state === 'relearning' ? 0 : 1
    if (aShort !== bShort) return aShort - bShort
    if (aShort === 0) return (Number(a.fsrs.dueAt) || 0) - (Number(b.fsrs.dueAt) || 0)
    if (Math.abs(a.r - b.r) > 1e-6) return a.r - b.r
    return (Number(a.fsrs.dueAt) || 0) - (Number(b.fsrs.dueAt) || 0)
  })

  const picked = []
  const seen = new Set()
  const takeFrom = (pool, limit) => {
    for (const item of pool) {
      if (picked.length >= wanted || limit <= 0) return
      const key = item.word.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      picked.push(item)
      limit -= 1
    }
  }

  takeFrom(
    duePool.map((x) => x.item),
    wanted,
  )
  if (picked.length < wanted) {
    const srsBudget = Math.ceil(wanted / 2)
    takeFrom(shuffle(weakPool), Math.max(0, srsBudget - picked.length))
    takeFrom(shuffle(learningPool), Math.max(0, srsBudget - picked.length))
    takeFrom(shuffle(recentPool), Math.max(0, srsBudget - picked.length))
    takeFrom(shuffle(restPool), wanted - picked.length)
  }
  // Small banks or heavily studied banks may still have unmastered words left in capped pools;
  // top up from those before falling back to mastered words in `all`.
  if (picked.length < wanted) takeFrom(shuffle(weakPool), wanted - picked.length)
  if (picked.length < wanted) takeFrom(shuffle(learningPool), wanted - picked.length)
  if (picked.length < wanted) takeFrom(shuffle(recentPool), wanted - picked.length)
  if (picked.length < wanted) takeFrom(shuffle(all), wanted - picked.length)
  return picked
}

/** Count unique bank words marked `due: true` that appear in `usedWords`. */
export function countDueBankWords(usedWords, candidates) {
  const dueSet = new Set()
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c || !c.due) continue
    const key = clean(c.word).toLowerCase()
    if (key) dueSet.add(key)
  }
  if (!dueSet.size) return 0
  const matched = new Set()
  for (const w of Array.isArray(usedWords) ? usedWords : []) {
    const key = clean(w).toLowerCase()
    if (key && dueSet.has(key)) matched.add(key)
  }
  return matched.size
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildInflectionVariants(term) {
  if (!/^[a-z]+$/i.test(term)) return [term]
  const variants = new Set([term])
  const len = term.length

  if (len >= 3) {
    variants.add(term + 's')
    if (/(?:s|x|z|ch|sh|o)$/i.test(term)) variants.add(term + 'es')
    if (/[bcdfghjklmnpqrstvwxyz]y$/i.test(term)) variants.add(term.slice(0, -1) + 'ies')
  }

  if (/[bcdfghjklmnpqrstvwxyz]y$/i.test(term)) {
    if (len >= 3) {
      const stem = term.slice(0, -1)
      variants.add(stem + 'ied')
      variants.add(stem + 'ier')
      variants.add(stem + 'iest')
      variants.add(term + 'ing')
    }
  } else if (/e$/i.test(term)) {
    if (len >= 3) {
      variants.add(term + 'd')
      variants.add(term + 'r')
      variants.add(term + 'st')
      if (!/(?:ee|ye|oe)$/i.test(term)) {
        variants.add(term.slice(0, -1) + 'ing')
      }
    }
  } else if (len >= 4) {
    variants.add(term + 'ed')
    variants.add(term + 'ing')
    variants.add(term + 'er')
    variants.add(term + 'est')
    if (/[bcdfghjklmnpqrstvwxyz][aeiou][bcdfghjklmnpqrstvz]$/i.test(term)) {
      const doubled = term + term[term.length - 1]
      variants.add(doubled + 'ed')
      variants.add(doubled + 'ing')
      variants.add(doubled + 'er')
      variants.add(doubled + 'est')
    }
  }

  return Array.from(variants)
}

/** Which of the candidate words actually appear in the generated English text. */
export function usedBankWords(text, candidates, highlights = []) {
  const source = String(text || '')
  const lower = source.toLowerCase()
  const confirmed = new Set()
  for (const h of Array.isArray(highlights) ? highlights : []) {
    if (!h || !h.fromBank) continue
    const w = clean(h.word).toLowerCase()
    if (w) confirmed.add(w)
    const lemma = clean(h.lemma).toLowerCase()
    if (lemma) confirmed.add(lemma)
  }

  const used = []
  const seen = new Set()
  for (const item of candidates || []) {
    const rawWord = clean(item && item.word)
    const term = rawWord.toLowerCase()
    if (!term || seen.has(term)) continue
    let matched = false
    if (confirmed.has(term)) {
      matched = true
    } else if (/\s/.test(term)) {
      matched = lower.includes(term)
    } else {
      const alts = buildInflectionVariants(term).map(escapeRegExp).join('|')
      const re = new RegExp(`\\b(?:${alts})\\b`, 'i')
      matched = re.test(source)
    }
    if (matched) {
      seen.add(term)
      used.push(rawWord)
    }
  }
  return used
}

/** One line per candidate, for the prompt. */
export function formatCandidateList(candidates) {
  return (candidates || [])
    .map((item) => `- ${item.word}${item.pos ? ` (${item.pos})` : ''}: ${item.meaning}`)
    .join('\n')
}

/** Compact single-line candidate list without meanings, for faster report prompts. */
export function formatCompactCandidateList(candidates) {
  return (candidates || [])
    .map((item) => `${item.word}${item.pos ? ` (${item.pos})` : ''}`)
    .join(', ')
}
