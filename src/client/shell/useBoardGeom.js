import { useCallback, useEffect, useRef, useState } from 'react'
import { clamp } from '#client/components/motion.js'
import { EDGE_PAD, fitGeom, GEOM_KEY, loadGeom, MIN_TOP, pillAnchorGeom } from './geom.js'

export function useBoardGeom(open) {
  const [geom, setGeom] = useState(() => {
    const saved = loadGeom()
    if (saved) return fitGeom(saved)
    return pillAnchorGeom()
  })
  const geomRef = useRef(geom)
  useEffect(() => {
    geomRef.current = geom
  }, [geom])

  // Position just above the pill the first time it opens (unless the user
  // has already dragged it and we have a remembered geometry).
  const anchoredRef = useRef(false)
  useEffect(() => {
    if (open && !anchoredRef.current) {
      anchoredRef.current = true
      if (!loadGeom()) setGeom(pillAnchorGeom())
    }
  }, [open])

  useEffect(() => {
    const onResize = () => setGeom((g) => fitGeom(g))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const saveGeom = useCallback(() => {
    try {
      localStorage.setItem(GEOM_KEY, JSON.stringify(geomRef.current))
    } catch {
      /* ignore */
    }
  }, [])

  const dragRef = useRef(null)
  const resizeRef = useRef(null)
  const [dragging, setDragging] = useState(false)
  const [resizing, setResizing] = useState(false)

  useEffect(() => {
    if (open) return
    dragRef.current = null
    resizeRef.current = null
    setDragging(false)
    setResizing(false)
  }, [open])

  // Drag via pointer capture: only initiate from the header bar (`.eg-head`),
  // leaving `.eg-body` free for text selection, labels, and scrollbar dragging.
  const onPanelDown = useCallback((e) => {
    if (e.button !== 0 || dragRef.current) return
    const t = e.target
    const el = t && t.nodeType === 1 ? t : t && t.parentElement
    if (!el || !el.closest || !el.closest('.eg-head')) return
    if (
      el.closest(
        'button, textarea, input, select, label, a, summary, [contenteditable], [data-nodrag], .eg-resize',
      )
    )
      return
    e.preventDefault()
    dragRef.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, g0: geomRef.current, moved: false }
    setDragging(true)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
  }, [])

  const onPanelMove = useCallback((e) => {
    const d = dragRef.current
    if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.sx
    const dy = e.clientY - d.sy
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) d.moved = true
    const x = clamp(d.g0.x + dx, EDGE_PAD, Math.max(EDGE_PAD, window.innerWidth - d.g0.w - EDGE_PAD))
    const y = clamp(d.g0.y + dy, MIN_TOP, Math.max(MIN_TOP, window.innerHeight - 44))
    const next = { x, y, w: d.g0.w, h: d.g0.h }
    geomRef.current = next
    setGeom(next)
  }, [])

  const onPanelUp = useCallback(
    (e) => {
      const d = dragRef.current
      if (!d || d.id !== e.pointerId) return
      dragRef.current = null
      setDragging(false)
      try {
        if (e.currentTarget.hasPointerCapture(d.id)) e.currentTarget.releasePointerCapture(d.id)
      } catch {
        /* ignore */
      }
      if (d.moved) saveGeom()
    },
    [saveGeom],
  )

  const onResizeDown = useCallback((e) => {
    if (e.button !== 0 || resizeRef.current) return
    e.preventDefault()
    e.stopPropagation()
    resizeRef.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, g0: geomRef.current, moved: false }
    setResizing(true)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
  }, [])

  const onResizeMove = useCallback((e) => {
    const d = resizeRef.current
    if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.sx
    const dy = e.clientY - d.sy
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) d.moved = true
    const maxW = Math.max(240, window.innerWidth - d.g0.x - EDGE_PAD)
    const maxH = Math.max(
      170,
      Math.min(window.innerHeight - MIN_TOP - EDGE_PAD, Math.max(d.g0.h, window.innerHeight - d.g0.y - EDGE_PAD)),
    )
    const w = clamp(d.g0.w + dx, 240, maxW)
    const h = clamp(d.g0.h + dy, 170, maxH)
    const next = { x: d.g0.x, y: d.g0.y, w, h }
    geomRef.current = next
    setGeom(next)
  }, [])

  const onResizeUp = useCallback(
    (e) => {
      const d = resizeRef.current
      if (!d || d.id !== e.pointerId) return
      resizeRef.current = null
      setResizing(false)
      try {
        if (e.currentTarget.hasPointerCapture(d.id)) e.currentTarget.releasePointerCapture(d.id)
      } catch {
        /* ignore */
      }
      if (d.moved) saveGeom()
    },
    [saveGeom],
  )

  return {
    geom,
    dragging,
    resizing,
    onPanelDown,
    onPanelMove,
    onPanelUp,
    onResizeDown,
    onResizeMove,
    onResizeUp,
  }
}
