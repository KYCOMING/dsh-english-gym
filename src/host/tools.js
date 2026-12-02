import { generateQuestion } from '#features/phrase/phraseGenerate.js'
import { gradeAnswer } from '#features/phrase/phraseGrade.js'

/** Register optional conversational DSH tools (`english_drill`, `english_grade`, `english_weekly_report`). */
export function registerEnglishGymTools({ ctx, conf, settings, weekly }) {
  const tools = ctx && typeof ctx.get === 'function' ? ctx.get('tools') : null
  if (!tools || typeof tools.register !== 'function') return null
  const disposers = []

  disposers.push(
    tools.register(
      {
        name: 'english_drill',
        description:
          'English practice: get ONE Chinese sentence for the user to translate into English. Returns the Chinese prompt and a short hint. Do NOT reveal the English answer; let the user try first.',
        parameters: {
          type: 'object',
          properties: {
            level: { type: 'string', description: 'CEFR level such as A2, B1, B2, C1. Optional.' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: { zh: { type: 'string' }, hint: { type: 'string' } },
            required: ['zh'],
            additionalProperties: true,
          },
          render(_args, value) {
            return [{ type: 'text', text: `中文：${value.zh}\n提示：${value.hint || '—'}\n请把这个句子翻译成英文。` }]
          },
        },
        async execute(args) {
          const q = await generateQuestion(ctx, conf, {
            level: (args && args.level) || conf.level,
            topic: settings.getTopic(),
            reasoningEffort: settings.getReasoningEffort(),
          })
          return { zh: q.zh, hint: q.hint }
        },
      },
      {},
    ),
  )

  disposers.push(
    tools.register(
      {
        name: 'english_grade',
        description:
          'English practice: grade a Chinese→English translation answer. Provide the Chinese sentence and the learner answer; optionally the reference English. Returns correctness, a 0-100 score, the reference and a short tip.',
        parameters: {
          type: 'object',
          properties: {
            zh: { type: 'string', description: 'The original Chinese sentence.' },
            answer: { type: 'string', description: "The learner's English translation." },
            reference: { type: 'string', description: 'Optional reference English translation.' },
          },
          required: ['zh', 'answer'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              correct: { type: 'boolean' },
              score: { type: 'number' },
              reference: { type: 'string' },
              tip: { type: 'string' },
            },
            additionalProperties: true,
          },
          render(_args, value) {
            return [
              {
                type: 'text',
                text: `${value.correct ? '✅ 正确' : '❌ 再试试'}（${value.score} 分）\n参考：${value.reference}\n提示：${value.tip}`,
              },
            ]
          },
        },
        async execute(args) {
          const r = await gradeAnswer(ctx, conf, {
            zh: args.zh,
            reference: args.reference || '',
            answer: args.answer,
            reasoningEffort: settings.getReasoningEffort(),
          })
          return { correct: r.correct, score: r.score, reference: r.reference || r.corrected || '', tip: r.tip }
        },
      },
      {},
    ),
  )

  disposers.push(
    tools.register(
      {
        name: 'english_weekly_report',
        description:
          'English Gym: generate and archive a 7-day learning weekly report covering word training, phrase training, and live spoken coach.',
        parameters: {
          type: 'object',
          properties: {
            trigger: { type: 'string', enum: ['scheduled', 'manual'], description: 'Report trigger kind.' },
            days: { type: 'number', description: 'Number of days to aggregate (default 7).' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              empty: { type: 'boolean' },
              message: { type: 'string' },
              reportId: { type: 'string' },
              headline: { type: 'string' },
              aiStatus: { type: 'string' },
              markdown: { type: 'string' },
            },
            additionalProperties: true,
          },
          render(_args, value) {
            return [{ type: 'text', text: value.empty ? value.message : value.markdown || value.headline || '' }]
          },
        },
        async execute(args) {
          const trigger = args && args.trigger === 'manual' ? 'manual' : 'scheduled'
          const res = await weekly.generateReport({ trigger, days: args && args.days })
          if (res.empty) {
            return {
              empty: true,
              message: res.message,
              period: res.period,
              markdown: res.message,
            }
          }
          const r = res.report
          return {
            empty: false,
            reportId: r.id,
            headline: r.headline,
            aiStatus: r.aiStatus,
            period: r.period,
            overview: r.stats && r.stats.overview,
            word: r.stats && r.stats.word,
            phrase: r.stats && r.stats.phrase,
            coach: r.stats && r.stats.coach,
            ai: r.ai,
            markdown: res.markdown,
          }
        },
      },
      {},
    ),
  )

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
  }
}
