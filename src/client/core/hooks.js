import React from 'react'

const { useLayoutEffect, useEffect, useState } = React

/**
 * Isomorphic layout effect hook — falls back to useEffect in non-DOM test environments.
 */
export const useIsoLayoutEffect = typeof window !== 'undefined' && useLayoutEffect
  ? useLayoutEffect
  : useEffect

/**
 * Track whether a scrollable container has clipped content before/after the current scroll offset.
 */
export function useScrollFade(ref, deps = [], axis = 'y') {
  const [fade, setFade] = useState({ start: false, end: false })

  useEffect(() => {
    const el = ref && ref.current
    if (!el || typeof window === 'undefined') return undefined

    const update = () => {
      const start = axis === 'x' ? el.scrollLeft > 3 : el.scrollTop > 3
      const end =
        axis === 'x'
          ? el.scrollLeft + el.clientWidth < el.scrollWidth - 3
          : el.scrollTop + el.clientHeight < el.scrollHeight - 3
      setFade((prev) => (prev.start === start && prev.end === end ? prev : { start, end }))
    }

    update()
    el.addEventListener('scroll', update, { passive: true })

    let ro = null
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(update)
      ro.observe(el)
      if (el.firstElementChild) ro.observe(el.firstElementChild)
    }

    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(update) : 0

    return () => {
      el.removeEventListener('scroll', update)
      if (ro) ro.disconnect()
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    }
  }, [ref, axis, ...deps])

  return axis === 'y'
    ? { top: fade.start, bottom: fade.end, start: fade.start, end: fade.end }
    : { left: fade.start, right: fade.end, start: fade.start, end: fade.end }
}
