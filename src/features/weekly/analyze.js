import { completeText, extractJson } from '../../core/llm.js'

const WEEKLY_SYSTEM =
  'You are an insightful, pragmatic bilingual English learning coach reviewing a Chinese software developer\'s 7-day learning data across vocabulary spelling, sentence translation, and real workplace spoken prompts. ' +
  'Ground every point strictly in the provided data. Reply with JSON only.'

function cleanStr(val, maxLen) {
  if (typeof val !== 'string') return ''
  return val.replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

function normalizeSource(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'word' || s === 'phrase' || s === 'coach' || s === 'cross') return s
  return 'cross'
}

export function normalizeWeeklyAi(raw, stats = null) {
  if (!raw || typeof raw !== 'object') return null
  const headline = cleanStr(raw.headline, 100)
  if (!headline) return null

  const overallSummary = cleanStr(raw.overallSummary, 420)
  const hasWord = !stats || (stats.word && stats.word.count > 0)
  const hasPhrase = !stats || (stats.phrase && stats.phrase.count > 0)
  const hasCoach = !stats || (stats.coach && stats.coach.total > 0)

  const wordInsight = hasWord ? cleanStr(raw.wordInsight, 260) : ''
  const phraseInsight = hasPhrase ? cleanStr(raw.phraseInsight, 260) : ''
  const coachInsight = hasCoach ? cleanStr(raw.coachInsight, 260) : ''

  const weakPatterns = []
  const seenTags = new Set()
  for (const item of Array.isArray(raw.weakPatterns) ? raw.weakPatterns : []) {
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
  for (const item of Array.isArray(raw.topExpressions) ? raw.topExpressions : []) {
    if (!item || typeof item !== 'object') continue
    const en = cleanStr(item.en, 80)
    const zh = cleanStr(item.zh, 60)
    if (!en || !zh) continue
    const k = en.toLowerCase()
    if (seenEn.has(k)) continue
    seenEn.add(k)
    const src = normalizeSource(item.source)
    topExpressions.push({
      en,
      zh,
      source: src === 'cross' ? 'phrase' : src,
      note: cleanStr(item.note, 140),
    })
    if (topExpressions.length >= 6) break
  }

  const nextWeekPlan = []
  for (const item of Array.isArray(raw.nextWeekPlan) ? raw.nextWeekPlan : []) {
    if (!item || typeof item !== 'object') continue
    const title = cleanStr(item.title, 48)
    const detail = cleanStr(item.detail, 200)
    if (!title || !detail) continue
    nextWeekPlan.push({ title, detail })
    if (nextWeekPlan.length >= 3) break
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

function buildDigest(stats) {
  const digest = {
    period: {
      startDay: stats.period.startDay,
      endDay: stats.period.endDay,
      days: stats.period.days,
    },
    overview: {
      activeDays: stats.overview.activeDays,
      prevActiveDays: stats.overview.prevActiveDays,
      totalActions: stats.overview.totalActions,
      prevTotalActions: stats.overview.prevTotalActions,
      streakDays: stats.overview.streakDays,
    },
    word: {
      count: stats.word.count,
      accuracy: stats.word.accuracy,
      prevCount: stats.word.prevCount,
      prevAccuracy: stats.word.prevAccuracy,
      newlyMasteredCount: stats.word.newlyMasteredCount,
      overdueNow: stats.word.reviewForecast.overdueNow,
      dueNext7Days: stats.word.reviewForecast.dueNext7Days,
      weakWords: (stats.word.weakWords || []).slice(0, 8).map((w) => ({
        en: w.en,
        zh: w.zh,
        ok: w.ok,
        lapses: w.lapses,
        difficulty: w.difficulty,
      })),
    },
    phrase: {
      count: stats.phrase.count,
      accuracy: stats.phrase.accuracy,
      avgScore: stats.phrase.avgScore,
      prevCount: stats.phrase.prevCount,
      prevAvgScore: stats.phrase.prevAvgScore,
      scoreBuckets: stats.phrase.scoreBuckets,
      weakSamples: (stats.phrase.weakSamples || []).slice(0, 5),
      highlightSamples: (stats.phrase.highlightSamples || []).slice(0, 2),
    },
    coach: {
      total: stats.coach.total,
      zh2enCount: stats.coach.zh2enCount,
      en2zhCount: stats.coach.en2zhCount,
      mixedCount: stats.coach.mixedCount,
      en2zhAvgScore: stats.coach.en2zhAvgScore,
      prevTotal: stats.coach.prevTotal,
      prevEn2zhAvgScore: stats.coach.prevEn2zhAvgScore,
      verdictDistribution: (stats.coach.verdictDistribution || []).slice(0, 4),
      asrHints: (stats.coach.asrHints || []).slice(0, 4),
      topHighlights: (stats.coach.topHighlights || []).slice(0, 8),
      lowScoreSamples: (stats.coach.lowScoreSamples || []).slice(0, 4),
      zh2enSamples: (stats.coach.zh2enSamples || []).slice(0, 4),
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
    '- `headline`: 1 punchy Simplified Chinese takeaway (<= 55 chars).\n' +
    '- `overallSummary`: 2-3 sentences summarizing cross-module momentum & week-over-week trends.\n' +
    '- `wordInsight` / `phraseInsight` / `coachInsight`: 1-2 concrete sentences each; use empty string "" for any module whose count/total is 0.\n' +
    '- `weakPatterns`: 1-4 concrete recurring patterns (e.g. Chinglish word order, tense/article slips, spelling double-letters, ASR homophones). Include short `example` when available.\n' +
    '- `topExpressions`: 2-6 most valuable English words/chunks/sentences worth retaining from this week.\n' +
    '- `nextWeekPlan`: 2-3 specific, actionable steps for next week (referencing actual due counts, weak areas, or habits).\n\n' +
    'Reply with ONLY this JSON:\n' +
    '{"headline":"...","overallSummary":"...","wordInsight":"...","phraseInsight":"...","coachInsight":"...","weakPatterns":[{"tag":"...","source":"word|phrase|coach|cross","detail":"...","example":"..."}],"topExpressions":[{"en":"...","zh":"...","source":"word|phrase|coach","note":"..."}],"nextWeekPlan":[{"title":"...","detail":"..."}]}'

  const raw = await completeText(ctx, conf, {
    system: WEEKLY_SYSTEM,
    prompt,
    temperature: 0.3,
    maxTokens: 1600,
    purpose: 'english-gym-weekly',
    reasoningEffort,
    signal,
  })

  const parsed = extractJson(raw)
  const normalized = normalizeWeeklyAi(parsed, stats)
  if (!normalized) {
    throw new Error('weekly AI analysis returned invalid JSON')
  }
  return normalized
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
