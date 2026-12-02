import { HttpError } from '#core/errors.js'

const IANA_ZONE_RE = /^(?:UTC|[A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*)$/

export const WEEKLY_SCHEDULE_TITLE = 'English Gym 学习周报'
export const WEEKLY_SCHEDULE_PROMPT =
  '请立即调用 english_weekly_report 工具（参数 {"trigger":"scheduled"}）生成用户最近 7 天的英语学习周报。\n' +
  '- 若工具返回 empty: true，请用一句简洁友好的中文告知用户近 7 天暂无练习记录，期待下周一起打卡。\n' +
  '- 若工具返回周报内容，请直接以清晰易读的 Markdown 排版呈现工具返回的周报要点与下周行动建议，并提示可在 English Gym 面板「看板 → 学习周报」查看图表与历史归档。'

const WEEKDAY_MAP = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
}

export function resolveAnchorParts(date = new Date()) {
  const rawZone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
      return 'UTC'
    }
  })()
  const timeZone = IANA_ZONE_RE.test(rawZone) ? rawZone : 'UTC'

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)

  const getPart = (type) => {
    const found = parts.find((p) => p.type === type)
    return found ? found.value : ''
  }

  const hh = getPart('hour').padStart(2, '0')
  const mm = getPart('minute').padStart(2, '0')
  const ss = getPart('second').padStart(2, '0')
  const weekday = WEEKDAY_MAP[getPart('weekday')] || ((date.getDay() + 6) % 7) + 1
  return {
    timeZone,
    weekday,
    time: `${hh === '24' ? '00' : hh}:${mm}:${ss}`,
  }
}

export function isScheduleNotFound(res) {
  return Boolean(res && typeof res === 'object' && res.code === 'schedule_not_found')
}

export function createScheduleAdapter(ctx) {
  function getOptional() {
    const svc = ctx && typeof ctx.get === 'function' ? ctx.get('schedule') : null
    if (
      !svc ||
      typeof svc.create !== 'function' ||
      typeof svc.edit !== 'function' ||
      typeof svc.view !== 'function'
    ) {
      return null
    }
    return svc
  }

  function requireService() {
    const svc = getOptional()
    if (!svc) {
      throw new HttpError(503, '当前 DSH 环境未启用内置定时任务服务（schedule），无法开启周报订阅。')
    }
    return svc
  }

  return {
    getOptional,
    requireService,
    async view(id) {
      const svc = getOptional()
      if (!svc || !id) return null
      return svc.view({ id })
    },
    async createWeekly(anchorDate) {
      const svc = requireService()
      const { timeZone, weekday, time } = resolveAnchorParts(anchorDate)
      const created = await svc.create({
        title: WEEKLY_SCHEDULE_TITLE,
        prompt: WEEKLY_SCHEDULE_PROMPT,
        timing: {
          kind: 'weekly',
          weekly: {
            time,
            time_zone: timeZone,
            weekdays: [weekday],
          },
        },
        target: {
          kind: 'new_once',
        },
      })
      return { created, timeZone, weekday, time }
    },
    async deleteById(id, { ignoreNotFound = true } = {}) {
      const svc = getOptional()
      if (!svc || !id) return
      try {
        await svc.edit({ id, action: 'delete' })
      } catch (err) {
        const msg = String((err && err.message) || '')
        if (!ignoreNotFound || !/not[_\s-]*found/i.test(msg)) {
          throw err
        }
      }
    },
  }
}
