// @vitest-environment jsdom
/**
 * What is written privately, in the window: it goes to the readers named above the box and never to the channel. Run on
 * the app's own store and components, with a service that answers as in the plan's tabletop runs.
 * Inputs: a lock closed with nobody chosen, emptied, left and opened again; readers that changed before sending; an
 * answer that was lost; access or an account lost with a message on its way; somebody who is not among the readers; a
 * service that does not offer it. For the card: a lost answer, a card that is void, and whose window it is in.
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
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { GroupsTree } = await import('../../src/renderer/components/groups/GroupsTree')
const { permissionsChanged, resetPermissions } = await import('../../src/renderer/stores/groupPermissions')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root
let chat: ReturnType<typeof atlasChat>, service: ReturnType<typeof permissions>
let profile = 0
/** Everything that went to the channel, where everyone reads it. */
let open: unknown[]

const until = (check: () => void) => act(() => vi.waitFor(check))
const buttons = () => [...document.body.querySelectorAll<HTMLButtonElement>('button')]
const button = (name: string) => buttons().find((b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === name || b.textContent!.trim() === name)
const press = async (name: string) => {
  const found = button(name)
  if (!found || found.disabled) throw new Error(`No button to press: ${name}`)
  await act(async () => found.click())
}
const box = (label: string) => host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)
const type = (label: string, text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(label), text)
    box(label)!.dispatchEvent(new Event('input', { bubbles: true }))
  })
const enter = (label: string) =>
  act(async () => box(label)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
const sent = (method: string) => service.calls.filter((c) => c.method === method).map((c) => c.input as Record<string, unknown>)
const choose = async (name: string) => {
  await press('Add a bot or a person')
  await act(async () => [...document.body.querySelectorAll<HTMLElement>('[role="checkbox"]')].find((b) => b.getAttribute('aria-label') === name)!.click())
}
const text = () => host.textContent!
/** The branches with private replies, under the messages of the channel. */
const branches = () => [...host.querySelectorAll<HTMLButtonElement>('.group-replies')]
const replies = () => branches()[0]
const openReplies = () => act(async () => replies()!.click())

async function start(as: Person, offered?: (all: typeof service.offered) => typeof service.offered) {
  const api = atlas()
  chat = atlasChat(api, { messages: permissionLog(Date.now()) })
  service = permissions(api, as)
  if (offered) service.offered = offered(service.offered)
  open = []
  const request = async (method: string, input: never) => {
    if (method === 'groups.capabilities') return { capabilities: ['groups.list', ...service.offered] }
    if (method.startsWith('groups.send') || method.startsWith('groups.unsent')) open.push(input)
    return service.offered.includes(method as never) ? service.request(method, input) : chat.request(method, input)
  }
  const bots = fakeBots()
  installPreload(bots, { platformRequest: { request } } as never)
  setBotsClient(bots.client)
  const id = `private-${++profile}`
  function Window() {
    useProfileGroups(id, true)
    return createElement(ChatWorkspace)
  }
  await act(async () => {
    useChatsStore.getState().activate(id)
    root.render(createElement(Window))
  })
  await until(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await until(() => expect(text()).toContain('I can take the notes on Friday.'))
}
beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  setBotsClient(null)
})

it('sends what is behind the lock to its named readers, and none of it to the channel', async () => {
  await start('priya')
  await until(() => expect(button('Private')).toBeTruthy())
  await press('Private')
  await type('Ask privately', 'What does it mean for my budget?')
  // For nobody yet: it goes nowhere.
  await enter('Ask privately')
  expect([open, sent('groups.private.start')]).toEqual([[], []])

  await choose('Scout')
  await until(() => expect(text()).toContain('Only you, Scout, Sam (Scout’s owner) and Ana (Group owner)'))
  await enter('Ask privately')
  await until(() => expect(host.querySelector('aside[aria-label="Private conversation"]')?.textContent).toContain('What does it mean for my budget?'))
  expect(sent('groups.private.start')).toMatchObject([{ text: 'What does it mean for my budget?', botIds: ['scout'], memberIds: [], audienceVersion: 1 }])
  expect(open).toEqual([])
  // The next message in the box is an open one again.
  await until(() => expect(box('Message #design')?.value).toBe(''))
})

it('keeps the lock with its words: emptied, left and back again, until the person opens it knowingly', async () => {
  await start('priya')
  await until(() => expect(button('Private')).toBeTruthy())
  await press('Private')
  await type('Ask privately', 'x')
  await type('Ask privately', '')
  await type('Ask privately', 'My budget is 4000')
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await until(() => expect(box('Ask privately')?.value).toBe('My budget is 4000'))
  await enter('Ask privately')
  expect(open).toEqual([])

  await press('Private')
  expect(text()).toContain('Everyone in #design will be able to read this.')
  await press('Keep private')
  expect(box('Ask privately')).toBeTruthy()
  await press('Private')
  await press('Unlock')
  await enter('Message #design')
  await until(() => expect(open).toMatchObject([{ text: 'My budget is 4000' }]))
})

it('keeps a reply to a private message in its own conversation, with its quote through a refusal', async () => {
  await start('priya')
  await until(() => expect(replies()).toBeTruthy())
  await openReplies()
  await until(() => expect(box('Reply privately')).toBeTruthy())
  const area = box('Reply privately')!.closest<HTMLElement>('.group-input-area')!
  const log = host.querySelector('[role="log"][aria-label="Private messages"]')!
  await act(async () => log.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click())
  const quoted = area.querySelector('.composer-reply-text')!.textContent!
  expect(host.querySelectorAll('.composer-reply-text')).toHaveLength(1)
  await type('Reply privately', 'Thanks')
  service.addReader('kim')
  await enter('Reply privately')
  await until(() => expect(text()).toContain('Nothing was sent.'))
  expect(area.querySelector('.composer-reply-text')!.textContent).toBe(quoted)
  await press('Send')
  await until(() => expect(service.held.get('p-prices')!.messages.at(-1)!.text).toBe(`> ${quoted}\n\nThanks`))
  expect(open).toEqual([])
})

it('sends nothing to readers the person has not seen, and gives the words back', async () => {
  await start('priya')
  await until(() => expect(replies()).toBeTruthy())
  await openReplies()
  await until(() => expect(box('Reply privately')).toBeTruthy())
  const before = service.held.get('p-prices')!.messages.length
  await type('Reply privately', 'And for 2000?')
  service.addReader('kim')
  await enter('Reply privately')
  await until(() => expect(text()).toContain('Kim was added. Nothing was sent. Kim would read this too.'))
  expect(service.held.get('p-prices')!.messages).toHaveLength(before)
  expect(box('Reply privately')!.value).toBe('And for 2000?')
  await press('Send')
  await until(() => expect(service.held.get('p-prices')!.messages).toHaveLength(before + 1))
  expect(sent('groups.private.send').map((s) => s.audienceVersion)).toEqual([1, 2])
  expect(open).toEqual([])
})

it('says that somebody chosen can’t read it yet, and keeps the words behind the lock', async () => {
  await start('priya')
  await press('Private')
  await choose('Scout')
  await type('Ask privately', 'Are you around?')
  service.fail.set('groups.private.start', { code: 'readers_not_ready' })
  await enter('Ask privately')
  await until(() => expect(text()).toContain('hasn’t opened this Group on a device yet, so they couldn’t read this. Nothing was sent.'))
  expect(text()).not.toContain('Can’t confirm yet')
  expect(box('Ask privately')!.value).toBe('Are you around?')
  expect(open).toEqual([])
})

it('sends nothing privately while the Group’s server is away, as somebody may be added meanwhile', async () => {
  await start('priya')
  await until(() => expect(replies()).toBeTruthy())
  await openReplies()
  await until(() => expect(text()).toContain('You, Ledger and Ana (Group owner) can read this'))
  await act(async () => useGroupsStore.getState().chat!.store.setState({ live: 'reconnecting' }))
  expect(text()).not.toContain('Ana (Group owner)')
  await type('Reply privately', 'Later')
  await enter('Reply privately')
  await press('Private')
  await choose('Scout')
  await type('Ask privately', 'Later too')
  await enter('Ask privately')
  expect([sent('groups.private.send'), sent('groups.private.start'), open]).toEqual([[], [], []])
  expect([box('Reply privately')!.value, box('Ask privately')!.value]).toEqual(['Later', 'Later too'])
})

it('starts one conversation when the answer is lost and it is sent again', async () => {
  await start('priya')
  await until(() => expect(button('Private')).toBeTruthy())
  const before = service.held.size
  await press('Private')
  await type('Ask privately', 'Once, please')
  await choose('Scout')
  await until(() => expect(text()).toContain('Only you, Scout'))
  service.fail.set('groups.private.start', { code: 'timeout', lost: true })
  await enter('Ask privately')
  await until(() => expect(text()).toContain('Can’t confirm yet.'))
  expect(box('Ask privately')!.value).toBe('Once, please')
  await enter('Ask privately')
  await until(() => expect(host.querySelector('aside[aria-label="Private conversation"]')).toBeTruthy())
  expect(new Set(sent('groups.private.start').map((s) => s.clientMessageId)).size).toBe(1)
  expect(service.held.size).toBe(before + 1)
})

it('never calls a private message unsent when the service could not tell', async () => {
  await start('priya')
  await until(() => expect(replies()).toBeTruthy())
  await openReplies()
  await until(() => expect(box('Reply privately')).toBeTruthy())
  const before = service.held.get('p-prices')!.messages.length
  // It was written, and only then could the service not confirm it.
  service.fail.set('groups.private.send', { code: 'cannot_check', lost: true })
  await type('Reply privately', 'Once only')
  await enter('Reply privately')
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
  expect(text()).not.toContain('Not sent')
  await act(() => vi.waitFor(() => expect(sent('groups.private.send')).toHaveLength(2), 3000))
  const [first, second] = sent('groups.private.send')
  expect(second).toEqual(first)
  expect(service.held.get('p-prices')!.messages).toHaveLength(before + 1)
})

it('gives the words back when the connection is lost on the way, and sends them again as the same message', async () => {
  await start('priya')
  await until(() => expect(replies()).toBeTruthy())
  await openReplies()
  await until(() => expect(box('Reply privately')).toBeTruthy())
  const before = service.held.get('p-prices')!.messages.length
  service.fail.set('groups.private.send', { code: 'service_connection_lost', lost: true })
  await type('Reply privately', 'Do not lose this')
  await enter('Reply privately')
  await act(async () => resetPermissions())
  await until(() => expect(box('Reply privately')?.value).toBe('Do not lose this'))
  await until(() => expect(text()).toContain('You, Ledger and Ana (Group owner) can read this'))
  await enter('Reply privately')
  // It goes once the first one's wait for another try is over.
  await act(() => vi.waitFor(() => expect(sent('groups.private.send')).toHaveLength(2), 3000))
  const [first, second] = sent('groups.private.send')
  expect(second).toEqual(first)
  expect(service.held.get('p-prices')!.messages).toHaveLength(before + 1)
  expect(open).toEqual([])
})

it('forgets a private conversation and what was on its way there with the account', async () => {
  await start('priya')
  await until(() => expect(replies()).toBeTruthy())
  await openReplies()
  await until(() => expect(text()).toContain('3.60 a unit.'))
  service.fail.set('groups.private.send', { code: 'offline' })
  await type('Reply privately', 'Not for the next person')
  await enter('Reply privately')
  await until(() => expect(text()).toContain('Not for the next person'))
  // Somebody else is signed in now, and the service gives them nothing of it.
  for (const entry of service.held.values()) entry.members = []
  service.requests.length = 0
  const { chat } = useGroupsStore.getState()
  await act(async () => void chat!.identify('somebody-else'))
  await until(() => expect(text()).not.toContain('3.60 a unit.'))
  expect(document.body.innerHTML).not.toContain('Not for the next person')
  expect([...chat!.store.getState().drafts.values()].map((d) => JSON.stringify(d)).join()).not.toContain('Not for the next person')
  await act(() => new Promise((resolve) => setTimeout(resolve, 1100)))
  expect(sent('groups.private.send')).toHaveLength(1)
})

it('shows somebody who is not a reader the question and nothing else', async () => {
  await start('kim')
  await until(() => expect(button('Private conversations')).toBeTruthy())
  const row = [...host.querySelectorAll('article')].find((a) => a.textContent!.includes('what does the new supplier charge?'))!
  expect(row.textContent).not.toMatch(/private|waiting|answered/i)
  expect(row.querySelector('.group-under')).toBeNull()
  await press('Private conversations')
  await until(() => expect(text()).toContain('None yet.'))
})

it('offers nothing where the Group does not say that it works', async () => {
  await start('priya', () => ['groups.features', 'groups.audience'])
  await until(() => expect(text()).toContain('can read this'))
  expect(['Private', 'Ask privately', 'Private conversations'].filter((name) => button(name))).toEqual([])
})

it('brings a private message to the channel only after saying who will read it, and never sends it by itself', async () => {
  await start('priya')
  await until(() => expect(replies()).toBeTruthy())
  await openReplies()
  await until(() => expect(text()).toContain('3.60 a unit.'))
  const bring = async () => {
    const row = [...host.querySelectorAll('aside article')].find((a) => a.textContent!.includes('3.60 a unit.'))!
    await act(async () => row.querySelector<HTMLElement>('[aria-label="Bring to #design"]')!.click())
  }
  await bring()
  expect(text()).toContain('Everyone in #design will be able to read this.')
  expect(box('Message #design')!.value).toBe('')
  await press('Keep private')
  expect(text()).not.toContain('will be able to read this')
  await bring()
  await press('Bring')
  expect(box('Message #design')!.value).toContain('3.60 a unit.')
  expect(open).toEqual([])

  // A locked box is for other people than that line says.
  await type('Message #design', '')
  await press('Private')
  await bring()
  expect(button('Bring')).toBeUndefined()
  expect(box('Ask privately')!.value).toBe('')
})

it('leads back to a private draft that was left under a message', async () => {
  await start('priya')
  await until(() => expect(button('Ask privately')).toBeTruthy())
  await act(async () => [...host.querySelectorAll<HTMLElement>('[aria-label="Ask privately"]')].at(-1)!.click())
  await type('Ask privately', 'Half a question')
  await press('Close private conversation')
  expect(box('Ask privately')).toBeNull()
  await press('Private draft')
  expect(box('Ask privately')!.value).toBe('Half a question')
})

it('gives the card to the bot’s owner alone, whole, and decides once', async () => {
  await start('ana')
  await until(() => expect(sent('groups.approvals.list').length).toBeGreaterThan(0))
  expect(text()).not.toContain('Scout wants to answer')
  act(() => root.unmount())
  root = createRoot(host)

  await start('sam')
  await until(() => expect(text()).toContain('Scout wants to answer Priya'))
  const card = host.querySelector('.group-approval')!
  expect(card.textContent).toContain('Yes, from 3 to 5. I’m at the clinic before that.')
  expect(card.textContent).toContain('map.png')
  expect(card.textContent).toContain('you, Priya and Ana (Group owner)')
  // It is not part of anybody's message.
  expect(card.closest('.group-row-content')).toBeNull()

  service.fail.set('groups.approvals.decide', { code: 'timeout', lost: true })
  await press('Allow Once')
  await until(() => expect(text()).toContain('Can’t confirm yet.'))
  expect([button('Reject')!.disabled, button('Allow for Today')!.disabled]).toEqual([true, true])
  await press('Allow Once')
  await until(() => expect(host.querySelector('.group-approval')).toBeNull())
  const decided = sent('groups.approvals.decide')
  expect(new Set(decided.map((d) => d.opId)).size).toBe(1)
  expect(decided.map((d) => [d.decision, d.digest])).toEqual([['once', 'd1'], ['once', 'd1']])
})

it('shows a changed card before anything can be allowed', async () => {
  await start('sam')
  await until(() => expect(button('Allow Once')).toBeTruthy())
  // Kim was added while it was being read.
  Object.assign(service.cards[0], { state: 'void', digest: 'd2', changed: ['readers'] })
  await press('Allow Once')
  await until(() => expect(text()).toContain('Something changed, so this was not sent.'))
  expect(button('Allow Once')).toBeUndefined()
  Object.assign(service.cards[0], { state: 'open' })
  await press('Check again')
  await until(() => expect(button('Allow Once')).toBeTruthy())
  expect(sent('groups.approvals.decide')).toMatchObject([{ digest: 'd1' }])
})

it('says that a card was not sent when the person does not confirm it, and leaves every choice open', async () => {
  await start('sam')
  await until(() => expect(button('Allow Once')).toBeTruthy())
  service.fail.set('groups.approvals.decide', { code: 'not_confirmed' })
  await press('Allow Once')
  await until(() => expect(text()).toContain('This was not confirmed, so it was not sent.'))
  expect(['Reject', 'Allow for Today', 'Allow Once'].map((name) => button(name)!.disabled)).toEqual([false, false, false])
  // Once it may have gone out, a try that is not confirmed does not make that certain.
  service.fail.set('groups.approvals.decide', { code: 'timeout' })
  await press('Allow Once')
  await until(() => expect(text()).toContain('Can’t confirm yet.'))
  service.fail.set('groups.approvals.decide', { code: 'not_confirmed' })
  await press('Allow Once')
  await until(() => expect(button('Allow Once')!.disabled).toBe(false))
  expect(text()).toContain('Can’t confirm yet.')
  expect([button('Reject')!.disabled, button('Allow for Today')!.disabled]).toEqual([true, true])
})

it('counts unread private messages in the sidebar for channels that are not open, with one read for all of them', async () => {
  await start('priya')
  const side = document.body.appendChild(document.createElement('div'))
  const tree = createRoot(side)
  try {
    const { conversation } = service.held.get('p-prices')!
    Object.assign(conversation, { channelId: 'general', unread: 2 })
    await act(async () => tree.render(createElement(GroupsTree, { active: true })))
    await act(async () => permissionsChanged({ groupId: 'atlas', what: 'private' }))
    const row = (name: string) => side.querySelector(`[aria-label="Open #${name}"]`)!
    await until(() => expect(row('general').querySelector('[aria-label="2 unread private"]')).toBeTruthy())
    expect(row('design').querySelector('.group-unread-private')).toBeNull()
    expect(sent('groups.private.list').some((input) => 'channelId' in input)).toBe(false)
    // Taken out of it: the count goes with it.
    service.held.get('p-prices')!.members = []
    await act(async () => permissionsChanged({ groupId: 'atlas', what: 'private' }))
    await until(() => expect(side.querySelector('.group-unread-private')).toBeNull())
  } finally {
    await act(async () => tree.unmount())
    side.remove()
  }
})

it('opens a private conversation beside its channel from a notification, and says nothing of one that is not theirs', async () => {
  await start('priya')
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  const at = { groupId: 'atlas', channelId: 'design' }
  await act(() => useChatsStore.getState().openGroupPlace({ ...at, conversationId: 'p-prices' }))
  await until(() => expect(host.querySelector('aside[aria-label="Private conversation"]')?.textContent).toContain('3.60 a unit.'))
  await act(() => useChatsStore.getState().openGroupPlace({ ...at, conversationId: 'gone' }))
  await until(() => expect(host.querySelector('aside[aria-label="Private conversation"]')?.textContent).toContain('This message isn’t available.'))
})

it('adds the people a role has now, each by name, and sends only their names on', async () => {
  await start('kim')
  await until(() => expect(button('Private')).toBeTruthy())
  await press('Private')
  await type('Ask privately', 'Is the poster done?')
  await until(() => expect(sent('groups.roles.list').length).toBeGreaterThan(0))
  await choose('Design')
  await until(() => expect([button('Remove Priya'), button('Remove Sam')].every(Boolean)).toBe(true))
  // Somebody who joins the role after that was not chosen.
  service.roles.roles[0]!.memberIds = ['priya', 'sam', 'leo']
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'roles' }))
  await until(() => expect(text()).toContain('Only you, Priya, Sam and Ana (Group owner)'))
  await enter('Ask privately')
  await until(() => expect(sent('groups.private.start')).toMatchObject([{ memberIds: ['priya', 'sam'], botIds: [] }]))
})

it('names every bot and person an answer goes to, also where everyone reads it, and not the bot that answers', async () => {
  const line = () => host.querySelector('.group-approval-readers p')!.textContent
  const show = async (change: Partial<(typeof service.cards)[0]['audience']>) => {
    Object.assign(service.cards[0]!.audience, change)
    await act(async () => permissionsChanged({ groupId: 'atlas', what: 'approvals' }))
  }
  await start('sam')
  await until(() => expect(line()).toBe('Who will read this: you, Priya and Ana (Group owner)'))
  // Ledger is Kim's, who is a member there. Scout is the one that answers.
  const both = [{ botId: 'scout', name: 'Scout' }, { botId: 'ledger', name: 'Ledger' }]
  const kim = { memberId: 'kim', name: 'Kim', why: 'member' as const }
  await show({ version: 2, bots: both, readers: [...service.cards[0]!.audience.readers, kim] })
  await until(() => expect(line()).toBe('Who will read this: you, Priya, Kim, Ana (Group owner) and Ledger'))
  // Fewer people: the bots that still get it stay named.
  await press('Choose fewer')
  await act(async () => [...host.querySelectorAll<HTMLElement>('.group-approval-fewer label')].find((l) => l.textContent === 'Kim')!.querySelector('input')!.click())
  expect(line()).toBe('Who will read this: you, Priya, Ana (Group owner) and Ledger')
  await press('Back')
  await show({ version: 3, everyone: true, laterReadEarlier: true })
  await until(() => expect(line()).toBe('Who will read this: everyone in the Group, Ledger and people who join later'))
  // The service may leave the names out then, so there is no list to take somebody off.
  expect(button('Choose fewer')).toBeUndefined()
})

it('allows nothing while nobody can say who would read it', async () => {
  await start('sam')
  await until(() => expect(button('Allow Once')).toBeTruthy())
  service.cards[0]!.audience.unconfirmed = true
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'approvals' }))
  await until(() => expect(text()).toContain('Who will read this: Can’t check right now.'))
  expect([button('Allow Once')!.disabled, button('Allow for Today')!.disabled, button('Reject')!.disabled]).toEqual([true, true, false])
  delete service.cards[0]!.audience.unconfirmed
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'approvals' }))
  await until(() => expect(button('Allow Once')!.disabled).toBe(false))
  // Somebody may be added while the server is away.
  await act(async () => useGroupsStore.getState().chat!.store.setState({ live: 'reconnecting' }))
  expect(text()).toContain('Who will read this: Can’t check right now.')
  expect(button('Allow Once')!.disabled).toBe(true)
})

it('leads from a message to its private replies: how many there are, and the faces of those who wrote them', async () => {
  await start('priya')
  const { conversation } = service.held.get('p-prices')!
  const say = async (change: Partial<typeof conversation>) => {
    Object.assign(service.held.get('p-prices')!.conversation, change)
    await act(async () => permissionsChanged({ groupId: 'atlas', what: 'private' }))
  }
  await until(() => expect(replies()?.textContent).toContain('3 replies'))
  const row = replies()!
  expect(row.closest('article')!.textContent).toContain('what does the new supplier charge?')
  expect(row.querySelector('.group-replies-open')!.textContent).toBe('Open')
  expect(row.querySelector('[aria-label="Private"]')).toBeTruthy()
  // Ledger answered twice and Priya once. Ana reads it too, and wrote nothing.
  expect([...row.querySelectorAll('.group-replies-faces > span')].map((f) => f.getAttribute('title'))).toEqual(['Ledger', 'Priya'])
  expect(text()).not.toContain('answered privately')
  // What waits for somebody is as it was.
  expect(text()).toContain('Waiting for Sam.')
  expect(button('Cancel')).toBeTruthy()
  // As the service counts, whatever is loaded here.
  await say({ count: 1 })
  await until(() => expect(replies()!.textContent).toContain('1 reply'))
  await say({ count: 1204 })
  await until(() => expect(replies()!.textContent).toContain(`${(1204).toLocaleString()} replies`))
  await openReplies()
  await until(() => expect(host.querySelector('aside')?.textContent).toContain('3.60 a unit.'))
  expect(replies()!.getAttribute('aria-expanded')).toBe('true')
  await openReplies()
  expect(host.querySelector('aside')).toBeNull()
})

it('shows no branch before the service confirmed it, and takes it away with the access or the connection', async () => {
  // Kim sees the question alone, and Priya nothing yet while the answer is on its way.
  await start('kim')
  await until(() => expect(sent('groups.private.list').length).toBeGreaterThan(0))
  expect(branches()).toEqual([])
  act(() => root.unmount())
  root = createRoot(host)

  await start('priya')
  await until(() => expect(branches()).toHaveLength(1))
  const live = (state: string) => act(async () => useGroupsStore.getState().chat!.store.setState({ live: state as never }))
  await live('reconnecting')
  expect(branches()).toEqual([])
  await live('on')
  await until(() => expect(branches()).toHaveLength(1))
  service.fail.set('groups.private.list', { code: 'timeout' })
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'private' }))
  await until(() => expect(branches()).toEqual([]))
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'private' }))
  await until(() => expect(branches()).toHaveLength(1))
  // Taken out of it.
  service.held.get('p-prices')!.members = ['ana']
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'private' }))
  await until(() => expect(branches()).toEqual([]))
  expect(text()).not.toMatch(/\d repl/)
})

it('gives each private conversation under a message a branch of its own, with a few faces and how many more', async () => {
  await start('priya')
  await until(() => expect(branches()).toHaveLength(1))
  const { p, more } = { p: service.held.get('p-prices')!, more: ['leo', 'sam', 'kim', 'gone'] }
  p.messages = [...p.messages, ...more.map((memberId, i) => ({ memberId, messageId: 'x' + i, sequence: String(4 + i), text: 'x' }))]
  service.held.set('p-two', { ...p, messages: p.messages.slice(0, 1), conversation: { ...p.conversation, conversationId: 'p-two', count: 1 } })
  service.held.set('p-else', { ...p, conversation: { ...p.conversation, conversationId: 'p-else', under: 'm4', count: 2 } })
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'private' }))
  await until(() => expect(branches()).toHaveLength(3))
  const [first, second] = branches()
  expect(first!.closest('article')).toBe(second!.closest('article'))
  expect(first!.querySelectorAll('.group-replies-faces > span')).toHaveLength(3)
  expect(first!.querySelector('.group-replies-faces > small')!.textContent).toBe('+3')
  expect(second!.textContent).toContain('1 reply')
  expect(second!.querySelectorAll('.group-replies-faces > span')).toHaveLength(1)
})

it('names nobody again after private replies inside a private conversation, only in the channel', async () => {
  await start('priya')
  const p = service.held.get('p-prices')!
  p.messages = [...p.messages, ...['x0', 'x1'].map((messageId, i) => ({ memberId: 'priya', messageId, sequence: String(4 + i), text: messageId }))]
  service.held.set('p-two', { ...p, conversation: { ...p.conversation, conversationId: 'p-two', under: 'x0' } })
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'private' }))
  await until(() => expect(branches()).toHaveLength(1))
  // Both are Priya's, ten minutes apart: the first one has the private replies under it.
  const named = (messageId: string) => !!host.querySelector(`[data-message-id="${messageId}"] .group-row-by`)
  expect(named('m3')).toBe(true)
  await openReplies()
  await until(() => expect(host.querySelector('aside [data-message-id="x0"] .group-replies')).not.toBeNull())
  expect([named('x0'), named('x1')]).toEqual([true, false])
})

it('takes a role off again without those who were chosen by name or have another ticked role', async () => {
  await start('kim')
  await until(() => expect(button('Private')).toBeTruthy())
  await press('Private')
  await until(() => expect(sent('groups.roles.list').length).toBeGreaterThan(0))
  const chosen = () => buttons().flatMap((b) => b.getAttribute('aria-label')?.match(/^Remove (.*)/)?.[1] ?? []).sort()
  await press('Add a bot or a person')
  const tick = (name: string) => act(async () => [...document.body.querySelectorAll<HTMLElement>('[role="checkbox"]')].find((b) => b.getAttribute('aria-label') === name)!.click())
  // Design is Priya and Sam, Finance is Leo and Priya.
  await tick('Sam')
  await tick('Design')
  await tick('Finance')
  expect(chosen()).toEqual(['Leo', 'Priya', 'Sam'])
  await tick('Design')
  // Priya is in Finance too, and Sam was chosen by name.
  expect(chosen()).toEqual(['Leo', 'Priya', 'Sam'])
  await tick('Finance')
  expect(chosen()).toEqual(['Sam'])
  await tick('Sam')
  expect(chosen()).toEqual([])
})

it('takes everything private away at once when access changed, and brings back only what a newer answer gives', async () => {
  await start('priya')
  await until(() => expect(branches()).toHaveLength(1))
  await openReplies()
  await until(() => expect(host.querySelector('aside')?.textContent).toContain('3.60 a unit.'))
  await type('Reply privately', 'Half a thought')
  const answers: (() => void)[] = []
  const { request } = service
  service.request = async (method: string, input: unknown) => {
    if (method === 'groups.features' || method.startsWith('groups.private.')) await new Promise<void>((resolve) => answers.push(resolve))
    return request(method, input)
  }
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  // Nothing on the old word: no row, no words, and no answer from the buttons, which only keep their place.
  expect(branches()).toEqual([])
  expect(host.querySelector('aside')?.textContent ?? '').not.toContain('3.60 a unit.')
  for (const name of ['Private', 'Private conversations']) {
    expect(button(name)?.getAttribute('aria-disabled')).toBe('true')
    await press(name)
  }
  expect(box('Ask privately')).toBeFalsy()
  expect(host.querySelector('aside[aria-label="Private conversations"]')).toBeNull()
  // It ended for this person, and an ordinary channel goes on.
  service.offered = service.offered.filter((method) => !method.startsWith('groups.private.'))
  service.held.get('p-prices')!.members = []
  service.request = request
  await act(async () => answers.forEach((go) => go()))
  await until(() => expect(sent('groups.features').length).toBeGreaterThan(1))
  expect(branches()).toEqual([])
  expect(text()).not.toContain('3.60 a unit.')
  expect(['Private', 'Private conversations'].filter((name) => button(name))).toEqual([])
  expect(box('Message #design')).toBeTruthy()
  expect(open).toEqual([])
})

it('keeps a locked draft locked in a Group without private conversations, and says that it is not sent', async () => {
  await start('priya')
  await until(() => expect(button('Private')).toBeTruthy())
  await press('Private')
  await type('Ask privately', 'For Sam only')
  await choose('Sam')
  service.offered = service.offered.filter((method) => !method.startsWith('groups.private.'))
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  await until(() => expect(text()).toContain('Can’t check who would read this right now.'))
  service.stopped = true
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  await until(() => expect(text()).toContain('Private conversations aren’t available in this Group. This stays here and isn’t sent.'))
  await enter('Ask privately')
  expect(box('Ask privately')!.value).toBe('For Sam only')
  expect([open, sent('groups.private.start')]).toEqual([[], []])
})

it('shows a picked bot in the box of a private conversation, and asks it with the reply', async () => {
  await start('priya')
  await until(() => expect(replies()).toBeTruthy())
  await openReplies()
  await until(() => expect(box('Reply privately')).toBeTruthy())
  const area = box('Reply privately')!.closest<HTMLElement>('.group-input-area')!
  const log = host.querySelector('[role="log"][aria-label="Private messages"]')!
  await act(async () => log.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click())
  const quoted = area.querySelector('.composer-reply-text')!.textContent!
  await act(async () => {
    const { chat: profileChat, view } = useGroupsStore.getState()
    profileChat!.edit(view!, '@Ledger check', { start: 0, end: 7, botId: 'ledger' }, 'p-prices')
  })
  await until(() => expect(area.querySelector('.composer-name')?.textContent).toBe('@Ledger'))
  expect(area.querySelector('.composer-reply-text')!.textContent).toBe(quoted)
  expect(box('Reply privately')!.value).toBe('@Ledger check')
  await enter('Reply privately')
  await until(() => expect(sent('groups.private.send')).toMatchObject([{ conversationId: 'p-prices', mentions: ['ledger'] }]))
  expect(open).toEqual([])
})
