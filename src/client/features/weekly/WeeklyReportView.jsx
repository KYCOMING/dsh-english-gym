import React, { useState } from 'react'
import { store } from '../../core/store.js'
import {
  formatDshStatusLabel,
  formatScheduleLabel,
  useWeeklyView,
} from './useWeeklyReport.js'

function shortDate(day) {
  if (!day || typeof day !== 'string') return ''
  return day.slice(5).replace('-', '/')
}

function DeltaPill({ value, unit = '' }) {
  if (value === null || value === undefined) return null
  if (value === 0) return <span className="eg-wk-delta is-flat">持平</span>
  const cls = value > 0 ? 'is-up' : 'is-down'
  const sign = value > 0 ? '+' : ''
  return (
    <span className={'eg-wk-delta ' + cls}>
      {sign}
      {value}
      {unit}
    </span>
  )
}

function DailyMiniChart({ breakdown }) {
  const days = Array.isArray(breakdown) ? breakdown : []
  if (!days.length) return null
  const maxTotal = Math.max(1, ...days.map((d) => Number(d.total) || 0))
  return (
    <div className="eg-wk-chart-card">
      <div className="eg-wk-chart-head">
        <span>7 天活跃分布</span>
        <div className="eg-wk-legend">
          <span>
            <i className="is-word" />
            单词
          </span>
          <span>
            <i className="is-phrase" />
            短语
          </span>
          <span>
            <i className="is-coach" />
            口语
          </span>
        </div>
      </div>
      <div className="eg-wk-bars">
        {days.map((d) => {
          const total = Number(d.total) || 0
          const wPct = total ? ((Number(d.words) || 0) / maxTotal) * 100 : 0
          const pPct = total ? ((Number(d.phrases) || 0) / maxTotal) * 100 : 0
          const cPct = total ? ((Number(d.coach) || 0) / maxTotal) * 100 : 0
          const tip = `${d.day} · 共 ${total} 项（单词 ${d.words} · 短语 ${d.phrases} · 口语 ${d.coach}）`
          return (
            <div className="eg-wk-bar-col" key={d.day} title={tip}>
              <div className="eg-wk-bar-track">
                {total > 0 ? (
                  <div className="eg-wk-bar-stack">
                    {d.coach > 0 ? <div className="eg-wk-seg is-coach" style={{ height: cPct + '%' }} /> : null}
                    {d.phrases > 0 ? <div className="eg-wk-seg is-phrase" style={{ height: pPct + '%' }} /> : null}
                    {d.words > 0 ? <div className="eg-wk-seg is-word" style={{ height: wPct + '%' }} /> : null}
                  </div>
                ) : (
                  <div className="eg-wk-bar-empty" />
                )}
              </div>
              <div className="eg-wk-bar-val">{total || '·'}</div>
              <div className="eg-wk-bar-day">{shortDate(d.day)}</div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function SourceTag({ source }) {
  const label =
    source === 'word'
      ? '单词训练'
      : source === 'phrase'
        ? '短语训练'
        : source === 'coach'
          ? '口语伴随'
          : '综合'
  return <span className={'eg-wk-src is-' + (source || 'cross')}>{label}</span>
}

export function WeeklyReportView({ open, active }) {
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

  const [phraseSamplesOpen, setPhraseSamplesOpen] = useState(false)
  const [copiedKey, setCopiedKey] = useState('')

  const copyText = async (text) => {
    if (!text) return
    try {
      if (navigator && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text)
      }
      setCopiedKey(text)
      setTimeout(() => setCopiedKey((cur) => (cur === text ? '' : cur)), 1400)
    } catch {
      /* ignore */
    }
  }

  const enabled = Boolean(weekly && weekly.enabled)
  const generating = Boolean(weekly && weekly.generating)

  const stats = (selected && selected.stats) || {}
  const period = (selected && selected.period) || {}
  const ov = stats.overview || {}
  const word = stats.word || {}
  const phrase = stats.phrase || {}
  const coach = stats.coach || {}
  const ai = (selected && selected.ai) || null

  const bankProg = word.bankProgress || {}
  const bankTotal = Number(bankProg.total) || 0
  const masteredPct = bankTotal ? Math.round(((Number(bankProg.mastered) || 0) / bankTotal) * 100) : 0
  const learningPct = bankTotal ? Math.round(((Number(bankProg.learning) || 0) / bankTotal) * 100) : 0

  const forecast = word.reviewForecast || {}
  const forecastDaily = Array.isArray(forecast.daily) ? forecast.daily : []
  const maxForecast = Math.max(1, ...forecastDaily.map((d) => Number(d.count) || 0))

  const buckets = phrase.scoreBuckets || { high: 0, mid: 0, low: 0 }
  const bucketTotal = buckets.high + buckets.mid + buckets.low

  return (
    <div className="eg-wk">
      <div className="eg-wk-subbar">
        <div className="eg-wk-subinfo">
          <div className="eg-wk-subrow">
            <span className={'eg-wk-status-dot' + (enabled ? ' is-on' : '')} aria-hidden="true" />
            <span className="eg-wk-sublabel">
              {enabled
                ? formatDshStatusLabel(weekly.dshStatus) + ' · ' + formatScheduleLabel(weekly)
                : '周报订阅未开启（开启后创建 DSH 每 7 天定时任务）'}
            </span>
          </div>
        </div>
        <div className="eg-wk-subactions">
          <button
            type="button"
            className="eg-btn eg-wk-genbtn"
            disabled={busy || generating}
            onClick={generateManual}
          >
            {busy || generating ? '生成中…' : '立即生成近 7 天'}
          </button>
          <button
            type="button"
            className="eg-switch"
            role="switch"
            aria-checked={enabled ? 'true' : 'false'}
            aria-label="学习周报订阅"
            disabled={subBusy}
            onClick={toggleSubscription}
          />
        </div>
      </div>

      {notice ? <div className="eg-wk-notice">{notice}</div> : null}
      {error ? <div className="eg-dash-error">{error}</div> : null}

      {reports.length > 0 ? (
        <div className="eg-wk-archive">
          <div className="eg-wk-pills" role="tablist" aria-label="历史周报期数">
            {reports.map((r) => {
              const isSel = r.id === selectedId
              const label = `${shortDate(r.startDay)}–${shortDate(r.endDay)}`
              const tag = r.trigger === 'scheduled' ? '定时' : '预览'
              return (
                <button
                  type="button"
                  key={r.id}
                  role="tab"
                  aria-selected={isSel ? 'true' : 'false'}
                  className={'eg-wk-pill' + (isSel ? ' active' : '')}
                  onClick={() => setSelectedId(r.id)}
                >
                  <span>{label}</span>
                  <em className="eg-wk-pill-tag">{tag}</em>
                </button>
              )
            })}
          </div>
          {selected ? (
            <button
              type="button"
              className="eg-wk-del"
              disabled={busy}
              onClick={() => deleteReport(selected.id)}
              title="删除本期周报"
            >
              删除
            </button>
          ) : null}
        </div>
      ) : null}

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
                {ov.activeDays || 0}
                <small>/{period.days || 7}天</small>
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

          {/* Word module */}
          <div className="eg-wk-card">
            <div className="eg-wk-card-head">
              <div className="eg-wk-card-title">单词训练</div>
              <div className="eg-wk-card-meta">
                {word.count > 0
                  ? `正确率 ${word.accuracy ?? 0}%${word.newlyMasteredCount ? ` · 新掌握 ${word.newlyMasteredCount} 词` : ''}`
                  : '本周暂无拼写记录'}
              </div>
            </div>
            {bankTotal > 0 ? (
              <div className="eg-wk-bankprog">
                <div className="eg-wk-bankprog-text">
                  <span>{bankProg.bankName || '当前词库'}</span>
                  <span>
                    已掌握 {bankProg.mastered || 0} · 学习中 {bankProg.learning || 0} / {bankTotal}
                  </span>
                </div>
                <div className="eg-wk-progbar">
                  <div className="eg-wk-prog-mastered" style={{ width: masteredPct + '%' }} />
                  <div className="eg-wk-prog-learning" style={{ width: learningPct + '%' }} />
                </div>
              </div>
            ) : null}
            {word.weakWords && word.weakWords.length > 0 ? (
              <div className="eg-wk-subsec">
                <div className="eg-wk-subhead">
                  <span>顽固 / 易错词（Top {word.weakWords.length}）</span>
                  <button
                    type="button"
                    className="eg-wk-linkbtn"
                    onClick={() => store.openWordReview()}
                  >
                    去复习 →
                  </button>
                </div>
                <div className="eg-wk-chips">
                  {word.weakWords.map((w) => (
                    <span className={'eg-wk-chip' + (!w.ok ? ' is-bad' : '')} key={w.en}>
                      <b>{w.en}</b>
                      {w.zh ? <span>{w.zh}</span> : null}
                      {w.lapses > 0 ? <em>错{w.lapses}</em> : null}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="eg-wk-subsec">
              <div className="eg-wk-subhead">
                <span>FSRS 复习预告</span>
                <span className="eg-wk-muted">
                  已到期 {forecast.overdueNow || 0} 词 · 未来 7 天 {forecast.dueNext7Days || 0} 词
                </span>
              </div>
              {forecastDaily.length > 0 ? (
                <div className="eg-wk-forecast">
                  {forecastDaily.map((d) => (
                    <div className="eg-wk-fc-col" key={d.day} title={`${d.day}：${d.count} 词到期`}>
                      <div className="eg-wk-fc-track">
                        <div
                          className="eg-wk-fc-fill"
                          style={{ height: d.count ? Math.max(12, Math.round((d.count / maxForecast) * 100)) + '%' : '0%' }}
                        />
                      </div>
                      <span>{d.count || '·'}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
            {ai && ai.wordInsight ? <div className="eg-wk-insight">{ai.wordInsight}</div> : null}
          </div>

          {/* Phrase module */}
          <div className="eg-wk-card">
            <div className="eg-wk-card-head">
              <div className="eg-wk-card-title">短语训练</div>
              <div className="eg-wk-card-meta">
                {phrase.count > 0
                  ? `均分 ${phrase.avgScore ?? 0} · 通过率 ${phrase.accuracy ?? 0}%`
                  : '本周暂无造句记录'}
              </div>
            </div>
            {phrase.count > 0 ? (
              <>
                {bucketTotal > 0 ? (
                  <div className="eg-wk-buckets">
                    <div className="eg-wk-bucket-bar">
                      {buckets.high > 0 ? (
                        <div className="is-high" style={{ width: (buckets.high / bucketTotal) * 100 + '%' }} />
                      ) : null}
                      {buckets.mid > 0 ? (
                        <div className="is-mid" style={{ width: (buckets.mid / bucketTotal) * 100 + '%' }} />
                      ) : null}
                      {buckets.low > 0 ? (
                        <div className="is-low" style={{ width: (buckets.low / bucketTotal) * 100 + '%' }} />
                      ) : null}
                    </div>
                    <div className="eg-wk-bucket-labels">
                      <span>优秀(≥85)：{buckets.high}</span>
                      <span>良好(65-84)：{buckets.mid}</span>
                      <span>待巩固(&lt;65)：{buckets.low}</span>
                    </div>
                  </div>
                ) : null}
                {phrase.weakSamples && phrase.weakSamples.length > 0 ? (
                  <div className="eg-wk-subsec">
                    <button
                      type="button"
                      className="eg-wk-toggle-samples"
                      onClick={() => setPhraseSamplesOpen((v) => !v)}
                    >
                      <span>待巩固译句对照（{phrase.weakSamples.length} 条）</span>
                      <span>{phraseSamplesOpen ? '收起 ▲' : '展开 ▼'}</span>
                    </button>
                    {phraseSamplesOpen ? (
                      <div className="eg-wk-samples">
                        {phrase.weakSamples.map((s, idx) => (
                          <div className="eg-wk-sample" key={idx}>
                            <div className="eg-wk-sample-head">
                              <span className="eg-wk-sample-zh">{s.zh}</span>
                              <span className={'eg-wk-score' + (s.score < 65 ? ' is-low' : '')}>{s.score}分</span>
                            </div>
                            {s.answer ? <div className="eg-wk-sample-ans">你的作答：{s.answer}</div> : null}
                            <div className="eg-wk-sample-ref">参考译文：{s.en}</div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {ai && ai.phraseInsight ? <div className="eg-wk-insight">{ai.phraseInsight}</div> : null}
              </>
            ) : (
              <div className="eg-wk-empty-inline">在「短语训练」完成几句翻译后，这里会统计均分趋势与低分句复盘。</div>
            )}
          </div>

          {/* Coach module */}
          <div className="eg-wk-card">
            <div className="eg-wk-card-head">
              <div className="eg-wk-card-title">口语伴随</div>
              <div className="eg-wk-card-meta">
                {coach.total > 0
                  ? `中→英 ${coach.zh2enCount || 0} · 英→中 ${coach.en2zhCount || 0}${
                      coach.en2zhAvgScore !== null && coach.en2zhAvgScore !== undefined
                        ? ` · 实战均分 ${coach.en2zhAvgScore}`
                        : ''
                    }`
                  : '本周暂无伴随记录'}
              </div>
            </div>
            {coach.total > 0 ? (
              <>
                {coach.verdictDistribution && coach.verdictDistribution.length > 0 ? (
                  <div className="eg-wk-chips">
                    {coach.verdictDistribution.map((v) => (
                      <span className="eg-wk-chip" key={v.verdict}>
                        <b>{v.verdict}</b>
                        <em>×{v.count}</em>
                      </span>
                    ))}
                    {coach.mixedCount > 0 ? (
                      <span className="eg-wk-chip">
                        <b>中英夹杂</b>
                        <em>×{coach.mixedCount}</em>
                      </span>
                    ) : null}
                  </div>
                ) : null}
                {coach.topHighlights && coach.topHighlights.length > 0 ? (
                  <div className="eg-wk-subsec">
                    <div className="eg-wk-subhead">
                      <span>高频地道表达</span>
                    </div>
                    <div className="eg-wk-chips">
                      {coach.topHighlights.map((h) => (
                        <button
                          type="button"
                          className="eg-wk-chip is-copy"
                          key={h.en}
                          title="点击复制表达"
                          onClick={() => copyText(h.en)}
                        >
                          <b>{h.en}</b>
                          <span>{copiedKey === h.en ? '已复制' : h.zh}</span>
                          {h.count > 1 ? <em>×{h.count}</em> : null}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {coach.asrHints && coach.asrHints.length > 0 ? (
                  <div className="eg-wk-subsec">
                    <div className="eg-wk-subhead">
                      <span>语音识别同音提醒</span>
                    </div>
                    <div className="eg-wk-asr-list">
                      {coach.asrHints.map((a, idx) => (
                        <div className="eg-wk-asr-item" key={idx}>
                          <span>{a.asrHint}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
                {ai && ai.coachInsight ? <div className="eg-wk-insight">{ai.coachInsight}</div> : null}
              </>
            ) : (
              <div className="eg-wk-empty-inline">
                开启「口语实战伴随」后，你在日常工作流中发出的中英文指令会自动沉淀为口语表达与评分复盘。
              </div>
            )}
          </div>

          {/* AI cross-module deep review */}
          {ai ? (
            <div className="eg-wk-card is-ai">
              <div className="eg-wk-card-head">
                <div className="eg-wk-card-title">AI 深度复盘 & 下周行动处方</div>
              </div>

              {ai.weakPatterns && ai.weakPatterns.length > 0 ? (
                <div className="eg-wk-subsec">
                  <div className="eg-wk-subhead">
                    <span>共性薄弱模式</span>
                  </div>
                  <div className="eg-wk-patterns">
                    {ai.weakPatterns.map((p, idx) => (
                      <div className="eg-wk-pattern" key={idx}>
                        <div className="eg-wk-pattern-top">
                          <span className="eg-wk-pattern-tag">{p.tag}</span>
                          <SourceTag source={p.source} />
                        </div>
                        <div className="eg-wk-pattern-detail">{p.detail}</div>
                        {p.example ? <div className="eg-wk-pattern-ex">{p.example}</div> : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {ai.topExpressions && ai.topExpressions.length > 0 ? (
                <div className="eg-wk-subsec">
                  <div className="eg-wk-subhead">
                    <span>本周精选地道表达（点击复制）</span>
                  </div>
                  <div className="eg-wk-exprs">
                    {ai.topExpressions.map((ex, idx) => (
                      <button
                        type="button"
                        className="eg-wk-expr"
                        key={idx}
                        onClick={() => copyText(ex.en)}
                      >
                        <div className="eg-wk-expr-top">
                          <span className="eg-wk-expr-en">{ex.en}</span>
                          <span className="eg-wk-expr-copy">{copiedKey === ex.en ? '已复制' : '复制'}</span>
                        </div>
                        <div className="eg-wk-expr-zh">{ex.zh}</div>
                        {ex.note ? <div className="eg-wk-expr-note">{ex.note}</div> : null}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {ai.nextWeekPlan && ai.nextWeekPlan.length > 0 ? (
                <div className="eg-wk-subsec">
                  <div className="eg-wk-subhead">
                    <span>下周练习处方</span>
                  </div>
                  <div className="eg-wk-plan">
                    {ai.nextWeekPlan.map((step, idx) => (
                      <div className="eg-wk-plan-item" key={idx}>
                        <span className="eg-wk-plan-num">{idx + 1}</span>
                        <div className="eg-wk-plan-body">
                          <div className="eg-wk-plan-title">{step.title}</div>
                          <div className="eg-wk-plan-detail">{step.detail}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}
