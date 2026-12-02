import React, { useState } from 'react'

/**
 * Reusable segmented chip selector supporting hover/focus preview details.
 */
export function SegmentedChoice({
  className = 'eg-effort-list',
  items,
  value,
  disabled = false,
  tabIndex,
  onSelect,
  onHoverChange,
  detailClassName = 'eg-effort-detail',
  showDetail = true,
  children,
}) {
  const [hovered, setHovered] = useState(null)
  const list = Array.isArray(items) ? items : []
  const activeObj = list.find((item) => item.id === value) || list[0] || null
  const shownObj = (hovered ? list.find((item) => item.id === hovered) : null) || activeObj

  const setHover = (id) => {
    setHovered(id)
    if (onHoverChange) onHoverChange(id)
  }

  return (
    <>
      <div className={className} onMouseLeave={() => setHover(null)}>
        {list.map((item) => {
          const isActive = item.id === value
          return (
            <button
              type="button"
              key={item.id}
              className={'eg-effort-btn' + (isActive ? ' active' : '')}
              aria-pressed={isActive ? 'true' : 'false'}
              tabIndex={tabIndex}
              disabled={disabled}
              title={item.label + (item.desc ? ' · ' + item.desc : '')}
              onMouseEnter={() => setHover(item.id)}
              onFocus={() => setHover(item.id)}
              onBlur={() => {
                setHovered((prev) => (prev === item.id ? null : prev))
                if (onHoverChange) onHoverChange(null)
              }}
              onClick={() => onSelect && onSelect(item.id)}
            >
              <span className="eg-effort-label">{item.label}</span>
              {item.desc ? <span className="eg-effort-desc">{item.desc}</span> : null}
            </button>
          )
        })}
      </div>
      {typeof children === 'function' ? children(shownObj, activeObj) : children}
      {showDetail && shownObj && shownObj.detail ? (
        <div className={detailClassName}>{shownObj.detail}</div>
      ) : null}
    </>
  )
}
