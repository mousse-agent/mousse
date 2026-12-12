// @vitest-environment jsdom
/**
 * A file of another computer's thread, opened from its chip in the viewer dialog: it goes full screen from the
 * dialog's footer and comes back with Escape, and only a second Escape closes the dialog.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { AttachedFileViewer } = await import('../../src/renderer/components/handedFiles/HandedFileViewer')

let root: Root
let host: HTMLElement
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  URL.createObjectURL = vi.fn(() => 'blob:picture')
  URL.revokeObjectURL = vi.fn()
  ;(window as unknown as { mousse: unknown }).mousse = {
    threads: {
      attachedFile: vi.fn(async () => ({ data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png', size: 4, mtimeMs: 1 })),
      saveAttachedFile: vi.fn(async () => null)
    }
  }
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  Reflect.deleteProperty(window, 'mousse')
})

it('takes a picture of another computer\'s thread full screen from the dialog, and Escape brings it back before closing', async () => {
  const onClose = vi.fn()
  await act(async () => root.render(createElement(AttachedFileViewer, { threadId: 'node1:thread1', path: 'attachments/chart.png', name: 'chart.png', onClose })))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  const button = document.querySelector<HTMLButtonElement>('.modal-footer button[aria-label="Full screen"]')!
  expect(button.title).toBe('Full screen (F)')
  expect(document.querySelector('.image-viewer img')?.getAttribute('src')).toBe('blob:picture')
  await act(async () => button.click())
  const region = document.querySelector<HTMLElement>('.handed-file-region')!
  expect(region.classList.contains('is-file-full-screen')).toBe(true)
  // Its name and the way back show above the file.
  expect(region.querySelector('.handed-file-full-name')?.textContent).toBe('chart.png')
  expect(region.querySelector('button[aria-label="Exit full screen"]')).not.toBeNull()

  await act(async () => { region.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
  expect(region.classList.contains('is-file-full-screen')).toBe(false)
  expect(onClose).not.toHaveBeenCalled()
  await act(async () => { region.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
  expect(onClose).toHaveBeenCalledTimes(1)
})
