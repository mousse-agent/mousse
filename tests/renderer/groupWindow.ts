import { createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import type { GroupMessage } from '../../src/shared/groupMessages'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat, type SampleMessage } from '../fixtures/groups/chat'
import { fakeBots, installPreload } from './fakeBotsClient'
import { act } from './testAct'

/** The app's window with Atlas #design open, for tests of what a person does with the messages there. */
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

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
export let host: HTMLElement
export let sample: ReturnType<typeof atlasChat>
export let api: ReturnType<typeof atlas>
let root: Root
let profile = 0
export const until = (check: () => void) => act(() => vi.waitFor(check, { timeout: 3000, interval: 10 }))
export const settle = (ms = 30) => act(() => new Promise((resolve) => setTimeout(resolve, ms)))
export const words = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, ' ').trim()

/** `page`: how many messages the server gives at once. `prepare`: before the app starts. */
export async function open({ messages, role, bots = [], page, prepare }: { messages: SampleMessage[]; role?: 'member'; bots?: { botId: string; name: string; ownerMemberId: string }[]; page?: number; prepare?: () => void }) {
  api = atlas()
  sample = atlasChat(api, { messages, page })
  sample.keeping = 'ok'
  if (role) Object.assign(api.group, { role, members: api.group.members.map((one) => ({ ...one, role: one.memberId === 'lee' ? 'owner' : 'member' })) })
  api.group.bots = bots as never
  for (const channel of api.group.channels) channel.botIds = bots.map((bot) => bot.botId)
  const fake = fakeBots()
  installPreload(fake, { platformRequest: { request: (method: string, input: never) => sample.request(method, input) }, chats: sample.chats } as never)
  setBotsClient(fake.client)
  prepare?.()
  await start()
}
/** The app with a window of its own, over what this computer keeps. */
export async function start() {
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
export const panel = () => host.querySelector<HTMLElement>('.group-replies-panel')
export const channel = () => host.querySelector<HTMLElement>('.group-workspace > .group-conversation')!
/** What each row says: a message, its words with "(edited)", or that one was removed. */
export const says = (place: Element | null = channel()) => [...(place?.querySelectorAll('.group-transcript > .group-row :is(.group-message-text, .group-removed)') ?? [])].map((text) => words(text))
export const row = (id: string, place: Element | null = channel()) => place!.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!
export const click = (element: Element | null | undefined) => act(async () => (element as HTMLElement).click())
export const control = (label: string, place: Element | null = document.body) => [...(place?.querySelectorAll('button') ?? [])].find((b) => (b.getAttribute('aria-label') ?? words(b)) === label)
/** What the button of a row offers. Nothing without one. */
export const offers = async (id: string, place?: Element | null) => {
  const more = control('More', row(id, place))
  if (!more) return []
  await click(more)
  return [...document.querySelectorAll('[role="menuitem"]')].map((item) => words(item))
}
export const choose = async (id: string, what: string, place?: Element | null) => {
  await offers(id, place)
  await click([...document.querySelectorAll('[role="menuitem"]')].find((item) => words(item)!.startsWith(what)))
}
export const key = (on: Element, name: string) => act(async () => void on.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })))
export const editor = (id = 'mine', place?: Element | null) => row(id, place).querySelector<HTMLTextAreaElement>('.group-row-editor textarea')
export const box = (place: Element | null = channel()) => place!.querySelector<HTMLTextAreaElement>(':scope > .group-input-area textarea, :scope > section > .group-input-area textarea')!
export const type = (field: HTMLTextAreaElement | null, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
    field!.dispatchEvent(new Event('input', { bubbles: true }))
  })
export const save = async (value: string, id = 'mine', place?: Element | null) => {
  await choose(id, 'Edit', place)
  await type(editor(id, place), value)
  await key(editor(id, place)!, 'Enter')
}
/** What the Group's server has. */
export const there = (messageId: string) => (sample.world.ask('jo', 'groups.messages.get', { groupId: 'atlas', channelId: 'design', messageIds: [messageId] }) as { messages: GroupMessage[] }).messages[0]!
export const elsewhere = (method: string, messageId: string, more: object = {}, who = 'jo') =>
  act(async () => void sample.world.ask(who, method, { groupId: 'atlas', channelId: 'design', messageId, opId: Math.random().toString(16).slice(2).padStart(32, '0'), createdAt: Date.now(), ...more }))
export const editElsewhere = (messageId: string, text: string) => elsewhere('groups.messages.edit', messageId, { seen: there(messageId).version, text, mentions: [] }, there(messageId).memberId)

/** Mousse is closed. `start` opens it again. */
export async function close() {
  await act(async () => root.unmount())
  root = createRoot(host)
}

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
