/**
 * Where the keyboard is, on the local host contract between MMS and Electron main: a frame's page size and focus, an
 * input's focus check (text only) and the focus after it, and the `focus_changed` refusal. The bot browser rows of the
 * phone apps released before the native browser type only through these (`bots.browser.send` version 2).
 */
import { describe, expect, it } from 'vitest'
import {
  isValidBrowserHostErrorCode,
  parseBrowserHostDownstreamMessage,
  parseBrowserHostResult
} from '../src/shared/browserHostTransport'

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]).toString('base64')
const frame = { tabId: 'tab-a', threadId: 'home', documentVersion: 2, mimeType: 'image/jpeg', data: JPEG, width: 800, height: 600 }
const request = (params: Record<string, unknown>) => ({
  kind: 'request', hostSessionId: 'bh_abcdefgh12', requestId: 'br_abcdefgh12', op: 'sendInput',
  params: { threadId: 'home', tabId: 'tab-a', documentVersion: 2, ...params }
})

describe('focus on the browser host contract', () => {
  it('carries a frame’s page size and focus, and refuses malformed ones', () => {
    const parsed = parseBrowserHostResult({ frame: { ...frame, viewport: { width: 400, height: 300 }, focus: { kind: 'password', generation: 9 } } })
    expect(parsed?.result).toEqual({ frame: { ...frame, viewport: { width: 400, height: 300 }, focus: { kind: 'password', generation: 9 } } })
    expect(parseBrowserHostResult({ frame })?.result).toEqual({ frame })
    for (const bad of [
      { ...frame, focus: { kind: 'select', generation: 1 } },
      { ...frame, focus: { kind: 'text', generation: -1 } },
      { ...frame, focus: { kind: 'text', generation: 1, name: 'pass' } },
      { ...frame, viewport: { width: 0, height: 300 } }
    ]) expect(parseBrowserHostResult({ frame: bad })).toBeNull()
  })

  it('sends a focus check with text only, and answers the focus after an input', () => {
    expect(parseBrowserHostDownstreamMessage(request({ input: { kind: 'text', text: 'hi' }, focus: 9 }))).toMatchObject({ params: { focus: 9, input: { kind: 'text' } } })
    expect(parseBrowserHostDownstreamMessage(request({ input: { kind: 'click', x: 0.5, y: 0.5 }, focus: 9 }))).toBeNull()
    expect(parseBrowserHostDownstreamMessage(request({ input: { kind: 'text', text: 'hi' }, focus: 1.5 }))).toBeNull()
    expect(parseBrowserHostResult({ input: { tabId: 'tab-a', threadId: 'home', documentVersion: 2, focus: { kind: 'text', generation: 10 } } })?.result)
      .toEqual({ input: { tabId: 'tab-a', threadId: 'home', documentVersion: 2, focus: { kind: 'text', generation: 10 } } })
    expect(isValidBrowserHostErrorCode('focus_changed')).toBe(true)
  })

  it('sends a saved password with text only, named for one http(s) origin, and refuses it as sign_in_refused', () => {
    expect(parseBrowserHostDownstreamMessage(request({ input: { kind: 'text', text: 'pw' }, signIn: 'https://example.com' }))).toMatchObject({ params: { signIn: 'https://example.com' } })
    for (const bad of ['https://example.com/login', 'ftp://example.com', 'example.com', 'https://user@example.com'])
      expect(parseBrowserHostDownstreamMessage(request({ input: { kind: 'text', text: 'pw' }, signIn: bad }))).toBeNull()
    expect(parseBrowserHostDownstreamMessage(request({ input: { kind: 'key', key: 'Enter' }, signIn: 'https://example.com' }))).toBeNull()
    expect(isValidBrowserHostErrorCode('sign_in_refused')).toBe(true)
  })
})

describe('the key of where the keyboard is', () => {
  it('differs for a new document in the same frame host of another site, though its count starts again', async () => {
    const { focusKey } = await import('../src/main/browser/focusKey')
    const frame = { processId: 5, routingId: 6, count: 1 }
    expect(focusKey(3, { ...frame, doc: 'first' })).not.toBe(focusKey(3, { ...frame, doc: 'next-step' }))
    expect(focusKey(3, { ...frame, doc: 'first' })).toBe(focusKey(3, { ...frame, doc: 'first' }))
    expect(focusKey(3)).not.toBe(focusKey(3, { ...frame, doc: 'first' }))
  })
})
