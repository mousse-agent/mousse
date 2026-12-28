// @vitest-environment jsdom
/**
 * When a window reads private conversations. Reading one marks its messages as read, so that waits until somebody can
 * see it. What the sidebar counts is asked only where a Group has private conversations, and after the open messages.
 * Inputs: each way the page is hidden while it stays mounted; a word that comes once, twice or not at all meanwhile; a
 * conversation never read before; access lost behind another page. For the sidebar: a Group that has them, one that does
 * not, one that can't be asked; an open Group whose messages wait or fail; an account that changes. For the readers: a
 * service that names them only in its list; a reader added before a send; a list that failed, waits or isn't confirmed.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat } from '../fixtures/groups/chat'
import { permissionLog, permissions, type Person } from '../fixtures/groups/permissions'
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
const sent = (method: string) => service.calls.filter((c) => c.method === method).map((c) => c.input as Record<string, unknown>)
const press = (name: string) => act(async () => {
  const found = [...document.body.querySelectorAll<HTMLElement>('button, [role="checkbox"]')].find((b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === name)
  if (!found) throw new Error(`Nothing to press: ${name}`)
  found.click()
})
const box = (label: string) => host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!
const enter = (label: string) =>
  act(async () => box(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
const type = (label: string, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(label), text)
  box(label).dispatchEvent(new Event('input', { bubbles: true }))
})
const OPEN = 'groups.private.open atlas'
const PLACE = { groupId: 'atlas', channelId: 'design', conversationId: 'p-prices' }

/** What the first private service has: no readers of one conversation by themselves, no drafts, requests or roles. */
const FIRST_SERVICE = [
  'groups.features', 'groups.private.channels', 'groups.private.list', 'groups.private.start', 'groups.private.open',
  'groups.private.history', 'groups.private.send', 'groups.private.people', 'groups.private.preview', 'groups.private.status'
]
/** Connects a window whose Groups are listed, with none of them open. */
async function start(offered?: string[], as: Person = 'priya') {
  const api = atlas()
  const chat = atlasChat(api, { messages: permissionLog(Date.now()) })
  service = permissions(api, as)
  if (offered) service.offered = offered as never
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
async function startPrivate(offered?: string[]) {
  await start(offered)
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
  await settle()
  // Lost access closes it, and nothing is read when the window is seen again.
  expect(aside()).toBe('')
  expect(times(OPEN)).toBe(before)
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

/** Everything asked about permissions is something the first service has. */
const onlyOffered = () => {
  const methods = asked.map((one) => one.split(' ')[0]!).filter((m) => /features|audience|private|requests|roles|rights|approvals/.test(m))
  expect(methods.length).toBeGreaterThan(0)
  expect(methods.filter((m) => !FIRST_SERVICE.includes(m))).toEqual([])
}

it('names the readers its list gives, and sends nothing to a new one before the person has seen the name', async () => {
  await startPrivate(FIRST_SERVICE)
  await until(() => expect(aside()).toContain('You, Ledger and Ana (Group owner) can read this'))
  await type('Reply privately', 'Thanks!')
  await enter('Reply privately')
  await until(() => expect(service.held.get('p-prices')!.messages.at(-1)!.text).toBe('Thanks!'))
  await settle()
  const before = service.held.get('p-prices')!.messages.length

  // Kim is added, and nothing told this window yet.
  service.addReader('kim')
  const newer = Promise.withResolvers<void>()
  held.set('groups.private.list atlas', newer.promise)
  await type('Reply privately', 'And for 2000?')
  await enter('Reply privately')
  await until(() => expect(sent('groups.private.send')).toHaveLength(2))
  await until(() => expect(box('Reply privately').value).toBe('And for 2000?'))
  // The names from before are known to be old, and the new ones are not here.
  expect(aside()).toContain('Can’t check who can read this right now.')
  expect(aside()).not.toContain('Kim')
  await enter('Reply privately')
  await settle()
  expect(sent('groups.private.send')).toHaveLength(2)

  await act(async () => newer.resolve())
  await until(() => expect(aside()).toContain('Kim was added. Nothing was sent. Kim would read this too.'))
  expect(service.held.get('p-prices')!.messages).toHaveLength(before)
  await press('Send')
  await until(() => expect(service.held.get('p-prices')!.messages).toHaveLength(before + 1))
  expect(sent('groups.private.send').map((s) => s.audienceVersion)).toEqual([1, 1, 2])
  onlyOffered()
})

it.each<[string, () => void]>([
  ['the last list could not be read', () => void service.fail.set('groups.private.list', { code: 'timeout' })],
  ['they are not confirmed', () => void Object.assign(service.held.get('p-prices')!.conversation.audience, { unconfirmed: true })],
  ['the server is away', () => useGroupsStore.getState().chat!.store.setState({ live: 'reconnecting' })]
])('names no readers and sends nothing while %s', async (_, happens) => {
  await startPrivate(FIRST_SERVICE)
  await until(() => expect(aside()).toContain('Ana (Group owner)'))
  await settle()
  await act(async () => happens())
  await tell()
  await until(() => expect(aside()).toContain('Can’t check who can read this right now.'))
  expect(aside()).not.toContain('Ana (Group owner)')
  await type('Reply privately', 'Later')
  await enter('Reply privately')
  await settle()
  expect(sent('groups.private.send')).toEqual([])
  expect(box('Reply privately').value).toBe('Later')
})

it('starts a private conversation and adds somebody to it with what the first service has', async () => {
  await start(FIRST_SERVICE)
  await openDesign()
  await until(() => expect(host.querySelector('[aria-label="Private conversations"]')).toBeTruthy())
  await press('Private')
  await type('Ask privately', 'Can you check my budget?')
  await press('Add a bot or a person')
  await press('Scout')
  await until(() => expect(host.textContent).toContain('Only you, Scout, Sam (Scout’s owner) and Ana (Group owner)'))
  await enter('Ask privately')
  await until(() => expect(aside()).toContain('Can you check my budget?'))
  expect(sent('groups.private.start')).toMatchObject([{ botIds: ['scout'], audienceVersion: 1 }])

  await settle()
  await press('Add people to this conversation')
  await press('Kim')
  await until(() => expect(host.querySelector<HTMLButtonElement>('.group-private-add .ui-btn-primary')?.disabled).toBe(false))
  await press('Add')
  await until(() => expect(sent('groups.private.people')).toMatchObject([{ memberIds: ['ana', 'kim', 'priya', 'sam'], botIds: ['scout'], audienceVersion: 1 }]))
  await settle()
  await until(() => expect(aside()).toContain('can read this'))
  await press('Add people to this conversation')
  // Its bots stay as they are, so none is offered. Kim is in it now, and can't be chosen again.
  await until(() => expect(document.body.querySelector('[role="checkbox"][aria-label="Leo"]')).toBeTruthy())
  expect(document.body.querySelector('[role="checkbox"][aria-label="Kim"]')).toBeNull()
  const names = [...document.body.querySelectorAll('[role="checkbox"]')].map((box) => box.getAttribute('aria-label'))
  const { bots } = useGroupsStore.getState().view!.group
  expect(bots.length).toBeGreaterThan(1)
  for (const bot of bots) expect(names).not.toContain(bot.name)
  onlyOffered()
})

it('keeps earlier readers and bots, previews the full set, rejects a stale audience, and retries a lost reply with the same opId', async () => {
  await start(FIRST_SERVICE)
  await openDesign()
  await until(() => expect(host.querySelector('[aria-label="Private conversations"]')).toBeTruthy())
  await press('Private')
  await type('Ask privately', 'Can you check?')
  await press('Add a bot or a person')
  await press('Scout')
  await press('Leo')
  await until(() => {
    const line = host.querySelector('.group-private-readers')?.textContent ?? ''
    expect(line).toContain('Only you,')
    expect(line).toContain('Scout')
    expect(line).toContain('Leo')
  })
  await enter('Ask privately')
  await until(() => expect(aside()).toContain('Can you check?'))
  const convId = `p-${(sent('groups.private.start')[0]!.clientMessageId as string).slice(0, 8)}`
  const fullSet = { memberIds: ['ana', 'kim', 'leo', 'priya', 'sam'], botIds: ['scout'] }

  await settle()
  await press('Add people to this conversation')
  await press('Kim')
  const addButton = () => host.querySelector<HTMLButtonElement>('.group-private-add .ui-btn-primary')!
  await until(() => expect(addButton().disabled).toBe(false))
  expect(sent('groups.private.preview').at(-1)).toEqual({ groupId: 'atlas', channelId: 'design', ...fullSet })

  // Audience changed between preview and send: readers_changed, nothing modified.
  service.held.get(convId)!.conversation.audience.version = 2
  await press('Add')
  await until(() => expect(aside()).toContain('The readers changed. Check them and add again.'))
  expect(service.held.get(convId)!.conversation.audience.readers.map((r) => r.memberId)).toContain('leo')
  expect(service.held.get(convId)!.conversation.audience.readers.map((r) => r.memberId)).not.toContain('kim')
  expect(service.held.get(convId)!.conversation.audience.bots.map((b) => b.botId)).toEqual(['scout'])

  // Wait for the refreshed audience (version 2) and preview, then lose the reply once and retry.
  await until(() => expect(addButton().disabled).toBe(false))
  await settle()
  service.fail.set('groups.private.people', { code: 'timeout', lost: true })
  await press('Add')
  await until(() => expect(aside()).toContain('Can’t confirm yet. Try again to finish.'))
  const firstTry = sent('groups.private.people').at(-1)!
  expect(firstTry).toMatchObject({ ...fullSet, audienceVersion: 2 })
  await press('Add')
  await until(() => expect(host.querySelector('.group-private-add')).toBeNull())
  const retry = sent('groups.private.people').at(-1)!
  expect(retry).toEqual(firstTry)
  expect(service.held.get(convId)!.conversation.audience.readers.map((r) => r.memberId).sort()).toEqual(fullSet.memberIds)
  expect(service.held.get(convId)!.conversation.audience.bots.map((b) => b.botId)).toEqual(['scout'])
  onlyOffered()
})

it.each<[string | undefined, number, boolean]>([
  ['4', 1, true],
  [undefined, 1, true],
  ['8', 4, false]
])('shows Earlier messages for a late reader only past floor %s and readsFrom', async (openFloor, openStart, canLoadMore) => {
  await start(FIRST_SERVICE)
  const msgs = Array.from({ length: 13 }, (_, i) => ({
    messageId: 'late-' + (i + 5),
    sequence: String(i + 5),
    memberId: 'ana',
    text: `Reply ${i + 5}`,
    at: new Date().toISOString()
  }))
  const entry = service.held.get('p-prices')!
  entry.messages = msgs
  entry.conversation = {
    ...entry.conversation,
    head: '17',
    count: msgs.length,
    unread: 0,
    readsFrom: { reason: 'added', at: '5' }
  }
  const historyCalls: unknown[] = []
  const baseRequest = service.request.bind(service)
  service.request = async (method, input) => {
    if (method === 'groups.private.open' && (input as { conversationId?: string }).conversationId === 'p-prices') {
      return {
        groupId: 'atlas',
        channelId: 'design',
        head: '17',
        ...(openFloor !== undefined ? { floor: openFloor } : {}),
        messages: msgs.slice(openStart)
      }
    }
    if (method === 'groups.private.history') {
      historyCalls.push(input)
      return {
        groupId: 'atlas',
        channelId: 'design',
        head: '17',
        ...(openFloor !== undefined ? { floor: openFloor } : {}),
        messages: msgs.slice(0, 1)
      }
    }
    return baseRequest(method, input)
  }
  await openDesign()
  await render({ sidebar: true })
  await act(async () => openPrivate(PLACE))
  await until(() => expect(aside()).toContain(msgs[openStart]!.text))
  if (!canLoadMore) {
    expect(host.querySelector('.group-private-earlier')).toBeNull()
    expect(historyCalls).toEqual([])
    return
  }
  expect(host.querySelector('.group-private-earlier')).toBeTruthy()
  await press('Earlier messages')
  await until(() => expect(aside()).toContain('Reply 5'))
  expect(historyCalls).toEqual([{ groupId: 'atlas', conversationId: 'p-prices', before: '6' }])
  expect(host.querySelector('.group-private-earlier')).toBeNull()
})

it('keeps a card within reach while its answer is on its way, also when its message is not loaded', async () => {
  await start(undefined, 'sam')
  Object.assign(service.cards[0]!, { state: 'sending', messageId: 'not-loaded' })
  await openDesign()
  await until(() => expect(host.querySelector('.group-under-rest')?.childElementCount).toBe(1))
  // Once it is over there is nothing left to do.
  Object.assign(service.cards[0]!, { state: 'sent' })
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'approvals' }))
  await until(() => expect(host.querySelector('.group-under-rest')).toBeNull())
})
