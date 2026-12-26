// @vitest-environment jsdom
/** Where the toast stack goes, and what may end a toast: a notice its owner keeps is never ended by the stack. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_TOASTS, TOAST_MS, ToastHost, dismissToast, showToast } from '../../src/renderer/components/ui/Toast'
import { placeToasts } from '../../src/renderer/components/ui/toastPlacement'
import { RemoteUpdateToast } from '../../src/renderer/components/updates/RemoteUpdateToast'
import { EDITOR_SSH_TOAST_MS, EditorSshToast } from '../../src/renderer/components/sideCard/EditorSshToast'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('placement in a 1200 x 800 window', () => {
  const window = { width: 1200, height: 800 }
  const composer = (right: number, top = 700, bottom = 790) => ({ top, right, bottom, left: 60 })
  const footer = { top: 720, right: 1200, bottom: 800, left: 760 }
  // The stack ends 12px from the window's right edge and keeps 8px from what it avoids: 296px starts at 892, 272px at 916.
  it.each([
    ['nothing there', [], 'corner', 12, 296],
    ['exactly room for its full width', [composer(884)], 'corner', 12, 296],
    ['a little less room', [composer(885)], 'corner', 12, 295],
    ['room for its narrowest', [composer(908)], 'corner', 12, 272],
    ['too little room', [composer(909)], 'raised', 108, 296],
    ['a new chat’s composer mid-page', [composer(1000, 350, 480)], 'corner', 12, 296],
    ['a footer beside the composer', [composer(600), footer], 'raised', 88, 296],
    ['two in the way', [composer(1000), footer], 'raised', 108, 296],
    ['a composer as tall as the window', [composer(1200, 0, 800)], 'raised', 688, 296]
  ] as const)('%s', (_name, boxes, at, bottom, width) => {
    expect(placeToasts(window, boxes)).toMatchObject({ at, bottom, width, maxHeight: 800 - bottom - 48 })
  })

  // A web page is drawn over everything of the app's, so a toast under it can't be seen.
  const page = (left: number) => ({ top: 124, right: 1192, bottom: 792, left })
  const floating = { top: 52, right: 1184, bottom: 284, left: 864 }
  it.each([
    ['left of a page in the panel', [composer(760, 350, 480)], [page(768)], 444, 12, 296, 740],
    ['left of it and above the message box', [composer(760)], [page(768)], 444, 108, 296, 644],
    ['beside a page in the widest panel', [composer(332)], [page(332)], 880, 108, 296, 644],
    ['with its narrowest room left of a page', [], [page(296)], 916, 12, 272, 740],
    ['above a page with too little room to its left', [composer(94)], [page(102)], 12, 684, 296, 68],
    ['under the floating browser', [], [floating], 12, 12, 296, 496],
    ['left of the floating browser when a tall message box takes the room under it', [composer(1180, 350)], [floating], 348, 458, 296, 294]
  ] as const)('%s', (_name, boxes, pages, right, bottom, width, maxHeight) => {
    expect(placeToasts(window, boxes, pages)).toMatchObject({ right, bottom, width, maxHeight })
  })

  it('stays inside a window narrower than itself', () => {
    expect(placeToasts({ width: 280, height: 600 }, []).width).toBe(256)
  })
})

it('shows left of the web page on screen, and back in the corner once the page is gone', async () => {
  const viewport = document.createElement('div')
  viewport.className = 'native-browser-viewport'
  document.body.append(viewport)
  // jsdom lays nothing out: the page fills the right half, from under its toolbar to the bottom of the window.
  const { innerWidth: w, innerHeight: h } = window
  viewport.getBoundingClientRect = () => new DOMRect(w / 2, 124, w / 2 - 8, h - 132)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () => root.render(createElement(ToastHost)))
  await act(async () => { showToast({ message: 'report.pdf could not be saved' }) })
  const right = () => document.querySelector<HTMLElement>('.ui-toaster')!.style.right
  expect(right()).toBe(`${w / 2 + 12}px`)
  viewport.remove()
  await vi.waitFor(() => expect(right()).toBe('12px'))
  act(() => { root.unmount(); dismissToast() })
})

describe('what ends a toast', () => {
  let root: Root
  const cancelRemote = vi.fn(async () => undefined)
  let noticePending = true
  const request = vi.fn(async (method: string) => {
    if (method !== 'net.editor.ssh.status') noticePending = false
    return { noticePending, userConfig: '~/.ssh/config' }
  })
  const shown = () => [...document.querySelectorAll('.ui-toast')].map((toast) => toast.textContent)
  const press = (name: string) => act(async () => {
    const button = [...document.querySelectorAll<HTMLButtonElement>('.ui-toaster button')].find((item) => item.textContent === name || item.ariaLabel === name)
    expect(button, name).toBeDefined()
    button!.click()
  })
  const open = () => act(async () => {
    document.querySelector('.ui-toaster')!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
  })

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    noticePending = true
    ;(window as unknown as { mousse: unknown }).mousse = {
      platformRequest: { request },
      updates: {
        remoteToast: async () => ({ job: 'job-1', from: 'Agigo', installAt: Date.now() + 60_000, waiting: true }),
        onRemoteToast: () => () => undefined,
        cancelRemote
      }
    }
    root = createRoot(document.body.appendChild(document.createElement('div')))
    await act(async () => root.render(createElement('div', null,
      createElement(ToastHost), createElement(RemoteUpdateToast), createElement(EditorSshToast, { refreshKey: 1, opened: true }))))
  })

  afterEach(() => {
    act(() => { root.unmount(); dismissToast() })
    document.body.replaceChildren()
    delete (window as unknown as { mousse?: unknown }).mousse
    vi.useRealTimers()
  })

  const notices = [expect.stringContaining('Updating from Agigo'), expect.stringContaining('Added Mousse to ~/.ssh/config')]

  it('Clear all and newer toasts end only timed toasts, and cancel or acknowledge nothing', async () => {
    await act(async () => { for (let index = 0; index <= MAX_TOASTS; index++) showToast({ message: `Toast ${index}` }) })
    expect(shown()).toEqual([...notices, 'Toast 5', 'Toast 4', 'Toast 3', 'Toast 2', 'Toast 1'])
    await open()
    await press('Clear all')
    expect(shown()).toEqual(notices)
    expect(cancelRemote).not.toHaveBeenCalled()
    expect(request.mock.calls.map(([method]) => method)).not.toContain('net.editor.ssh.ack')
  })

  it('a timed toast waits while the stack is open; the editor notice keeps its own deadline', async () => {
    await act(async () => { showToast({ message: 'Path copied' }) })
    await open()
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.max(TOAST_MS, EDITOR_SSH_TOAST_MS) + 1) })
    expect(shown()).toEqual([notices[0], 'Path copied'])
    expect(request.mock.calls.filter(([method]) => method === 'net.editor.ssh.ack')).toHaveLength(1)
  })

  it('a toast that arrives while the window is already in the background waits for the person to come back', async () => {
    await press('Undo')
    await press('Cancel')
    expect(document.querySelector('.ui-toaster')).toBeNull()
    await act(async () => { window.dispatchEvent(new Event('blur')) })
    await act(async () => { showToast({ message: 'Path copied' }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_MS * 3) })
    expect(shown()).toEqual(['Path copied'])
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_MS - 1) })
    expect(shown()).toEqual(['Path copied'])
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(shown()).toEqual([])
  })

  it('only the owner’s own actions reach the job and the editor settings', async () => {
    await press('Undo')
    expect(request.mock.calls.map(([method]) => method)).toContain('net.editor.ssh.disable')
    await press('Cancel')
    expect(cancelRemote).toHaveBeenCalledWith('job-1')
    expect(shown()).toEqual([])
  })
})
