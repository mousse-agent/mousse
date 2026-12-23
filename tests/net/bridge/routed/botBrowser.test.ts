import { TabControls } from '../../../../src/mms/browser/TabControl'
import { afterEach, expect, it, vi } from 'vitest'
import { newId } from '../../../../src/shared/net'
import { BROWSER_HOST_MAX_FRAME_BYTES } from '../../../../src/shared/browserHostTransport'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'

afterEach(async () => { await cleanup() })

it('delivers a maximum-size browser picture across the real RPC link in order and stops after revocation', async () => {
  let allowed = true
  const data = Buffer.alloc(BROWSER_HOST_MAX_FRAME_BYTES, 42).toString('base64')
  const { f, bots } = await routedOwner({ bots: {
    reaches: () => allowed,
    browser: {
      controls: new TabControls(),
      input: vi.fn(),
      list: async () => [{ id: 'tab-a', threadId: 'home', title: 'Report', url: 'https://example.org/private',
        loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'agent', pageCount: 1 }],
      owns: (_botId, threadId) => threadId === 'home',
      capture: async (threadId, tabId) => ({ threadId, tabId, width: 1024, height: 768, documentVersion: 1, data, mimeType: 'image/jpeg' })
    }
  } })
  const chunks: unknown[] = []
  const read = () => f.caller().rpc('bots.browser.view', { botId: bots!.botId }, {
    id: newId('rpc'), deadlineMs: 10_000, onProgress: part => chunks.push(part)
  })
  const result = await read()
  expect(chunks.length).toBeGreaterThan(1)
  expect(result).toEqual({ tabs: [{ id: 'tab-a', title: 'Report' }], frame: {
    tabId: 'tab-a', width: 1024, height: 768, documentVersion: 1, mimeType: 'image/jpeg', parts: chunks.length
  } })
  expect(chunks.map((value, index) => {
    expect(value).toMatchObject({ part: index })
    return (value as { data: string }).data
  }).join('')).toBe(data)
  chunks.length = 0
  allowed = false
  await expect(read()).rejects.toMatchObject({ code: 'stream_unknown' })
  expect(chunks).toEqual([])
}, 20_000)

it('binds takeover to a live connection and rejects old frames after reconnect or navigation', async () => {
  const controls = new TabControls()
  let version = 1
  const input = vi.fn(async () => {})
  const { f, bots } = await routedOwner({ bots: {
    level: 'full',
    browser: {
      controls,
      input,
      list: async () => {
        const tabs = [{ id: 'a', threadId: 'home', documentVersion: version, url: '', title: 'Tab',
          loading: false, canGoBack: false, canGoForward: false }]
        controls.reconcile(tabs)
        return tabs
      },
      owns: (_, thread) => thread === 'home',
      capture: async (threadId, tabId) => ({ threadId, tabId, documentVersion: version,
        width: 20, height: 20, mimeType: 'image/jpeg', data: 'AAAA' })
    }
  } })
  const botId = bots!.botId
  const view = async () => {
    const result = await f.caller().rpc('bots.browser.view', { botId }, { id: newId('rpc'), deadlineMs: 5000 })
    return (result as { frame: { control: { epoch: number; held: boolean } } }).frame.control
  }
  const act = (op: string, epoch: number) => f.caller().rpc('bots.browser.control',
    { botId, tabId: 'a', op, epoch, documentVersion: 1 }, { id: newId('rpc'), deadlineMs: 5000 })
  const send = (epoch: number, text = 'hello') => f.caller().rpc('bots.browser.control',
    { botId, tabId: 'a', op: 'input', epoch, documentVersion: 1, input: { kind: 'text', text } },
    { id: newId('rpc'), deadlineMs: 5000 })
  const initial = await view()
  await expect(send(initial.epoch)).rejects.toMatchObject({ code: 'conflict' })
  expect(initial.held).toBe(false)
  await expect(act('take', initial.epoch)).resolves.toMatchObject({ held: true })
  const held = await view()
  expect(held.held).toBe(true)
  await expect(send(held.epoch, '')).rejects.toMatchObject({ code: 'bad_request' })
  await expect(send(held.epoch)).resolves.toEqual(held)
  expect(input).toHaveBeenCalledWith('home', 'a', 1, { kind: 'text', text: 'hello' }, expect.any(AbortSignal))
  await expect(act('release', initial.epoch)).rejects.toMatchObject({ code: 'conflict' })
  await f.reconnect()
  const fresh = await view()
  expect(fresh.held).toBe(false)
  await expect(send(held.epoch)).rejects.toMatchObject({ code: 'conflict' })
  expect(fresh.epoch).not.toBe(held.epoch)
  await expect(act('take', held.epoch)).rejects.toMatchObject({ code: 'conflict' })
  await act('take', fresh.epoch)
  await expect(act('release', (await view()).epoch)).resolves.toMatchObject({ held: false })
  const old = await view()
  await expect(send(old.epoch)).rejects.toMatchObject({ code: 'conflict' })
  await act('take', old.epoch)
  const beforeNavigation = await view()
  version++
  await expect(send(beforeNavigation.epoch)).rejects.toMatchObject({ code: 'conflict' })
  expect(input).toHaveBeenCalledTimes(1)
  await expect(act('take', old.epoch)).rejects.toMatchObject({ code: 'conflict' })
}, 30_000)
