/**
 * The chat's preview picture of a bot's in-app tab is the page's own (`Page.captureScreenshot`; a webview's
 * `capturePage` comes back black). It uses the debugger a session of the tab holds, or borrows one for the picture
 * alone, which never stands in a session's way: the debugger reads as free, and a session attaching takes it over.
 */
import { describe, expect, it, vi } from 'vitest'

/** The pixels the last picture was made of (BGRA, premultiplied), as JPEG gets them. */
let flattened: number[] = []
let cropped: { x: number; y: number; width: number; height: number } | undefined
vi.mock('electron', () => ({
  session: {}, BrowserWindow: {},
  nativeImage: {
    createFromBuffer: (buffer: Buffer) => {
      // `tall`: a page twice as high as wide (a side panel's tab); otherwise half as high.
      const image = (width: number, height = buffer.toString() === 'tall' ? width * 2 : width / 2): Record<string, unknown> => ({
        isEmpty: () => buffer.length === 0, getSize: () => ({ width, height }),
        resize: ({ width: to }: { width: number }) => image(to, height * to / width),
        crop: (rect: { x: number; y: number; width: number; height: number }) => { cropped = rect; return image(rect.width, rect.height) },
        // A see-through pixel (a page with no background), a half see-through grey one, and a solid black one.
        toBitmap: () => Buffer.from([0, 0, 0, 0, 64, 64, 64, 128, 0, 0, 0, 255])
      })
      return image(1000)
    },
    createFromBitmap: (pixels: Buffer, { width }: { width: number }) => {
      flattened = [...pixels]
      return { toJPEG: () => Buffer.from(`jpeg-${width}`) }
    }
  }
}))
import { captureGuestThumbnail, wrapElectronWebContents } from '../src/main/browser/automation/electronGuest'

/** A guest's debugger; `answer` settles the next picture asked for, and `detach` fails the one waiting. */
function guest() {
  let attached = false
  const calls: string[] = []
  let answer: ((data: string) => void) | undefined
  let fail: ((error: Error) => void) | undefined
  const debuggerRef = {
    isAttached: () => attached,
    attach: () => { if (attached) throw new Error('already attached'); attached = true; calls.push('attach') },
    detach: () => { attached = false; calls.push('detach'); fail?.(new Error('detached')) },
    sendCommand: vi.fn((method: string) => new Promise<unknown>((resolve, reject) => {
      calls.push(method)
      answer = (data) => resolve({ data })
      fail = reject
    })),
    on: () => {}, off: () => {}
  }
  const contents = { id: 3, isDestroyed: () => false, debugger: debuggerRef }
  return { contents, calls, answer: (data: string) => answer!(data), attach: () => { attached = true } }
}

describe("the picture of a bot's tab", () => {
  it('borrows a free debugger for the picture alone, scaled down, and lets it go', async () => {
    const tab = guest()
    const picture = captureGuestThumbnail(tab.contents as never, 480, 2_000)
    await Promise.resolve()
    tab.answer(Buffer.from('page').toString('base64'))
    expect(await picture).toEqual({ data: Buffer.from('jpeg-480').toString('base64'), width: 480, height: 240 })
    expect(tab.calls).toEqual(['attach', 'Page.captureScreenshot', 'detach'])
    // Laid on white, as a browser draws a page with no background: never black.
    expect(flattened).toEqual([255, 255, 255, 255, 191, 191, 191, 255, 0, 0, 0, 255])
  })

  it("shows the top of a tall, narrow tab, as wide as the preview's frame", async () => {
    const tab = guest()
    const picture = captureGuestThumbnail(tab.contents as never, 480, 2_000)
    await Promise.resolve()
    tab.answer(Buffer.from('tall').toString('base64'))
    expect(await picture).toMatchObject({ width: 480, height: 300 })
    expect(cropped).toEqual({ x: 0, y: 0, width: 480, height: 300 })
  })

  it("uses a session's debugger as it is, and never detaches it", async () => {
    const tab = guest()
    tab.attach()
    const picture = captureGuestThumbnail(tab.contents as never, 480, 2_000)
    await Promise.resolve()
    tab.answer(Buffer.from('page').toString('base64'))
    expect(await picture).not.toBeNull()
    expect(tab.calls).toEqual(['Page.captureScreenshot'])
  })

  it('gives way to a session attaching meanwhile: the session gets the debugger, the picture is given up', async () => {
    const tab = guest()
    const picture = captureGuestThumbnail(tab.contents as never, 480, 2_000)
    await Promise.resolve()
    const handle = wrapElectronWebContents(tab.contents as never)
    expect(handle.debugger.isAttached()).toBe(false)
    handle.debugger.attach('1.3')
    expect(await picture).toBeNull()
    expect(tab.calls).toEqual(['attach', 'Page.captureScreenshot', 'detach', 'attach'])
    expect(handle.debugger.isAttached()).toBe(true)
  })

  it('a tab out of sight gives none: the picture that never comes is given up, and the debugger let go', async () => {
    vi.useFakeTimers()
    try {
      const tab = guest()
      const picture = captureGuestThumbnail(tab.contents as never, 480, 2_000)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await picture).toBeNull()
      expect(tab.calls).toEqual(['attach', 'Page.captureScreenshot', 'detach'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('holds background painting and requests a frame while capturing, then restores throttling', async () => {
    const tab = guest()
    const events: string[] = []
    const contents = {
      ...tab.contents,
      setBackgroundThrottling: (on: boolean) => { events.push(`throttle:${on}`) },
      invalidate: () => { events.push('invalidate') }
    }
    const picture = captureGuestThumbnail(contents as never, 480, 2_000)
    await Promise.resolve()
    expect(events).toEqual(['throttle:false', 'invalidate'])
    tab.answer(Buffer.from('page').toString('base64'))
    expect(await picture).not.toBeNull()
    expect(events).toEqual(['throttle:false', 'invalidate', 'throttle:true'])
  })
})
