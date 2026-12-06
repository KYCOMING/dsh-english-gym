import test from 'node:test'
import assert from 'node:assert/strict'
import { focusWordInput, resolveWordFocusIndex } from '#client/features/word/wordFocus.js'

test('resolveWordFocusIndex picks first empty cell or falls back cleanly', () => {
  assert.equal(resolveWordFocusIndex(null), -1)
  assert.equal(resolveWordFocusIndex([]), -1)
  assert.equal(resolveWordFocusIndex(['', '', '', '']), 0)
  assert.equal(resolveWordFocusIndex(['e', 'x', '', '']), 2)
  assert.equal(resolveWordFocusIndex(['e', '', 'p', '']), 1)
  assert.equal(resolveWordFocusIndex(['t', 'e', 's', 't']), 3)
})

test('focusWordInput focuses first blank cell with preventScroll and verifies activeElement', () => {
  const calls = []
  const doc = { activeElement: null }
  const makeEl = (id, extra = {}) => ({
    id,
    disabled: false,
    isConnected: true,
    focus(opts) {
      calls.push({ id, opts })
      doc.activeElement = this
    },
    ...extra,
  })

  const refs = [makeEl(0), makeEl(1), makeEl(2)]
  assert.equal(focusWordInput(refs, ['', '', ''], doc), true)
  assert.deepEqual(calls, [{ id: 0, opts: { preventScroll: true } }])
  assert.equal(doc.activeElement, refs[0])

  calls.length = 0
  assert.equal(focusWordInput(refs, ['c', '', ''], doc), true)
  assert.deepEqual(calls, [{ id: 1, opts: { preventScroll: true } }])
  assert.equal(doc.activeElement, refs[1])
})

test('focusWordInput falls back to plain focus() when options-arg throws', () => {
  const doc = { activeElement: null }
  let plainCalled = 0
  const el = {
    disabled: false,
    isConnected: true,
    focus(opts) {
      if (opts !== undefined) throw new TypeError('unsupported options')
      plainCalled += 1
      doc.activeElement = this
    },
  }
  assert.equal(focusWordInput([el], [''], doc), true)
  assert.equal(plainCalled, 1)
  assert.equal(doc.activeElement, el)
})

test('focusWordInput skips missing, disabled, disconnected, or unfocused targets', () => {
  const doc = { activeElement: null }
  let called = 0
  const disabledEl = {
    disabled: true,
    isConnected: true,
    focus() {
      called += 1
    },
  }
  assert.equal(focusWordInput([disabledEl], [''], doc), false)
  assert.equal(called, 0)

  const detachedEl = {
    disabled: false,
    isConnected: false,
    focus() {
      called += 1
    },
  }
  assert.equal(focusWordInput([detachedEl], [''], doc), false)
  assert.equal(called, 0)

  assert.equal(focusWordInput([], [''], doc), false)
  assert.equal(focusWordInput([null], [''], doc), false)

  // Focus refused by host/document -> returns false so caller can retry on rAF
  const refusedEl = {
    disabled: false,
    isConnected: true,
    focus() {
      called += 1
    },
  }
  assert.equal(focusWordInput([refusedEl], [''], doc), false)
  assert.equal(called, 1)
})
