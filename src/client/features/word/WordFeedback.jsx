import React, { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../core/api.js'
import { store, useShared } from '../../core/store.js'
import { buildRespellingDisplay, filterRespellingGuide } from '../../../shared/respelling.js'
import { ExampleBlock } from './ExampleBlock.jsx'
import { FSRS_RATINGS } from './srsFormat.js'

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

function PhoneticRow({ uk, us, phonetic, word }) {
  const shared = useShared()
  const mode = (shared.settings && shared.settings.phoneticMode) || 'ipa'
  const [guideOpen, setGuideOpen] = useState(false)
  const [guideQuery, setGuideQuery] = useState('')
  const wrapRef = useRef(null)

  const respelling = useMemo(() => buildRespellingDisplay({ uk, us, phonetic, word }), [uk, us, phonetic, word])
  const filteredGuide = useMemo(() => filterRespellingGuide(guideQuery), [guideQuery])
  const vowelGuide = useMemo(() => filteredGuide.filter((item) => item.group === 'vowel'), [filteredGuide])
  const consonantGuide = useMemo(() => filteredGuide.filter((item) => item.group === 'consonant'), [filteredGuide])
  const showIpa = mode === 'ipa' || mode === 'both' || !respelling
  const showRespelling = Boolean(respelling && (mode === 'respelling' || mode === 'both'))

  useEffect(() => {
    setGuideOpen(false)
    setGuideQuery('')
  }, [uk, us, phonetic, word, mode])

  useEffect(() => {
    if (!guideOpen) {
      setGuideQuery('')
      return undefined
    }
    const onPointerDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setGuideOpen(false)
      }
    }
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (guideQuery) setGuideQuery('')
        else setGuideOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [guideOpen, guideQuery])

  if (!uk && !us && !phonetic) return null

  const modeMeta = MODE_META[mode] || MODE_META.ipa
  const cycleMode = (e) => {
    if (e && e.detail > 0 && e.currentTarget) e.currentTarget.blur()
    const next = modeMeta.next
    store.setSettings({ phoneticMode: next })
    api('/settings', {
      method: 'POST',
      body: JSON.stringify({ phoneticMode: next }),
    }).catch(() => {})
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

      {guideOpen && showRespelling ? (
        <div className="eg-respell-guide" role="region" aria-label="通俗拼读速查">
          <div className="eg-respell-guide-head">
            <span>
              <strong>大写加粗</strong> = 重读音节 · <code>-</code> = 音节拆分
            </span>
            <button
              type="button"
              className="eg-respell-guide-close"
              aria-label="关闭速查"
              onClick={() => setGuideOpen(false)}
            >
              ×
            </button>
          </div>
          <div className="eg-respell-search-wrap">
            <input
              type="text"
              className="eg-respell-search"
              value={guideQuery}
              onChange={(e) => setGuideQuery(e.target.value)}
              placeholder="搜索拼读符号（共 39 种），如 air / th / zh…"
              aria-label="搜索拼读符号"
            />
            {guideQuery ? (
              <button
                type="button"
                className="eg-respell-search-clear"
                aria-label="清空搜索"
                onClick={() => setGuideQuery('')}
              >
                ×
              </button>
            ) : null}
          </div>
          <div className="eg-respell-guide-body">
            {!vowelGuide.length && !consonantGuide.length ? (
              <div className="eg-respell-guide-empty">
                {'未找到「' + guideQuery.trim() + '」对应的拼读说明'}
              </div>
            ) : (
              <>
                {vowelGuide.length ? (
                  <div className="eg-respell-guide-group">
                    <div className="eg-respell-guide-group-title">{'元音 / 韵母（' + vowelGuide.length + '）'}</div>
                    <div className="eg-respell-guide-grid">
                      {vowelGuide.map((item) => (
                        <div className="eg-respell-guide-item" key={item.code}>
                          <span className="eg-respell-guide-code">{item.code}</span>
                          <span className="eg-respell-guide-note">{item.note}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
                {consonantGuide.length ? (
                  <div className="eg-respell-guide-group">
                    <div className="eg-respell-guide-group-title">{'辅音 / 声母（' + consonantGuide.length + '）'}</div>
                    <div className="eg-respell-guide-grid">
                      {consonantGuide.map((item) => (
                        <div className="eg-respell-guide-item" key={item.code}>
                          <span className="eg-respell-guide-code">{item.code}</span>
                          <span className="eg-respell-guide-note">{item.note}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function WordFeedback({ res, revealed, busy, rateBusy, onRate }) {
  if (!res) return null

  if (res.correct) {
    return (
      <div className="eg-fb ok">
        <div className="eg-fb-top">
          <span className="eg-fb-status">拼对了</span>
          {res.srs && res.srs.nextReviewText ? <span className="eg-srs-next">{res.srs.nextReviewText}</span> : null}
        </div>
        {res.srs && res.srs.canRate && res.srs.ratingPreviews ? (
          <div className="eg-fsrs-rate" role="group" aria-label="记忆体感评分（快捷键 1 / 2 / 3）">
            <span className="eg-fsrs-rate-lbl">记忆体感</span>
            <div className="eg-fsrs-rate-btns">
              {FSRS_RATINGS.map((opt) => {
                const preview = res.srs.ratingPreviews[opt.key]
                if (!preview) return null
                const active = res.srs.rating === opt.rating
                return (
                  <button
                    key={opt.key}
                    type="button"
                    className={'eg-fsrs-btn' + (active ? ' active' : '')}
                    aria-pressed={active ? 'true' : 'false'}
                    disabled={busy || rateBusy}
                    title={'快捷键 ' + opt.keyHint + '：' + opt.label + '（' + preview.text + '）'}
                    onClick={() => onRate(opt.rating)}
                  >
                    <kbd className="eg-fsrs-key">{opt.keyHint}</kbd>
                    <span className="eg-fsrs-lbl">{opt.label}</span>
                    <span className="eg-fsrs-iv">{preview.text}</span>
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}
        {res.reference && /[^a-zA-Z]/.test(res.reference) ? (
          <div className="eg-fb-ref">
            <span className="lbl">正确拼写</span>
            {res.reference}
          </div>
        ) : null}
        <PhoneticRow uk={res.uk} us={res.us} phonetic={res.phonetic} word={res.reference} />
        <ExampleBlock example={res.example} exampleZh={res.exampleZh} word={res.reference} highlight={true} />
      </div>
    )
  }

  return (
    <div className="eg-fb bad">
      <div className={'eg-collapse eg-word-miss-wrap' + (!revealed ? ' open' : '')} aria-hidden={revealed ? 'true' : 'false'}>
        <div className="eg-collapse-inner">
          <div className="eg-word-miss">
            {(res.revealed ? '已按错误记录，可再试一次或查看答案 · ' : '拼写有误，可再试一次或查看答案 · ') +
              ((res.srs && res.srs.nextReviewText) || '5 分钟后再次巩固')}
          </div>
        </div>
      </div>
      <div className={'eg-collapse eg-word-reveal' + (revealed ? ' open' : '')} aria-hidden={revealed ? 'false' : 'true'}>
        <div className="eg-collapse-inner">
          {res.revealed ? (
            <div className="eg-word-miss is-reveal">
              {'已按错误记录，可点“再试一次”拼写 · ' + ((res.srs && res.srs.nextReviewText) || '5 分钟后再次巩固')}
            </div>
          ) : null}
          <div className="eg-fb-ref">
            <span className="lbl">正确拼写</span>
            {res.reference}
          </div>
          <PhoneticRow uk={res.uk} us={res.us} phonetic={res.phonetic} word={res.reference} />
          <ExampleBlock example={res.example} exampleZh={res.exampleZh} word={res.reference} highlight={true} />
        </div>
      </div>
    </div>
  )
}
