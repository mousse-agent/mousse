// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import { GROUP_CHAT_METHODS, GROUP_TRANSFER_METHODS, type GroupInfo } from '../../src/shared/groups'
import { atlas } from '../fixtures/groups/atlas'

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

function makeBridge(opts: { role: 'owner' | 'admin' | 'member'; capabilities: readonly string[] }) {
  const base = atlas()
  const offer = vi.fn()
  const pending = vi.fn(async () => ({ groupId: 'atlas', offers: [] as unknown[] }))
  const accept = vi.fn()
  const status = vi.fn()
  let currentRole = opts.role
  const request = vi.fn(async (method: string, input: Record<string, unknown>) => {
    switch (method) {
      case 'groups.capabilities':
        return { capabilities: [...opts.capabilities] }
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
        return {
          groupId: input.groupId,
          channelId: input.channelId,
          head: '1',
          messages: [
            { messageId: 'm1', memberId: 'jo', sequence: '1', text: 'Hello team' },
            {
              messageId: 'm2',
              memberId: 'jo',
              sequence: '2',
              text: '[mousse:transfer:offer:v1] {"transferId":"aa"}'
            }
          ]
        }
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
    chats: { onGroupsChanged: () => () => {} },
    app: { onServiceConnectionChanged: () => () => {} }
  })
  return {
    offer,
    pending,
    accept,
    status,
    request,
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

it('lets the owner offer a transfer, freezes opId on retry, and shows expired when window passes', async () => {
  const bridge = makeBridge({
    role: 'owner',
    capabilities: [...GROUP_CHAT_METHODS, ...GROUP_TRANSFER_METHODS]
  })
  bridge.offer.mockRejectedValueOnce(Object.assign(new Error('net'), { code: 'unavailable' }))
  bridge.offer.mockResolvedValueOnce({
    opId: 'fixed',
    groupId: 'atlas',
    transferId: '1'.repeat(32),
    successorMemberId: 'sam',
    expectedRevision: '1',
    expires: Date.now() + 60_000,
    state: 'offered'
  })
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
  expect(document.body.textContent).not.toContain('[mousse:transfer:offer:v1]')

  await click('Transfer ownership…')
  await click('Transfer to Sam')
  expect(bridge.offer).toHaveBeenCalledTimes(1)
  const firstOpId = bridge.offer.mock.calls[0][0].opId

  // Retry reuses the exact same frozen opId (Rule 4).
  await click('Transfer to Sam')
  expect(bridge.offer).toHaveBeenCalledTimes(2)
  expect(bridge.offer.mock.calls[1][0].opId).toBe(firstOpId)

  // Checking status when expired shows "expired, try again".
  await click('Check status')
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
        fromMemberId: 'jo',
        expectedRevision: '1',
        expires: Date.now() + 60_000,
        state: 'pending'
      }
    ]
  })
  bridge.accept.mockResolvedValue({
    opId: 'acc',
    groupId: 'atlas',
    transferId: '2'.repeat(32),
    expectedRevision: '1',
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
    expectedRevision: '1'
  })
})
