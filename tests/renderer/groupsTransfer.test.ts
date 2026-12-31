// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import { GROUP_CHAT_METHODS, GROUP_TRANSFER_METHODS, type GroupInfo, type GroupWatchEvent } from '../../src/shared/groups'
import { atlas } from '../fixtures/groups/atlas'
import { wireEvent, wireMessage, wirePage } from '../fixtures/groups/messages'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({
  MarkdownPreview: () => null
}))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({
  ComposerQuestionModal: () => null
}))
const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useBotsStore, setBotsClient } = await import('../../src/renderer/stores/botsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLElement
let root: Root
let profile = 0

function ProfileLink({ id }: { id: string }) {
  useProfileGroups(id, true)
  return null
}

const find = (label: string) =>
  [...document.body.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label
  )
const button = (label: string) => {
  const b = find(label)
  if (!b) throw new Error('Missing control ' + label)
  return b
}
const click = async (label: string) => {
  await act(async () => button(label).click())
}

function makeBridge(opts: { role: 'owner' | 'admin' | 'member'; capabilities: readonly string[]; features?: readonly string[]; private?: boolean; unread?: true }) {
  const base = atlas()
  const offer = vi.fn()
  const pending = vi.fn(async () => ({ groupId: 'atlas', offers: [] as unknown[] }))
  const accept = vi.fn()
  const status = vi.fn()
  let currentRole = opts.role
  let pushed: ((event: GroupWatchEvent) => void) | undefined
  const request = vi.fn(async (method: string, input: Record<string, unknown>) => {
    switch (method) {
      case 'groups.capabilities':
        return { capabilities: [...opts.capabilities] }
      case 'groups.features':
        if (opts.unread) throw Object.assign(new Error(), { code: 'unavailable' })
        return { methods: opts.features ?? [], ...(opts.private === undefined ? {} : { private: opts.private }) }
      case 'groups.list': {
        const res = await base['groups.list']({})
        return {
          groups: res.groups.map((g) =>
            g.groupId === 'atlas'
              ? { ...g, role: currentRole, myMemberId: currentRole === 'owner' ? 'jo' : 'sam' }
              : g
          )
        }
      }
      case 'groups.info': {
        const info = (await base['groups.info'](input as { groupId: string })) as GroupInfo
        if (input.groupId !== 'atlas') return info
        const myMemberId = currentRole === 'owner' ? 'jo' : 'sam'
        return {
          ...info,
          role: currentRole,
          myMemberId,
          members: info.members.map((m) =>
            m.memberId === myMemberId ? { ...m, role: currentRole } : m
          )
        }
      }
      case 'groups.channels.info':
        return base['groups.channels.info'](input as { groupId: string; channelId: string })
      case 'groups.open':
        return wirePage(
          input as { groupId: string; channelId: string },
          [
            { messageId: 'm1', memberId: 'jo', sequence: '1', text: 'Hello team' },
            {
              messageId: 'm2',
              memberId: 'jo',
              sequence: '2',
              text:
                '[mousse:transfer:offer:v1] {"transferId":"' +
                'a'.repeat(32) +
                '","successorId":"' +
                'b'.repeat(32) +
                '","revision":"1","expires":1}'
            },
            { messageId: 'm3', memberId: 'sam', sequence: '3', text: '[mousse:transfer:offer:v1] just kidding' },
            {
              messageId: 'm4',
              memberId: 'sam',
              sequence: '4',
              text: '[mousse:transfer:offer:v1] {"transferId":"example"}'
            },
            {
              messageId: 'm5',
              memberId: 'sam',
              sequence: '5',
              text:
                '[mousse:transfer:accept:v1] {"transferId":"' +
                'c'.repeat(32) +
                '","revision":"x","expires":-1,"acceptance":"sig"}'
            },
            {
              messageId: 'm6',
              memberId: 'sam',
              sequence: '6',
              text:
                '[mousse:transfer:accept:v1] {"transferId":"' +
                'c'.repeat(32) +
                '","revision":"1","expires":1,"acceptance":"sig"}'
            }
          ].map(wireMessage)
        )
      case 'groups.watch':
        return { groupId: input.groupId, channels: (input.channelIds as string[]).map((channelId) => ({ channelId, head: '6', place: 'p' })) }
      case 'groups.unwatch':
        return {}
      case 'groups.transfer.offer':
        return offer(input)
      case 'groups.transfer.pending':
        return pending(input)
      case 'groups.transfer.accept':
        return accept(input)
      case 'groups.transfer.status':
        return status(input)
      default:
        throw Object.assign(new Error('Unsupported ' + method), { code: 'unsupported' })
    }
  })
  installPreload(fakeBots(), {
    platformRequest: { request },
    chats: {
      onGroupsChanged: () => () => {},
      onGroupWatch: (fn: typeof pushed) => {
        pushed = fn
        return () => {
          pushed = undefined
        }
      }
    },
    app: { onServiceConnectionChanged: () => () => {} }
  })
  return {
    offer,
    pending,
    accept,
    status,
    request,
    push: (event: GroupWatchEvent) => act(async () => pushed?.(event)),
    setRole(role: 'owner' | 'admin' | 'member') {
      currentRole = role
    }
  }
}

async function mountGroup() {
  const id = 'profile-' + ++profile
  await act(async () => {
    useChatsStore.getState().activate(id)
    root.render(createElement('div', null, createElement(ProfileLink, { id }), createElement(ChatWorkspace)))
  })
  await act(async () => {
    await useGroupsStore.getState().open('atlas')
  })
  await act(async () => {
    useGroupsStore.getState().show('group')
  })
}

beforeEach(() => {
  const bots = fakeBots()
  installPreload(bots)
  setBotsClient(bots.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  useChatsStore.setState(useChatsStore.getInitialState())
  useBotsStore.setState(useBotsStore.getInitialState())
  setBotsClient(null)
})

it('hides transfer controls when capabilities are not advertised (Rule 7)', async () => {
  makeBridge({ role: 'owner', capabilities: GROUP_CHAT_METHODS })
  await mountGroup()
  expect(find('Transfer ownership…')).toBeUndefined()
})

it('lets the owner offer a transfer, reads a dropped reply back by status, and shows expired when window passes', async () => {
  const bridge = makeBridge({
    role: 'owner',
    capabilities: [...GROUP_CHAT_METHODS, ...GROUP_TRANSFER_METHODS]
  })
  bridge.offer.mockRejectedValueOnce(Object.assign(new Error('net'), { code: 'unavailable' }))
  bridge.status.mockResolvedValueOnce({
    opId: 'fixed',
    groupId: 'atlas',
    transferId: '1'.repeat(32),
    successorMemberId: 'sam',
    expectedRevision: '1',
    expires: 1,
    state: 'expired'
  })
  await mountGroup()
  // Internal transfer protocol messages are hidden from the chat transcript.
  expect(document.body.textContent).not.toContain('a'.repeat(32))

  await click('Transfer ownership…')
  await click('Transfer to Sam')
  expect(bridge.offer).toHaveBeenCalledTimes(1)
  const firstOpId = bridge.offer.mock.calls[0][0].opId

  // A dropped reply is read back by status with the same frozen opId, never resent (Rule 4).
  expect(find('Transfer to Sam')).toBeUndefined()

  // Checking status when expired shows "expired, try again".
  await click('Check status')
  expect(bridge.status.mock.calls[0][0]).toEqual({ groupId: 'atlas', opId: firstOpId })
  expect(bridge.offer).toHaveBeenCalledTimes(1)
  expect(document.body.textContent?.toLowerCase()).toContain('expired, try again')
})

it('shows Accept ownership? prompt to the successor and accepts with a frozen opId', async () => {
  const bridge = makeBridge({
    role: 'member',
    capabilities: [...GROUP_CHAT_METHODS, ...GROUP_TRANSFER_METHODS]
  })
  bridge.pending.mockResolvedValue({
    groupId: 'atlas',
    offers: [
      {
        transferId: '2'.repeat(32),
        fromMemberId: 'mina',
        expectedRevision: '9007199254740993',
        expires: Date.now() + 60_000,
        state: 'pending'
      }
    ]
  })
  bridge.accept.mockResolvedValue({
    opId: 'acc',
    groupId: 'atlas',
    transferId: '2'.repeat(32),
    expectedRevision: '9007199254740993',
    expires: Date.now() + 60_000,
    state: 'accepted'
  })
  await mountGroup()
  expect(document.body.textContent).toContain('Accept ownership?')
  await click('Accept ownership')
  expect(bridge.accept).toHaveBeenCalledTimes(1)
  expect(bridge.accept.mock.calls[0][0]).toMatchObject({
    groupId: 'atlas',
    transferId: '2'.repeat(32),
    expectedRevision: '9007199254740993'
  })
})

it('reads a lost offer reply back by status, never resends, and asks once per word', async () => {
  const bridge = makeBridge({
    role: 'owner',
    capabilities: [...GROUP_CHAT_METHODS, ...GROUP_TRANSFER_METHODS]
  })
  bridge.offer.mockRejectedValueOnce(Object.assign(new Error('lost'), { code: 'uncertain' }))
  bridge.status.mockImplementation(async (input: { opId: string }) => ({
    opId: input.opId,
    groupId: 'atlas',
    transferId: '1'.repeat(32),
    successorMemberId: 'sam',
    expectedRevision: '1',
    expires: Date.now() + 60_000,
    state: 'offered'
  }))
  await mountGroup()
  await act(async () => useGroupsStore.getState().show(null))
  // Ordinary text that only starts with the prefix is still shown, even when it looks like JSON.
  expect(document.body.textContent).toContain('just kidding')
  expect(document.body.textContent).toContain('{"transferId":"example"}')
  await act(async () => useGroupsStore.getState().show('group'))

  await click('Transfer ownership…')
  await click('Transfer to Sam')
  const opId = bridge.offer.mock.calls[0][0].opId
  expect(find('Check status')).toBeDefined()
  await click('Check status')
  expect(bridge.status).toHaveBeenCalledWith({ groupId: 'atlas', opId })
  await act(async () => useGroupsStore.getState().bumpTransferSignal())
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20))
  })
  expect(bridge.status.mock.calls.length).toBeLessThanOrEqual(2)
  expect(bridge.offer).toHaveBeenCalledTimes(1)
})

it('looks at an open offer at each word after Group info closes, so an acceptance is submitted in time, and never by time', async () => {
  const bridge = makeBridge({
    role: 'owner',
    capabilities: [...GROUP_CHAT_METHODS, ...GROUP_TRANSFER_METHODS]
  })
  const offered = {
    opId: 'live',
    groupId: 'atlas',
    transferId: '1'.repeat(32),
    successorMemberId: 'sam',
    expectedRevision: '1',
    expires: Date.now() + 60_000,
    state: 'offered'
  }
  bridge.offer.mockResolvedValueOnce(offered)
  bridge.status.mockResolvedValue(offered)
  await mountGroup()
  await click('Transfer ownership…')
  await click('Transfer to Sam')
  const opId = bridge.offer.mock.calls[0][0].opId
  await act(async () => useGroupsStore.getState().show('chat'))
  expect(find('Check status')).toBeUndefined()
  const word = () =>
    act(async () => {
      useGroupsStore.getState().bumpTransferSignal()
      await new Promise((r) => setTimeout(r, 20))
    })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 3200))
  })
  expect(bridge.status).not.toHaveBeenCalled()
  // The successor's acceptance is a message in the Group.
  await word()
  expect(bridge.status.mock.calls).toEqual([[{ groupId: 'atlas', opId }]])
  // One that comes while the answer to the last look is on its way is not missed.
  const answer = Promise.withResolvers<typeof offered>()
  bridge.status.mockReturnValueOnce(answer.promise)
  await word()
  await word()
  expect(bridge.status).toHaveBeenCalledTimes(2)
  bridge.status.mockResolvedValue({ ...offered, state: 'committed' })
  await act(async () => answer.resolve(offered))
  expect(bridge.status).toHaveBeenCalledTimes(3)
  // Committed: it is not looked at any more.
  await word()
  expect(bridge.status).toHaveBeenCalledTimes(3)
}, 15000)

it('hands the Group over when the acceptance comes while another Group is on screen', async () => {
  const bridge = makeBridge({ role: 'owner', capabilities: [...GROUP_CHAT_METHODS, ...GROUP_TRANSFER_METHODS, 'groups.watch'] })
  const offered = {
    opId: 'live',
    groupId: 'atlas',
    transferId: '1'.repeat(32),
    successorMemberId: 'sam',
    expectedRevision: '1',
    expires: Date.now() + 60_000,
    state: 'offered'
  }
  bridge.offer.mockResolvedValueOnce(offered)
  bridge.status.mockResolvedValue({ ...offered, state: 'committed' })
  await mountGroup()
  await click('Transfer ownership…')
  await click('Transfer to Sam')
  const opId = bridge.offer.mock.calls[0][0].opId
  const watched = () => bridge.request.mock.calls.filter(([method, input]) => method === 'groups.watch' && input.groupId === 'second').length
  const before = watched()
  await act(async () => useGroupsStore.getState().open('second'))
  // For the screen, beside the watch for its unread counts.
  await vi.waitFor(() => expect(watched()).toBeGreaterThan(before))
  expect(bridge.status).not.toHaveBeenCalled()
  const word = () => bridge.push({ ...wireEvent({ groupId: 'atlas', channelId: 'general' }, wireMessage({ sequence: '9' })), known: '6' })
  await word()
  expect(bridge.status.mock.calls).toEqual([[{ groupId: 'atlas', opId }]])
  expect(useGroupsStore.getState().target?.groupId).toBe('second')
  // It is settled: another message there asks for nothing.
  await word()
  expect(bridge.status).toHaveBeenCalledTimes(1)
})

it('looks at an offer once when its time is over', async () => {
  const bridge = makeBridge({ role: 'owner', capabilities: [...GROUP_CHAT_METHODS, ...GROUP_TRANSFER_METHODS] })
  const offered = {
    opId: 'live',
    groupId: 'atlas',
    transferId: '1'.repeat(32),
    successorMemberId: 'sam',
    expectedRevision: '1',
    expires: Date.now() - 500,
    state: 'offered'
  }
  bridge.offer.mockResolvedValueOnce(offered)
  bridge.status.mockResolvedValue({ ...offered, state: 'expired' })
  await mountGroup()
  await click('Transfer ownership…')
  await click('Transfer to Sam')
  await act(async () => useGroupsStore.getState().show('chat'))
  expect(bridge.status).not.toHaveBeenCalled()
  await act(async () => {
    await new Promise((r) => setTimeout(r, 1300))
  })
  expect(bridge.status).toHaveBeenCalledTimes(1)
})

it('lets the owner start a fresh offer when the child never journaled the first one', async () => {
  const bridge = makeBridge({
    role: 'owner',
    capabilities: [...GROUP_CHAT_METHODS, ...GROUP_TRANSFER_METHODS]
  })
  bridge.offer.mockRejectedValueOnce(Object.assign(new Error('pipe'), { code: 'unavailable' }))
  bridge.status.mockRejectedValueOnce(Object.assign(new Error('unknown'), { code: 'unknown_operation' }))
  bridge.offer.mockResolvedValueOnce({
    opId: 'next',
    groupId: 'atlas',
    transferId: '1'.repeat(32),
    successorMemberId: 'sam',
    expectedRevision: '1',
    expires: Date.now() + 60_000,
    state: 'offered'
  })
  await mountGroup()
  await act(async () => useGroupsStore.getState().show(null))
  // An acceptance-shaped message with an invalid revision and expiry stays visible.
  expect(document.body.textContent).toContain('"revision":"x"')
  expect(document.body.textContent).toContain('"revision":"1","expires":1,"acceptance":"sig"')
  await act(async () => useGroupsStore.getState().show('group'))
  await click('Transfer ownership…')
  await click('Transfer to Sam')
  const first = bridge.offer.mock.calls[0][0].opId
  await click('Check status')
  expect(document.body.textContent).toContain('The transfer didn’t start. Try again.')
  await click('Transfer to Sam')
  expect(bridge.offer).toHaveBeenCalledTimes(2)
  expect(bridge.offer.mock.calls[1][0].opId).not.toBe(first)
})

it.each([
  ['has private conversations', ['groups.private.list'], true],
  ['has none, though another Group may', [], false]
] as const)('says before a handover that private conversations stop, only where the Group %s', async (_name, features, says) => {
  const capabilities = [...GROUP_CHAT_METHODS, ...GROUP_TRANSFER_METHODS, 'groups.features', 'groups.private.list']
  const words = 'Changing owners stops private conversations in this Group. You won’t be able to open them or send new replies here'
  const told = async () => {
    if (says) await act(() => vi.waitFor(() => expect(document.body.textContent).toContain(words)))
    else expect(document.body.textContent).not.toContain('private conversations')
  }
  // The service says for each Group whether it has any.
  const owner = makeBridge({ role: 'owner', capabilities, features, private: says })
  await mountGroup()
  await act(() => vi.waitFor(() => expect(owner.request.mock.calls.some(([method]) => method === 'groups.features')).toBe(true)))
  await click('Transfer ownership…')
  await told()
  // Saying so is all it does: the handover goes on as before.
  expect(find('Transfer to Sam')).toBeTruthy()
  act(() => root.unmount())
  root = createRoot(host)

  const successor = makeBridge({ role: 'member', capabilities, features, private: says })
  successor.pending.mockResolvedValue({
    groupId: 'atlas',
    offers: [{ transferId: '2'.repeat(32), fromMemberId: 'mina', expectedRevision: '1', expires: Date.now() + 60_000, state: 'pending' }]
  })
  await mountGroup()
  await act(() => vi.waitFor(() => expect(document.body.textContent).toContain('Accept ownership?')))
  await told()
  if (says) expect(document.body.textContent).toContain('as the new owner you don’t get earlier private messages')
})

it.each([
  ['has them, though its connection is lost', { private: true }, 'Changing owners stops private conversations in this Group.'],
  ['can’t be asked now', { unread: true }, 'Can’t check whether this Group has private conversations. If it does, changing owners stops them.'],
  ['had them stopped', { features: ['groups.private.list'], private: false }, undefined]
] as const)('never leaves out the word on private conversations on a guess: the Group %s', async (_name, state, words) => {
  const bridge = makeBridge({ role: 'owner', capabilities: [...GROUP_CHAT_METHODS, ...GROUP_TRANSFER_METHODS, 'groups.features'], ...state })
  await mountGroup()
  await act(() => vi.waitFor(() => expect(bridge.request.mock.calls.some(([method]) => method === 'groups.features')).toBe(true)))
  await click('Transfer ownership…')
  if (words) await act(() => vi.waitFor(() => expect(document.body.textContent).toContain(words)))
  else await act(() => vi.waitFor(() => expect(document.body.textContent).not.toContain('private conversations')))
})
