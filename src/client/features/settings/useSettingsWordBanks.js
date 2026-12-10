import { useCallback, useRef, useState } from 'react'
import { api } from '#client/core/api.js'
import { store } from '#client/core/store.js'

let cachedBanks = null

export function useSettingsWordBanks({ setError, onWordBankChange }) {
  const [bankData, setBankData] = useState(() => cachedBanks)
  const [bankNotice, setBankNotice] = useState('')
  const bankQueueRef = useRef(Promise.resolve())
  const bankSeqRef = useRef(0)
  const lastConfirmedBanksRef = useRef(cachedBanks)

  const getBankSeq = useCallback(() => bankSeqRef.current, [])

  const syncBanks = useCallback((banksRes, expectedSeq) => {
    if (expectedSeq !== undefined && expectedSeq !== bankSeqRef.current) return
    if (banksRes && Array.isArray(banksRes.banks)) {
      cachedBanks = banksRes
      lastConfirmedBanksRef.current = banksRes
      setBankData(banksRes)
    }
  }, [])

  const banks = bankData && Array.isArray(bankData.banks) ? bankData.banks : []
  const activeBankId = (bankData && bankData.active) || 'builtin'
  const builtinBanks = banks.filter((b) => b.builtin !== false)
  const customBanks = banks.filter((b) => b.builtin === false)
  const activeBankObj = banks.find((b) => b.id === activeBankId)

  const chooseBank = useCallback(
    (id) => {
      if (!id || id === activeBankId) return undefined
      const seq = ++bankSeqRef.current
      setError('')
      setBankNotice('')
      setBankData((cur) => {
        if (!cur) return cur
        const next = { ...cur, active: id }
        cachedBanks = next
        return next
      })
      const task = bankQueueRef.current.then(async () => {
        try {
          const res = await api('/wordbanks/active', { method: 'POST', body: JSON.stringify({ id }) })
          const base = lastConfirmedBanksRef.current || cachedBanks
          if (base) {
            lastConfirmedBanksRef.current = { ...base, active: (res && res.active) || id }
          }
          if (seq === bankSeqRef.current) {
            if (lastConfirmedBanksRef.current) {
              cachedBanks = lastConfirmedBanksRef.current
              setBankData(lastConfirmedBanksRef.current)
            }
            if (res.summary) store.setStats(res.summary)
            if (typeof onWordBankChange === 'function') onWordBankChange()
          }
        } catch (e) {
          if (seq === bankSeqRef.current) {
            const rollback = lastConfirmedBanksRef.current
            if (rollback) {
              cachedBanks = rollback
              setBankData(rollback)
            }
            setError(e.message || '切换词库失败')
          }
        }
      })
      bankQueueRef.current = task.catch(() => {})
      return task
    },
    [activeBankId, setError, onWordBankChange],
  )

  const removeBank = useCallback(
    (id) => {
      if (!id) return Promise.resolve()
      const seq = ++bankSeqRef.current
      const wasActive = id === activeBankId
      setError('')
      setBankNotice('')
      const task = bankQueueRef.current.then(async () => {
        try {
          const res = await api('/wordbanks/delete', { method: 'POST', body: JSON.stringify({ id }) })
          const base = lastConfirmedBanksRef.current || cachedBanks
          const prevBanks = base && Array.isArray(base.banks) ? base.banks : banks
          const next = {
            active: res.active,
            banks: Array.isArray(res.banks) ? res.banks : prevBanks.filter((b) => b.id !== id),
          }
          lastConfirmedBanksRef.current = next
          if (seq === bankSeqRef.current) {
            cachedBanks = next
            setBankData(next)
            if (res.summary) store.setStats(res.summary)
            if (wasActive && typeof onWordBankChange === 'function') onWordBankChange()
          }
        } catch (e) {
          if (seq === bankSeqRef.current) {
            setError(e.message || '删除词库失败')
          }
        }
      })
      bankQueueRef.current = task.catch(() => {})
      return task
    },
    [activeBankId, banks, setError, onWordBankChange],
  )

  const handleBankImported = useCallback(
    async (res) => {
      setBankNotice('已导入「' + res.bank.name + '」' + res.bank.count + ' 条')
      try {
        const banksRes = await api('/wordbanks')
        syncBanks(banksRes)
      } catch {
        /* ignore */
      }
      if (typeof onWordBankChange === 'function') onWordBankChange()
    },
    [syncBanks, onWordBankChange],
  )

  return {
    getBankSeq,
    syncBanks,
    banks,
    activeBankId,
    builtinBanks,
    customBanks,
    activeBankObj,
    bankNotice,
    setBankNotice,
    chooseBank,
    removeBank,
    handleBankImported,
  }
}
