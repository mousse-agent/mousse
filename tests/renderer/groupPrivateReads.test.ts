// @vitest-environment jsdom
/**
 * When a window reads private conversations. Reading one marks its messages as read, so that waits until somebody can
 * see it. What the sidebar counts is asked only where a Group has private conversations, and after the open messages.
 * Inputs: each way the page is hidden while it stays mounted; a word that comes once, twice or not at all meanwhile; a
 * conversation never read before; access lost behind another page. For the sidebar: a Group that has them, one that does
 * not, one that can't be asked; an open Group whose messages wait or fail; an account that changes.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat } from '../fixtures/groups/chat'
import { permissionLog, permissions } from '../fixtures/groups/permissions'
import { fakeBots, installPreload } from './fakeBotsClient'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { KeepMounted } = await import('../../src/renderer/components/KeepMounted')
const { GroupsTree } = await import('../../src/renderer/components/groups/GroupsTree')
const { coverMotion } = await import('../../src/renderer/lib/offscreenMotion')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { forgetAccount, forgetPermissions, permissionsChanged, resetPermissions } = await import('../../src/renderer/stores/groupPermissions')
const { openPrivate } = await import('../../src/renderer/stores/privateConversations')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root
let service: ReturnType<typeof permissions>
let profile = 0
/** Each question that went out, in order: its method and its Group. */
let asked: string[]
/** What a Group's own service has, where that is not everything. */
let works: Map<string, string[]>
/** An answer that is ready and does not arrive before this is over, by question. One that fails is a refusal. */
let held: Map<string, Promise<void>>
let render: (shows: { page?: boolean; sidebar?: boolean }) => Promise<void>

const until = (check: () => void) => act(() => vi.waitFor(check))
/** Lets everything that can go out now do so. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)))
const times = (question: string) => asked.filter((one) => one === question).length
const aside = () => host.querySelector('aside[aria-label="Private conversation"]')?.textContent ?? ''
const count = (n: number) => host.querySelector(`.groups-tree [aria-label="${n} unread private"]`)
const tell = (groupId = 'atlas') => act(async () => permissionsChanged({ groupId, what: 'private' }))
const OPEN = 'groups.private.open atlas'
const PLACE = { groupId: 'atlas', channelId: 'design', conversationId: 'p-prices' }

/** Connects a window whose Groups are listed, with none of them open. */
async function start() {
  const api = atlas()
  const chat = atlasChat(api, { messages: permissionLog(Date.now()) })
  service = permissions(api, 'priya')
  const prices = service.held.get('p-prices')!
  // Priya has one in the other Group too.
  service.held.set('p-second', { ...prices, messages: [], conversation: { ...prices.conversation, groupId: 'second', channelId: 'general', conversationId: 'p-second', under: undefined, unread: 3 } })
  const request = async (method: string, input: never) => {
    if (method === 'groups.capabilities') return { capabilities: ['groups.list', ...service.offered] }
    const { groupId } = (input ?? {}) as { groupId?: string }
    const question = `${method} ${groupId}`
    asked.push(question)
    const answer = method === 'groups.features' && works.has(groupId!)
      ? { methods: works.get(groupId!) }
      : await (service.offered.includes(method as never) ? service.request(method, input) : chat.request(method, input))
    await held.get(question)
    return answer
  }
  const bots = fakeBots()
  installPreload(bots, { platformRequest: { request } } as never)
  setBotsClient(bots.client)
  const id = `private-reads-${++profile}`
  function Window({ page = true, sidebar = false }: { page?: boolean; sidebar?: boolean }) {
    useProfileGroups(id, true)
    return [
      createElement(KeepMounted, { key: 'page', active: page, children: createElement(ChatWorkspace) }),
      sidebar && createElement(GroupsTree, { key: 'sidebar', active: true })
    ]
  }
  render = (shows) => act(async () => root.render(createElement(Window, shows)))
  await act(async () => useChatsStore.getState().activate(id))
  await render({})
  await until(() => expect(useGroupsStore.getState().groups.length).toBe(2))
}
const openDesign = () => act(() => useGroupsStore.getState().open('atlas', 'design'))
/** The private conversation beside its channel, and the sidebar. */
async function startPrivate() {
  await start()
  await openDesign()
  await render({ sidebar: true })
  await act(async () => openPrivate(PLACE))
}
/** Ledger writes one more, which nobody has read. */
function answer(text: string) {
  const entry = service.held.get('p-prices')!
  const sequence = String(entry.messages.length + 1)
  entry.messages = [...entry.messages, { messageId: 'later-' + sequence, sequence, memberId: 'ana', botId: 'ledger', text, at: new Date().toISOString() }]
  entry.conversation = { ...entry.conversation, head: sequence, count: entry.messages.length, unread: entry.conversation.unread + 1 }
}

let away = false
let uncover: (() => void) | undefined
beforeEach(() => {
  asked = []
  works = new Map()
  held = new Map()
  away = false
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (away ? 'hidden' : 'visible') })
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => away })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  uncover?.()
  await act(async () => openPrivate(undefined))
  act(() => root.unmount())
  host.remove()
  Reflect.deleteProperty(document, 'visibilityState')
  Reflect.deleteProperty(document, 'hidden')
  useGroupsStore.getState().activate(null)
  setBotsClient(null)
})

const hideWindow = (on: boolean) => act(async () => {
  away = on
  document.dispatchEvent(new Event('visibilitychange'))
})
const COVERS: [string, (on: boolean) => Promise<void>][] = [
  ['the window is hidden', hideWindow],
  ['Settings is over it', (on) => act(async () => void host.toggleAttribute('inert', on))],
  ['Usage is in its place', (on) => act(async () => void (host.style.display = on ? 'none' : ''))],
  ['a bot is at full size', (on) => render({ page: !on, sidebar: true })],
  ['a dialog is open', (on) => act(async () => {
    if (!on) return uncover?.()
    const dialog = document.body.appendChild(document.createElement('div'))
    const stop = coverMotion(dialog)
    uncover = () => {
      uncover = undefined
      stop?.()
      dialog.remove()
    }
  })]
]

it.each(COVERS)('leaves a private message unread while %s, counts it, and reads once when it can be seen', async (_, cover) => {
  await startPrivate()
  await until(() => expect(aside()).toContain('3.60 a unit.'))
  await settle()
  const before = times(OPEN)

  await cover(true)
  answer('And 3.40 from 2000.')
  await tell()
  await until(() => expect(count(1)).toBeTruthy())
  answer('Until June.')
  await tell()
  await until(() => expect(count(2)).toBeTruthy())
  await settle()
  expect(times(OPEN)).toBe(before)
  // What was read before stays.
  expect(aside()).toContain('3.60 a unit.')
  expect(aside()).not.toContain('3.40')

  await cover(false)
  await until(() => expect(aside()).toContain('Until June.'))
  await settle()
  expect(times(OPEN)).toBe(before + 1)
  // Nothing came meanwhile: there is nothing to read.
  await cover(true)
  await cover(false)
  await settle()
  expect(times(OPEN)).toBe(before + 1)
})

it('reads a private conversation that was opened out of sight only once it can be seen', async () => {
  await start()
  await openDesign()
  await until(() => expect(host.textContent).toContain('I can take the notes on Friday.'))
  await hideWindow(true)
  await act(async () => openPrivate(PLACE))
  await until(() => expect(aside()).not.toBe(''))
  await until(() => expect(times('groups.private.list atlas')).toBeGreaterThan(0))
  await settle()
  expect(times(OPEN)).toBe(0)
  await hideWindow(false)
  await until(() => expect(aside()).toContain('3.60 a unit.'))
  await settle()
  expect(times(OPEN)).toBe(1)
})

it('takes a private conversation away with the access while nobody can see it, and does not read it for that', async () => {
  await startPrivate()
  await until(() => expect(aside()).toContain('3.60 a unit.'))
  await settle()
  const before = times(OPEN)
  await hideWindow(true)
  service.held.get('p-prices')!.members = ['ana']
  await act(async () => forgetPermissions('atlas'))
  await settle()
  expect(aside()).not.toContain('3.60 a unit.')
  expect(times(OPEN)).toBe(before)
  await hideWindow(false)
  await until(() => expect(aside()).toContain('This message isn’t available.'))
  expect(aside()).not.toContain('3.60 a unit.')
})

it('asks each Group once what works there, after the messages of the open one', async () => {
  const messages = Promise.withResolvers<void>()
  held.set('groups.open atlas', messages.promise)
  const early = () => asked.filter((one) => /features|private/.test(one))
  await start()
  // Messages are not read in a hidden window, so nothing that goes first is on its way to hold the sidebar back.
  await hideWindow(true)
  await openDesign()
  await render({ sidebar: true })
  await settle()
  expect([times('groups.open atlas'), early()]).toEqual([0, []])
  await hideWindow(false)
  await until(() => expect(times('groups.open atlas')).toBe(1))
  await settle()
  expect(early()).toEqual([])

  await act(async () => messages.resolve())
  await until(() => expect(count(3)).toBeTruthy())
  // Unfolded, each of its channels shows its own.
  await act(async () => useGroupsStore.getState().toggle('second'))
  await until(() => expect(count(3)).toBeTruthy())
  await settle()
  expect(['atlas', 'second'].map((id) => [times('groups.features ' + id), times('groups.private.list ' + id)])).toEqual([[1, 1], [1, 1]])

  service.held.get('p-second')!.conversation.unread = 4
  await tell('second')
  await until(() => expect(count(4)).toBeTruthy())
  expect([times('groups.features second'), times('groups.private.list second')]).toEqual([1, 2])
})

it('never asks a Group without private conversations for them', async () => {
  works.set('second', ['groups.audience'])
  await start()
  await openDesign()
  await render({ sidebar: true })
  await until(() => expect([times('groups.private.list atlas'), times('groups.features second')]).toEqual([1, 1]))
  await tell('second')
  await act(async () => useGroupsStore.getState().toggle('second'))
  await settle()
  expect([times('groups.private.list second'), times('groups.features second')]).toEqual([0, 1])
  expect(count(3)).toBeNull()
})

it.each([['discovered', true], ['unreachable', 'unavailable']])('asks a Group that is %s nothing, folded or not', async (what, value) => {
  await start()
  await openDesign()
  await act(async () => useGroupsStore.setState((s) => ({ groups: s.groups.map((g) => (g.groupId === 'second' ? { ...g, [what]: value } : g)) })))
  await render({ sidebar: true })
  await until(() => expect(times('groups.private.list atlas')).toBe(1))
  await act(async () => useGroupsStore.getState().toggle('second'))
  await settle()
  expect(host.querySelector('.groups-tree section[aria-label="Atlas"] + section')).toBeTruthy()
  expect([times('groups.features second'), times('groups.private.list second')]).toEqual([0, 0])
})

it('still counts for the other Groups when the messages of the open one can’t be read', async () => {
  const refusal = Promise.reject(Object.assign(new Error(), { code: 'unavailable' }))
  refusal.catch(() => {})
  held.set('groups.open atlas', refusal)
  await start()
  await openDesign()
  await render({ sidebar: true })
  await until(() => expect(count(3)).toBeTruthy())
  expect(times('groups.features atlas')).toBe(0)
})

it('shows no count from an answer that was asked for by the account before', async () => {
  const late = Promise.withResolvers<void>()
  held.set('groups.private.list second', late.promise)
  await start()
  await openDesign()
  await render({ sidebar: true })
  await until(() => expect(times('groups.private.list second')).toBe(1))
  await settle()
  // Its answer has a count, and is on its way while somebody else signs in, who has none.
  service.held.get('p-second')!.members = []
  held.clear()
  await act(async () => {
    forgetAccount()
    resetPermissions()
  })
  await act(async () => late.resolve())
  await until(() => expect(times('groups.private.list second')).toBeGreaterThan(1))
  await settle()
  expect(count(3)).toBeNull()
})
