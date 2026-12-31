// @vitest-environment jsdom
/**
 * Replying to a part of a Group message, and to a whole one by double-click. What goes wrong silently: a quote sent cut
 * short, words of one conversation in the box of another, or a reply begun by a gesture that meant something else.
 * Inputs: a send that works, one that fails and is tried again; a box that is open, closed, or closed while the bar
 * shows; a double-click on words, beside them, on a control, after a drag, with a key, and where nobody can post; a quote of a message that is there, said twice, renamed or gone.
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
const { GroupConversation, lastOwnWords, quotedMessage } = await import('../../src/renderer/components/groups/GroupConversation')
const { SelectionReplyButton } = await import('../../src/renderer/components/SelectionReplyButton')
const { draftReply, draftText } = await import('../../src/renderer/components/groups/groupMentions')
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
async function open(...more: { messageId: string; sequence: string; memberId: string; text: string }[]) {
  const api = atlas()
  const sample = atlasChat(api, { messages: [{ messageId: 'm1', sequence: '1', memberId: 'sam', text: SAID }, ...more] })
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
const replyingTo = () => {
  const { chat, view } = useGroupsStore.getState()
  return draftReply(chat!.store.getState().drafts.get(chat!.key(view!)))
}
async function doubleClick(target: Element, { from = [450, 120], ...init }: MouseEventInit & { from?: [number, number] } = {}) {
  const at = { bubbles: true, cancelable: true, clientX: 450, clientY: 120, ...init }
  act(() => {
    target.dispatchEvent(new MouseEvent('mousedown', { ...at, detail: 2, clientX: from[0], clientY: from[1] }))
    target.dispatchEvent(new MouseEvent('dblclick', { ...at, detail: 2 }))
  })
  await frames()
}

beforeEach(() => {
  for (const key of Object.keys(localStorage)) if (key.startsWith('mousse.keyHint.')) localStorage.removeItem(key)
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
  expect(host.querySelector('.is-own .sent-quote-text')?.textContent).toBe(PART)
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
  ['on its words', words, { clientX: 20, from: [20, 120] }, false],
  ['beside its words, where the browser selects the last one', words, {}, true],
  ['on the empty space at the side of the transcript', transcript, {}, true],
  ['on the empty space of no message', transcript, { clientY: 300, from: [450, 300] }, false],
  ['on one of its buttons', () => row().querySelector('.group-row-tools button')!, {}, false],
  ['that ends a drag', words, { from: [380, 120] }, false],
  ['with Shift, which extends the selection', words, { shiftKey: true }, false]
])('a double-click %s', async (_, target, init, replies) => {
  await open()
  await select(words(), 'line.')
  await doubleClick(target(), init)
  expect(replyingTo()).toEqual(replies ? { messageId: 'm1', sender: 'Sam', text: SAID } : undefined)
  expect(draft()).toBe('')
  // One or the other: the reply, or the selected word with its bar.
  expect(window.getSelection()!.toString()).toBe(replies ? '' : 'line.')
  expect(barButtons().length > 0).toBe(!replies)
})

it('a message with marks shows without them, is replied to without them, and is copied as written', async () => {
  const written = 'Use **draft_v2_final**,\nnot `v1`'
  const copied = vi.fn(async () => undefined)
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText: copied } }))
  try {
    await open({ messageId: 'm2', sequence: '2', memberId: 'sam', text: written })
    const second = host.querySelector<HTMLElement>('[data-message-id="m2"]')!
    expect(second.querySelector('.group-message-text')!.textContent).toBe('Use draft_v2_final,\nnot v1')
    await act(async () => second.querySelector<HTMLElement>('[aria-label^="Copy"]')!.click())
    expect(copied.mock.calls).toEqual([[written]])
    await act(async () => second.querySelector<HTMLElement>('[aria-label^="Reply"]')!.click())
    expect(replyingTo()).toEqual({ messageId: 'm2', sender: 'Sam', text: 'Use draft_v2_final, not v1' })
  } finally {
    vi.unstubAllGlobals()
  }
})

it('a double-click keeps the word selected once only admins can post', async () => {
  await open()
  const { view } = useGroupsStore.getState()
  await act(async () => useGroupsStore.setState({ view: { ...view!, group: { ...view!.group, role: 'member' }, channel: { ...view!.channel, adminsOnly: true } } }))
  await select(words(), 'line.')
  await doubleClick(words())
  expect(replyingTo()).toBeUndefined()
  expect(window.getSelection()!.toString()).toBe('line.')
  expect(barButtons()).toEqual(['Read aloud'])
})

const KEY = 'sk-E5SyntheticKeyForTestsOnly123456AAAAAAAAAAAAAAAA'
const hint = () => host.querySelector('.composer-key-hint')
const write = (text: string) => act(async () => {
  const { chat, view } = useGroupsStore.getState()
  chat!.edit(view!, text)
})
const pressHint = (name: string) => act(async () => [...hint()!.querySelectorAll('button')].find((b) => b.textContent === name)!.click())

it('warns of a key before other people read it, takes it out, or sends it when told to', async () => {
  const sample = await open()
  await write(`use ${KEY} please`)
  expect(hint()).not.toBeNull()
  await pressHint('Remove it')
  expect(draft()).toBe('use  please')
  expect(hint()).toBeNull()
  await write(KEY)
  await pressHint('Send as is')
  await act(() => vi.waitFor(() => expect(sample.messages('atlas', 'design').at(-1)!.text).toBe(KEY)))
  // Told once for the channel, which says nothing about a message to other readers.
  await write(`again ${KEY}`)
  expect(hint()).toBeNull()
  await act(async () => {
    const { chat, view } = useGroupsStore.getState()
    chat!.lock(view!, { memberIds: ['sam'], botIds: [] })
  })
  expect(hint()).not.toBeNull()
  expect(JSON.stringify({ ...localStorage })).not.toContain(KEY)
})

it('disables Send as is and keeps the key hint when a locked Group draft has no readers yet', async () => {
  for (const key of Object.keys(localStorage)) if (key.startsWith('mousse.keyHint.')) localStorage.removeItem(key)
  await open()
  await act(async () => {
    const { chat, view } = useGroupsStore.getState()
    chat!.lock(view!, { memberIds: [], botIds: [] })
  })
  await write(KEY)
  expect(hint()).not.toBeNull()
  const buttons = [...hint()!.querySelectorAll('button')]
  const sendAsIs = buttons.find((b) => b.textContent === 'Send as is')!
  const removeIt = buttons.find((b) => b.textContent === 'Remove it')!
  expect(sendAsIs.disabled).toBe(true)
  expect(removeIt.disabled).toBe(false)
  await act(async () => {
    sendAsIs.click()
    host.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  expect(hint()).not.toBeNull()
  expect(Object.keys(localStorage).some((key) => key.startsWith('mousse.keyHint.'))).toBe(false)
  await act(async () => {
    const { chat, view } = useGroupsStore.getState()
    chat!.lock(view!, undefined)
  })
  expect(hint()).not.toBeNull()
  expect([...hint()!.querySelectorAll('button')].find((b) => b.textContent === 'Send as is')!.disabled).toBe(false)
})

const people = { members: [{ memberId: 'sam', name: 'Sam', role: 'member' as const }, { memberId: 'lee', name: 'Lee', role: 'member' as const }], bots: [] }
const said = (messageId: string, memberId: string, text: string) => ({ messageId, sequence: messageId.slice(1), memberId, text })
const log = [said('m1', 'sam', 'Yes, the tall\none'), said('m2', 'lee', 'Yes, the tall one'), said('m3', 'sam', '> Lee: Yes, the tall one\n\nGood'), said('m4', 'lee', 'The **red** one:\n\n- by _Friday_')]
it.each<[string, string, string | undefined]>([
  ['the sender it names, not the nearest who said the same', 'Sam: Yes, the tall one', 'm1'],
  ['the nearest that has a selected part', 'the tall one', 'm2'],
  ['a long one by its opening', 'Lee: Yes, the…', 'm2'],
  ['a sender who has another name now', 'Leonie: Yes, the tall one', 'm2'],
  ['words of its own, not those it quotes itself', 'Good', 'm3'],
  ['one with marks, quoted without them', 'Lee: The red one: by Friday', 'm4'],
  ['one with marks, quoted with them by an older app', 'Lee: The **red** one: - by _Friday_', 'm4'],
  ['one that is gone', 'Sam: Which crane?', undefined]
])('a sent quote leads to %s', (_, quote, id) => {
  expect(quotedMessage(quote, log, people)?.messageId).toBe(id)
})

it('Up brings back the person’s own last words, without a quote or what Mousse wrote for them', () => {
  const offer = `[mousse:transfer:offer:v1] ${JSON.stringify({ transferId: 'a'.repeat(32), successorId: 'b'.repeat(32), revision: '1', expires: 1 })}`
  expect(lastOwnWords([...log, said('m5', 'sam', offer), said('m6', 'lee', 'Mine')], [], 'sam')).toBe('Good')
  expect(lastOwnWords(log, [], 'jo')).toBeUndefined()
})
