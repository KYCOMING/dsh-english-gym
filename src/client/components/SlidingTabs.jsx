import React, { useRef, useState } from 'react'
import { useIsoLayoutEffect } from '#client/core/hooks.js'

/**
 * Segmented control / pill tab bar with an animated sliding active indicator.
 */
export function SlidingTabs({
  items,
  value,
  onChange,
  onHoverChange,
  ariaLabel,
  role = 'tablist',
  className = '',
  itemClassName = '',
  indicatorClassName = 'eg-seg-indicator',
  disabled = false,
  measureDeps = [],
}) {
  const [slider, setSlider] = useState({ left: 0, width: 0, ready: false })
  const listRef = useRef(null)
  const itemRefs = useRef({})
  const list = Array.isArray(items) ? items : []
  const isTablist = role === 'tablist'

  useIsoLayoutEffect(() => {
    const measure = () => {
      const el = itemRefs.current && itemRefs.current[value]
      if (!el) return
      const left = el.offsetLeft
      const width = el.offsetWidth
      setSlider((prev) =>
        prev.ready && prev.left === left && prev.width === width ? prev : { left, width, ready: true },
      )
    }
    measure()
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measure) : 0
    let ro = null
    if (typeof ResizeObserver === 'function' && listRef.current) {
      ro = new ResizeObserver(measure)
      ro.observe(listRef.current)
    }
    return () => {
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      if (ro) ro.disconnect()
    }
  }, [value, list.length, ...measureDeps])

  return (
    <div
      ref={listRef}
      className={className + (slider.ready ? ' has-slider' : '')}
      role={role}
      aria-label={ariaLabel}
      onMouseLeave={() => onHoverChange && onHoverChange('')}
    >
      {slider.ready ? (
        <span
          className={indicatorClassName}
          aria-hidden="true"
          style={{ transform: 'translateX(' + slider.left + 'px)', width: slider.width + 'px' }}
        />
      ) : null}
      {list.map((item) => {
        const active = item.id === value
        const itemDisabled = Boolean(disabled || item.disabled)
        return (
          <button
            key={item.id}
            ref={(el) => {
              itemRefs.current[item.id] = el
            }}
            type="button"
            role={isTablist ? 'tab' : undefined}
            aria-selected={isTablist ? (active ? 'true' : 'false') : undefined}
            aria-pressed={!isTablist ? (active ? 'true' : 'false') : undefined}
            className={itemClassName + (active ? ' active' : '')}
            title={item.title}
            disabled={itemDisabled}
            onMouseEnter={() => onHoverChange && onHoverChange(item.id)}
            onFocus={() => onHoverChange && onHoverChange(item.id)}
            onBlur={() => onHoverChange && onHoverChange((prev) => (prev === item.id ? '' : prev))}
            onClick={() => onChange && onChange(item.id)}
          >
            <span>{item.label}</span>
            {item.badge !== undefined && item.badge !== null && item.badge !== '' ? (
              <span className="eg-srs-due">{String(item.badge)}</span>
            ) : null}
            {item.dot ? <i className="eg-weekly-dot" aria-label={item.dotLabel} /> : null}
          </button>
        )
      })}
    </div>
  )
}
