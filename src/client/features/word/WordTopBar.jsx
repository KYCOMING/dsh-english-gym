import React, { useState } from 'react'
import { SlidingTabs } from '#client/components/SlidingTabs.jsx'
import { MODES } from './wordSrsFormat.js'

export function WordTopBar({ mode, dueCount, busy, liveStats, learningCount, masteredCount, bankLabel, onSwitchMode }) {
  const [hoverMode, setHoverMode] = useState('')
  const shownMode = MODES.find((m) => m.id === (hoverMode || mode)) || MODES[0]
  const items = MODES.map((m) => ({
    id: m.id,
    label: m.label,
    title: m.title,
    badge: m.id === 'review' && dueCount > 0 ? dueCount : null,
  }))

  return (
    <div className="eg-srs-bar" data-nodrag="true">
      <SlidingTabs
        items={items}
        value={mode}
        onChange={onSwitchMode}
        onHoverChange={setHoverMode}
        ariaLabel="出词模式"
        className="eg-srs-modes"
        itemClassName="eg-srs-mode"
        indicatorClassName="eg-srs-indicator"
        disabled={busy}
        measureDeps={[dueCount]}
      />
      <div className="eg-srs-hint">{shownMode.title}</div>
      {liveStats || bankLabel ? (
        <div className="eg-srs-meta" title="词库可在「设置 → 单词词库」切换">
          {[bankLabel, liveStats ? '学习中 ' + learningCount : '', liveStats ? '已掌握 ' + masteredCount : '']
            .filter(Boolean)
            .join(' · ')}
        </div>
      ) : null}
    </div>
  )
}
