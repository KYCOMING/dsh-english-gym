import { completeText, extractJson, looksTruncatedJson } from '#core/llm.js'
import { cleanStr } from '#shared/text.js'

const WEEKLY_SYSTEM =
  'You are an insightful, pragmatic bilingual English learning coach reviewing a Chinese software developer\'s 7-day learning data across vocabulary spelling, sentence translation, and real workplace spoken prompts. ' +
  'Ground every point strictly in the provided data. Reply with JSON only.'

function normalizeSource(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'word' || s === 'phrase' || s === 'coach' || s === 'cross') return s
  return 'cross'
}

export function normalizeWeeklyAi(raw, stats = null) {
  if (!raw || typeof raw !== 'object') return null
  let src = raw
  if (!src.headline && !src.title && !src.overallSummary) {
    const nested = [src.data, src.review, src.report].find(
      (item) => item && typeof item === 'object' && !Array.isArray(item),
    )
    if (nested) src = nested
  }

  let headline = cleanStr(src.headline || src.title, 100)
  const overallSummary = cleanStr(src.overallSummary, 420)
  const hasWord = !stats || (stats.word && stats.word.count > 0)
  const hasPhrase = !stats || (stats.phrase && stats.phrase.count > 0)
  const hasCoach = !stats || (stats.coach && stats.coach.total > 0)

  const wordInsight = hasWord ? cleanStr(src.wordInsight, 260) : ''
  const phraseInsight = hasPhrase ? cleanStr(src.phraseInsight, 260) : ''
  const coachInsight = hasCoach ? cleanStr(src.coachInsight, 260) : ''

  const weakPatterns = []
  const seenTags = new Set()
  for (const item of Array.isArray(src.weakPatterns) ? src.weakPatterns : []) {
    if (!item || typeof item !== 'object') continue
    const tag = cleanStr(item.tag, 40)
    const detail = cleanStr(item.detail, 220)
    if (!tag || !detail) continue
    const k = tag.toLowerCase()
    if (seenTags.has(k)) continue
    seenTags.add(k)
    weakPatterns.push({
      tag,
      source: normalizeSource(item.source),
      detail,
      example: cleanStr(item.example, 180),
    })
    if (weakPatterns.length >= 4) break
  }

  const topExpressions = []
  const seenEn = new Set()
  for (const item of Array.isArray(src.topExpressions) ? src.topExpressions : []) {
    if (!item || typeof item !== 'object') continue
    const en = cleanStr(item.en, 80)
    const zh = cleanStr(item.zh, 60)
    if (!en || !zh) continue
    const k = en.toLowerCase()
    if (seenEn.has(k)) continue
    seenEn.add(k)
    const srcTag = normalizeSource(item.source)
    topExpressions.push({
      en,
      zh,
      source: srcTag === 'cross' ? 'phrase' : srcTag,
      note: cleanStr(item.note, 140),
    })
    if (topExpressions.length >= 6) break
  }

  const nextWeekPlan = []
  for (const item of Array.isArray(src.nextWeekPlan) ? src.nextWeekPlan : []) {
    if (!item || typeof item !== 'object') continue
    const title = cleanStr(item.title, 48)
    const detail = cleanStr(item.detail, 200)
    if (!title || !detail) continue
    nextWeekPlan.push({ title, detail })
    if (nextWeekPlan.length >= 3) break
  }

  if (!headline) {
    const hasSubstance = Boolean(
      overallSummary ||
        wordInsight ||
        phraseInsight ||
        coachInsight ||
        weakPatterns.length ||
        nextWeekPlan.length,
    )
    if (!stats || !hasSubstance) return null
    headline = cleanStr(buildFallbackHeadline(stats), 100)
    if (!headline) return null
  }

  return {
    headline,
    overallSummary,
    wordInsight,
    phraseInsight,
    coachInsight,
    weakPatterns,
    topExpressions,
    nextWeekPlan,
  }
}

export function buildFallbackHeadline(stats) {
  if (!stats || !stats.overview) return '本周学习数据已汇总'
  const parts = []
  if (stats.word && stats.word.count > 0) {
    parts.push(`单词 ${stats.word.count} 词（正确率 ${stats.word.accuracy}%）`)
  }
  if (stats.phrase && stats.phrase.count > 0) {
    parts.push(`短语 ${stats.phrase.count} 句（均分 ${stats.phrase.avgScore}）`)
  }
  if (stats.coach && stats.coach.total > 0) {
    parts.push(`口语伴随 ${stats.coach.total} 条`)
  }
  if (!parts.length) return '近 7 天暂无练习记录'
  return `活跃 ${stats.overview.activeDays}/${stats.period?.days || 7} 天：${parts.join('，')}`
}

function clampSamples(list, limit, maxLen = 180) {
  return (Array.isArray(list) ? list : []).slice(0, limit).map((item) => {
    if (!item || typeof item !== 'object') return item
    const out = {}
    for (const [k, v] of Object.entries(item)) {
      out[k] = typeof v === 'string' ? cleanStr(v, maxLen) : v
    }
    return out
  })
}

function buildDigest(stats) {
  const s = stats && typeof stats === 'object' ? stats : {}
  const period = s.period || {}
  const overview = s.overview || {}
  const word = s.word || {}
  const reviewForecast = word.reviewForecast || {}
  const phrase = s.phrase || {}
  const coach = s.coach || {}

  const digest = {
    period: {
      startDay: period.startDay,
      endDay: period.endDay,
      days: period.days,
    },
    overview: {
      activeDays: overview.activeDays,
      prevActiveDays: overview.prevActiveDays,
      totalActions: overview.totalActions,
      prevTotalActions: overview.prevTotalActions,
      streakDays: overview.streakDays,
    },
    word: {
      count: word.count,
      accuracy: word.accuracy,
      prevCount: word.prevCount,
      prevAccuracy: word.prevAccuracy,
      newlyMasteredCount: word.newlyMasteredCount,
      overdueNow: reviewForecast.overdueNow,
      dueNext7Days: reviewForecast.dueNext7Days,
      weakWords: (word.weakWords || []).slice(0, 8).map((w) => ({
        en: cleanStr(w.en, 80),
        zh: cleanStr(w.zh, 80),
        ok: w.ok,
        lapses: w.lapses,
        difficulty: w.difficulty,
      })),
    },
    phrase: {
      count: phrase.count,
      accuracy: phrase.accuracy,
      avgScore: phrase.avgScore,
      prevCount: phrase.prevCount,
      prevAvgScore: phrase.prevAvgScore,
      scoreBuckets: phrase.scoreBuckets,
      weakSamples: clampSamples(phrase.weakSamples, 5),
      highlightSamples: clampSamples(phrase.highlightSamples, 2),
    },
    coach: {
      total: coach.total,
      zh2enCount: coach.zh2enCount,
      en2zhCount: coach.en2zhCount,
      mixedCount: coach.mixedCount,
      en2zhAvgScore: coach.en2zhAvgScore,
      prevTotal: coach.prevTotal,
      prevEn2zhAvgScore: coach.prevEn2zhAvgScore,
      verdictDistribution: (coach.verdictDistribution || []).slice(0, 4),
      asrHints: clampSamples(coach.asrHints, 4),
      topHighlights: (coach.topHighlights || []).slice(0, 8),
      lowScoreSamples: clampSamples(coach.lowScoreSamples, 4),
      zh2enSamples: clampSamples(coach.zh2enSamples, 4),
    },
  }
  return JSON.stringify(digest)
}

export async function analyzeWeeklyData(ctx, conf, stats, { reasoningEffort, signal } = {}) {
  const digest = buildDigest(stats)
  const prompt =
    `Here is the learner's 7-day English Gym digest (JSON):\n${digest}\n\n` +
    'Generate a concise, concrete, encouraging Simplified Chinese weekly learning review grounded strictly in the metrics and samples above.\n' +
    'Rules:\n' +
    '- Do NOT invent numbers, words, or sentences that are not in the digest.\n' +
    '- Return valid compact JSON only (no markdown fences, no commentary), and avoid raw ASCII double quotes (") inside string values (use single quotes or 「…」 instead).\n' +
    '- `headline`: 1 punchy Simplified Chinese takeaway (<= 55 chars).\n' +
    '- `overallSummary`: 2-3 sentences summarizing cross-module momentum & week-over-week trends.\n' +
    '- `wordInsight` / `phraseInsight` / `coachInsight`: 1-2 concrete sentences each; use empty string "" for any module whose count/total is 0.\n' +
    '- `weakPatterns`: 1-4 concrete recurring patterns (e.g. Chinglish word order, tense/article slips, spelling double-letters, ASR homophones). Include short `example` when available.\n' +
    '- `topExpressions`: 2-6 most valuable English words/chunks/sentences worth retaining from this week.\n' +
    '- `nextWeekPlan`: 2-3 specific, actionable steps for next week (referencing actual due counts, weak areas, or habits).\n\n' +
    'Reply with ONLY this JSON:\n' +
    '{"headline":"...","overallSummary":"...","wordInsight":"...","phraseInsight":"...","coachInsight":"...","weakPatterns":[{"tag":"...","source":"word|phrase|coach|cross","detail":"...","example":"..."}],"topExpressions":[{"en":"...","zh":"...","source":"word|phrase|coach","note":"..."}],"nextWeekPlan":[{"title":"...","detail":"..."}]}'

  let lastRaw = ''
  let lastParsed = null
  let retryForMaxTokens = false

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const attemptEffort = attempt === 0 ? reasoningEffort : retryForMaxTokens ? 'off' : reasoningEffort
    const attemptMaxTokens = attempt === 0 ? 6000 : retryForMaxTokens ? 8192 : 10000
    const attemptTemp = attempt === 0 ? 0.3 : 0.2

    let raw
    try {
      raw = await completeText(ctx, conf, {
        system: WEEKLY_SYSTEM,
        prompt,
        temperature: attemptTemp,
        maxTokens: attemptMaxTokens,
        timeoutMs: 90_000,
        purpose: 'english-gym-weekly',
        reasoningEffort: attemptEffort,
        signal,
      })
    } catch (err) {
      if (err && err.code === 'MAX_TOKENS_EMPTY') {
        console.warn('[english-gym] weekly AI analysis exhausted maxTokens:', err.message)
        if (attempt === 0 && !(signal && signal.aborted)) {
          retryForMaxTokens = true
          continue
        }
        throw new Error('模型思考消耗了全部输出额度，未能生成周报正文；请重试或在设置中调低「推理强度」')
      }
      throw err
    }

    lastRaw = raw
    const parsed = extractJson(raw)
    lastParsed = parsed
    const normalized = normalizeWeeklyAi(parsed, stats)
    if (normalized) return normalized

    const truncated = !parsed && looksTruncatedJson(raw)
    console.warn(
      '[english-gym] weekly AI analysis invalid output attempt=',
      attempt + 1,
      'len=',
      String(raw || '').length,
      'truncated=',
      truncated,
      parsed ? 'keys=' + Object.keys(parsed).join(',') : String(raw || '').slice(0, 200),
    )
    if (attempt === 0 && !(signal && signal.aborted)) {
      retryForMaxTokens = false
      continue
    }
  }

  if (!lastParsed && looksTruncatedJson(lastRaw)) {
    throw new Error('周报 AI 分析输出被截断（JSON 不完整），请重试或在设置中调低推理强度')
  }
  if (!lastParsed) {
    throw new Error('周报 AI 分析返回 JSON 解析失败，请重试')
  }
  throw new Error('周报 AI 分析返回内容不完整，请重试')
}

export function renderWeeklyMarkdown(report) {
  if (!report || typeof report !== 'object') return ''
  const stats = report.stats || {}
  const period = report.period || {}
  const ov = stats.overview || {}
  const word = stats.word || {}
  const phrase = stats.phrase || {}
  const coach = stats.coach || {}
  const ai = report.ai || null

  const fmtDelta = (d, unit = '') => {
    if (d === null || d === undefined || d === 0) return ''
    return d > 0 ? `（较上周期 +${d}${unit}）` : `（较上周期 ${d}${unit}）`
  }

  const lines = []
  lines.push(`## English Gym 学习周报（${period.startDay || report.startDay} ～ ${period.endDay || report.endDay}）`)
  if (report.headline) {
    lines.push(`> **${report.headline}**`)
  }
  if (ai && ai.overallSummary) {
    lines.push('')
    lines.push(ai.overallSummary)
  }

  lines.push('')
  lines.push('### 本周数据总览')
  lines.push(`- **活跃天数**：${ov.activeDays || 0} / ${period.days || 7} 天${fmtDelta(ov.activeDaysDelta, ' 天')}，连续打卡 ${ov.streakDays || 0} 天`)
  lines.push(
    `- **单词训练**：${word.count || 0} 词${fmtDelta(word.countDelta, ' 词')}${
      word.accuracy !== null && word.accuracy !== undefined ? `，正确率 ${word.accuracy}%` : ''
    }${word.newlyMasteredCount ? `，新掌握 ${word.newlyMasteredCount} 词` : ''}`,
  )
  lines.push(
    `- **短语训练**：${phrase.count || 0} 句${fmtDelta(phrase.countDelta, ' 句')}${
      phrase.avgScore !== null && phrase.avgScore !== undefined ? `，平均分 ${phrase.avgScore}` : ''
    }${phrase.accuracy !== null && phrase.accuracy !== undefined ? `（通过率 ${phrase.accuracy}%）` : ''}`,
  )
  lines.push(
    `- **口语伴随**：${coach.total || 0} 条${fmtDelta(coach.totalDelta, ' 条')}${
      coach.total ? `（中→英 ${coach.zh2enCount || 0} / 英→中 ${coach.en2zhCount || 0}${coach.en2zhAvgScore !== null && coach.en2zhAvgScore !== undefined ? `，实战均分 ${coach.en2zhAvgScore}` : ''}）` : ''
    }`,
  )

  if (word.weakWords && word.weakWords.length) {
    lines.push('')
    lines.push('### 单词薄弱词 & 下周复习预告')
    const forecast = word.reviewForecast || {}
    lines.push(`- 当前已到期 **${forecast.overdueNow || 0}** 词，未来 7 天待复习 **${forecast.dueNext7Days || 0}** 词`)
    lines.push(
      `- 重点关注词：${word.weakWords
        .slice(0, 6)
        .map((w) => `\`${w.en}\`${w.zh ? `（${w.zh}）` : ''}`)
        .join('、')}`,
    )
    if (ai && ai.wordInsight) lines.push(`- 点评：${ai.wordInsight}`)
  }

  if (phrase.count > 0) {
    lines.push('')
    lines.push('### 短语训练复盘')
    if (ai && ai.phraseInsight) lines.push(`- 点评：${ai.phraseInsight}`)
    for (const s of (phrase.weakSamples || []).slice(0, 3)) {
      lines.push(`- **${s.score} 分**：${s.zh} → 参考：*${s.en}*${s.answer ? `（你的作答：${s.answer}）` : ''}`)
    }
  }

  if (coach.total > 0) {
    lines.push('')
    lines.push('### 口语伴随亮点')
    if (ai && ai.coachInsight) lines.push(`- 点评：${ai.coachInsight}`)
    if (coach.topHighlights && coach.topHighlights.length) {
      lines.push(
        `- 高频地道表达：${coach.topHighlights
          .slice(0, 6)
          .map((h) => `**${h.en}**（${h.zh}）`)
          .join('；')}`,
      )
    }
  }

  if (ai && ai.weakPatterns && ai.weakPatterns.length) {
    lines.push('')
    lines.push('### 共性薄弱模式')
    for (const p of ai.weakPatterns) {
      lines.push(`- **${p.tag}**：${p.detail}${p.example ? `（例：${p.example}）` : ''}`)
    }
  }

  if (ai && ai.nextWeekPlan && ai.nextWeekPlan.length) {
    lines.push('')
    lines.push('### 下周行动建议')
    ai.nextWeekPlan.forEach((step, idx) => {
      lines.push(`${idx + 1}. **${step.title}**：${step.detail}`)
    })
  }

  return lines.join('\n')
}
