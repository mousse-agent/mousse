// @vitest-environment jsdom
/**
 * A click outside a modal never closes it, in every modal that draws its own dimmed layer: what was typed stays, and
 * so does the keyboard focus, so Escape still closes it. The close button closes it too.
 */
import { act, createElement, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '../../src/shared/types'
import { ImageLightbox } from '../../src/renderer/chat/components/agent-elements/image-lightbox'
import { CommandPalette } from '../../src/renderer/components/CommandPalette'
import { NewProjectDialog } from '../../src/renderer/components/NewProjectDialog'
import { NewThreadPicker } from '../../src/renderer/components/NewThreadPicker'
import { Modal } from '../../src/renderer/components/ui/Modal'
import { useAppStore } from '../../src/renderer/stores/appStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const project: Project = { id: 'p1', name: 'acme-web', path: '/work/acme-web', createdAt: '2026-12-01T00:00:00.000Z', order: 0 }

/** A modal whose owner holds whether it is open. */
function Owned({ children }: { children: (open: boolean, close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(true)
  return children(open, () => setOpen(false))
}
const owned = (children: (open: boolean, close: () => void) => ReactNode) => createElement(Owned, null, children)

const MODALS: { name: string; element: () => ReactNode; open?: () => void }[] = [
  { name: 'the shared dialog', element: () => owned((open, onClose) => createElement(Modal, { open, title: 'Rename', onClose }, createElement('input'))) },
  { name: 'New thread', element: () => owned((open, onClose) => createElement(NewThreadPicker, { open, onClose })) },
  { name: 'the command palette', element: () => createElement(CommandPalette), open: () => useAppStore.setState({ paletteOpen: true }) },
  { name: 'New project', element: () => createElement(NewProjectDialog), open: () => useAppStore.getState().setNewProjectOpen(true) },
  { name: 'the image preview', element: () => owned((open, onClose) => createElement(ImageLightbox, { open, onClose, images: [{ id: 'i1', url: 'data:image/png;base64,iVBORw0KGgo=' }] })) }
]

let root: Root
let host: HTMLElement
const behind = vi.fn()

beforeEach(() => {
  behind.mockClear()
  Object.assign(window, {
    mousse: { platformRequest: { request: vi.fn(async () => ({ providers: [], repositories: [], chats: [] })) } }
  })
  useAppStore.setState({ projects: [project], threads: [], paletteOpen: false, newProjectOpen: false })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const dialog = () => document.querySelector<HTMLElement>('[aria-modal="true"]')
/** Closed: gone, or fading out. */
const closed = () => !dialog() || dialog()!.closest('.is-closing') !== null
const show = async (modal: (typeof MODALS)[number]) => {
  await act(async () => root.render(createElement('div', { onClick: behind }, modal.element())))
  await act(async () => modal.open?.())
  expect(closed()).toBe(false)
}
/** The dimmed layer: the outermost element of the modal. */
const backdrop = () => dialog()!.closest<HTMLElement>('.ui-modal-overlay, .image-preview-overlay')!

describe.each(MODALS)('$name', (modal) => {
  it('stays open, with its text and focus, on a click outside; then Escape closes it', async () => {
    await show(modal)
    const field = dialog()!.querySelector('input')
    if (field) {
      field.focus()
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'acme')
        field.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const outside = backdrop()
    // The browser moves the focus off the dialog on a press unless the press is prevented.
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      outside.dispatchEvent(press)
      outside.click()
    })
    expect(closed()).toBe(false)
    expect(press.defaultPrevented).toBe(true)
    if (field) expect(field.value).toBe('acme')
    // Nor does the click reach what opened it.
    expect(behind).not.toHaveBeenCalled()

    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(closed()).toBe(true)
  })

  it('closes with its close button', async () => {
    await show(modal)
    await act(async () => dialog()!.querySelector<HTMLElement>('button[aria-label^="Close"]')!.click())
    expect(closed()).toBe(true)
  })
})
