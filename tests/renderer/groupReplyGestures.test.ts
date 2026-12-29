// @vitest-environment jsdom
/**
 * Replying to a part of a Group message, and to a whole one by double-click. What goes wrong silently: a quote sent cut
 * short, words of one conversation in the box of another, or a reply begun by a gesture that meant something else.
 * Inputs: a send that works, one that fails and is tried again; a box that is open, closed, or closed while the bar
 * shows; a double-click on words, beside them, on a control, after a drag, with a key, and where nobody can post.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat } from '../fixtures/groups/chat'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { GroupConversation } = await import('../../src/renderer/components/groups/GroupConversation')
const { SelectionReplyButton } = await import('../../src/renderer/components/SelectionReplyButton')
const { draftText } = await import('../../src/renderer/components/groups/groupMentions')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const SAID = 'The launch poster needs a much larger date, and the venue should be on its own line.'
const PART = 'a much larger date, and the venue should be on its own line.'
let host: HTMLElement
let root: Root
let profile = 0
const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 400, width: 400, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
const frames = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)))

function Window({ id }: { id: string }) {
  useProfileGroups(id, true)
  const view = useGroupsStore((s) => s.view)
  const chat = useGroupsStore((s) => s.chat)
  return createElement(Fragment, null,
    view && chat ? createElement('section', { className: 'chat-conversation' }, createElement(GroupConversation, { chat, view })) : null,
    createElement(SelectionReplyButton))
}
async function open() {
  const api = atlas()
  const sample = atlasChat(api, { messages: [{ messageId: 'm1', sequence: '1', memberId: 'sam', text: SAID }] })
  const bots = fakeBots()
  installPreload(bots, { platformRequest: { request: sample.request } })
  setBotsClient(bots.client)
  await act(async () => {
    const id = `gestures-${++profile}`
    useChatsStore.getState().activate(id)
    root.render(createElement(Window, { id }))
  })
  await act(() => vi.waitFor(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0)))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await act(() => vi.waitFor(() => expect(host.textContent).toContain(SAID)))
  transcript().getBoundingClientRect = () => rect(0, 500)
  row().getBoundingClientRect = () => rect(100, 140)
  return sample
}
const transcript = () => host.querySelector<HTMLElement>('.group-transcript')!
const row = () => host.querySelector<HTMLElement>('[data-message-id="m1"]')!
const words = () => row().querySelector<HTMLElement>('.group-message-text')!
const barButtons = () => [...document.querySelectorAll('.selection-actions button')].map((button) => button.getAttribute('aria-label'))
const draft = () => {
  const { chat, view } = useGroupsStore.getState()
  return draftText(chat!.store.getState().drafts.get(chat!.key(view!)) ?? '')
}
/** Selects `text`, which `inside` ends with. */
async function select(inside: Element, text: string) {
  const node = document.createTreeWalker(inside, NodeFilter.SHOW_TEXT).nextNode()!
  const range = document.createRange()
  range.setStart(node, node.textContent!.length - text.length)
  range.setEnd(node, node.textContent!.length)
  await act(async () => {
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
  await frames()
}
const replyToPart = async () => {
  await act(async () => document.querySelector<HTMLElement>('[aria-label="Reply to the selected text"]')!.click())
  await frames()
}
async function doubleClick(target: Element, { from = [20, 120], ...init }: MouseEventInit & { from?: [number, number] } = {}) {
  const at = { bubbles: true, cancelable: true, clientX: 20, clientY: 120, ...init }
  await act(async () => {
    target.dispatchEvent(new MouseEvent('mousedown', { ...at, clientX: from[0], clientY: from[1] }))
    target.dispatchEvent(new MouseEvent('dblclick', at))
  })
  await frames()
}

beforeEach(() => {
  Range.prototype.getClientRects = () => [rect(110, 130)] as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => rect(110, 130)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.getSelection()?.removeAllRanges()
  useGroupsStore.getState().activate(null)
  setBotsClient(null)
})

it('sends the whole of a selected part, also when the first send fails, and shows it as a quote', async () => {
  const sample = await open()
  sample.sending = 'fails'
  await select(words(), PART)
  expect(barButtons()).toEqual(['Read aloud', 'Reply to the selected text'])
  await replyToPart()
  // A short pill in the box: the words outside the selection are not in it, nor is the whole of the quote.
  const pill = draft().replace(/\u00a0/g, ' ')
  expect(pill).toContain('a much larger')
  expect(pill).not.toContain('launch poster')
  expect(pill).not.toContain(PART)
  const { chat, view } = useGroupsStore.getState()
  await act(async () => chat!.edit(view!, draft() + 'On it'))
  await act(async () => { await chat!.send(view!, draft()) })
  await act(() => vi.waitFor(() => expect(host.querySelector('.bot-not-sent')).not.toBeNull()))
  sample.sending = 'ok'
  await act(async () => [...host.querySelectorAll<HTMLElement>('.bot-not-sent button')].find((b) => b.textContent === 'Retry')!.click())
  await act(() => vi.waitFor(() => expect(sample.messages('atlas', 'design').at(-1)!.text).toBe(`> ${PART}\n\nOn it`)))
  expect(host.querySelector('.bot-you .sent-quote-text')?.textContent).toBe(PART)
})

/** A private conversation beside its channel, each with its box. */
function twoChats() {
  host.innerHTML = `<main>
    <section class="chat-conversation"><textarea class="composer-input" id="channel"></textarea></section>
    <section class="chat-conversation"><div data-quote-source><p>Only for you</p></div><textarea class="composer-input" id="private"></textarea></section>
  </main>`
  host.querySelector<HTMLElement>('[data-quote-source]')!.getBoundingClientRect = () => rect(0, 500)
  const bar = document.body.appendChild(document.createElement('div'))
  const barRoot = createRoot(bar)
  act(() => barRoot.render(createElement(SelectionReplyButton)))
  const quoted: string[] = []
  const listen = (event: Event) => quoted.push((event as CustomEvent<{ target: HTMLElement }>).detail.target.id)
  window.addEventListener('mousse:composer-quote', listen)
  return {
    quoted,
    box: host.querySelector<HTMLTextAreaElement>('#private')!,
    done() {
      window.removeEventListener('mousse:composer-quote', listen)
      act(() => barRoot.unmount())
      bar.remove()
    }
  }
}

it('never offers the box of the conversation beside it, also when its own closes while the bar shows', async () => {
  const chats = twoChats()
  try {
    const said = host.querySelector('p')!
    await select(said, 'for you')
    await replyToPart()
    expect(chats.quoted).toEqual(['private'])
    await select(said, 'for you')
    chats.box.disabled = true
    await replyToPart()
    expect(chats.quoted).toEqual(['private'])
    expect(barButtons()).toEqual(['Read aloud'])
    expect(window.getSelection()!.toString()).toBe('for you')
  } finally {
    chats.done()
  }
})

it.each<[string, () => Element, Parameters<typeof doubleClick>[1], boolean]>([
  ['on its words', words, {}, true],
  ['on the empty space at the side of the transcript', transcript, {}, true],
  ['on the empty space of no message', transcript, { clientY: 300, from: [20, 300] }, false],
  ['on one of its buttons', () => row().querySelector('.bot-message-actions button')!, {}, false],
  ['that ends a drag over words', words, { clientX: 90 }, false],
  ['with Shift, which extends the selection', words, { shiftKey: true }, false]
])('a double-click %s', async (_, target, init, replies) => {
  await open()
  await select(words(), 'line.')
  await doubleClick(target(), init)
  expect(draft()).toBe(replies ? `> Sam: ${SAID}\n\n` : '')
  // One or the other: the reply, or the selected word with its bar.
  expect(window.getSelection()!.toString()).toBe(replies ? '' : 'line.')
  expect(barButtons().length > 0).toBe(!replies)
})

it('a double-click keeps the word selected once only admins can post', async () => {
  await open()
  const { view } = useGroupsStore.getState()
  await act(async () => useGroupsStore.setState({ view: { ...view!, group: { ...view!.group, role: 'member' }, channel: { ...view!.channel, adminsOnly: true } } }))
  await select(words(), 'line.')
  await doubleClick(words())
  expect(draft()).toBe('')
  expect(window.getSelection()!.toString()).toBe('line.')
  expect(barButtons()).toEqual(['Read aloud'])
})
