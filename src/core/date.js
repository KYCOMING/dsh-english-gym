/** Local calendar day helpers shared across core and features. */

export const DAY_MS = 24 * 60 * 60 * 1000
export const WEEK_MS = 7 * DAY_MS

export function pad(n) {
  return String(n).padStart(2, '0')
}

/** Local calendar day key YYYY-MM-DD. */
export function dayKey(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function yesterdayKey(date = new Date()) {
  const d = new Date(date.getTime())
  d.setDate(d.getDate() - 1)
  return dayKey(d)
}
