import React, { useEffect, useMemo, useRef, useState } from 'react'
import { filterRespellingGuide } from '#shared/respelling.js'

function GuideGroup({ title, items }) {
  if (!items.length) return null
  return (
    <div className="eg-respell-guide-group">
      <div className="eg-respell-guide-group-title">{`${title}（${items.length}）`}</div>
      <div className="eg-respell-guide-grid">
        {items.map((item) => (
          <div className="eg-respell-guide-item" key={item.code}>
            <span className="eg-respell-guide-code">{item.code}</span>
            <span className="eg-respell-guide-note">{item.note}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

export function WordRespellingGuide({ hidden = false, onClose }) {
  const [query, setQuery] = useState('')
  const inputRef = useRef(null)
  const filteredGuide = useMemo(() => filterRespellingGuide(query), [query])
  const vowelGuide = useMemo(() => filteredGuide.filter((item) => item.group === 'vowel'), [filteredGuide])
  const consonantGuide = useMemo(() => filteredGuide.filter((item) => item.group === 'consonant'), [filteredGuide])
  const tabIndex = hidden ? -1 : undefined

  useEffect(() => {
    if (!hidden) return
    try {
      const el = inputRef.current
      if (el && typeof document !== 'undefined' && document.activeElement === el) {
        el.blur()
      }
    } catch {
      /* ignore */
    }
  }, [hidden])

  return (
    <div className="eg-respell-guide" role="region" aria-label="通俗拼读速查">
      <div className="eg-respell-guide-head">
        <span>
          <strong>大写加粗</strong> = 重读音节 · <code>-</code> = 音节拆分
        </span>
        <button
          type="button"
          className="eg-respell-guide-close"
          aria-label="关闭速查"
          tabIndex={tabIndex}
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <div className="eg-respell-search-wrap">
        <input
          ref={inputRef}
          type="text"
          className="eg-respell-search"
          value={query}
          disabled={hidden}
          tabIndex={tabIndex}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索拼读符号（共 39 种），如 air / th / zh…"
          aria-label="搜索拼读符号"
        />
        {query ? (
          <button
            type="button"
            className="eg-respell-search-clear"
            aria-label="清空搜索"
            tabIndex={tabIndex}
            onClick={() => setQuery('')}
          >
            ×
          </button>
        ) : null}
      </div>
      <div className="eg-respell-guide-body">
        {!vowelGuide.length && !consonantGuide.length ? (
          <div className="eg-respell-guide-empty">
            {'未找到「' + query.trim() + '」对应的拼读说明'}
          </div>
        ) : (
          <>
            <GuideGroup title="元音 / 韵母" items={vowelGuide} />
            <GuideGroup title="辅音 / 声母" items={consonantGuide} />
          </>
        )}
      </div>
    </div>
  )
}
