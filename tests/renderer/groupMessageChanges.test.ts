// @vitest-environment jsdom
/**
 * Changing and removing a message of a Group channel. What goes wrong silently: words that are lost, or that replace
 * others nobody saw; a message that looks gone and is not; a button for what the Group would refuse; an edit of the
 * wrong message.
 * Inputs: my message, somebody else's, my bot's; as a member and as the owner; with and without replies, in the channel
 * and among replies; saved, waiting, refused; changed or removed elsewhere before, while and after the box is open.
 */
import { createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GroupMessage } from '../../src/shared/groupMessages'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat, type SampleMessage } from '../fixtures/groups/chat'
import { fakeBots, installPreload } from './fakeBotsClient'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { ChatsSidebar } = await import('../../src/renderer/components/chats/ChatsSidebar')
const { ToastHost } = await import('../../src/renderer/components/ui/Toast')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { openReplies } = await import('../../src/renderer/stores/groupReplies')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')
const { wordsDraft } = await import('../../src/renderer/components/groups/groupMentions')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, sample: ReturnType<typeof atlasChat>
let profile = 0
const until = (check: () => void) => act(() => vi.waitFor(check, { timeout: 3000, interval: 10 }))
const settle = (ms = 30) => act(() => new Promise((resolve) => setTimeout(resolve, ms)))
const words = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, ' ').trim()

/** Jo wrote `mine`, and `asked`, which Lee replied to. */
const TALK: SampleMessage[] = [
  { messageId: 'mine', memberId: 'jo', text: 'Meet at noon' },
  { messageId: 'theirs', memberId: 'sam', text: 'Fine by me' },
  { messageId: 'asked', memberId: 'jo', text: 'Who brings the keys?' },
  { messageId: 'reply', memberId: 'lee', text: 'I do', parentId: 'asked' },
  { messageId: 'last', memberId: 'lee', text: 'See you' }
]
async function open({ messages = TALK, role, bots = [] }: { messages?: SampleMessage[]; role?: 'member'; bots?: { botId: string; name: string; ownerMemberId: string }[] } = {}) {
  const api = atlas()
  sample = atlasChat(api, { messages })
  sample.keeping = 'ok'
  if (role) Object.assign(api.group, { role, members: api.group.members.map((one) => ({ ...one, role: one.memberId === 'lee' ? 'owner' : 'member' })) })
  api.group.bots = bots as never
  for (const channel of api.group.channels) channel.botIds = bots.map((bot) => bot.botId)
  const fake = fakeBots()
  installPreload(fake, { platformRequest: { request: (method: string, input: never) => sample.request(method, input) }, chats: sample.chats } as never)
  setBotsClient(fake.client)
  await start()
}
/** The app with a window of its own, over what this computer keeps. */
async function start() {
  const id = (sample.profileId = `changes-${++profile}`)
  const Window = () => (useProfileGroups(id, true), createElement(Fragment, null, createElement(ChatsSidebar), createElement(ChatWorkspace), createElement(ToastHost)))
  await act(async () => {
    useChatsStore.getState().activate(id)
    root.render(createElement(Window))
  })
  await until(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await until(() => expect(says().length).toBeGreaterThan(0))
  await settle()
}
const panel = () => host.querySelector<HTMLElement>('.group-replies-panel')
const channel = () => host.querySelector<HTMLElement>('.group-workspace > .group-conversation')!
/** What each row says: a message, its words with "(edited)", or that one was removed. */
const says = (place: Element | null = channel()) => [...(place?.querySelectorAll('.group-transcript > .group-row :is(.group-message-text, .group-removed)') ?? [])].map((text) => words(text))
const row = (id: string, place: Element | null = channel()) => place!.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!
const click = (element: Element | null | undefined) => act(async () => (element as HTMLElement).click())
const control = (label: string, place: Element | null = document.body) => [...(place?.querySelectorAll('button') ?? [])].find((b) => (b.getAttribute('aria-label') ?? words(b)) === label)
/** What the button of a row offers. Nothing without one. */
const offers = async (id: string, place?: Element | null) => {
  const more = control('More', row(id, place))
  if (!more) return []
  await click(more)
  return [...document.querySelectorAll('[role="menuitem"]')].map((item) => words(item))
}
const choose = async (id: string, what: string, place?: Element | null) => {
  await offers(id, place)
  await click([...document.querySelectorAll('[role="menuitem"]')].find((item) => words(item)!.startsWith(what)))
}
const key = (on: Element, name: string) => act(async () => void on.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })))
const editor = (id = 'mine', place?: Element | null) => row(id, place).querySelector<HTMLTextAreaElement>('.group-row-editor textarea')
const box = (place: Element | null = channel()) => place!.querySelector<HTMLTextAreaElement>(':scope > .group-input-area textarea, :scope > section > .group-input-area textarea')!
const type = (field: HTMLTextAreaElement | null, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
    field!.dispatchEvent(new Event('input', { bubbles: true }))
  })
const save = async (value: string, id = 'mine', place?: Element | null) => {
  await choose(id, 'Edit', place)
  await type(editor(id, place), value)
  await key(editor(id, place)!, 'Enter')
}
/** What the Group's server has. */
const there = (messageId: string) => (sample.world.ask('jo', 'groups.messages.get', { groupId: 'atlas', channelId: 'design', messageIds: [messageId] }) as { messages: GroupMessage[] }).messages[0]!
const elsewhere = (method: string, messageId: string, more: object = {}, who = 'jo') =>
  act(async () => void sample.world.ask(who, method, { groupId: 'atlas', channelId: 'design', messageId, opId: Math.random().toString(16).slice(2).padStart(32, '0'), createdAt: Date.now(), ...more }))
const editElsewhere = (messageId: string, text: string) => elsewhere('groups.messages.edit', messageId, { seen: there(messageId).version, text, mentions: [] }, there(messageId).memberId)

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  sample.changes.close()
  openReplies(undefined)
  host.remove()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

it('changes my message where it stands, at once and by the keyboard', async () => {
  await open()
  sample.changing = 'waits'
  row('mine').focus()
  await key(row('mine'), 'e')
  expect(editor()!.value).toBe('Meet at noon')
  expect(document.activeElement).toBe(editor())
  await type(editor(), 'Meet at one')
  await key(editor()!, 'Enter')
  // Before the server has it, with the clock of what is on its way.
  expect(says()[0]).toBe('Meet at one(edited)')
  expect(row('mine').querySelector('.bot-bubble-sending')).not.toBeNull()
  expect(document.activeElement).toBe(row('mine'))
  expect(there('mine').text).toBe('Meet at noon')
  await until(() => expect(sample.release()).toBeUndefined())
  await until(() => expect(row('mine').querySelector('.bot-bubble-sending')).toBeNull())
  expect(there('mine').text).toBe('Meet at one')
  expect(says()).toEqual(['Meet at one(edited)', 'Fine by me', 'Who brings the keys?', 'See you'])
})

it('leaves a message as it was on Escape, and sends nothing when nothing was changed', async () => {
  await open()
  await choose('mine', 'Edit')
  await type(editor(), 'Meet at one')
  await key(editor()!, 'Escape')
  expect(editor()).toBeNull()
  await choose('mine', 'Edit')
  expect(editor()!.value).toBe('Meet at noon')
  await key(editor()!, 'Enter')
  await settle()
  expect(says()[0]).toBe('Meet at noon')
  expect(there('mine').version).toBe('0')
})

const OWL = { botId: 'owl', name: 'Owl', ownerMemberId: 'jo' }
it.each<[string, string, 'member' | undefined, string[]]>([
  ['my own message', 'mine', 'member', ['EditE', 'Delete for everyone']],
  ['what my bot said', 'bot', 'member', ['Delete for everyone']],
  ['what somebody else wrote', 'theirs', 'member', []],
  ['what somebody else wrote, as an admin', 'theirs', undefined, ['Delete for everyone']]
])('offers for %s only what the Group would do', async (_what, id, role, expected) => {
  await open({ role, bots: [OWL], messages: [...TALK, { messageId: 'bot', memberId: 'jo', botId: 'owl', text: 'Done' }] })
  expect(await offers(id)).toEqual(expected)
})

it('shows what another device wrote while the box is open, and puts nothing over it before I saw it', async () => {
  await open()
  await choose('mine', 'Edit')
  await type(editor(), 'Meet at one')
  await editElsewhere('mine', 'Meet at two')
  await until(() => expect(says()[0]).toBe('Meet at two(edited)'))
  expect(editor()!.value).toBe('Meet at one')
  expect(words(row('mine'))).toContain('The message was changed meanwhile.')
  // This press was on its way when those words came.
  await key(editor()!, 'Enter')
  expect(editor()).not.toBeNull()
  await settle(750)
  await key(editor()!, 'Enter')
  await until(() => expect(there('mine').text).toBe('Meet at one'))
  expect(editor()).toBeNull()
})

it('gives my words back when another device was faster, and leaves the keyboard where it is', async () => {
  await open()
  sample.changing = 'waits'
  await save('Meet at one')
  await editElsewhere('mine', 'Meet at two')
  box().focus()
  await act(async () => sample.release())
  await until(() => expect(editor()?.value).toBe('Meet at one'))
  expect(says()[0]).toBe('Meet at two(edited)')
  expect(there('mine').text).toBe('Meet at two')
  expect(document.activeElement).toBe(box())
  // Let go of, nothing of it is kept.
  await key(editor()!, 'Escape')
  await settle()
  expect(sample.changes.list('jo').filter((one) => one.state === 'refused')).toEqual([])
})

it('says at a message that a change was not saved, with my words, and saves it when asked again', async () => {
  await open()
  sample.changing = 'invalid_request'
  await save('Meet at one')
  await until(() => expect(words(row('mine'))).toContain('This change was not saved.'))
  expect(editor()!.value).toBe('Meet at one')
  sample.changing = 'ok'
  await key(editor()!, 'Enter')
  await until(() => expect(there('mine').text).toBe('Meet at one'))
})

it('keeps what I was writing when the message goes meanwhile, and puts it into the box', async () => {
  await open()
  await choose('mine', 'Edit')
  await type(editor(), 'Meet at one')
  await elsewhere('groups.messages.remove', 'mine')
  await until(() => expect(row('mine')).toBeNull())
  expect(words(channel())).toContain('The message you were changing was removed.')
  await click(control('Write it again'))
  expect(box().value).toBe('Meet at one')
  expect(words(channel())).not.toContain('The message you were changing')
})

it('removes my message for everyone at once, and gives me its words back', async () => {
  await open({ bots: [OWL], messages: [{ messageId: 'mine', memberId: 'jo', text: 'Ask @Owl at noon', mentions: ['owl'] }, ...TALK.slice(1)] })
  sample.changing = 'waits'
  await choose('mine', 'Delete')
  expect(says()[0]).toBe('You removed a messageWrite it again')
  await settle()
  await act(async () => sample.release())
  await until(() => expect(there('mine')).toMatchObject({ text: '', removed: { by: 'jo' } }))
  await click(control('Write it again'))
  expect(box().value).toBe('Ask @Owl at noon')
  // The bot is asked again, not only named.
  expect(words(channel().querySelector('.group-composer-notices'))).toContain('Mentioning @Owl')
  expect(says()[0]).toBe('Fine by me')
})

it('shows nothing of a removed message but its place, where others replied', async () => {
  await open()
  await elsewhere('groups.messages.remove', 'theirs', {}, 'sam')
  await elsewhere('groups.messages.remove', 'asked')
  await until(() => expect(says()).toEqual(['Meet at noon', 'You removed a message', 'See you']))
  await click(row('asked').querySelector('.group-replies-line'))
  await until(() => expect(says(panel())).toEqual(['You removed a message', 'I do']))
})

it('goes on showing a message as removed after a restart, while the server still has it', async () => {
  await open()
  sample.changing = 'waits'
  await choose('mine', 'Delete')
  await settle()
  await act(async () => root.unmount())
  root = createRoot(host)
  await start()
  // Its words are not kept anywhere, so there is nothing to write again.
  await until(() => expect(says()[0]).toBe('You removed a message'))
  expect(row('mine').querySelector('[aria-label="Others can still see it"]')).not.toBeNull()
  await act(async () => sample.release())
  await until(() => expect(says()[0]).toBe('Fine by me'))
})

it('says that a bot named in a change is not asked', async () => {
  await open({ bots: [OWL], messages: [{ messageId: 'mine', memberId: 'jo', text: 'At noon @Owl', mentions: ['owl'] }, { messageId: 'plain', memberId: 'jo', text: 'At noon @Owl' }] })
  await choose('mine', 'Edit')
  expect(words(row('mine'))).not.toContain('A bot')
  await key(editor()!, 'Escape')
  await choose('plain', 'Edit')
  await type(editor('plain'), 'At one @ow')
  await key(editor('plain')!, 'Enter')
  expect(editor('plain')!.value).toBe('At one @Owl ')
  expect(words(row('plain'))).toContain('A bot does not answer an edited message.')
})

it('brings a message back that could not be removed, and says so', async () => {
  await open()
  sample.changing = 'access_denied'
  await choose('mine', 'Delete')
  await until(() => expect(says()[0]).toBe('Meet at noon'))
  expect(words(document.body)).toContain('The message could not be deleted. It is still there for everyone.')
  expect(sample.changes.list('jo')).toEqual([])
})

it('puts a reply that was removed back into the box of its replies', async () => {
  await open({ messages: [...TALK, { messageId: 'my-reply', memberId: 'jo', text: 'So do I', parentId: 'asked' }] })
  await click(row('asked').querySelector('.group-replies-line'))
  await until(() => expect(says(panel())).toContain('So do I'))
  await choose('my-reply', 'Delete', panel())
  await click(control('Write it again', panel()))
  expect(box(panel()).value).toBe('So do I')
  expect(box().value).toBe('')
})

it('opens my last message with Up in an empty box, and never the one before one on its way', async () => {
  await open()
  box().focus()
  await key(box(), 'ArrowUp')
  await until(() => expect(document.activeElement).toBe(editor('asked')))
  await key(editor('asked')!, 'Escape')
  expect(document.activeElement).toBe(box())
  sample.sending = 'waits'
  await type(box(), 'And the lamp?')
  await key(box(), 'Enter')
  await until(() => expect(says().at(-1)).toBe('And the lamp?'))
  await key(box(), 'ArrowUp')
  await settle()
  expect(host.querySelector('.group-row-editor')).toBeNull()
})

it('shows a message that was changed twelve times once, and counts it once', async () => {
  await open({ messages: TALK.slice(0, 2) })
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  await settle()
  await act(async () => void sample.say('sam', 'Version 0'))
  for (let n = 1; n <= 12; n++) await editElsewhere('said-1', 'Version ' + n)
  await until(() => expect(words(host.querySelector('.bot-row-unread'))).toBe('1'))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await until(() => expect(says().filter((one) => one!.startsWith('Version'))).toEqual(['Version 12(edited)']))
})

it('picks the bots a message names where their names stand', () => {
  const bots = [{ botId: 'ann', name: 'Ann' }, { botId: 'lee', name: 'Ann Lee' }, { botId: 'bo', name: 'Bo' }]
  expect(wordsDraft({ text: '@Ann Lee and @Ann, not @Bob', mentions: ['ann', 'lee', 'bo'] }, bots)).toEqual({
    text: '@Ann Lee and @Ann, not @Bob',
    mentions: [{ start: 0, end: 8, botId: 'lee' }, { start: 13, end: 17, botId: 'ann' }]
  })
})
