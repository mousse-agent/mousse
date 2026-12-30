// @vitest-environment jsdom
/** A linked video's preview in a window: what the composer asks and sends, and which sent messages show one. */
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TranscriptThread } from '../../src/renderer/chat/components/agent-elements/thread-images'
import { UserMessage } from '../../src/renderer/chat/components/agent-elements/user-message'
import { ChatComposer, type ChatComposerProps } from '../../src/renderer/components/ChatComposer'
import { LINK_SETTLES_MS } from '../../src/renderer/lib/linkPreviews'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
const request = vi.fn(async (_method: string, _params: unknown): Promise<unknown> => ({ preview: { site: 'youtube', title: 'A garden', author: 'Green Hands', seconds: 61, video: true } }))

beforeEach(() => {
  vi.useFakeTimers()
  request.mockClear()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request } }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  delete (window as unknown as { mousse?: unknown }).mousse
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const asked = () => request.mock.calls.filter(([method]) => method === 'links.preview').map(([, params]) => params)

/** A composer over one kept draft, as both chats have; returns what is in it when Send is pressed. */
function composer(initial: string, linkPreviews: boolean) {
  const kept = { draft: initial, sent: undefined as string | undefined, type: (_text: string) => {} }
  function Harness() {
    const [draft, setDraft] = useState(initial)
    const write = (value: string) => { kept.draft = value; setDraft(value) }
    kept.type = write
    const props: ChatComposerProps = {
      input: draft, onInputChange: write, linkPreviews, attachedFiles: [], onAttachedFilesChange: () => {}, voiceMessages: [], onVoiceMessagesChange: () => {},
      enabledSkills: [], onSend: () => { kept.sent = kept.draft }
    }
    return createElement(ChatComposer, props)
  }
  act(() => root.render(createElement(Harness)))
  return kept
}
const strip = () => host.querySelector('[role="group"][aria-label^="Link preview"]')
const send = () => act(() => { host.querySelector<HTMLButtonElement>('button[aria-label^="Send"]')!.click() })

it('asks about a pasted link once it is settled, and about nothing else of the draft', async () => {
  const kept = composer('my secret plan https://youtu.be/PasteLink_', true)
  await wait(LINK_SETTLES_MS - 1)
  act(() => kept.type('my secret plan https://youtu.be/PasteLink_1?si=me'))
  await wait(LINK_SETTLES_MS)
  expect(asked()).toEqual([{ url: 'https://www.youtube.com/watch?v=PasteLink_1' }])
  expect(strip()?.textContent).toContain('A garden')
  send()
  expect(kept.sent).toBe('my secret plan https://youtu.be/PasteLink_1?si=me')
})

it('sends a dismissed preview’s link so that no app shows one', async () => {
  const kept = composer('https://youtu.be/DismissMe_1', true)
  await wait(LINK_SETTLES_MS)
  act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="Remove preview"]')!.click() })
  expect(strip()).toBeNull()
  expect(kept.draft).toBe('https://youtu.be/DismissMe_1')
  send()
  expect(kept.sent).toBe('<https://youtu.be/DismissMe_1>')
})

it('asks nothing for a private thread’s draft', async () => {
  composer('https://youtu.be/PrivateOne1', false)
  await wait(LINK_SETTLES_MS * 2)
  expect(asked()).toEqual([])
})

const show = async (thread: Partial<Thread>, message: Partial<UIMessage>) => {
  const id = 'thread-1'
  act(() => useAppStore.setState({ threads: [{ id: 'root', localOnly: true }, { id, ...thread }] as Thread[] }))
  act(() => root.render(createElement(TranscriptThread.Provider, { value: id }, createElement(UserMessage, { message: { id: 'm1', role: 'user', ...message } as UIMessage }))))
  await wait(0)
}
const text = (value: string) => ({ parts: [{ type: 'text' as const, text: value }] })

it('shows a sent link as its preview, which opens the link as sent', async () => {
  await show({}, text('Tonight? https://youtu.be/SentLink__1?t=9'))
  expect(host.querySelector<HTMLAnchorElement>('a[aria-label="A garden, youtube.com"]')!.getAttribute('href')).toBe('https://youtu.be/SentLink__1?t=9')
  expect(host.querySelector('.chat-user-text')!.textContent).toBe('Tonight?')
  expect(host.textContent).toContain('Green Hands · 1:01')
})

it('asks nothing about the first message of a thread not listed yet, as a private thread’s new side chat is', async () => {
  await show({ id: 'another' }, text('https://youtu.be/PrivateSid1'))
  expect(asked()).toEqual([])
  act(() => useAppStore.setState({ threads: [{ id: 'thread-1' }] as Thread[] }))
  await wait(0)
  expect(asked()).toEqual([{ url: 'https://www.youtube.com/watch?v=PrivateSid1' }])
})

it.each([
  ['a private thread', { localOnly: true as const }],
  ['a subagent below a private thread', { lineage: { rootThreadId: 'root' } as Thread['lineage'] }]
])('asks nothing about a message of %s, whose link stays a link', async (_label, thread) => {
  await show(thread, text('https://youtu.be/PrivateMsg1'))
  expect(asked()).toEqual([])
  expect(host.querySelector('a')!.getAttribute('href')).toBe('https://youtu.be/PrivateMsg1')
})
