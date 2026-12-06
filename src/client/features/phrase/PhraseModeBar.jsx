import React, { useState } from 'react'
import { SlidingTabs } from '#client/components/SlidingTabs.jsx'

const PHRASE_MODES = [
  { id: 'chunk', label: '极速语块', title: '纯本地 0 延迟 · 高频口语 4 选 1 速刷' },
  { id: 'context', label: '语境翻译', title: 'AI 按话题、词库或当前会话出题并深度批改' },
]

export function PhraseModeBar({ mode, onSwitchMode }) {
  const [hoverMode, setHoverMode] = useState('')
  const shown = PHRASE_MODES.find((m) => m.id === (hoverMode || mode)) || PHRASE_MODES[0]

  return (
    <div className="eg-phrase-bar" data-nodrag="true">
      <SlidingTabs
        items={PHRASE_MODES}
        value={mode}
        onChange={onSwitchMode}
        onHoverChange={setHoverMode}
        ariaLabel="短语训练模式"
        className="eg-phrase-modes"
        itemClassName="eg-phrase-mode"
        indicatorClassName="eg-phrase-indicator"
      />
      <div className="eg-phrase-hint">{shown.title}</div>
    </div>
  )
}
