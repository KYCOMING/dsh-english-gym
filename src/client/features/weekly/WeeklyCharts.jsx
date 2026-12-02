import React from 'react'

export function shortDate(day) {
  if (!day || typeof day !== 'string') return ''
  return day.slice(5).replace('-', '/')
}

export function DeltaPill({ value, unit = '' }) {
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

export function DailyMiniChart({ breakdown }) {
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

export function SourceTag({ source }) {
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
