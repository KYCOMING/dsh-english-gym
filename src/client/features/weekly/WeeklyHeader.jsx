import React, { useEffect, useState } from 'react'
import { formatDshStatusLabel, formatScheduleLabel } from '#client/core/format.js'
import { shortDate } from './WeeklyCharts.jsx'

export function WeeklyHeader({
  weekly,
  reports,
  selected,
  selectedId,
  busy,
  subBusy,
  notice,
  error,
  onSelectId,
  onGenerateManual,
  onDeleteReport,
  onToggleSubscription,
}) {
  const enabled = Boolean(weekly && weekly.enabled)
  const generating = Boolean(weekly && weekly.generating)
  const [confirmDelId, setConfirmDelId] = useState('')

  useEffect(() => {
    setConfirmDelId('')
  }, [selectedId])

  useEffect(() => {
    if (!confirmDelId) return undefined
    const timer = setTimeout(() => setConfirmDelId(''), 3500)
    return () => clearTimeout(timer)
  }, [confirmDelId])

  const isConfirming = Boolean(selected && confirmDelId === selected.id)
  const handleDeleteClick = () => {
    if (!selected || busy) return
    if (!isConfirming) {
      setConfirmDelId(selected.id)
      return
    }
    setConfirmDelId('')
    onDeleteReport(selected.id)
  }

  return (
    <>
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
            onClick={onGenerateManual}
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
            onClick={onToggleSubscription}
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
                  onClick={() => onSelectId(r.id)}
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
              className={'eg-wk-del' + (isConfirming ? ' is-confirm' : '')}
              disabled={busy}
              onClick={handleDeleteClick}
              title={isConfirming ? '再次点击确认删除本期周报' : '删除本期周报'}
            >
              {isConfirming ? '确认删除？' : '删除'}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
