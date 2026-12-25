// @vitest-environment jsdom
/**
 * A picture in a reply of another computer's thread whose read failed because the call was lost on the way, while this
 * window shows that computer online: no turn to online follows, so the picture must come back without one.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useReplyImage, resetReplyImages } from '../../src/renderer/chat/components/agent-elements/remote-reply-images'
import { NO_COMPUTERS, useComputersStore } from '../../src/renderer/lib/computers'
import { newId } from '../../src/shared/net'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const node = newId('node')
const offline = Object.assign(new Error('offline'), { code: 'computer_offline' })
const png = { data: new Uint8Array([1]), mimeType: 'image/png', size: 1, mtimeMs: 1 }
let replyImage: ReturnType<typeof vi.fn>
let host: HTMLElement
let root: Root

const Picture = () => {
  const image = useReplyImage(`${node}:t1`, 'm1', '/work/chart.png')
  return createElement('p', null, image.step === 'failed' ? `failed ${image.reason}` : image.step)
}
const status = (kind: 'online' | 'offline') => useComputersStore.setState({ statuses: { [node]: { kind, revision: 1, since: 1 } as never } })
const openThread = () => act(async () => root.render(createElement(Picture)))
const leaveThread = () => act(async () => root.render(null))
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

beforeEach(() => {
  vi.useFakeTimers()
  URL.createObjectURL = () => 'blob:chart'
  URL.revokeObjectURL = () => undefined
  replyImage = vi.fn(async () => png)
  ;(window as unknown as { mousse: unknown }).mousse = { threads: { replyImage } }
  host = document.createElement('div')
  root = createRoot(host)
  status('online')
})
afterEach(async () => {
  await act(async () => root.unmount())
  resetReplyImages()
  useComputersStore.setState(NO_COMPUTERS)
  vi.useRealTimers()
})

it('is read again by itself when its computer is online', async () => {
  replyImage.mockRejectedValueOnce(offline)
  await openThread()
  await wait(10_000)
  expect(host.textContent).toBe('ready')
})

it('says its computer is offline at once when it is, and is not asked for again meanwhile', async () => {
  status('offline')
  replyImage.mockRejectedValue(offline)
  await openThread()
  await wait(60_000)
  expect(host.textContent).toBe('failed offline')
  expect(replyImage).toHaveBeenCalledTimes(1)
})

it('given up on, is read again when its thread is opened again', async () => {
  replyImage.mockRejectedValue(offline)
  await openThread()
  await wait(60_000)
  expect(host.textContent).toBe('failed offline')
  const asked = replyImage.mock.calls.length
  await wait(600_000)
  expect(replyImage).toHaveBeenCalledTimes(asked)
  await leaveThread()
  replyImage.mockResolvedValue(png)
  await openThread()
  await wait(0)
  expect(host.textContent).toBe('ready')
})
