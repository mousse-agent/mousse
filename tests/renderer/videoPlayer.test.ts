// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VideoPlayer } from '../../src/renderer/components/media/VideoPlayer'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

const render = (url: string | null | undefined) => act(() => root.render(createElement(VideoPlayer, { url, label: 'nav.mp4' })))
const video = () => host.querySelector<HTMLVideoElement>('video')
const status = () => host.querySelector('[role="status"]:not([aria-label])')?.textContent ?? null
const loaded = (width: number, height: number) => act(() => {
  Object.defineProperties(video()!, { videoWidth: { value: width, configurable: true }, videoHeight: { value: height, configurable: true } })
  video()!.dispatchEvent(new Event('loadedmetadata'))
})
const failed = (code: number | null) => act(() => {
  Object.defineProperty(video()!, 'error', { value: code === null ? null : { code }, configurable: true })
  video()!.dispatchEvent(new Event('error'))
})

describe('VideoPlayer', () => {
  it('shows the loader, not the player controls, until the video is ready', async () => {
    vi.useFakeTimers()
    await render(undefined)
    expect(video()).toBeNull()
    await act(async () => { vi.advanceTimersByTime(200) })
    expect(host.querySelector('[role="status"][aria-label="Loading nav.mp4"]')).not.toBeNull()

    await render('mousse-media://asset/1')
    expect(video()?.controls).toBe(false)
    await loaded(720, 68)
    expect(video()?.controls).toBe(true)
    expect(host.querySelector('[aria-label="Loading nav.mp4"]')).toBeNull()
    expect(status()).toBeNull()
  })

  // The player's MediaError code → what the person reads.
  it.each([
    [4, "This video's format or codec isn't supported here."],
    [3, "This video's codec can't be decoded here."],
    [2, 'This video stopped loading.'],
    [1, "This video can't be played here."],
    [null, "This video can't be played here."]
  ])('says why a video stopped (error code %s)', async (code, text) => {
    await render('mousse-media://asset/1')
    await failed(code)
    expect(video()).toBeNull()
    expect(status()).toBe(text)
  })

  it('says when the picture has no decoder, while its sound can still play', async () => {
    await render('mousse-media://asset/1')
    await loaded(0, 0)
    expect(video()?.controls).toBe(true)
    expect(status()).toBe("This video's picture uses a codec that isn't supported here.")
  })

  it('says the stream could not be opened, with the actions it is given', async () => {
    await act(() => root.render(createElement(VideoPlayer, {
      url: null,
      label: 'nav.mp4',
      actions: createElement('button', { type: 'button' }, 'Show in folder')
    })))
    expect(status()).toBe("This video can't be played here.")
    expect(host.querySelector('button')?.textContent).toBe('Show in folder')
  })

  it('starts over for another stream: a failure of the last one does not stick', async () => {
    await render('mousse-media://asset/1')
    await failed(4)
    await render('mousse-media://asset/2')
    expect(video()?.getAttribute('src')).toBe('mousse-media://asset/2')
    expect(video()?.controls).toBe(false)
    expect(status()).toBeNull()
  })

  it('tries a failed stream again when it comes back after another one', async () => {
    await render('mousse-media://asset/1')
    await failed(4)
    await render('mousse-media://asset/2')
    await render('mousse-media://asset/1')
    expect(video()?.getAttribute('src')).toBe('mousse-media://asset/1')
    expect(status()).toBeNull()
  })
})
