// @vitest-environment jsdom
/**
 * Replies under a message of a Group channel, and their panel. What goes wrong silently: a reply that stands in the wrong
 * list, twice or not at all; new replies nobody hears of, or that count as read unseen; words under another message or lost.
 * Inputs: replies of others and mine, also in the channel; read, new, while the panel is open and closed; a send that
 * works, waits, fails or can't be kept; a message that is loaded, not loaded or expired; a channel left; a narrow window.
 */
import { createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat, type SampleMessage } from '../fixtures/groups/chat'
import { fakeBots, installPreload } from './fakeBotsClient'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { ChatsSidebar } = await import('../../src/renderer/components/chats/ChatsSidebar')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { openReplies } = await import('../../src/renderer/stores/groupReplies')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, sample: ReturnType<typeof atlasChat>
let profile = 0
const until = (check: () => void) => act(() => vi.waitFor(check, { timeout: 3000, interval: 10 }))
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)))
const words = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, ' ').trim()

/** Jo wrote `own`, Sam asked `poster`, which has two replies: one of Lee, and one of Sam that stands in the channel too. */
const TALK: SampleMessage[] = [
  { messageId: 'own', memberId: 'jo', text: 'The date is bigger now.' },
  { messageId: 'poster', memberId: 'sam', text: 'Which poster?' },
  { messageId: 'crane', memberId: 'lee', text: 'The crane.', parentId: 'poster' },
  { messageId: 'both', memberId: 'sam', text: 'On cream paper.', parentId: 'poster', alsoInChannel: true },
  { messageId: 'last', memberId: 'lee', text: 'Good.' }
]
async function open({ messages = TALK, read = ['', 'own', 'poster'], ...options }: { messages?: SampleMessage[]; read?: string[]; page?: number; keeping?: 'ok' | 'fails'; before?: (api: ReturnType<typeof atlas>) => void } = {}) {
  const api = atlas()
  sample = atlasChat(api, { messages, page: options.page })
  sample.keeping = options.keeping
  options.before?.(api)
  const channel = sample.world.channel('atlas', 'design')
  channel.read.jo = Object.fromEntries(read.map((list) => [list, { to: channel.head, at: 1 }]))
  const bots = fakeBots()
  installPreload(bots, { platformRequest: { request: (method: string, input: never) => sample.request(method, input) }, chats: sample.chats } as never)
  setBotsClient(bots.client)
  const id = `replies-${++profile}`
  const Window = () => (useProfileGroups(id, true), createElement(Fragment, null, createElement(ChatsSidebar), createElement(ChatWorkspace)))
  await act(async () => {
    useChatsStore.getState().activate(id)
    root.render(createElement(Window))
  })
  await until(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await until(() => expect(channelSays().length).toBeGreaterThan(0))
  await settle()
}
const panel = () => host.querySelector<HTMLElement>('.group-replies-panel')
const channel = () => host.querySelector<HTMLElement>('.group-workspace > .group-conversation')!
const rows = (place: Element | null) => [...(place?.querySelectorAll('.group-transcript > .group-row .group-message-text') ?? [])].map((text) => words(text))
const channelSays = () => rows(channel())
/** The replies in the panel, without the message they are to. */
const replies = () => rows(panel()).slice(1)
const row = (id: string, place: Element = channel()) => place.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!
const line = (id: string) => row(id).querySelector<HTMLElement>('.group-replies-line')
/** What the line under a message says, after its faces. */
const says = (id: string) => [...(line(id)?.children ?? [])].slice(1).map((part) => words(part)).filter(Boolean)
const faces = (id: string) => [...line(id)!.querySelectorAll('.chat-avatar')].map((face) => words(face))
const badge = () => words(host.querySelector('.bot-row-unread'))
const click = (element: Element | null | undefined) => act(async () => (element as HTMLElement).click())
const control = (label: string, place: Element = host) => [...place.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? words(b)) === label)
const openAt = async (id: string) => {
  await click(line(id))
  await until(() => expect(replies().length).toBeGreaterThan(0))
  await settle()
}
const box = (place: Element | null) => place!.querySelector('textarea')!
const type = (place: Element | null, text: string) =>
  act(async () => {
    const area = box(place)
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text)
    area.dispatchEvent(new Event('input', { bubbles: true }))
  })
const key = (name: string, target: Element = document.activeElement!) =>
  act(async () => void target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })))
const reply = async (text: string) => {
  await type(panel(), text)
  await key('Enter', box(panel()))
}
const also = () => panel()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
const at = () => document.activeElement?.closest<HTMLElement>('[data-message-id]')?.dataset.messageId
/** The newest message of a list that the server knows Jo read. */
const readIn = (list = '') => {
  const { world } = sample, talk = world.channel('atlas', 'design'), to = world.readTo(talk, 'jo', list)
  return talk.messages.filter((m: { sequence: number; parentId?: string; alsoInChannel?: true }) => m.sequence <= to && (list ? m.parentId === list : !m.parentId || m.alsoInChannel)).at(-1)?.messageId
}

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  openReplies(undefined)
  useGroupsStore.getState().activate(null)
  useChatsStore.setState(useChatsStore.getInitialState())
  setBotsClient(null)
})

it('says under a message who replied and how many, and shows the replies beside the channel', async () => {
  await open()
  expect(channelSays()).toEqual(['The date is bigger now.', 'Which poster?', 'On cream paper.', 'Good.'])
  expect(says('poster')).toEqual(['2 replies'])
  expect(faces('poster')).toEqual(['L', 'S'])
  expect(line('last')).toBeNull()
  await openAt('poster')
  expect(rows(panel())).toEqual(['Which poster?', 'The crane.', 'On cream paper.'])
  // The one in both lists says so in each: here where else it stands, there what it replies to.
  expect(words(row('both', panel()!))).toContain('Also in #design')
  expect(words(row('both').querySelector('.group-reply-to'))).toBe('SamWhich poster?')
  expect(row('crane', panel()!).textContent).not.toContain('Also in')
})

it('counts new replies until they are opened, apart from the new messages of the channel', async () => {
  await open({ messages: [...TALK, { messageId: 'mine', memberId: 'lee', text: 'It is.', parentId: 'own' }, { messageId: 'two', memberId: 'sam', text: 'Much better.', parentId: 'own' }], read: ['', 'poster'] })
  expect(says('own')).toEqual(['2 replies', '2 new'])
  expect(badge()).toBe('2')
  // Replies to what I have no part in are told by their number alone.
  expect(says('poster')).toEqual(['2 replies'])
  await openAt('own')
  expect(says('own')).toEqual(['2 replies'])
  expect(badge()).toBeUndefined()
  expect(readIn('own')).toBe('two')
  // The line over them stays while they are looked at.
  expect(words(panel()!.querySelector('.group-new-line'))).toBe('2 new')
})

it('hears of a new reply: read in the open panel, counted under a message that is not open', async () => {
  await open({ messages: [...TALK, { messageId: 'mine', memberId: 'lee', text: 'It is.', parentId: 'own' }] })
  await openAt('own')
  const said = await act(async () => sample.say('lee', 'And bolder.', { parentId: 'own' }))
  await until(() => expect(replies()).toEqual(['It is.', 'And bolder.']))
  await until(() => expect(readIn('own')).toBe(said.messageId))
  expect(says('own')).toEqual(['2 replies'])
  await click(control('Close replies'))
  await act(async () => void sample.say('sam', 'I see it.', { parentId: 'own' }))
  await until(() => expect(says('own')).toEqual(['3 replies', '1 new']))
  expect(badge()).toBe('1')
  expect(readIn('own')).toBe(said.messageId)
  expect(channelSays()).not.toContain('I see it.')
})

it('leads to a new reply under a message that is not loaded', async () => {
  await open({
    page: 3, read: [''],
    messages: [{ messageId: 'old', memberId: 'jo', text: 'Who has the key?' }, ...TALK, { messageId: 'key', memberId: 'lee', text: 'I do.', parentId: 'old' }]
  })
  expect(channelSays()).not.toContain('Who has the key?')
  await click(control('1 new reply'))
  await until(() => expect(rows(panel())).toEqual(['Who has the key?', 'I do.']))
  await until(() => expect(control('1 new reply')).toBeUndefined())
  expect(badge()).toBeUndefined()
})

it('puts my reply under its message at once, counts it, and shows it once', async () => {
  await open()
  sample.sending = 'waits'
  await openAt('poster')
  await reply('I like it.')
  expect(replies()).toEqual(['The crane.', 'On cream paper.', 'I like it.'])
  expect(says('poster')).toEqual(['3 replies'])
  expect(channelSays()).not.toContain('I like it.')
  await act(async () => sample.release())
  await until(() => expect(panel()!.querySelector('[aria-label="Sending"]')).toBeNull())
  await settle()
  expect(replies()).toEqual(['The crane.', 'On cream paper.', 'I like it.'])
  expect(says('poster')).toEqual(['3 replies'])
  expect(sample.world.channel('atlas', 'design').messages.at(-1)).toMatchObject({ text: 'I like it.', parentId: 'poster' })
  await reply('A lot.')
  expect(says('poster')).toEqual(['4 replies'])
  expect(faces('poster')).toEqual(['L', 'S', 'J'])
})

it('shows a reply in the channel too where that was asked for, and asks again for the next one', async () => {
  await open()
  await openAt('poster')
  await click(also())
  await reply('The crane it is.')
  await until(() => expect(channelSays().at(-1)).toBe('The crane it is.'))
  expect(replies().at(-1)).toBe('The crane it is.')
  expect(words(channel().querySelector('.group-row:last-of-type .group-reply-to'))).toBe('SamWhich poster?')
  expect(also().checked).toBe(false)
  await reply('Only here.')
  await until(() => expect(replies().at(-1)).toBe('Only here.'))
  await settle()
  expect(channelSays()).not.toContain('Only here.')
})

it('says of a reply that was not sent so in the panel and under its message, and sends it again', async () => {
  await open()
  await openAt('poster')
  sample.sending = 'fails'
  await reply('Ten works.')
  await until(() => expect(words(panel()!.querySelector('.bot-not-sent'))).toContain('Not sent'))
  expect(says('poster')).toEqual(['2 replies', '1 not sent'])
  await click(control('Close replies'))
  expect(says('poster')).toEqual(['2 replies', '1 not sent'])
  await openAt('poster')
  sample.sending = 'ok'
  await click(control('Retry', panel()!.querySelector('.bot-not-sent')!))
  await until(() => expect(says('poster')).toEqual(['3 replies']))
  expect(replies()).toEqual(['The crane.', 'On cream paper.', 'Ten works.'])
})

it('keeps the words and the tick of a reply that could not be kept', async () => {
  await open({ keeping: 'fails' })
  await until(() => expect(useGroupsStore.getState().chat!.store.getState().owner).toBe('jo'))
  await openAt('poster')
  await click(also())
  await reply('Do not lose me.')
  await settle()
  expect(box(panel()).value).toBe('Do not lose me.')
  expect(also().checked).toBe(true)
  expect(replies()).not.toContain('Do not lose me.')
  sample.keeping = 'ok'
  await key('Enter', box(panel()))
  await until(() => expect(channelSays().at(-1)).toBe('Do not lose me.'))
  expect(box(panel()).value).toBe('')
  expect(also().checked).toBe(false)
})

it('keeps what is written under each message, and in the channel, apart', async () => {
  await open({ messages: [...TALK, { messageId: 'mine', memberId: 'lee', text: 'It is.', parentId: 'own' }] })
  await type(channel(), 'To all')
  await openAt('poster')
  await type(panel(), 'To Sam')
  await openAt('own')
  expect(box(panel()).value).toBe('')
  await openAt('poster')
  expect(box(panel()).value).toBe('To Sam')
  expect(box(channel()).value).toBe('To all')
  await key('Enter', box(channel()))
  await until(() => expect(channelSays().at(-1)).toBe('To all'))
  expect(box(panel()).value).toBe('To Sam')
})

it('goes by the keyboard from a message to its replies and one step back at a time', async () => {
  await open()
  await act(async () => box(channel()).focus())
  // One stop for the Tab key: the newest message.
  expect([...channel().querySelectorAll('.group-row[tabindex="0"]')].map((r) => (r as HTMLElement).dataset.messageId)).toEqual(['last'])
  await act(async () => row('last').focus())
  await key('ArrowUp')
  await key('ArrowUp')
  expect(at()).toBe('poster')
  await key('Enter')
  await until(() => expect(document.activeElement).toBe(box(panel())))
  await until(() => expect(replies()).toHaveLength(2))
  await act(async () => row('both', panel()!).focus())
  await key('ArrowUp')
  expect(at()).toBe('crane')
  await key('Escape')
  expect(document.activeElement).toBe(box(panel()))
  await key('Escape')
  expect(panel()).toBeNull()
  expect(at()).toBe('poster')
})

it('opens the replies from an alert of one of them, in whatever channel I am', async () => {
  await open()
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  await act(() => useChatsStore.getState().openGroupPlace({ groupId: 'atlas', channelId: 'design', parentId: 'poster' }))
  await until(() => expect(replies()).toEqual(['The crane.', 'On cream paper.']))
})

it.each<[string, () => Promise<unknown>]>([
  ['another channel', () => act(() => useGroupsStore.getState().open('atlas', 'general'))],
  ['the channel’s own info', async () => click(control('Channel info'))],
  ['its line, pressed again', async () => click(line('poster'))]
])('closes for %s', async (_, leave) => {
  await open()
  await openAt('poster')
  await leave()
  await until(() => expect(panel()).toBeNull())
})

it('shows the replies to a message that is no longer kept, which can still be replied to', async () => {
  await open()
  await openAt('poster')
  await act(async () => void sample.world.ask('jo', 'groups.send', { groupId: 'atlas', channelId: 'design', clientMessageId: 'x', text: 'Mine too.', mentions: [], parentId: 'poster' }))
  const { world } = sample
  const channelNow = world.channel('atlas', 'design')
  await act(async () => {
    channelNow.floor = channelNow.messages.find((m: { messageId: string }) => m.messageId === 'poster').sequence
    channelNow.clock++
    world.tell({ reason: 'reset', group: world.group('atlas'), channel: channelNow })
  })
  await until(() => expect(panel()!.textContent).toContain('An older message that is no longer kept.'))
  expect(box(panel()).placeholder).toBe('Reply in #design')
  expect(rows(panel())).toEqual(['The crane.', 'On cream paper.', 'Mine too.'])
  expect(words(row('both').querySelector('.group-reply-to'))).toBe('An older message that is no longer kept')
  await reply('Still here.')
  await until(() => expect(rows(panel()).at(-1)).toBe('Still here.'))
})

it('says when the replies could not be loaded, and loads them on Retry', async () => {
  await open()
  const { request } = sample
  sample.request = async (method, input: { parentId?: string } & never) => {
    if (input.parentId) throw Object.assign(new Error(), { code: 'internal' })
    return request(method, input)
  }
  await click(line('poster'))
  await until(() => expect(words(panel()!.querySelector('[role="alert"]'))).toBe('Couldn’t load the replies.'))
  expect(rows(panel())).toEqual(['Which poster?'])
  sample.request = request
  await click(control('Retry', panel()!))
  await until(() => expect(replies()).toEqual(['The crane.', 'On cream paper.']))
  expect(panel()!.querySelector('[role="alert"]')).toBeNull()
})

it('reads what comes into the channel on screen also while the one before it is still being marked', async () => {
  await open()
  const { request, world } = sample
  const held = Promise.withResolvers<void>()
  sample.request = async (method, input: { channelId?: string } & never) => {
    if (method === 'groups.messages.read' && input.channelId === 'design') await held.promise
    return request(method, input)
  }
  await act(async () => void sample.say('lee', 'One more.'))
  await settle()
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  const sent = await act(async () => world.ask('lee', 'groups.send', { groupId: 'atlas', channelId: 'general', clientMessageId: 'a', text: 'Hello.', mentions: [] }))
  await until(() => expect(world.readTo(world.channel('atlas', 'general'), 'jo')).toBe(Number(sent.sequence)))
  held.resolve()
})

it('reads nothing in the channel while the replies lie over it in a narrow window', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
  try {
    await open()
    await openAt('poster')
    expect(host.querySelector('.group-workspace')!.hasAttribute('data-covered')).toBe(true)
    const said = await act(async () => sample.say('lee', 'Anyone here?'))
    await settle()
    expect(readIn()).toBe('last')
    expect(badge()).toBe('1')
    // Nothing of the channel shows, so the way out of the replies says where it leads.
    expect(control('Close replies')).toBeUndefined()
    await click(control('Back to #design'))
    await until(() => expect(readIn()).toBe(said.messageId))
    expect(channelSays().at(-1)).toBe('Anyone here?')
    await until(() => expect(badge()).toBeUndefined())
  } finally {
    width.mockRestore()
  }
})

it('names the message over its replies while it is out of sight', async () => {
  // A browser tells in one go what became of it since the last time: here that it was in sight, and then was not.
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly report: IntersectionObserverCallback) {}
    observe(target: Element) { this.report([true, false].map((isIntersecting) => ({ target, isIntersecting }) as IntersectionObserverEntry), this as unknown as IntersectionObserver) }
    disconnect() {}
  })
  await open()
  await openAt('poster')
  const name = panel()!.querySelector('.group-parent-strip')
  expect(words(name)).toContain(words(row('poster').querySelector('.group-message-text'))!)
  await click(name)
  expect(at()).toBe('poster')
})

it('shows the replies without a box where only admins can post', async () => {
  await open({ before: (api) => { api.group.role = api.group.members[0].role = 'member'; const info = api['groups.channels.info']; api['groups.channels.info'] = async (input) => ({ ...(await info(input)), adminsOnly: true }) } })
  await openAt('poster')
  expect(replies()).toEqual(['The crane.', 'On cream paper.'])
  expect(panel()!.querySelector('textarea')).toBeNull()
  expect(panel()!.textContent).toContain('Only admins can post in this channel.')
})
