const WEEKDAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']

/** Strip built-in prefix when displaying compact bank chips. */
export function shortBankName(name) {
  return String(name || '').replace(/^内置\s*·\s*/, '')
}

/** Format weekly schedule settings (`enabled`, `weekday`, `time`) as Chinese copy. */
export function formatScheduleLabel(weekly) {
  if (!weekly || !weekly.enabled) return '未订阅'
  const wd = WEEKDAY_NAMES[weekly.weekday] || '每周'
  const t = weekly.time ? String(weekly.time).slice(0, 5) : ''
  const prefix = wd === '每周' ? '每周' : '每' + wd
  return t ? prefix + ' ' + t : prefix
}

/** Format DSH schedule registration status for UI display. */
export function formatDshStatusLabel(dshStatus) {
  if (dshStatus === 'paused') return '已在 DSH 中暂停'
  if (dshStatus === 'ended') return 'DSH 任务已结束'
  if (dshStatus === 'active') return 'DSH 定时任务运行中'
  return '未开启'
}
