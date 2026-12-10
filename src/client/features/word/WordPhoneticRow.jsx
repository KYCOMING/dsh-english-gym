import React, { useEffect, useMemo, useRef, useState } from 'react'
import { buildRespellingDisplay } from '#shared/respelling.js'
import { WordRespellingGuide } from './WordRespellingGuide.jsx'

const MODE_META = {
  ipa: { next: 'both', label: '拼读', title: '开启通俗拼读（音标 + 拼读）' },
  both: { next: 'respelling', label: '仅拼读', title: '当前：音标 + 拼读，点击切换为仅通俗拼读' },
  respelling: { next: 'ipa', label: '音标', title: '当前：仅通俗拼读，点击切回国际音标' },
}

function RespellingSyllables({ syllables }) {
  if (!Array.isArray(syllables) || !syllables.length) return null
  return (
    <span className="eg-respell-word">
      {syllables.map((syl, idx) => (
        <React.Fragment key={idx}>
          {idx > 0 ? <span className="eg-respell-sep" aria-hidden="true">-</span> : null}
          <span className={syl.stress === 1 ? 'eg-respell-syl is-stress' : 'eg-respell-syl'}>{syl.text}</span>
        </React.Fragment>
      ))}
    </span>
  )
}

export function WordPhoneticRow({ uk, us, phonetic, word, phoneticMode = 'ipa', onCyclePhoneticMode }) {
  const mode = phoneticMode || 'ipa'
  const [guideOpen, setGuideOpen] = useState(false)
  const wrapRef = useRef(null)

  const respelling = useMemo(() => buildRespellingDisplay({ uk, us, phonetic, word }), [uk, us, phonetic, word])
  const showIpa = mode === 'ipa' || mode === 'both' || !respelling
  const showRespelling = Boolean(respelling && (mode === 'respelling' || mode === 'both'))

  useEffect(() => {
    setGuideOpen(false)
  }, [uk, us, phonetic, word, mode])

  useEffect(() => {
    if (!guideOpen) return undefined
    const onPointerDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setGuideOpen(false)
      }
    }
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault()
        e.stopPropagation()
        setGuideOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [guideOpen])

  if (!uk && !us && !phonetic) return null

  const modeMeta = MODE_META[mode] || MODE_META.ipa
  const cycleMode = (e) => {
    if (e && e.detail > 0 && e.currentTarget) e.currentTarget.blur()
    onCyclePhoneticMode?.()
  }

  const toggleGuide = (e) => {
    if (e && e.detail > 0 && e.currentTarget) e.currentTarget.blur()
    setGuideOpen((prev) => !prev)
  }

  const tools = respelling ? (
    <span className="eg-phonetic-tools">
      <button
        type="button"
        className="eg-phonetic-toggle"
        title={modeMeta.title}
        onClick={cycleMode}
      >
        {modeMeta.label}
      </button>
      {showRespelling ? (
        <button
          type="button"
          className={'eg-phonetic-help' + (guideOpen ? ' active' : '')}
          aria-expanded={guideOpen ? 'true' : 'false'}
          aria-label="通俗拼读速查说明"
          title="查看通俗拼读规则与常见音节对照"
          onClick={toggleGuide}
        >
          ?
        </button>
      ) : null}
    </span>
  ) : null

  return (
    <div className="eg-phonetics-wrap" ref={wrapRef}>
      {showIpa ? (
        uk || us ? (
          <div className="eg-phonetics" aria-label="英美音标">
            {uk ? (
              <span className="eg-phonetic">
                <span className="eg-phonetic-tag">英</span>
                <span className="eg-phonetic-ipa">{'/' + uk + '/'}</span>
              </span>
            ) : null}
            {us ? (
              <span className="eg-phonetic">
                <span className="eg-phonetic-tag">美</span>
                <span className="eg-phonetic-ipa">{'/' + us + '/'}</span>
              </span>
            ) : null}
            {tools}
          </div>
        ) : (
          <div className="eg-phonetics" aria-label="音标">
            <span className="eg-phonetic">
              <span className="eg-phonetic-ipa">{'/' + phonetic + '/'}</span>
            </span>
            {tools}
          </div>
        )
      ) : null}

      {showRespelling ? (
        <div className="eg-phonetics eg-respell-row" aria-label="通俗拼读">
          {respelling.kind === 'dual' ? (
            <>
              <span className="eg-phonetic">
                <span className="eg-phonetic-tag">英</span>
                <RespellingSyllables syllables={respelling.uk.syllables} />
              </span>
              <span className="eg-phonetic">
                <span className="eg-phonetic-tag">美</span>
                <RespellingSyllables syllables={respelling.us.syllables} />
              </span>
            </>
          ) : (
            <span className="eg-phonetic">
              <span className="eg-phonetic-tag is-respell">{respelling.tag || '拼读'}</span>
              <RespellingSyllables syllables={respelling.syllables} />
            </span>
          )}
          {!showIpa ? tools : null}
        </div>
      ) : null}

      {showRespelling ? (
        <div
          className={'eg-collapse eg-respell-collapse' + (guideOpen ? ' open' : '')}
          aria-hidden={guideOpen ? 'false' : 'true'}
        >
          <div className="eg-collapse-inner">
            <WordRespellingGuide hidden={!guideOpen} onClose={() => setGuideOpen(false)} />
          </div>
        </div>
      ) : null}
    </div>
  )
}
