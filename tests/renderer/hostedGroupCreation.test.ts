// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import type { HostedGroupsState } from '../../src/shared/groups'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { ChatsSidebar } = await import('../../src/renderer/components/chats/ChatsSidebar')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { hostedCreation } = await import('../../src/renderer/stores/hostedGroupCreation')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root
let profile = 0
const state = (available: boolean): HostedGroupsState => ({
  available,
  linked: true,
  recoveryScope: 'scope',
  displayName: 'Ana'
})

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  useChatsStore.setState(useChatsStore.getInitialState())
  setBotsClient(null)
})

function Link({ id }: { id: string }) {
  useProfileGroups(id, true)
  return null
}

async function mount(hosted: HostedGroupsState | 'older') {
  const request = vi.fn(async (method: string) => {
    if (method === 'groups.list') return { groups: [] }
    if (method === 'groups.hosted.state') {
      if (hosted === 'older') throw Object.assign(new Error(), { code: 'unsupported' })
      return hosted
    }
    throw new Error('Unexpected ' + method)
  })
  const bots = fakeBots()
  installPreload(bots, { platformRequest: { request }, chats: {}, app: {} })
  setBotsClient(bots.client)
  await act(async () => {
    const id = 'profile-' + ++profile
    useChatsStore.getState().activate(id)
    root.render(createElement('div', null, createElement(Link, { id }), createElement(ChatsSidebar)))
  })
  await act(async () => undefined)
  return request
}

const plus = () => host.querySelector('button[aria-label="Create a new Group"]')

it('shows the Groups + with no agents when hosted creation is available', async () => {
  await mount(state(true))
  expect(useChatsStore.getState().snapshot.agents ?? []).toHaveLength(0)
  expect(useGroupsStore.getState().creation?.scope).toBe('scope')
  expect(plus()).toBeTruthy()
})

it('attaches no creation adapter with an older helper or MMS', async () => {
  await mount(state(false))
  expect(useGroupsStore.getState().creation).toBeNull()
  expect(plus()).toBeNull()
  await act(async () => root.render(createElement('div')))
  await mount('older')
  expect(useGroupsStore.getState().creation).toBeNull()
  expect(plus()).toBeNull()
})

it('signs in through Plus and answers ready once the profile is linked', async () => {
  let linked = false
  const call = vi.fn(async (method: string) => {
    if (method === 'groups.hosted.prepare') return { state: linked ? 'ready' : 'sign_in' }
    return { state: 'cancelled' }
  })
  const signIn = vi.fn(async () => {
    linked = true
  })
  const adapter = hostedCreation(state(true), call as never, { signIn, sleep: async () => undefined })
  expect(await adapter['groups.confirm']({ operationId: 'x', decision: 'sign_in' })).toEqual({ state: 'ready' })
  expect(signIn).toHaveBeenCalledTimes(1)
  // Already signed in: no second sign-in.
  expect(await adapter['groups.confirm']({ operationId: 'x', decision: 'sign_in' })).toEqual({ state: 'ready' })
  expect(signIn).toHaveBeenCalledTimes(1)
  const submitCode = vi.fn(async () => undefined)
  linked = false
  const paste = hostedCreation(state(true), call as never, { submitCode, sleep: async () => undefined })
  const handle = paste.protectInput('CODE-1')
  await paste['groups.confirm']({ operationId: 'x', decision: 'sign_in', codeHandle: handle })
  expect(submitCode).toHaveBeenCalledWith('CODE-1')
})

it('refuses private servers until slice S1', async () => {
  const adapter = hostedCreation(state(true), vi.fn() as never)
  await expect(
    adapter['groups.connect']({ intent: 'create', locator: 'server_link', codeHandle: 'h' })
  ).rejects.toMatchObject({ code: 'unsupported' })
  expect(await adapter['groups.confirm']({ operationId: 'x', decision: 'connect', candidateId: 'c' })).toEqual({
    state: 'failed',
    errorCode: 'unsupported'
  })
})
