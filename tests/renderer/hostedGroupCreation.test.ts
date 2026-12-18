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
  listReply = { groups: [] }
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

const signals = { engine: new Set<(c: { profileId?: string }) => void>(), service: new Set<(s: string) => void>() }
let hosted: HostedGroupsState | 'older'
let listReply: Record<string, unknown> = { groups: [] }
async function mount(initial: HostedGroupsState | 'older', answer?: (method: string, input: unknown) => Promise<unknown>) {
  hosted = initial
  signals.engine.clear()
  signals.service.clear()
  const request = vi.fn(answer ?? (async (method: string) => {
    if (method === 'groups.list') return listReply
    if (method === 'groups.hosted.state') {
      if (hosted === 'older') throw Object.assign(new Error(), { code: 'unsupported' })
      return hosted
    }
    throw new Error('Unexpected ' + method)
  }))
  const bots = fakeBots()
  installPreload(bots, {
    platformRequest: { request },
    chats: {},
    app: {
      onServiceConnectionChanged: (fn: (s: string) => void) => {
        signals.service.add(fn)
        return () => signals.service.delete(fn)
      }
    },
    netEngine: {
      onChanged: (fn: (c: { profileId?: string }) => void) => {
        signals.engine.add(fn)
        return () => signals.engine.delete(fn)
      }
    }
  })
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

const fire = async (signal: 'engine' | 'service') =>
  act(async () => {
    if (signal === 'engine') for (const fn of signals.engine) fn({})
    else for (const fn of signals.service) fn('ready')
    await Promise.resolve()
  })

it('shows the + once the helper starts after the window attached', async () => {
  await mount(state(false))
  expect(plus()).toBeNull()
  hosted = state(true)
  await fire('engine')
  await act(async () => undefined)
  expect(useGroupsStore.getState().creation?.scope).toBe('scope')
  expect(plus()).toBeTruthy()
})

it('rotates the creation adapter when the account changes and removes it on sign-out', async () => {
  const request = await mount(state(true))
  const first = useGroupsStore.getState().creation
  hosted = { ...state(true), recoveryScope: 'other' }
  await fire('engine')
  await act(async () => undefined)
  expect(useGroupsStore.getState().creation?.scope).toBe('other')
  expect(useGroupsStore.getState().creation?.port).not.toBe(first?.port)
  // Unchanged state: no reconnect.
  const lists = request.mock.calls.filter(([m]) => m === 'groups.list').length
  await fire('engine')
  await act(async () => undefined)
  expect(request.mock.calls.filter(([m]) => m === 'groups.list')).toHaveLength(lists)
  hosted = state(false)
  await fire('service')
  await act(async () => undefined)
  expect(useGroupsStore.getState().creation).toBeNull()
  expect(plus()).toBeNull()
})

it('says when only hosted Groups could be listed because the chat side did not answer', async () => {
  listReply = { groups: [], chatUnavailable: true }
  await mount(state(true))
  expect(useGroupsStore.getState().error).toBe('Some Groups could not be loaded. Try again.')
  expect(plus()).toBeTruthy()
  listReply = { groups: [] }
  await act(async () => useGroupsStore.getState().refresh())
  expect(useGroupsStore.getState().error).toBeNull()
})

/**
 * A profile as a fresh install leaves it: networking off, the older Mousse Net off, no chat profile yet. `olderSpaces`:
 * `net init` turned the older Spaces on.
 */
function freshProfile(olderSpaces = false) {
  let on = false
  const enabled: unknown[] = []
  const answer = async (method: string, input: unknown): Promise<unknown> => {
    if (method === 'net.status') return { enabled: olderSpaces, features: { netBridge: olderSpaces, netSpaces: olderSpaces } }
    if (method === 'netEngine.status') return { on, enabled: on, helper: { state: on ? 'running' : 'stopped' } }
    if (method === 'netEngine.enable') {
      enabled.push(input)
      on = true
      for (const fn of signals.engine) fn({})
      return { on, enabled: on, helper: { state: 'running' } }
    }
    // Without networking the chat Group client has nothing to open, as GroupService answers then.
    if (method === 'groups.list') {
      if (!on) throw Object.assign(new Error(), { code: 'unavailable' })
      return { groups: [] }
    }
    if (method === 'groups.hosted.state') return state(on)
    if (method === 'groups.capabilities') return { capabilities: [] }
    if (method === 'groups.hosted.prepare') return { state: 'ready' }
    throw new Error('Unexpected ' + method)
  }
  return { answer, enabled }
}

it('with networking off, Create a new Group turns on networking alone and opens creation, with no older Space entry', async () => {
  const fresh = freshProfile()
  await mount(state(false), fresh.answer)
  expect(host.querySelector('button[aria-label="Open a Space"]')).toBeNull()
  expect(useGroupsStore.getState().creation).toBeNull()
  await act(async () => (plus() as HTMLButtonElement).click())
  await act(async () => undefined)
  // Only the engine: the older Bridge stays as the owner left it.
  expect(fresh.enabled).toEqual([{ leaveBridge: true }])
  expect(useGroupsStore.getState().creation?.scope).toBe('scope')
  expect(useChatsStore.getState()).toMatchObject({ newChatOpen: true, newChatKind: 'createGroup' })
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it('offers the older Open a Space only to a profile that has the older Spaces on', async () => {
  await mount(state(false), freshProfile(true).answer)
  await act(async () => undefined)
  expect(host.querySelector('button[aria-label="Open a Space"]')).toBeTruthy()
})
