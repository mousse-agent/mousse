import { expect, it } from 'vitest'
import { TabControl, TabControls } from '../src/mms/browser/TabControl'

it('cancels only the interrupted tab and fences old actions even after hand-back', () => {
  const phone = new AbortController()
  const a = new TabControl()
  const b = new TabControl()
  for (const tab of [a, b]) tab.claim('run')
  const epoch = a.current.epoch
  const step = a.agentInput('run', epoch)
  const other = b.agentInput('run', b.current.epoch)
  a.takeOver(phone.signal, epoch)
  expect(step.aborted).toBe(true)
  expect(other.aborted).toBe(false)
  expect(() => a.claim('run')).toThrow()
  expect(() => a.agentInput('run', a.current.epoch)).toThrow()
  const typing = a.humanInput(phone.signal, a.current.epoch)
  a.handBack(phone.signal, a.current.epoch)
  expect(typing.aborted).toBe(true)
  expect(() => a.agentInput('run', epoch)).toThrow()
  expect(a.agentInput('run', a.current.epoch).aborted).toBe(false)
})

it('requires explicit hand-back after the controlling connection disappears', () => {
  const phone = new AbortController()
  const tab = new TabControl()
  tab.claim('run')
  tab.takeOver(phone.signal, tab.current.epoch)
  const first = tab.current.epoch
  const laptop = new AbortController()
  const reconnected = new AbortController()
  tab.takeOver(laptop.signal, first)
  phone.abort()
  expect(() => tab.handBack(phone.signal, tab.current.epoch)).toThrow()
  expect(() => tab.takeOver(phone.signal, first)).toThrow()
  laptop.abort()
  expect(tab.current.kind).toBe('paused')
  expect(() => tab.claim('run')).toThrow()
  tab.takeOver(reconnected.signal, tab.current.epoch)
  tab.handBack(reconnected.signal, tab.current.epoch)
  expect(tab.current).toMatchObject({ kind: 'agent', runId: 'run' })
})

it.each([true, false])('never resumes an ended run (disconnected=%s)', disconnected => {
  const phone = new AbortController()
  const tab = new TabControl()
  tab.claim('run')
  tab.takeOver(phone.signal, tab.current.epoch)
  if (disconnected) phone.abort()
  tab.endRun('run')
  if (!disconnected) tab.handBack(phone.signal, tab.current.epoch)
  expect(tab.current.kind).toBe('idle')
})

it('invalidates references on navigation and never reopens a closed tab', () => {
  const phone = new AbortController()
  const tab = new TabControl()
  expect(() => tab.humanInput(phone.signal, tab.current.epoch)).toThrow()
  tab.claim('run')
  const epoch = tab.current.epoch
  const pending = tab.agentInput('run', epoch)
  tab.navigated()
  expect(pending.aborted).toBe(true)
  expect(() => tab.agentInput('run', epoch)).toThrow()
  const next = tab.agentInput('run', tab.current.epoch)
  tab.close()
  tab.navigated()
  tab.endRun('run')
  expect(next.aborted).toBe(true)
  expect(() => tab.takeOver(phone.signal, tab.current.epoch)).toThrow()
  expect(() => tab.claim('run')).toThrow()
})

it('drops pending input on navigation and host replacement even when the same tab returns', () => {
  const controls = new TabControls()
  const phone = new AbortController()
  const tab = controls.observe('a', 1)
  tab.takeOver(phone.signal, tab.current.epoch)
  const old = tab.current.epoch
  const pending = tab.humanInput(phone.signal, old)
  controls.reconcile([{ id: 'a', documentVersion: 2 }])
  expect(pending.aborted).toBe(true)
  expect(controls.matching('a', 1)).toBeUndefined()
  expect(controls.matching('a', 2)).toBe(tab)
  expect(() => tab.humanInput(phone.signal, old)).toThrow()
  const epoch = tab.current.epoch
  const next = tab.humanInput(phone.signal, epoch)
  controls.reconcile([])
  expect(next.aborted).toBe(true)
  const restored = controls.observe('a', 2)
  expect(restored.current.kind).toBe('idle')
  expect(() => restored.takeOver(phone.signal, epoch)).toThrow()
})

it('carries an open ask through take-over until explicitly resumed, and never answers it on hand-back or disconnect', () => {
  const phone = new AbortController()
  const other = new AbortController()
  const tab = new TabControl()
  tab.claim('run')
  tab.ask('run', 'Solve the captcha')
  const ask = tab.openAsk
  expect(ask?.reason).toBe('Solve the captcha')
  expect(ask?.askId).toMatch(/^ask_\d+$/)

  // Taking control moves the ask with the tab; handing back without answering leaves it asked.
  tab.takeOver(phone.signal, tab.current.epoch)
  expect(tab.openAsk).toEqual(ask)
  tab.handBack(phone.signal, tab.current.epoch)
  expect(tab.current).toMatchObject({ kind: 'asked', runId: 'run', reason: 'Solve the captcha', askId: ask!.askId })

  // Disconnecting with an open ask also leaves it asked (never paused).
  tab.takeOver(phone.signal, tab.current.epoch)
  phone.abort()
  expect(tab.current).toMatchObject({ kind: 'asked', runId: 'run', askId: ask!.askId })

  // Only the holder with the matching ask id may answer; answering keeps the hold until hand-back.
  const holder = new AbortController()
  tab.takeOver(holder.signal, tab.current.epoch)
  expect(() => tab.answer(other.signal, tab.current.epoch, ask!.askId)).toThrow()
  expect(() => tab.answer(holder.signal, tab.current.epoch, 'ask_wrong')).toThrow()
  tab.answer(holder.signal, tab.current.epoch, ask!.askId)
  expect(tab.current.kind).toBe('human')
  expect(tab.openAsk).toBeUndefined()
  expect(() => tab.answer(holder.signal, tab.current.epoch, ask!.askId)).toThrow()
  tab.handBack(holder.signal, tab.current.epoch)
  expect(tab.current).toMatchObject({ kind: 'agent', runId: 'run' })
})
