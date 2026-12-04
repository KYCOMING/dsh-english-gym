import React from 'react'
import { useCopyFeedback } from '#client/core/clipboard.js'
import { useWeeklyView } from './useWeeklyReport.js'
import { DailyMiniChart, DeltaPill } from './WeeklyCharts.jsx'
import { WeeklyHeader } from './WeeklyHeader.jsx'
import { WeeklyAiReviewCard, WeeklyCoachCard, WeeklyPhraseCard, WeeklyWordCard } from './WeeklyCards.jsx'

export function WeeklyView({ open, active }) {
  const {
    weekly,
    reports,
    selected,
    selectedId,
    setSelectedId,
    loading,
    busy,
    enriching,
    subBusy,
    error,
    notice,
    generateManual,
    enrichCurrent,
    deleteReport,
    toggleSubscription,
  } = useWeeklyView({ open, active })

  const { copiedKey, copy } = useCopyFeedback(1400)
  const copyText = (text) => {
    if (text) copy(text, text)
  }

  const stats = (selected && selected.stats) || {}
  const period = (selected && selected.period) || {}
  const ov = stats.overview || {}
  const word = stats.word || {}
  const phrase = stats.phrase || {}
  const coach = stats.coach || {}
  const ai = (selected && selected.ai) || null
  const periodDays = Number(period.days) || 7
  const activeDays = Number(ov.activeDays) || 0
  const denomDays = Math.max(periodDays, activeDays)

  return (
    <div className="eg-wk">
      <WeeklyHeader
        weekly={weekly}
        reports={reports}
        selected={selected}
        selectedId={selectedId}
        busy={busy}
        subBusy={subBusy}
        notice={notice}
        error={error}
        onSelectId={setSelectedId}
        onGenerateManual={generateManual}
        onDeleteReport={deleteReport}
        onToggleSubscription={toggleSubscription}
      />

      {loading && !reports.length ? (
        <div className="eg-loading">
          <span className="eg-spin" />
          正在加载学习周报…
        </div>
      ) : !selected ? (
        <div className="eg-wk-empty">
          <div className="eg-wk-empty-title">还没有学习周报</div>
          <div className="eg-wk-empty-desc">
            开启右上角订阅后，插件会在 DSH 内置定时任务中创建每 7 天一次的推送任务；你也可以随时点击「立即生成近 7 天」先行预览复盘。
          </div>
        </div>
      ) : (
        <div className="eg-wk-content">
          <div className="eg-wk-hero">
            <div className="eg-wk-hero-top">
              <span className="eg-wk-period">
                {period.startDay || selected.startDay} ～ {period.endDay || selected.endDay}
              </span>
              <span className={'eg-wk-badge ' + (selected.trigger === 'scheduled' ? 'is-sched' : 'is-manual')}>
                {selected.trigger === 'scheduled' ? '定时推送' : '手动预览'}
              </span>
            </div>
            <div className="eg-wk-headline">{selected.headline || '本周学习复盘'}</div>
            {ai && ai.overallSummary ? <div className="eg-wk-summary">{ai.overallSummary}</div> : null}
            {selected.aiStatus === 'fallback' ? (
              <div className="eg-wk-fallback-bar">
                <span>当前为纯统计基础周报（未生成 AI 深度点评）。</span>
                <button
                  type="button"
                  className="eg-wk-enrichbtn"
                  disabled={enriching}
                  onClick={enrichCurrent}
                >
                  {enriching ? '分析中…' : '补全 AI 复盘'}
                </button>
              </div>
            ) : null}
          </div>

          <div className="eg-wk-kpis">
            <div className="eg-wk-kpi">
              <div className="eg-wk-kpi-label">活跃天数</div>
              <div className="eg-wk-kpi-val">
                {activeDays}
                <small>/{denomDays}天</small>
              </div>
              <DeltaPill value={ov.activeDaysDelta} unit="天" />
            </div>
            <div className="eg-wk-kpi">
              <div className="eg-wk-kpi-label">单词训练</div>
              <div className="eg-wk-kpi-val">
                {word.count || 0}
                <small>词</small>
              </div>
              <DeltaPill value={word.countDelta} unit="词" />
            </div>
            <div className="eg-wk-kpi">
              <div className="eg-wk-kpi-label">短语训练</div>
              <div className="eg-wk-kpi-val">
                {phrase.count || 0}
                <small>句</small>
              </div>
              <DeltaPill value={phrase.countDelta} unit="句" />
            </div>
            <div className="eg-wk-kpi">
              <div className="eg-wk-kpi-label">口语伴随</div>
              <div className="eg-wk-kpi-val">
                {coach.total || 0}
                <small>条</small>
              </div>
              <DeltaPill value={coach.totalDelta} unit="条" />
            </div>
          </div>

          <DailyMiniChart breakdown={ov.dailyBreakdown} />
          <WeeklyWordCard word={word} ai={ai} />
          <WeeklyPhraseCard phrase={phrase} ai={ai} />
          <WeeklyCoachCard coach={coach} ai={ai} copiedKey={copiedKey} onCopy={copyText} />
          <WeeklyAiReviewCard ai={ai} copiedKey={copiedKey} onCopy={copyText} />
        </div>
      )}
    </div>
  )
}
