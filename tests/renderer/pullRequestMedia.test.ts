// @vitest-environment jsdom
/**
 * The images and videos of a remark, mounted: what is on screen when a signed address ends, when the page is read again,
 * when motion is off, and after a click. A document here loads nothing, so each load and failure is told to it. Also a
 * text that can't be drawn at all.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PullRequestMarkdown } from '../../src/renderer/components/PullRequestMarkdown'
import { RemarkMediaProvider } from '../../src/renderer/components/PullRequestMedia'
import { setAnimationSpeed } from '../../src/renderer/lib/motion'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let serial = 0
const onRefresh = vi.fn()
const open = vi.fn()

/** An attachment of its own for each test, as what was loaded is remembered. */
const attachment = () => {
  const id = `40790887-169c-48e5-9c76-${String(++serial).padStart(12, '0')}`
  const signed = (type: string, name: string, seconds: number) => {
    const token = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url')
    return `https://private-user-images.githubusercontent.com/5/74-${id}.${type}?jwt=${name}.${token}.x`
  }
  return { address: `https://github.com/user-attachments/assets/${id}`, signed }
}
const draw = (text: string, copies: Record<string, string>) => act(async () => {
  const render = (refreshing: boolean) => root.render(
    createElement(RemarkMediaProvider, { copies, refreshing, onRefresh, children: createElement(PullRequestMarkdown, { text }) })
  )
  // Until the next `draw` the page is being read, as the panel says at once.
  onRefresh.mockImplementation(() => render(true))
  render(false)
})
const media = <T extends HTMLElement = HTMLImageElement>(tag = 'img') => host.querySelector<T>(tag)
const tell = (element: Element, event: string, sizes: Record<string, number> = {}) => act(async () => {
  for (const [name, value] of Object.entries(sizes)) Object.defineProperty(element, name, { value, configurable: true })
  element.dispatchEvent(new Event(event))
})
const press = (name: string) => act(async () => document.querySelector<HTMLElement>(`[aria-label="${name}"]`)!.click())

beforeEach(() => {
  vi.stubGlobal('open', open)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setAnimationSpeed('normal')
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('asks for a new address when a signed one has ended, and shows the image from it', async () => {
  const { address, signed } = attachment()
  await draw(`![shot](${address})`, { [address]: signed('png', 'old', -1) })
  await tell(media()!, 'error')
  expect(onRefresh).toHaveBeenCalledTimes(1)
  // The page is being read: nothing says the image is gone.
  expect(host.textContent).not.toContain('unavailable')
  const next = signed('png', 'new', 300)
  await draw(`![shot](${address})`, { [address]: next })
  expect(media()!.src).toBe(next)
  // That one fails while it is good, so there is nothing to read again for.
  await tell(media()!, 'error')
  expect(onRefresh).toHaveBeenCalledTimes(1)
  expect(host.textContent).toBe('Image: shot · Preview unavailable · Open image in browser')
  expect(host.querySelector('a')!.href).toBe(address)
})

it('keeps an image it has loaded when the page is read again', async () => {
  const { address, signed } = attachment()
  const first = signed('png', 'first', 300)
  await draw(`![shot](${address})`, { [address]: first })
  await tell(media()!, 'load', { naturalWidth: 640, naturalHeight: 480 })
  await draw(`![shot](${address})`, { [address]: signed('png', 'second', 300) })
  expect(media()!.src).toBe(first)
})

it('opens an image in the preview, with the page’s others a step away and its lasting address for the browser', async () => {
  const [one, two] = [attachment(), attachment()]
  await draw(`![one](${one.address})\n\n[![linked](https://raw.githubusercontent.com/o/r/a.png)](https://example.test/a) ![badge](https://raw.githubusercontent.com/o/r/b.svg)\n\n![two](${two.address})`, { [one.address]: one.signed('png', 'a', 300), [two.address]: two.signed('gif', 'b', 300) })
  await press('Open image: one')
  const preview = document.querySelector('[role="dialog"]')!
  // Neither one in a link nor a badge is a picture to step to.
  expect(preview.textContent).toContain('1 / 2')
  await press('Next image (→)')
  expect(preview.querySelector('img')!.src).toContain('.gif?jwt=b')
  await act(async () => [...document.querySelectorAll('button')].find((button) => button.textContent === 'Open in browser')!.click())
  expect(open).toHaveBeenCalledWith(two.address, '_blank', 'noopener,noreferrer')
})

it('moves a GIF until it is paused, and starts none while motion is off', async () => {
  for (const speed of ['normal', 'off'] as const) {
    setAnimationSpeed(speed)
    const { address, signed } = attachment()
    await draw(`![demo](${address})`, { [address]: signed('gif', 'a', 300) })
    await tell(media()!, 'load', { naturalWidth: 640, naturalHeight: 480 })
    const stopped = () => 'stopped' in media()!.dataset && host.querySelector('canvas') !== null
    expect(stopped()).toBe(speed === 'off')
    await press(speed === 'off' ? 'Play GIF' : 'Pause GIF')
    expect(stopped()).toBe(speed !== 'off')
  }
})

it('goes on with a video where it was when its address ended', async () => {
  const { address, signed } = attachment()
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  await draw(address, { [address]: signed('mp4', 'old', -1) })
  const video = media<HTMLVideoElement>('video')!
  await tell(video, 'loadedmetadata', { videoWidth: 1920, videoHeight: 1080 })
  video.currentTime = 12
  Object.defineProperty(video, 'paused', { value: false, configurable: true })
  await tell(video, 'error')
  const next = signed('mp4', 'new', 300)
  await draw(address, { [address]: next })
  expect(media<HTMLVideoElement>('video')).toBe(video)
  expect(video.src).toBe(next)
  video.currentTime = 0
  await tell(video, 'loadedmetadata')
  expect(video.currentTime).toBe(12)
  expect(play).toHaveBeenCalledTimes(1)
})

it('says a video can’t be played when the app has no decoder for its picture', async () => {
  const { address, signed } = attachment()
  await draw(address, { [address]: signed('mov', 'a', 300) })
  await tell(media('video')!, 'loadedmetadata', { videoWidth: 0, videoHeight: 0 })
  expect(host.textContent).toBe('Video · Can’t be played here · Open video in browser')
  expect(host.querySelector('a')!.href).toBe(address)
  expect(onRefresh).not.toHaveBeenCalled()
})

it('shows a text it can’t read as it was typed', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const text = `${'<div>'.repeat(5_000)}Kept`
  await draw(text, {})
  expect(host.textContent).toBe(text)
})
