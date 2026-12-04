import React, { useEffect, useRef, useState } from 'react'
import { prefersReducedMotion } from '#client/components/motion.js'
import { SlidingTabs } from '#client/components/SlidingTabs.jsx'
import { CoachCard } from './CoachCard.jsx'
import { useCoachFeed } from './useCoachStream.js'

const MODE_OPTIONS = [
  { id: 'both', label: '双语自动' },
  { id: 'zh2en', label: '仅中译英' },
  { id: 'en2zh', label: '仅英译中' },
]

const FILTER_OPTIONS = [
  { id: 'all', label: '全部' },
  { id: 'zh2en', label: '中→英' },
  { id: 'en2zh', label: '英→中' },
]

function ModeSegmented({ value, busy, onChange }) {
  return (
    <SlidingTabs
      items={MODE_OPTIONS}
      value={value}
      onChange={onChange}
      role="group"
      ariaLabel="伴随方向"
      className="eg-coach-mode-seg"
      itemClassName="eg-coach-mode-opt"
      indicatorClassName="eg-seg-indicator eg-coach-mode-ind"
      disabled={busy}
    />
  )
}

export function CoachView({ open, active, sessionId }) {
  const {
    scope,
    setScope,
    modeFilter,
    setModeFilter,
    entries,
    loading,
    busy,
    error,
    enabled,
    liveCoachMode,
    analyzing,
    hasSession,
    toggleEnabled,
    setCoachMode,
    deleteItem,
    clearAll,
  } = useCoachFeed({ open, active, sessionId })

  const [confirmClear, setConfirmClear] = useState(false)
  const [removingIds, setRemovingIds] = useState({})
  const removeTimersRef = useRef({})

  useEffect(() => {
    setConfirmClear(false)
  }, [scope, modeFilter, entries.length])

  useEffect(() => {
    if (!confirmClear) return undefined
    const timer = setTimeout(() => setConfirmClear(false), 3500)
    return () => clearTimeout(timer)
  }, [confirmClear])

  useEffect(() => {
    return () => {
      const timers = removeTimersRef.current
      for (const k of Object.keys(timers)) clearTimeout(timers[k])
    }
  }, [])

  const handleClearClick = () => {
    if (busy) return
    if (!confirmClear) {
      setConfirmClear(true)
      return
    }
    setConfirmClear(false)
    clearAll()
  }

  const handleDelete = (id) => {
    if (!id || busy || removingIds[id]) return
    if (prefersReducedMotion()) {
      deleteItem(id)
      return
    }
    setRemovingIds((prev) => ({ ...prev, [id]: true }))
    removeTimersRef.current[id] = setTimeout(() => {
      delete removeTimersRef.current[id]
      deleteItem(id)
      setRemovingIds((prev) => {
        if (!prev[id]) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
    }, 190)
  }

  const hasEntries = entries.length > 0
  const isFilteredEmpty = !hasEntries && !loading && !analyzing && modeFilter !== 'all'
  const showFullBar = hasEntries || analyzing || isFilteredEmpty
  const showMinimalBar = enabled && !showFullBar && !loading

  return (
    <div className="eg-coach">
      {showFullBar ? (
        <div className="eg-coach-bar">
          <SlidingTabs
            items={FILTER_OPTIONS}
            value={modeFilter}
            onChange={setModeFilter}
            role="group"
            ariaLabel="方向筛选"
            className="eg-coach-segs"
            itemClassName="eg-coach-seg"
            indicatorClassName="eg-seg-indicator eg-coach-seg-ind"
          />
          <div className="eg-coach-bar-right">
            {hasSession ? (
              <button
                type="button"
                className={'eg-coach-scope-btn' + (scope === 'session' ? ' active' : '')}
                aria-pressed={scope === 'session' ? 'true' : 'false'}
                title={scope === 'session' ? '当前仅看本会话，点击查看全部会话' : '当前看全部会话，点击仅看本会话'}
                onClick={() => setScope(scope === 'session' ? 'all' : 'session')}
              >
                仅本会话
              </button>
            ) : null}
            {hasEntries ? (
              <button
                type="button"
                className={'eg-coach-clear' + (confirmClear ? ' is-confirm' : '')}
                disabled={busy}
                onClick={handleClearClick}
                title={confirmClear ? '再次点击确认清空当前列表记录' : '清空当前列表记录'}
              >
                {confirmClear ? '确认清空？' : '清空'}
              </button>
            ) : null}
            <button
              type="button"
              className="eg-switch eg-coach-switch"
              role="switch"
              aria-checked={enabled ? 'true' : 'false'}
              aria-label="口语伴随"
              title={enabled ? '伴随中 · 点击暂停' : '已暂停 · 点击开启'}
              disabled={busy}
              onClick={() => toggleEnabled()}
            />
          </div>
        </div>
      ) : showMinimalBar ? (
        <div className="eg-coach-bar is-minimal">
          <span className="eg-coach-status">
            <i className="eg-coach-dot" aria-hidden="true" />
            <span>伴随中</span>
          </span>
          <div className="eg-coach-bar-right">
            {hasSession ? (
              <button
                type="button"
                className={'eg-coach-scope-btn' + (scope === 'session' ? ' active' : '')}
                aria-pressed={scope === 'session' ? 'true' : 'false'}
                title={scope === 'session' ? '当前仅看本会话，点击查看全部会话' : '当前看全部会话，点击仅看本会话'}
                onClick={() => setScope(scope === 'session' ? 'all' : 'session')}
              >
                仅本会话
              </button>
            ) : null}
            <button
              type="button"
              className="eg-switch eg-coach-switch"
              role="switch"
              aria-checked="true"
              aria-label="口语伴随"
              title="伴随中 · 点击暂停"
              disabled={busy}
              onClick={() => toggleEnabled(false)}
            />
          </div>
        </div>
      ) : null}

      {error ? <div className="eg-err">{error}</div> : null}

      {!enabled && !hasEntries && !loading && !analyzing && modeFilter === 'all' ? (
        <div className="eg-coach-stage">
          <span className="eg-coach-eyebrow">真实工作流 · 静音伴随</span>
          <h2 className="eg-coach-title">边干活，边练地道口语</h2>
          <div className="eg-coach-hints">
            <div className="eg-coach-hint-row">
              <span className="eg-coach-dir zh2en">中→英</span>
              <span>发中文指令，提炼地道口语英文与重读节奏</span>
            </div>
            <div className="eg-coach-hint-row">
              <span className="eg-coach-dir en2zh">英→中</span>
              <span>发英文指令，静默评分、中文回译核对与改写</span>
            </div>
          </div>
          <ModeSegmented value={liveCoachMode} busy={busy} onChange={setCoachMode} />
          <button
            type="button"
            className="eg-btn primary eg-coach-cta"
            disabled={busy}
            onClick={() => toggleEnabled(true)}
          >
            开启口语伴随
          </button>
          <div className="eg-coach-footnote">
            仅分析开启后的新消息 · 自动跳过代码与短口水话 · 不纳入复习队列
          </div>
        </div>
      ) : null}

      {enabled && !hasEntries && !loading && !analyzing && modeFilter === 'all' ? (
        <div className="eg-coach-stage">
          <div className="eg-coach-listen-pill">
            <i className="eg-coach-dot" aria-hidden="true" />
            <span>正在静默伴随</span>
          </div>
          <p className="eg-coach-sub">
            直接在 DSH 对话框发中文或英文（含语音输入）即可，结果会静默出现在底部胶囊和这里。
          </p>
          <ModeSegmented value={liveCoachMode} busy={busy} onChange={setCoachMode} />
          {hasSession && scope === 'session' ? (
            <button
              type="button"
              className="eg-coach-link"
              onClick={() => setScope('all')}
            >
              查看全部会话历史记录
            </button>
          ) : null}
          <div className="eg-coach-footnote">
            自动跳过代码、日志与极短确认语 · 不追溯历史消息
          </div>
        </div>
      ) : null}

      {isFilteredEmpty ? (
        <div className="eg-coach-stage is-compact">
          <p className="eg-coach-sub">当前筛选条件下暂无口语记录。</p>
          <button
            type="button"
            className="eg-coach-link"
            onClick={() => setModeFilter('all')}
          >
            显示全部方向
          </button>
        </div>
      ) : null}

      {loading && !hasEntries ? (
        <div className="eg-loading is-stage">
          <span className="eg-spin" />
          正在加载口语复盘流…
        </div>
      ) : null}

      {analyzing ? (
        <div className="eg-coach-analyzing">
          <span className="eg-spin" />
          <span>正在分析刚才发出的指令…</span>
        </div>
      ) : null}

      {hasEntries ? (
        <div className="eg-coach-list">
          {entries.map((entry) => {
            const removing = Boolean(removingIds[entry.id])
            return (
              <div
                key={entry.id}
                className={'eg-collapse eg-coach-item-collapse' + (removing ? '' : ' open')}
                aria-hidden={removing ? 'true' : 'false'}
              >
                <div className="eg-collapse-inner">
                  <CoachCard entry={entry} busy={busy || removing} onDelete={handleDelete} />
                </div>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
