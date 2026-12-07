// @vitest-environment jsdom
import { act, createElement, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Modal } from '../../src/renderer/components/ui/Modal'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A component with one text field whose value starts empty, as dialogs with entries do. */
function WithInput() {
  const [value, setValue] = useState('')
  return createElement('label', null, 'Name', createElement('input', { value, onChange: (event: { target: { value: string } }) => setValue(event.target.value) }))
}

/**
 * A stray click on the dimmed area outside a dialog must not throw away what is in it: the
 * press has to start out there, the body has to hold no typed text, and dialogs that lose
 * state on a close (a pairing invite) opt out with `keepOnBackdrop`.
 */
describe('dialog outside clicks', () => {
  let root: Root | undefined
  let host: HTMLElement

  beforeEach(() => {
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root?.unmount())
    root = undefined
    document.body.innerHTML = ''
  })

  const open = (onClose: () => void, keepOnBackdrop?: boolean, children?: ReactNode) => {
    act(() => root!.render(createElement(Modal, { open: true, title: 'Test dialog', onClose, keepOnBackdrop }, children)))
  }

  const overlay = () => host.querySelector('.modal-overlay')!
  const press = (target: Element) =>
    act(() => { target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })) })
  const click = (target: Element) =>
    act(() => { target.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

  it('closes on a click that started on the dimmed area when nothing was typed', () => {
    const onClose = vi.fn()
    open(onClose)
    press(overlay())
    click(overlay())
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps the dialog open when the press started inside it, even if the click lands outside', () => {
    const onClose = vi.fn()
    open(onClose)
    const panel = host.querySelector('.modal')!
    press(panel)
    click(overlay())
    expect(onClose).not.toHaveBeenCalled()
  })

  it('keeps the dialog open on an outside click while a text field holds what was typed', () => {
    const onClose = vi.fn()
    open(onClose, undefined, createElement(WithInput))
    const input = host.querySelector('input')!
    act(() => {
      input.value = 'half typed'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    press(overlay())
    click(overlay())
    expect(onClose).not.toHaveBeenCalled()
    expect((host.querySelector('input') as HTMLInputElement).value).toBe('half typed')
  })

  it('closes on an outside click when the text field is empty', () => {
    const onClose = vi.fn()
    open(onClose, undefined, createElement(WithInput))
    press(overlay())
    click(overlay())
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('never closes on an outside click with keepOnBackdrop, typed or not', () => {
    const onClose = vi.fn()
    open(onClose, true, createElement(WithInput))
    const input = host.querySelector('input')!
    act(() => {
      input.value = 'an invite code'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    press(overlay())
    click(overlay())
    expect(onClose).not.toHaveBeenCalled()
  })

  it('still closes on Escape whatever the dialog holds', () => {
    const onClose = vi.fn()
    open(onClose, true, createElement(WithInput))
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})