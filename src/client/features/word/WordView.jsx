import React, { useCallback, useRef, useState } from 'react'
import { useScrollFade } from '#client/core/hooks.js'
import { formatMeaning, formatPos } from '#client/core/text.js'
import { bounceButton } from '#client/components/motion.js'
import { WordExampleBlock } from './WordExampleBlock.jsx'
import { memoryLabel, memoryTooltip } from './wordSrsFormat.js'
import { useWordPractice } from './useWordPractice.js'
import { WordTopBar } from './WordTopBar.jsx'
import { WordLetterGrid } from './WordLetterGrid.jsx'
import { WordFeedback } from './WordFeedback.jsx'

// Static word bank drill: FSRS-6 SRS + Chinese gloss + one underline per letter.
export function WordView({ open = true, bankRev = 0 } = {}) {
  const {
    item,
    cells,
    res,
    revealed,
    busy,
    rateBusy,
    error,
    mode,
    refs,
    liveStats,
    firstLetterHint,
    phoneticMode,
    cyclePhoneticMode,
    dueCount,
    learningCount,
    masteredCount,
    bankLabel,
    load,
    swap,
    rate,
    switchMode,
    submit,
    revealAnswer,
    markMastered,
    retry,
    toggleReveal,
    setCell,
    onKey,
  } = useWordPractice({ open, bankRev })
  const mainRef = useRef(null)
  const [layoutTick, setLayoutTick] = useState(0)
  const bumpLayout = useCallback(() => setLayoutTick((n) => n + 1), [])
  const answered = !!res
  const mainFade = useScrollFade(mainRef, [item && item.id, answered, revealed, phoneticMode, error, layoutTick])

  const topBar = (
    <WordTopBar
      mode={mode}
      dueCount={dueCount}
      busy={busy}
      liveStats={liveStats}
      learningCount={learningCount}
      masteredCount={masteredCount}
      bankLabel={bankLabel}
      onSwitchMode={switchMode}
    />
  )

  if (!item) {
    return (
      <div className="eg-word">
        {topBar}
        <div className="eg-word-main">
          {error ? (
            <div className="eg-err">{error}</div>
          ) : (
            <div className="eg-loading">
              <span className="eg-spin" />
              正在取词…
            </div>
          )}
          {error ? (
            <div className="eg-foot">
              <button className="eg-btn primary" onClick={() => load()} disabled={busy}>
                重试
              </button>
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  if (item.done) {
    return (
      <div className="eg-word">
        {topBar}
        <div className="eg-word-main">
          <div className="eg-srs-done" key={'done-' + mode}>
            <div className="eg-srs-done-title">到期单词已全部复习完成</div>
            <div className="eg-srs-done-sub">
              {(bankLabel ? bankLabel + '：' : '当前词库：') + '学习中 ' + learningCount + ' 词 · 已掌握 ' + masteredCount + ' 词'}
            </div>
            <button type="button" className="eg-btn primary" disabled={busy} onClick={() => switchMode('smart')}>
              切回智能模式继续学习
            </button>
          </div>
        </div>
      </div>
    )
  }

  const ok = answered && !!res.correct
  const srsInfo = item.srs || null
  const activeSrs = (res && res.srs) || srsInfo
  const srsFam = activeSrs ? Number(activeSrs.familiarity) || 0 : 0
  const srsMaxFam = (activeSrs && Number(activeSrs.maxFamiliarity)) || 5
  const showDots = srsInfo && srsInfo.kind !== 'new' && srsFam > 0
  const cleanMeaning = formatMeaning(item.zh)
  const meaningClass = 'eg-zh' + (cleanMeaning.length > 28 ? ' is-xlong' : cleanMeaning.length > 16 ? ' is-long' : '')

  const footerActions = answered ? (
    <div className="eg-word-foot">
      {ok ? (
        <>
          <button
            className="eg-btn primary"
            onClick={() => load()}
            disabled={busy || rateBusy}
            title="回车继续"
            aria-keyshortcuts="Enter"
          >
            下一个
          </button>
          {!(res.srs && res.srs.mastered) ? (
            <button className="eg-btn" onClick={markMastered} disabled={busy || rateBusy} title="太简单，直接标为已掌握">
              已掌握
            </button>
          ) : null}
        </>
      ) : (
        <>
          <button
            className="eg-btn primary"
            onClick={retry}
            disabled={busy}
            title="回车重新拼写"
            aria-keyshortcuts="Enter"
          >
            再试一次
          </button>
          <button
            className="eg-btn"
            onClick={toggleReveal}
            disabled={busy}
            aria-expanded={revealed ? 'true' : 'false'}
          >
            {revealed ? '收起答案' : '显示答案'}
          </button>
          <button className="eg-btn" onClick={() => load()} disabled={busy}>
            下一个
          </button>
        </>
      )}
      <span className="eg-kbd" title={ok ? '按 Enter 进入下一个' : '按 Enter 重新拼写'}>
        <kbd>↵</kbd> {ok ? '下一个' : '再试'}
      </span>
    </div>
  ) : (
    <div className="eg-word-foot">
      <button
        className={'eg-btn primary' + (busy ? ' is-loading' : '')}
        onClick={submit}
        onPointerDown={bounceButton}
        disabled={busy || cells.some((c) => !c)}
      >
        提交
      </button>
      <button
        className="eg-btn"
        onClick={revealAnswer}
        disabled={busy}
        title="直接查看答案并按错误记录，方便记下后重新拼写"
      >
        查看答案
      </button>
      <button className="eg-btn" onClick={swap} disabled={busy}>
        换一个
      </button>
      <button className="eg-btn" onClick={markMastered} disabled={busy} title="太简单，直接标为已掌握">
        已掌握
      </button>
      <span className="eg-kbd" title="回车提交">
        <kbd>↵</kbd>
      </span>
    </div>
  )

  return (
    <div className="eg-word">
      {topBar}
      <div
        ref={mainRef}
        className={
          'eg-word-main eg-scroll-fade' +
          (mainFade.top ? ' has-fade-top' : '') +
          (mainFade.bottom ? ' has-fade-bottom' : '')
        }
      >
        <div className="eg-word-stage" key={item.id}>
          <div className="eg-word-meta">
            {item.pos ? (
              <span className="eg-pos-text" title="词性提示">
                {formatPos(item.pos)}
              </span>
            ) : null}
            {item.pos ? (
              <span className="eg-meta-sep" aria-hidden="true">
                ·
              </span>
            ) : null}
            <span
              className={'eg-srs-tag' + (srsInfo && srsInfo.kind === 'review' ? ' is-review' : '')}
              title={memoryTooltip(srsInfo)}
            >
              {memoryLabel(srsInfo)}
              {showDots ? (
                <span className="eg-srs-dots" aria-hidden="true">
                  {Array.from({ length: srsMaxFam }, (_, idx) => (
                    <i key={idx} className={'eg-srs-dot' + (idx < srsFam ? ' on' : '')} />
                  ))}
                </span>
              ) : null}
              {srsInfo && srsInfo.isHardWord ? (
                <span className="eg-srs-hard" title="高难度或多次遗忘词汇">
                  易错
                </span>
              ) : null}
            </span>
          </div>
          <div className={meaningClass}>{cleanMeaning}</div>
          {item.example ? (
            <div className={'eg-collapse eg-word-pre-eg' + (!answered ? ' open' : '')} aria-hidden={answered ? 'true' : 'false'}>
              <div className="eg-collapse-inner">
                <WordExampleBlock example={item.example} />
              </div>
            </div>
          ) : null}
          <WordLetterGrid
            cells={cells}
            answered={answered}
            ok={ok}
            reference={res && res.reference}
            firstLetterHint={firstLetterHint && !answered ? item.firstLetter || '' : ''}
            busy={busy}
            inputRefs={refs}
            onSetCell={setCell}
            onKey={onKey}
          />
          {error ? <div className="eg-err">{error}</div> : null}
          <WordFeedback
            res={res}
            revealed={revealed}
            busy={busy}
            rateBusy={rateBusy}
            phoneticMode={phoneticMode}
            bankId={item && item.bankId}
            onLayoutChange={bumpLayout}
            onCyclePhoneticMode={cyclePhoneticMode}
            onRate={rate}
          />
        </div>
      </div>
      {footerActions}
    </div>
  )
}
