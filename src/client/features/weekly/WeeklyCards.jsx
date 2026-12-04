import React, { useState } from 'react'
import { store } from '#client/core/store.js'
import { SourceTag } from './WeeklyCharts.jsx'

export function WeeklyWordCard({ word, ai }) {
  const bankProg = word.bankProgress || {}
  const bankTotal = Number(bankProg.total) || 0
  const masteredCount = Number(bankProg.mastered) || 0
  const learningCount = Number(bankProg.learning) || 0
  const masteredPct = bankTotal ? (masteredCount / bankTotal) * 100 : 0
  const learningPct = bankTotal ? (learningCount / bankTotal) * 100 : 0

  const forecast = word.reviewForecast || {}
  const forecastDaily = Array.isArray(forecast.daily) ? forecast.daily : []
  const maxForecast = Math.max(1, ...forecastDaily.map((d) => Number(d.count) || 0))

  return (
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
            {masteredCount > 0 ? <div className="eg-wk-prog-mastered" style={{ width: masteredPct.toFixed(2) + '%' }} /> : null}
            {learningCount > 0 ? <div className="eg-wk-prog-learning" style={{ width: learningPct.toFixed(2) + '%' }} /> : null}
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
  )
}

export function WeeklyPhraseCard({ phrase, ai }) {
  const [samplesOpen, setSamplesOpen] = useState(false)
  const buckets = phrase.scoreBuckets || { high: 0, mid: 0, low: 0 }
  const bucketTotal = buckets.high + buckets.mid + buckets.low

  return (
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
                aria-expanded={samplesOpen ? 'true' : 'false'}
                onClick={() => setSamplesOpen((v) => !v)}
              >
                <span>待巩固译句对照（{phrase.weakSamples.length} 条）</span>
                <span className={'eg-wk-caret' + (samplesOpen ? ' open' : '')} aria-hidden="true">
                  ▸
                </span>
              </button>
              <div className={'eg-collapse' + (samplesOpen ? ' open' : '')} aria-hidden={samplesOpen ? 'false' : 'true'}>
                <div className="eg-collapse-inner">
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
                </div>
              </div>
            </div>
          ) : null}
          {ai && ai.phraseInsight ? <div className="eg-wk-insight">{ai.phraseInsight}</div> : null}
        </>
      ) : (
        <div className="eg-wk-empty-inline">在「短语训练」完成几句翻译后，这里会统计均分趋势与低分句复盘。</div>
      )}
    </div>
  )
}

export function WeeklyCoachCard({ coach, ai, copiedKey, onCopy }) {
  return (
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
                    onClick={() => onCopy(h.en)}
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
  )
}

export function WeeklyAiReviewCard({ ai, copiedKey, onCopy }) {
  if (!ai) return null
  return (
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
                onClick={() => onCopy(ex.en)}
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
  )
}
