import React, { useEffect, useRef } from 'react'
import { useStyle } from '#client/core/style.js'
import { refreshStats, shallowEqual, store, useSharedSelector } from '#client/core/store.js'
import { useCoachSubscription } from '#client/features/coach/useCoachStream.js'
import { useWeeklySubscription } from '#client/features/weekly/useWeeklyReport.js'

function coachBadgeInfo(coach) {
  if (!coach) return { label: '口语', tone: 'is-idle', title: '口语实战伴随运行中，点击查看复盘流' }
  if (coach.analyzing) return { label: '口语…', tone: 'is-analyzing', title: '正在后台分析刚才的指令…' }
  const unread = Number(coach.unread) || 0
  const latest = coach.latest
  if (unread > 0 && latest) {
    const suffix = unread > 1 ? '·' + unread : ''
    if (latest.mode === 'en2zh' && latest.score !== null && latest.score !== undefined) {
      const score = Number(latest.score)
      const tone = score >= 85 ? 'ok' : score >= 65 ? 'info' : 'warn'
      return {
        label: score + '分' + suffix,
        tone,
        title: (latest.verdict ? latest.verdict + ' · ' : '') + '点击查看完整口语复盘',
      }
    }
    return {
      label: '新表达' + suffix,
      tone: 'info',
      title: '已为你提炼地道口语英文，点击查看',
    }
  }
  return {
    label: '口语',
    tone: 'is-idle',
    title: latest ? '口语实战伴随运行中 · 点击查看历史复盘' : '口语实战伴随运行中，发送中/英文指令即可自动分析',
  }
}

// Inline trigger under the composer (compact).
export function EnglishGymPill(props) {
  useStyle()
  useCoachSubscription()
  useWeeklySubscription()
  const { open, stats, liveCoachOn, coach, weekly } = useSharedSelector(
    (s) => ({
      open: s.open,
      stats: s.stats,
      liveCoachOn: Boolean(s.settings && s.settings.liveCoach),
      coach: s.coach,
      weekly: s.weekly,
    }),
    shallowEqual,
  )
  const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
  const prevSidRef = useRef(sessionId)
  useEffect(() => {
    store.setSessionId(sessionId)
    if (prevSidRef.current !== sessionId) {
      prevSidRef.current = sessionId
      if (store.stats) refreshStats()
    }
    return () => {
      if (sessionId && store.sessionId === sessionId) store.setSessionId('')
    }
  }, [sessionId])
  useEffect(() => {
    if (!store.stats) refreshStats()
    const refreshIfVisible = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        refreshStats()
      }
    }
    const interval = setInterval(refreshIfVisible, 60 * 1000)
    const onFocus = () => refreshStats()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshStats()
    }
    if (typeof window !== 'undefined') window.addEventListener('focus', onFocus)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(interval)
      if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])
  const coachInfo = liveCoachOn ? coachBadgeInfo(coach) : null
  const weeklyGenerating = Boolean(weekly && weekly.generating)
  const weeklyUnread = Number(weekly && weekly.unread) || 0
  const showWeeklyBadge = weeklyGenerating || weeklyUnread > 0
  const weeklyLabel = weeklyGenerating ? '周报…' : weeklyUnread > 1 ? '周报·' + weeklyUnread : '周报'

  return (
    <div className="eg-root eg-entry">
      <div
        className="eg-pill"
        role="group"
        aria-label="English Gym"
        data-expanded={open ? 'true' : 'false'}
      >
        <button
          type="button"
          className="eg-pill-main"
          onClick={() => store.toggle()}
          title="English Gym — 短语造句 + 单词拼写"
          aria-label="English Gym"
          aria-expanded={open ? 'true' : 'false'}
        >
          <span className="eg-mono">EG</span>
          {stats && stats.streakDays > 0 ? (
            <span className="eg-pill-item eg-streak" title={'连续学习 ' + stats.streakDays + ' 天'}>
              {stats.streakDays + '天'}
            </span>
          ) : null}
        </button>
        {stats && stats.reviewCount > 0 ? (
          <button
            type="button"
            className="eg-pill-item is-review"
            title={'有 ' + stats.reviewCount + ' 个单词到期复习，点击直接开始'}
            onClick={() => store.openWordReview()}
          >
            {'待复习 ' + stats.reviewCount}
          </button>
        ) : null}
        {coachInfo ? (
          <button
            type="button"
            className={'eg-pill-item is-coach ' + coachInfo.tone}
            title={coachInfo.title}
            onClick={() => store.openCoach()}
          >
            <i className="eg-coach-dot" aria-hidden="true" />
            {coachInfo.label}
          </button>
        ) : null}
        {showWeeklyBadge ? (
          <button
            type="button"
            className={'eg-pill-item is-weekly' + (weeklyGenerating ? ' is-generating' : '')}
            title={weeklyGenerating ? '正在生成本周学习周报…' : '有新的学习周报，点击查看'}
            onClick={() => store.openWeekly()}
          >
            <i className="eg-weekly-pill-dot" aria-hidden="true" />
            {weeklyLabel}
          </button>
        ) : null}
      </div>
    </div>
  )
}
