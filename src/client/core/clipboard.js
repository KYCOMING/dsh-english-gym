import React from 'react'

const { useState, useRef, useCallback, useEffect } = React

/**
 * Copy plain text to the clipboard with a textarea execCommand fallback.
 */
export async function copyToClipboard(text) {
  const s = String(text ?? '')
  if (!s) return false
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(s)
      return true
    }
  } catch {}
  try {
    const ta = document.createElement('textarea')
    ta.value = s
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-1000px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return !!ok
  } catch {
    return false
  }
}

/**
 * Stateful copy button helper with automatic feedback reset and unmount timer cleanup.
 */
export function useCopyFeedback(durationMs = 1500) {
  const [copiedKey, setCopiedKey] = useState(null)
  const timerRef = useRef(null)

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current)
  }, [])

  const copy = useCallback(async (text, key = true) => {
    const ok = await copyToClipboard(text)
    if (!ok) return false
    setCopiedKey(key)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setCopiedKey(null)
    }, durationMs)
    return true
  }, [durationMs])

  const reset = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setCopiedKey(null)
  }, [])

  return { copiedKey, copied: !!copiedKey, copy, reset }
}
