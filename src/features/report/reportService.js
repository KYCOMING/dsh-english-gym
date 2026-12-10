import { dayKey } from '#core/date.js'
import { HttpError } from '#core/errors.js'
import { readSettings } from '#features/settings/settingsRepo.js'
import { normalizeSettings } from '#features/settings/settingsService.js'
import { readWordBankId } from '#features/word/wordRepo.js'
import { pickBankCandidates, pickBestBankGeneration } from '#features/word/wordSample.js'
import { enrichReportContent } from './reportEnrich.js'
import { explainReportSentence, normalizeExplanation } from './reportExplain.js'
import { generateReport } from './reportGenerate.js'
import { loadReport, pruneOldReports, saveReport } from './reportRepo.js'
import { REPORT_SCHEMA } from './reportStructure.js'

function applyEnrichmentPreservingExplain(latest, enriched) {
  const latestParas = latest && Array.isArray(latest.paragraphs) ? latest.paragraphs : []
  const nextParas = (Array.isArray(enriched.paragraphs) ? enriched.paragraphs : []).map((p, pi) => {
    const lp = latestParas[pi]
    const latestSents = lp && Array.isArray(lp.sentences) ? lp.sentences : []
    return {
      ...p,
      sentences: (Array.isArray(p.sentences) ? p.sentences : []).map((s, si) => {
        const ls = latestSents[si]
        if (ls && ls.explain && ls.en === s.en && !s.explain) {
          return { ...s, explain: ls.explain }
        }
        return s
      }),
    }
  })
  return { ...latest, ...enriched, paragraphs: nextParas }
}

/** Daily AI/tech report: cache per day, generate on demand, warm in the background. */
export function createReportService({ ctx, conf, dir, getTopic, getReportLevel, getReasoningEffort }) {
  const reportInflight = new Map()
  const enrichInflight = new Map()
  const explainInflight = new Map()
  const dayGen = new Map()

  const resolveReasoningEffort = () =>
    typeof getReasoningEffort === 'function' ? getReasoningEffort() : normalizeSettings(readSettings(dir)).reasoningEffort

  async function getReport(force) {
    const day = dayKey()
    const opts = normalizeSettings(readSettings(dir))
    const bankLink = opts.bankLink !== false
    const bankId = bankLink ? readWordBankId(dir) || 'builtin' : null
    const level = typeof getReportLevel === 'function' ? getReportLevel() : conf.level
    const topic = typeof getTopic === 'function' ? getTopic() : conf.topic

    if (!force) {
      const cached = loadReport(dir, day)
      if (
        cached &&
        cached.body &&
        !cached.fallback &&
        (cached.schema || 1) >= REPORT_SCHEMA &&
        cached.level === level &&
        cached.topic === topic
      ) {
        // Reuse today's report only if it was generated for the same difficulty, topic, and word-bank mode.
        if (bankLink) {
          if (cached.bankLink === true && cached.bankId === bankId) return cached
        } else if (cached.bankLink !== true) {
          return cached
        }
      }
    }

    const key = `${day}|${level}|${topic}|${bankLink ? bankId : 'off'}`
    if (reportInflight.has(key)) return reportInflight.get(key)
    const gen = (dayGen.get(day) || 0) + 1
    dayGen.set(day, gen)
    const job = (async () => {
      const words = bankLink ? pickBankCandidates(dir, null, 15) : []
      const retries = bankLink ? opts.bankRetries : 0
      const reasoningEffort = resolveReasoningEffort()
      const report = await pickBestBankGeneration({
        words,
        retries,
        isFallback: (r) => Boolean(r && r.fallback),
        getUsed: (r) => (r && Array.isArray(r.bankWords) ? r.bankWords : []),
        minUsed: 2,
        generate: () => generateReport(ctx, conf, { level, date: day, topic, words, reasoningEffort }),
      })
      report.topic = topic
      report.bankLink = bankLink
      report.bankId = bankId
      if (!Array.isArray(report.bankWords)) report.bankWords = []
      if (!report.fallback) {
        const latestOpts = normalizeSettings(readSettings(dir))
        const latestBankLink = latestOpts.bankLink !== false
        const latestBankId = latestBankLink ? readWordBankId(dir) || 'builtin' : null
        const latestLevel = typeof getReportLevel === 'function' ? getReportLevel() : conf.level
        const latestTopic = typeof getTopic === 'function' ? getTopic() : conf.topic
        const stillMatches =
          dayGen.get(day) === gen &&
          day === dayKey() &&
          latestLevel === level &&
          latestTopic === topic &&
          latestBankLink === bankLink &&
          (!bankLink || latestBankId === bankId)
        if (stillMatches) {
          saveReport(dir, day, report)
          try {
            pruneOldReports(dir, 90)
          } catch {
            /* ignore */
          }
        }
      }
      return report
    })()
    reportInflight.set(key, job)
    try {
      return await job
    } finally {
      reportInflight.delete(key)
    }
  }

  async function enrichReport(payload = {}) {
    const day =
      typeof payload.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.date.trim())
        ? payload.date.trim()
        : dayKey()
    const cached = loadReport(dir, day)
    if (!cached || cached.fallback) {
      throw new HttpError(404, 'report not found')
    }
    if (payload.id && cached.id && cached.id !== payload.id) {
      return cached
    }
    if (cached.enriched !== false) {
      return cached
    }

    const key = `${day}|${cached.id || cached.title || ''}`
    let job = enrichInflight.get(key)
    if (!job) {
      job = (async () => {
        const enriched = await enrichReportContent(ctx, conf, cached, { reasoningEffort: resolveReasoningEffort() })
        const latest = loadReport(dir, day)
        if (latest && !latest.fallback && (!cached.id || !latest.id || latest.id === cached.id)) {
          const finalReport = applyEnrichmentPreservingExplain(latest, enriched)
          saveReport(dir, day, finalReport)
          return finalReport
        }
        return enriched
      })()
      enrichInflight.set(key, job)
    }

    try {
      return await job
    } catch (err) {
      console.warn('[english-gym] enrichReport failed:', err && err.message ? err.message : err)
      throw err
    } finally {
      if (enrichInflight.get(key) === job) enrichInflight.delete(key)
    }
  }

  async function explainSentence(payload = {}) {
    const cleanText = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim()
    const en = cleanText(payload.en).slice(0, 1000)
    if (!en) {
      throw new HttpError(400, 'missing sentence')
    }
    const zh = cleanText(payload.zh).slice(0, 1000)
    const context = cleanText(payload.context).slice(0, 1200)
    const day =
      typeof payload.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.date.trim())
        ? payload.date.trim()
        : dayKey()
    const lvl =
      typeof payload.level === 'string' && payload.level.trim()
        ? payload.level.trim()
        : typeof getReportLevel === 'function'
          ? getReportLevel()
          : conf.level
    const pIdx = Number.isInteger(payload.paragraphIndex) ? payload.paragraphIndex : -1
    const sIdx = Number.isInteger(payload.sentenceIndex) ? payload.sentenceIndex : -1

    const findSentence = (report) => {
      const paras = report && Array.isArray(report.paragraphs) ? report.paragraphs : []
      if (pIdx >= 0 && sIdx >= 0 && paras[pIdx] && Array.isArray(paras[pIdx].sentences)) {
        const direct = paras[pIdx].sentences[sIdx]
        if (direct && cleanText(direct.en) === en) return direct
      }
      for (const p of paras) {
        if (!p || !Array.isArray(p.sentences)) continue
        for (const s of p.sentences) {
          if (s && cleanText(s.en) === en) return s
        }
      }
      return null
    }

    const cached = loadReport(dir, day)
    if (cached && !cached.fallback) {
      const hit = findSentence(cached)
      const normalized = hit ? normalizeExplanation(hit.explain) : null
      if (normalized) return { explain: normalized, cached: true }
    }

    const key = `${en}\0${zh}\0${lvl}`
    let job = explainInflight.get(key)
    if (!job) {
      job = (async () => {
        const explain = await explainReportSentence(ctx, conf, {
          en,
          zh,
          context,
          level: lvl,
          reasoningEffort: resolveReasoningEffort(),
        })
        const latest = loadReport(dir, day)
        if (latest && !latest.fallback) {
          const target = findSentence(latest)
          if (target) {
            target.explain = explain
            saveReport(dir, day, latest)
          }
        }
        return explain
      })()
      explainInflight.set(key, job)
    }

    try {
      const explain = await job
      return { explain, cached: false }
    } finally {
      if (explainInflight.get(key) === job) explainInflight.delete(key)
    }
  }

  function startDailyReporter() {
    const reportHour = Number(conf.reportHour)
    const noop = () => {}

    const tick = async () => {
      if (!Number.isFinite(reportHour)) return
      const now = new Date()
      if (now.getHours() < reportHour) return
      // getReport(false) reuses a valid cached report and only calls the model
      // when today's report is missing or the word-bank mode changed.
      try {
        const r = await getReport(false)
        if (r && !r.fallback && r.enriched === false) {
          await enrichReport({ date: r.date, id: r.id })
        }
      } catch {
        /* ignore, retry next tick */
      }
    }

    const interval = setInterval(() => {
      tick().catch(noop)
    }, 30 * 60 * 1000)
    const warm = setTimeout(() => {
      tick().catch(noop)
    }, 20 * 1000)
    if (interval && typeof interval.unref === 'function') interval.unref()
    if (warm && typeof warm.unref === 'function') warm.unref()

    return () => {
      clearInterval(interval)
      clearTimeout(warm)
    }
  }

  return { getReport, enrichReport, explainSentence, startDailyReporter }
}
