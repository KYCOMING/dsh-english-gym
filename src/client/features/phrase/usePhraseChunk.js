import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '#client/core/api.js'
import { store } from '#client/core/store.js'

export function usePhraseChunk({ open, active }) {
  const [card, setCard] = useState(null)
  const [result, setResult] = useState(null)
  const [category, setCategoryState] = useState('all')
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)
  const [masterBusy, setMasterBusy] = useState(false)
  const [error, setError] = useState('')

  const startedRef = useRef(false)
  const genRef = useRef(0)
  const categoryRef = useRef(category)
  categoryRef.current = category

  const loadNext = useCallback(async ({ excludeChunkKey = '', nextCategory } = {}) => {
    const targetCategory = nextCategory !== undefined ? nextCategory : categoryRef.current
    const gen = ++genRef.current
    setBusy(true)
    setError('')
    setResult(null)
    setSelected('')
    try {
      const data = await api('/phrase/chunk/next', {
        method: 'POST',
        body: JSON.stringify({
          category: targetCategory,
          ...(excludeChunkKey ? { excludeChunkKey } : {}),
        }),
      })
      if (gen !== genRef.current) return
      setCard(data)
    } catch (e) {
      if (gen !== genRef.current) return
      setError((e && e.message) || '加载语块失败')
    } finally {
      if (gen === genRef.current) setBusy(false)
    }
  }, [])

  useEffect(() => {
    if (open && active && !card && !startedRef.current) {
      startedRef.current = true
      loadNext()
    }
  }, [open, active, card, loadNext])

  const chooseOption = useCallback(
    async (option) => {
      if (!card || !card.id || card.done || busy || result) return
      if (!String(option || '').trim()) return
      const gen = ++genRef.current
      setBusy(true)
      setError('')
      setSelected(option)
      try {
        const res = await api('/phrase/chunk/check', {
          method: 'POST',
          body: JSON.stringify({
            id: card.id,
            answer: option,
            inputMode: 'choice',
          }),
        })
        if (gen !== genRef.current) return
        setResult(res)
        if (res.ok) store.celebrate()
        if (res.summary) store.setStats(res.summary)
      } catch (e) {
        if (gen !== genRef.current) return
        setSelected('')
        setError((e && e.message) || '判定失败')
        if (e && e.status === 409) {
          startedRef.current = false
          setCard(null)
        }
      } finally {
        if (gen === genRef.current) setBusy(false)
      }
    },
    [card, busy, result],
  )

  const next = useCallback(() => {
    const excludeChunkKey = card && card.chunkKey ? card.chunkKey : ''
    startedRef.current = true
    loadNext({ excludeChunkKey })
  }, [card, loadNext])

  const setCategory = useCallback(
    (nextCat) => {
      const normalized = typeof nextCat === 'string' && nextCat ? nextCat : 'all'
      if (normalized === categoryRef.current && card) return
      categoryRef.current = normalized
      setCategoryState(normalized)
      startedRef.current = true
      loadNext({ nextCategory: normalized })
    },
    [card, loadNext],
  )

  const toggleMaster = useCallback(async () => {
    if (!result || !result.chunk || !result.chunk.key || masterBusy) return
    const nextMastered = !result.mastered
    setMasterBusy(true)
    try {
      const res = await api('/phrase/chunk/master', {
        method: 'POST',
        body: JSON.stringify({ key: result.chunk.key, mastered: nextMastered }),
      })
      const mastered = Boolean(res && res.mastered)
      setResult((prev) =>
        prev
          ? {
              ...prev,
              mastered,
              nextReviewText: mastered ? '已掌握' : prev.nextReviewText || '1 天后复练',
            }
          : prev,
      )
    } catch (e) {
      setError((e && e.message) || '更新语块状态失败')
    } finally {
      setMasterBusy(false)
    }
  }, [result, masterBusy])

  const reset = useCallback(() => {
    genRef.current += 1
    setCard(null)
    setResult(null)
    setSelected('')
    setBusy(false)
    setMasterBusy(false)
    setError('')
    startedRef.current = false
  }, [])

  return {
    card,
    result,
    category,
    selected,
    busy,
    masterBusy,
    error,
    chooseOption,
    next,
    setCategory,
    toggleMaster,
    reset,
    reload: loadNext,
  }
}
