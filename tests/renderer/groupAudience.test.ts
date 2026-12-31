// @vitest-environment jsdom
/**
 * Who can read the open channel, above its messages. Wrong names here are how somebody writes to a person they did not
 * mean to. Inputs: an older service (the Group's own details, whole or not), a service that says it (with a reader who
 * was not chosen), and what makes an earlier answer wrong: a change, a failure, an answer that comes late, a missed
 * word, lost access, another account and no connection.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createStore } from 'zustand/vanilla'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GroupAudience, GroupReader } from '../../src/shared/groupPermissions'
import { atlas } from '../fixtures/groups/atlas'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupWorkspace } = await import('../../src/renderer/components/groups/GroupWorkspace')
const { useChannelAudience } = await import('../../src/renderer/components/groups/GroupAudience')
const { GroupResponderDialog } = await import('../../src/renderer/components/groups/GroupResponders')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const permissions = await import('../../src/renderer/stores/groupPermissions')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, api: ReturnType<typeof atlas>
let profile = 0
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
const line = () => host.querySelector('.chat-conversation-header')!.textContent!
const UNKNOWN = 'Can’t check who can read this'
/** Being asked is no failure: it says so, and names nobody. */
const CHECKING = 'Checking…'

async function open(channelId = 'design') {
  await act(async () => {
    const id = 'audience-' + ++profile
    useGroupsStore.getState().activate(id)
    await useGroupsStore.getState().connect(id, api)
    await useGroupsStore.getState().open('atlas', channelId)
    root.render(createElement(GroupWorkspace))
  })
  await settle()
}
const reader = (memberId: string, name: string, why: GroupReader['why'], botId?: string): GroupReader => ({ memberId, name, why, ...(botId ? { botId } : {}) })
const readers = (version: number, ...who: GroupReader[]): GroupAudience => ({
  version, everyone: false, readers: who, bots: [{ botId: 'build', name: 'Build' }], laterReadEarlier: true
})
const YOU = reader('mina', 'Mina', 'you')
const SAM = reader('sam', 'Sam', 'member')
const JO = reader('jo', 'Jo', 'bot_owner', 'build')
/** A service whose answers to "who can read" are given by hand, in any order. */
function service(offered = ['groups.audience']) {
  const waiting: { answer(value: GroupAudience): Promise<void>; fail(code: string): Promise<void> }[] = []
  const link = () => permissions.linkPermissions(((method: string) => {
    expect(method).toBe('groups.audience')
    return new Promise((resolve, reject) => waiting.push({
      answer: (value) => act(async () => resolve(value)),
      fail: (code) => act(async () => reject(Object.assign(new Error(), { code })))
    }))
  }) as never, offered)
  return { waiting, link }
}

beforeEach(() => {
  api = atlas()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  permissions.linkPermissions(undefined)
  host.remove()
})

it('names the members an older service confirms, and nobody when its details are not whole', async () => {
  await open()
  expect(line()).toContain('You, Notes and Jo can read this')
  await open('general')
  expect(line()).toContain('Everyone in the Group can read this')
  // Jo is in the channel and not (yet) in the details of the Group.
  await open()
  await act(async () => useGroupsStore.setState(({ view }) => ({
    view: { ...view!, group: { ...view!.group, members: view!.group.members.filter((m) => m.memberId !== 'jo') } }
  })))
  expect(line()).toContain(UNKNOWN)
})

it('names nobody on an older service when a bot’s owner is not in the channel', async () => {
  await open()
  expect(line()).toContain('Jo can read this')
  // Notes is Mina's, who is in #design. Now it is Sam's, who is not.
  await act(async () => useGroupsStore.setState(({ view }) => ({
    view: { ...view!, group: { ...view!.group, bots: view!.group.bots.map((b) => ({ ...b, ownerMemberId: 'sam' })) } }
  })))
  expect(line()).toContain(UNKNOWN)
})

it.each(['reconnecting', 'full'])('hides readers while the watch is %s and waits for a fresh answer', async (state) => {
  const { waiting, link } = service()
  link()
  await open()
  await waiting[0].answer(readers(1, YOU, SAM))
  const live = createStore<{ live: string; read?: unknown }>(() => ({ live: 'on', read: useGroupsStore.getState().view }))
  const Line = () => {
    const { audience, checking } = useChannelAudience(useGroupsStore((s) => s.view)!)
    return createElement('p', { className: 'chat-conversation-header' }, audience ? audience.readers.map((r) => r.name).join() : checking ? CHECKING : UNKNOWN)
  }
  await act(async () => {
    useGroupsStore.setState({ chat: { store: live } as never })
    root.render(createElement(Line))
  })
  expect(line()).toBe('Mina,Sam')
  // Somebody can be added meanwhile, and no word of it comes.
  await act(async () => live.setState({ live: state }))
  expect(line()).toBe(UNKNOWN)
  await act(async () => {
    live.setState({ live: 'on' })
    permissions.permissionsMissed('atlas', true)
  })
  expect(line()).toBe(CHECKING)
  await waiting.at(-1)!.answer(readers(2, YOU, SAM, JO))
  expect(line()).toBe('Mina,Sam,Jo')
})

it('asks for the readers only once the messages of the channel are there', async () => {
  const { waiting, link } = service()
  link()
  await open()
  await act(async () => root.render(null))
  await act(async () => permissions.forgetPermissions('atlas'))
  const chat = createStore<{ live: string; read?: unknown; told?: object }>(() => ({ live: 'on' }))
  const Line = () => {
    const { audience, checking } = useChannelAudience(useGroupsStore((s) => s.view)!)
    return createElement('p', { className: 'chat-conversation-header' }, audience ? audience.readers.map((r) => r.name).join() : checking ? CHECKING : UNKNOWN)
  }
  const asks = waiting.length
  await act(async () => {
    useGroupsStore.setState({ chat: { store: chat } as never })
    root.render(createElement(Line))
  })
  // Another channel's messages are no answer for this one's.
  const { view } = useGroupsStore.getState()
  await act(async () => chat.setState({ read: { ...view } }))
  expect(waiting).toHaveLength(asks)
  expect(line()).toBe(CHECKING)
  // They can't be read, so nobody is asked: that is no check on its way.
  await act(async () => permissions.goesFirst(Promise.reject(new Error())).catch(() => {}))
  expect(line()).toBe(UNKNOWN)
  // Nor are its own, while the Group is known to be another one by now.
  await act(async () => chat.setState({ read: view, told: { groupId: 'atlas', revision: String(BigInt(view!.group.revision) + 1n) } }))
  expect(waiting).toHaveLength(asks)
  await act(async () => chat.setState({ told: { groupId: 'atlas', revision: view!.group.revision } }))
  expect(waiting).toHaveLength(asks + 1)
  await waiting.at(-1)!.answer(readers(1, YOU, JO))
  expect(line()).toBe('Mina,Jo')
})

it('takes the names away as soon as the people changed, before the new answer is there', async () => {
  const { waiting, link } = service()
  link()
  await open()
  await waiting[0].answer(readers(1, YOU, SAM))
  await act(async () => permissions.permissionsMissed('atlas'))
  expect(line()).toContain(CHECKING)
  await waiting[1].answer(readers(2, YOU))
  expect(line()).not.toContain('Sam')
})

const NOTES = { botId: 'notes', name: 'Notes', instanceId: 'claude', model: 'sonnet', instructions: '', allowed: ['mina'], state: 'ready' as const }
it('says on a bot’s sheet who can read its answers, and that it can’t when it can’t', async () => {
  const who = (everyone: boolean) => {
    const view = useGroupsStore.getState().view!
    const responders = { listed: { account: 'a', models: [], bots: [] }, online: true, waiting: () => undefined, save: vi.fn() }
    return act(async () => {
      root.render(createElement(GroupResponderDialog, { view: everyone ? view : { ...view, channel: { ...view.channel, revision: '1' } }, bot: NOTES, responders: responders as never, onClose() {} }))
    })
  }
  const sheet = () => document.body.querySelector('[role="dialog"]')!.textContent!
  await open('general')
  await who(true)
  expect(sheet()).toContain('Everyone in the Group can read its answers')
  // The channel was read at another revision than the Group: its members are not confirmed.
  await who(false)
  expect(sheet()).toContain('Can’t check who can read its answers')
})

it('names nobody while there is no connection', async () => {
  await open()
  await act(async () => useGroupsStore.setState({ online: false }))
  expect(line()).toContain(UNKNOWN)
})

it('names a reader who comes with a bot, and why, as the service says', async () => {
  const { waiting, link } = service()
  link()
  await open()
  expect(line()).toContain(CHECKING)
  await waiting[0].answer(readers(1, YOU, SAM, JO))
  expect(line()).toContain('You, Build, Sam and Jo (Build’s owner) can read this')
})

it('never leaves earlier names standing once they may be wrong', async () => {
  const { waiting, link } = service()
  link()
  await open()
  await waiting[0].answer(readers(1, YOU))
  const ask = () => act(async () => permissions.permissionsChanged({ groupId: 'atlas', what: 'audience' }))

  // The later question counts, whichever answer comes first.
  await ask()
  await ask()
  await waiting[2].answer(readers(3, YOU, SAM))
  await waiting[1].answer(readers(2, YOU))
  expect(line()).toContain('Sam')

  await ask()
  await waiting[3].fail('timeout')
  expect(line()).toContain(UNKNOWN)

  // Word was missed while the watch was away: asked again.
  await act(async () => permissions.permissionsMissed('atlas'))
  await waiting[4].answer({ ...readers(4, YOU, SAM), unconfirmed: true })
  expect(line()).toContain(UNKNOWN)
})

it.each([
  ['access to the channel is lost', () => permissions.forgetPermissions('atlas', 'design')],
  ['another account signs in', () => permissions.resetPermissions()]
])('drops an answer that was on its way when %s', async (_, lose) => {
  const { waiting, link } = service()
  link()
  await open()
  await act(async () => lose())
  await waiting[0].answer(readers(1, YOU, SAM))
  expect(line()).toContain(CHECKING)
  await waiting[1].answer(readers(2, YOU, JO))
  expect(line()).toContain('Jo (Build’s owner)')
})

it('names the readers before it is known what else works in the Group', async () => {
  const asked: string[] = []
  let answer!: (value: GroupAudience) => void
  permissions.linkPermissions(((method: string) => {
    asked.push(method)
    return new Promise((resolve) => method === 'groups.audience' && (answer = resolve as never))
  }) as never, ['groups.features', 'groups.audience', 'groups.approvals.list'])
  await open()
  // Not the members of the Group's details either: the service is the one that says it.
  expect(line()).toContain(CHECKING)
  expect(asked).toEqual(['groups.audience'])
  await act(async () => answer(readers(1, YOU, SAM)))
  expect(line()).toContain('You, Build and Sam can read this')
  expect(asked).toContain('groups.features')
})

it('offers nothing private on a service that does not say what works in each Group', () => {
  permissions.linkPermissions((() => new Promise(() => {})) as never, ['groups.audience', 'groups.private.start', 'made.up'])
  let offers: ReturnType<typeof permissions.useOffered>
  const Probe = () => ((offers = permissions.useOffered('atlas')), null)
  act(() => root.render(createElement(Probe)))
  expect(offers!('groups.audience')).toBe(true)
  expect(offers!('groups.private.start')).toBe(false)
})
