// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import { atlas } from '../fixtures/groups/atlas'
import { exampleInvite } from '../fixtures/groups/join'
import { GROUP_CHAT_METHODS, GROUP_SERVER_METHODS, type HostedGroupsState } from '../../src/shared/groups'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { ChatsSidebar } = await import('../../src/renderer/components/chats/ChatsSidebar')
const { ChatDialogsHost } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { CHAT_JOIN_METHODS } = await import('../../src/renderer/stores/chatGroupJoin')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { hostedCreation } = await import('../../src/renderer/stores/hostedGroupCreation')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { turnNetworkingOnForGroups, useGroupsNetworking } = await import('../../src/renderer/stores/groupsNetworking')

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
  useGroupsNetworking.setState({ busy: false, error: '' })
  setBotsClient(null)
})

function Link({ id }: { id: string }) {
  useProfileGroups(id, true)
  return null
}

type GroupsChange = { profileId: string; reason: 'list' | 'disconnect' }
const signals = {
  groups: new Set<(change: GroupsChange) => void>(),
  engine: new Set<(c: { profileId?: string }) => void>(),
  service: new Set<(s: string) => void>()
}
let hosted: HostedGroupsState | 'older'
let listReply: Record<string, unknown> = { groups: [] }
async function mount(initial: HostedGroupsState | 'older', answer?: (method: string, input: unknown) => Promise<unknown>) {
  hosted = initial
  signals.groups.clear()
  signals.engine.clear()
  signals.service.clear()
  const request = vi.fn(answer ?? (async (method: string) => {
    if (method === 'groups.list') return listReply
    if (method === 'groups.hosted.state') {
      if (hosted === 'older') throw Object.assign(new Error(), { code: 'unsupported' })
      return hosted
    }
    throw Object.assign(new Error('Unexpected ' + method), { code: 'method_not_available' })
  }))
  const bots = fakeBots()
  installPreload(bots, {
    platformRequest: { request },
    chats: {
      onGroupsChanged: (fn: (change: GroupsChange) => void) => {
        signals.groups.add(fn)
        return () => signals.groups.delete(fn)
      }
    },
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
    useAppStore.setState({ profileId: id, profileReady: true })
    useChatsStore.getState().activate(id)
    root.render(createElement('div', null, createElement(Link, { id }), createElement(ChatsSidebar), createElement(ChatDialogsHost)))
  })
  await act(async () => undefined)
  return request
}

const plus = () => host.querySelector('button[aria-label="Create or Join"]')

it('shows the Groups + when hosted creation is available', async () => {
  await mount(state(true))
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

// Clearing deletes this device's Group keys. Only MMS knows whether the account really left; a window sees the same
// change when the networking helper restarts.
it('never asks to clear hosted Groups, when the helper goes away or the account changes', async () => {
  const request = await mount(state(true))
  for (const next of [state(false), state(true), { ...state(true), recoveryScope: 'other' }, { ...state(true), linked: false, recoveryScope: 'signed-out' }]) {
    hosted = next
    await fire('engine')
    await act(async () => undefined)
  }
  expect(useGroupsStore.getState().creation?.scope).toBe('signed-out')
  expect(request.mock.calls.map(([method]) => method)).not.toContain('groups.hosted.clear')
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
 * A profile as a fresh install leaves it: networking off, no chat profile yet.
 */
function freshProfile(enable: 'on' | 'refused' | 'slow' = 'on') {
  let on = false
  const enabled: unknown[] = []
  // Networking comes on (here, or another way such as Settings), and the window hears it.
  const turnOn = () => {
    on = true
    for (const fn of signals.engine) fn({})
  }
  const answer = async (method: string, input: unknown): Promise<unknown> => {
    if (method === 'netEngine.status') return { on, enabled: on, helper: { state: on ? 'running' : 'stopped' } }
    if (method === 'netEngine.enable') {
      enabled.push(input)
      // A profile that joined another computer's network, as the service refuses it before the switch moves.
      if (enable === 'refused') throw Object.assign(new Error('Turn Networking on in Settings first.'), { code: 'forbidden' })
      // The switch is on, but Group creation is not offered yet.
      if (enable === 'slow') return { on: true, enabled: true, helper: { state: 'starting' } }
      turnOn()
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
    throw Object.assign(new Error('Unexpected ' + method), { code: 'method_not_available' })
  }
  return { answer, enabled, turnOn: () => act(async () => turnOn()) }
}

const field = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
const press = async (label: string) => {
  await act(async () => [...host.querySelectorAll('button')].find((b) => !b.closest('[hidden]') && (b.getAttribute('aria-label') ?? b.textContent) === label)!.click())
  await act(async () => undefined)
}

// A client with offline previews, a private server only, or no client profile until the first sign-in.
// The account change can precede the sign-in reply, come after its wait, or belong to another action.
async function applicant(start: 'off' | 'on' | 'private' | 'blank') {
  const fresh = freshProfile()
  const api = atlas()
  api.group.role = 'member'
  api.group.myMemberId = 'jo'
  const expires = Date.now() + 3600_000
  const sent: unknown[] = []
  let available = start === 'on'
  let account = ''
  let attempts = 0
  let submittedCode: unknown
  let link: string | undefined
  let preparing: Promise<void> | undefined
  const code = Promise.withResolvers<void>()
  let setup: Promise<void> | undefined
  let client: 'ready' | 'unavailable' | 'empty' = 'ready'
  let rejected = false
  if (available) await fresh.turnOn()
  await mount(state(false), async (method, input) => {
    const { operationId } = input as { operationId: string }
    if (method === 'groups.list' && start !== 'blank') return { groups: [] }
    if (method === 'groups.hosted.state')
      return { ...state(available), linked: available && !!account, recoveryScope: (available && account) || 'out' }
    if (method === 'groups.capabilities') {
      const reply = client
      if (account) await setup
      if (reply === 'unavailable') throw Object.assign(new Error(), { code: 'unavailable' })
      if (reply === 'empty') return { capabilities: [] }
      return {
        capabilities: start === 'blank' && !account ? [] :
          [...GROUP_CHAT_METHODS, ...CHAT_JOIN_METHODS, ...(start === 'private' ? GROUP_SERVER_METHODS : [])]
      }
    }
    if (method === 'groups.join.preview') return { kind: 'managed', expires }
    if (method === 'netEngine.status' && account)
      return { on: true, enabled: true, helper: { state: 'running' }, plus: { state: 'connected', configured: true } }
    if (method === 'netEngine.status' && link) {
      const plus = ['denied', 'expired', 'unlinked'].includes(link)
        ? { state: 'unlinked', linkResult: link }
        : { state: 'linking', codeRejected: rejected, link: { userCode: link, expiresAt: Date.now() / 1000 + 600 } }
      return { on: true, enabled: true, helper: { state: 'running' }, plus: { ...plus, configured: true } }
    }
    if (method === 'groups.hosted.prepare') {
      await preparing
      return { state: account ? 'ready' : 'sign_in' }
    }
    if (method === 'netEngine.plus.signIn' || method === 'netEngine.plus.code') {
      attempts++
      if (method === 'netEngine.plus.code') {
        submittedCode = (input as { code: unknown }).code
        await code.promise
      }
      return {}
    }
    if (method === 'groups.join') {
      sent.push(input)
      return { state: 'pending', operationId, comparison: 'a'.repeat(12), expires }
    }
    if (method === 'groups.join.status') return { state: 'joined', operationId, groupId: 'atlas', memberId: 'jo' }
    if (method === 'groups.info') return api.group
    if (method === 'groups.channels.info') return api['groups.channels.info']({ groupId: 'atlas', channelId: 'general' })
    if (method === 'netEngine.enable' && start !== 'private') available = true
    return fresh.answer(method, input)
  })
  await press('Create or Join')
  if (start === 'on' || start === 'private') await press('Join a Group')
  return {
    enabled: fresh.enabled,
    sent,
    attempts: () => attempts,
    submittedCode: () => submittedCode,
    answerCode: code.resolve,
    rejectCode: (reason = 'bad_code') => code.reject(Object.assign(new Error(), { code: 'forbidden', details: { reason } })),
    rejectWhileLinking: () => {
      rejected = true
      return fire('engine')
    },
    loseHelper: () => {
      available = false
      return fire('engine')
    },
    client: (next: typeof client) => { client = next },
    groupsChanged: (reason: GroupsChange['reason']) => act(async () => {
      for (const fn of signals.groups) fn({ profileId: useGroupsStore.getState().profile!, reason })
    }),
    holdSetup: (wait: Promise<void>) => { setup = wait },
    hold: (wait: Promise<void>) => { preparing = wait },
    linking: (next: string) => {
      link = next
      return fire('engine')
    },
    changed: async (who = '') => {
      available = true
      account = who
      link = undefined
      await fire('engine')
    }
  }
}

async function reviewHosted(invitation = exampleInvite) {
  field('Group invitation')!.value = invitation
  await press('Review invitation')
  expect(host.textContent).toContain('Hosted by Mousse')
  expect(host.innerHTML).not.toContain(invitation)
}

it.each(['off', 'private'] as const)('reviews a hosted invitation offline and waits specifically for Plus, starting %s', async (start) => {
  const profile = await applicant(start)
  await reviewHosted()
  expect(profile.enabled).toEqual([])
  expect(host.querySelector('.group-join')?.textContent).toContain('Connect to Mousse')
  await press('Connect to Mousse')
  expect(profile.enabled).toEqual([{ leaveBridge: true }])
  if (start === 'private') {
    expect(field('Paste code')).toBeNull()
    await profile.changed()
  }
  expect(field('Paste code')).toBeTruthy()
  expect(profile.attempts()).toBe(0)
  await press('Continue in browser')
  await profile.changed('jo')
  expect(field('Display name')).toBeTruthy()
  expect(profile.sent).toEqual([])
  await act(async () => {
    const input = field('Display name')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Jo')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await press('Join')
  expect(host.textContent).toContain('Waiting for approval')
  expect(host.textContent).toContain('a'.repeat(12))
  await press('Check status')
  expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'general' })
  expect(profile.sent).toEqual([expect.objectContaining({ displayName: 'Jo', locator: exampleInvite })])
})

it('leaves a different hosted invitation usable after Back while waiting for Plus', async () => {
  const profile = await applicant('private')
  await reviewHosted()
  await press('Connect to Mousse')
  await press('Back')
  await reviewHosted(exampleInvite + '2')
  const next = host.querySelector<HTMLButtonElement>('.group-join footer button')!
  expect(next.disabled).toBe(false)
  await profile.changed()
  expect(field('Paste code')).toBeNull()
  await press('Continue')
  expect(field('Paste code')).toBeTruthy()
})

// A second way of finishing the same browser request can fail locally, at submission or in a helper event.
it.each(['empty', 'refused', 'rejected later'])('keeps the invitation for browser approval after a code is %s', async (how) => {
  const profile = await applicant('on')
  await reviewHosted()
  await press('Continue')
  await press('Continue in browser')
  await profile.linking('current')
  if (how !== 'empty') field('Paste code')!.value = 'example'
  await press('Use code')
  if (how === 'refused') await act(async () => profile.rejectCode())
  if (how === 'rejected later') {
    await act(async () => profile.answerCode())
    await profile.rejectWhileLinking()
  }
  expect(field('Paste code')?.value).toBe('')
  const message = host.querySelector('.group-join [role="alert"]')?.textContent
  await profile.changed('jo')
  expect(field('Display name')).toBeTruthy()
  expect(message).toMatch(/code/i)
  expect(profile.sent).toEqual([])
})

it.each(['denied', 'expired', 'unlinked'])('ignores a stale result of %s until the new browser link arrives', async (previous) => {
  const profile = await applicant('on')
  await reviewHosted()
  await press('Continue')
  await profile.linking(previous)
  const prepared = Promise.withResolvers<void>()
  profile.hold(prepared.promise)
  await press('Continue in browser')
  await profile.linking(previous)
  await act(async () => prepared.resolve())
  await profile.linking('next')
  await profile.changed('jo')
  expect(field('Display name')).toBeTruthy()
  expect(profile.sent).toEqual([])
})

it('accepts a first sign-in code without sending an invitation', async () => {
  const profile = await applicant('blank')
  await press('Join a Group')
  await press('Connect to Mousse')
  await press('Continue in browser')
  await profile.linking('current')
  expect(field('Paste code')).toBeTruthy()
  field('Paste code')!.value = 'old'
  await profile.linking('replacement')
  expect(field('Paste code')?.value).toBe('')
  field('Paste code')!.value = 'example'
  await press('Use code')
  await act(async () => profile.answerCode())
  expect(field('Paste code')?.value).toBe('')
  expect(profile.submittedCode()).toBe('example')
  await profile.changed('jo')
  expect(field('Group invitation')).toBeTruthy()
  expect(profile.sent).toEqual([])
})

async function firstJoin() {
  const profile = await applicant('blank')
  await press('Join a Group')
  await press('Connect to Mousse')
  await press('Continue in browser')
  await profile.linking('current')
  return profile
}

// The first hosted connection can disappear either side of approval. No invitation exists to carry over.
it.each(['before', 'after'])('keeps first Join open when the helper goes away %s approval', async (when) => {
  const profile = await firstJoin()
  const ready = Promise.withResolvers<void>()
  if (when === 'after') {
    profile.holdSetup(ready.promise)
    await profile.changed('jo')
  }
  await profile.loseHelper()
  await act(async () => ready.resolve())
  expect(host.querySelector('[role="dialog"]')).toBeTruthy()
  await profile.changed('jo')
  expect(field('Group invitation')).toBeTruthy()
  await reviewHosted()
  await fire('service')
  await press('Continue')
  expect(field('Display name')).toBeTruthy()
  await profile.changed('other')
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  expect(profile.sent).toEqual([])
})

// The client can restart during discovery. Its first list may precede the failed reply or follow it.
it.each(['disconnect', 'early list', 'later list', 'empty'] as const)(
  'discovers the first client after sign-in when it recovers (%s)', async (when) => {
    const profile = await firstJoin()
    const ready = Promise.withResolvers<void>()
    if (when === 'early list' || when === 'disconnect') profile.holdSetup(ready.promise)
    profile.client(when === 'empty' ? 'empty' : 'unavailable')
    await profile.changed('jo')
    expect(field('Group invitation')).toBeNull()
    profile.client('ready')
    if (when === 'empty') await fire('service')
    else await profile.groupsChanged(when === 'disconnect' ? 'disconnect' : 'list')
    await act(async () => ready.resolve())
    expect(field('Group invitation')).toBeTruthy()
    await reviewHosted()
    expect(profile.sent).toEqual([])
  }
)

it('cannot start a second sign-in during first profile setup', async () => {
  const profile = await firstJoin()
  const ready = Promise.withResolvers<void>()
  profile.holdSetup(ready.promise)
  await profile.changed('jo')
  expect(field('Group invitation')).toBeNull()
  await press('Continue in browser')
  await act(async () => ready.resolve())
  expect(profile.attempts()).toBe(1)
  expect(field('Group invitation')).toBeTruthy()
  expect(profile.sent).toEqual([])
})

it('keeps a hosted invitation when using a code reconnects the profile before confirmation returns', async () => {
  const profile = await applicant('on')
  await reviewHosted()
  await press('Continue')
  field('Paste code')!.value = 'example'
  await press('Use code')
  await profile.changed('jo')
  await act(async () => profile.answerCode())
  expect(field('Display name')).toBeTruthy()
  expect(profile.attempts()).toBe(1)
  expect(profile.sent).toEqual([])
})

it('keeps a hosted invitation through a requested browser sign-in that outlasts the initial wait', async () => {
  const profile = await applicant('on')
  await reviewHosted()
  await press('Continue')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await press('Continue in browser')
    await act(async () => void (await vi.advanceTimersByTimeAsync(12_000)))
    expect(field('Paste code')).toBeTruthy()
    await profile.changed('jo')
    expect(field('Display name')).toBeTruthy()
    expect(profile.attempts()).toBe(1)
    expect(profile.sent).toEqual([])
    await profile.changed('different')
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('does not start a requested browser sign-in after Back during preparation', async () => {
  const profile = await applicant('on')
  await reviewHosted()
  await press('Continue')
  const prepared = Promise.withResolvers<void>()
  profile.hold(prepared.promise)
  await press('Continue in browser')
  await press('Back')
  await act(async () => prepared.resolve())
  expect(profile.attempts()).toBe(0)
  expect(field('Group invitation')).toBeTruthy()
})

it.each(['no request', 'different invitation', 'closed', 'Create', 'denied', 'expired', 'unlinked', 'replacement', 'no link', 'profile', 'scope'] as const)('never continues another sign-in after %s', async (when) => {
  const profile = await applicant('on')
  await reviewHosted()
  await press('Continue')
  if (when !== 'no request') await press('Continue in browser')
  if (when === 'no link') {
    await profile.linking('original')
    field('Paste code')!.value = 'example'
    await press('Use code')
    await act(async () => profile.rejectCode('no_link'))
  }
  if (['denied', 'expired', 'unlinked', 'replacement'].includes(when)) {
    await profile.linking('original')
    await profile.linking(when)
  }
  if (when === 'profile') act(() => useChatsStore.getState().activate('other'))
  if (when === 'scope') Object.assign(useGroupsStore.getState().join!.port, { recoveryScope: 'other' })
  if (when === 'different invitation') {
    await press('Back')
    await reviewHosted(exampleInvite + '2')
    await press('Continue')
  } else if (when === 'closed') await press('Close')
  else if (when === 'Create') await press('Create a Group')
  await profile.changed('different')
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  expect(profile.sent).toEqual([])
})

it('gets the first Group profile at sign-in before asking for an invitation', async () => {
  const profile = await applicant('blank')
  expect(profile.enabled).toEqual([])
  await press('Join a Group')
  expect(profile.enabled).toEqual([])
  expect(host.querySelector('.group-join')?.textContent).toContain('paired')
  await press('Connect to Mousse')
  expect(profile.enabled).toEqual([{ leaveBridge: true }])
  expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Join a Group')
  expect(field('Group invitation')).toBeNull()
  await press('Continue in browser')
  await profile.changed('jo')
  expect(field('Group invitation')).toBeTruthy()
  await reviewHosted()
  await press('Continue')
  expect(field('Display name')).toBeTruthy()
  expect(profile.sent).toEqual([])
})

it('with networking off, + asks first, turns on networking alone, then goes on to creating', async () => {
  const fresh = freshProfile()
  await mount(state(false), fresh.answer)
  expect(useGroupsStore.getState()).toMatchObject({ creation: null, join: null })
  await press('Create or Join')
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Connect to create')
  await press('Close')
  expect(fresh.enabled).toEqual([])
  await press('Create or Join')
  await press('Connect to Mousse')
  // Only the engine: the older Bridge stays as the owner left it.
  expect(fresh.enabled).toEqual([{ leaveBridge: true }])
  expect(useGroupsStore.getState().creation?.scope).toBe('scope')
  expect(field('Group name')).toBeTruthy()
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it('a fresh install can use its own server with networking off, or turn it on for a hosted Group', async () => {
  const fresh = freshProfile()
  await mount(state(false), async (method, input) => {
    if (method === 'groups.list') return { groups: [] }
    if (method === 'groups.capabilities') return { capabilities: [...GROUP_CHAT_METHODS, ...CHAT_JOIN_METHODS, ...GROUP_SERVER_METHODS] }
    return fresh.answer(method, input)
  })
  const dialog = () => host.querySelector('[role="dialog"]')
  await press('Create or Join')
  expect(dialog()?.textContent).toContain('Connect to create')
  expect(field('Group name')).toBeNull()
  // Its own server needs no networking, and none is turned on for it.
  await press('selfhost your spaces')
  expect(field('Setup link')).toBeTruthy()
  expect(document.activeElement).toBe(field('Setup link'))
  await press('Back')
  expect(dialog()?.textContent).toContain('Connect to create')
  expect(fresh.enabled).toEqual([])
  // Joining is offered as well, by the invitation alone.
  await press('Join a Group')
  expect(field('Group invitation')).toBeTruthy()
  await press('Create a Group')
  await press('Connect to Mousse')
  expect(fresh.enabled).toEqual([{ leaveBridge: true }])
  // The same dialog goes on to a hosted Group, and still offers the own server.
  expect(field('Group name')).toBeTruthy()
  expect(dialog()?.textContent).toContain('selfhost your spaces')
  expect(dialog()?.textContent).not.toContain('Connect to create')
})

it.each([false, true])('opens private setup with networking on and hosted Groups unavailable (plusOff=%s)', async plusOff => {
  const request = await mount(state(false), async method => {
    if (method === 'netEngine.status') return { on: true, enabled: true, plusOff, helper: { state: 'running' } }
    if (method === 'groups.list') return { groups: [] }
    if (method === 'groups.capabilities') return { capabilities: [...GROUP_CHAT_METHODS, ...CHAT_JOIN_METHODS, ...GROUP_SERVER_METHODS] }
    if (method === 'groups.hosted.state') return state(false)
    throw Object.assign(new Error('Unexpected ' + method), { code: 'method_not_available' })
  })
  await press('Create or Join')
  await press('selfhost your spaces')
  expect(field('Setup link')).toBeTruthy()
  await press('Back')
  expect(request.mock.calls.filter(([method]) =>
    ['netEngine.enable', 'netEngine.disable', 'groups.hosted.prepare', 'groups.server.trust'].includes(method))).toEqual([])
})

it('stays with its own server when networking could not be turned on', async () => {
  const fresh = freshProfile('refused')
  await mount(state(false), async (method, input) => {
    if (method === 'groups.list') return { groups: [] }
    if (method === 'groups.capabilities') return { capabilities: [...GROUP_CHAT_METHODS, ...GROUP_SERVER_METHODS] }
    return fresh.answer(method, input)
  })
  await press('Create or Join')
  await press('Connect to Mousse')
  expect(host.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('Turn Networking on in Settings first.')
  await press('selfhost your spaces')
  expect(field('Setup link')).toBeTruthy()
})

it('with networking on but Groups not ready in time, says that, can wait again, and ends when Plus is switched off', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const engine = { on: false, plusOff: false }
    const asked = { enable: 0, reading: Promise.resolve() }
    await mount(state(false), async (method) => {
      if (method === 'netEngine.enable') {
        engine.on = true
        asked.enable++
      }
      if (method === 'netEngine.status') await asked.reading
      if (method.startsWith('netEngine.')) return { ...engine, enabled: engine.on, helper: { state: engine.on ? 'running' : 'stopped' } }
      if (method === 'groups.hosted.state') return state(false)
      throw Object.assign(new Error(), { code: 'unavailable' })
    })
    const heard = () => act(async () => signals.engine.forEach((fn) => fn({})))
    const dialog = () => host.querySelector('[role="dialog"]')
    const late = () => act(async () => void (await vi.advanceTimersByTimeAsync(30_000)))
    await press('Create or Join')
    await press('Connect to Mousse')
    await heard()
    expect(dialog()?.textContent).not.toContain('Connect to create')
    await late()
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("Groups aren't ready yet")
    expect(dialog()?.textContent).not.toMatch(/Connect to create|Connect to Mousse/)
    await press('Try again')
    expect(dialog()?.querySelector('[role="alert"]')).toBeNull()
    await late()
    expect(dialog()?.querySelector('[role="alert"]')).toBeTruthy()
    // Opened again, nothing can be pressed or is said to be off until the dialog knows how networking is.
    await press('Close')
    const known = Promise.withResolvers<void>()
    asked.reading = known.promise
    await press('Create or Join')
    expect(dialog()?.textContent).not.toMatch(/Connect to create|Connect to Mousse/)
    expect(dialog()?.querySelector<HTMLButtonElement>('.ui-btn-primary')?.disabled).toBe(true)
    await act(async () => known.resolve())
    await press('Try again')
    await late()
    expect(asked.enable).toBe(1)
    // Nothing is left to try, so neither the dialog, the + nor the reason stays.
    engine.plusOff = true
    await heard()
    expect(dialog()).toBeNull()
    expect(plus()).toBeNull()
    expect(host.querySelector('[role="alert"]')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('shows no + where networking would not bring Groups', async () => {
  const fresh = freshProfile()
  const answer = async (method: string, input: unknown) =>
    method === 'netEngine.status' ? { on: false, enabled: false, plusOff: true, helper: { state: 'stopped' } } : fresh.answer(method, input)
  await mount(state(false), answer)
  expect(plus()).toBeNull()
})

/** Create or Join with networking off, on Create. `join`: a Group client that joins without it. */
async function openWithoutNetworking(offers: 'join' | 'nothing', enable?: 'refused' | 'slow') {
  const fresh = freshProfile(enable)
  await mount(state(false), async (method, input) => {
    if (offers === 'join' && method === 'groups.list') return { groups: [] }
    if (offers === 'join' && method === 'groups.capabilities') return { capabilities: [...GROUP_CHAT_METHODS, ...CHAT_JOIN_METHODS] }
    return fresh.answer(method, input)
  })
  expect(useGroupsStore.getState()).toMatchObject({ creation: null, join: offers === 'join' ? expect.anything() : null })
  await press('Create or Join')
  if (offers === 'join') await press('Create a Group')
  return fresh
}
it.each(['a click', 'the arrow keys'])('going to Create with %s leaves networking off until its button is pressed', async (how) => {
  const fresh = await openWithoutNetworking('join')
  await press('Join a Group')
  field('Group invitation')!.value = 'pasted'
  if (how === 'a click') await press('Create a Group')
  else
    await act(async () => {
      host.querySelector('[role="tab"][aria-selected="true"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    })
  await act(async () => undefined)
  expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Create a Group')
  expect(fresh.enabled).toEqual([])
  await press('Join a Group')
  expect(field('Group invitation')!.value).toBe('pasted')
  await press('Create a Group')
  await press('Connect to Mousse')
  expect(fresh.enabled).toEqual([{ leaveBridge: true }])
  expect(field('Group name')).toBeTruthy()
})

it.each(['join', 'nothing'] as const)('says why networking could not be turned on, and can try again (offers %s)', async (offers) => {
  const fresh = await openWithoutNetworking(offers, 'refused')
  await press('Connect to Mousse')
  await press('Connect to Mousse')
  expect(fresh.enabled).toHaveLength(2)
  expect(host.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe('Turn Networking on in Settings first.')
  if (offers === 'nothing') return
  await press('Join a Group')
  expect(field('Group invitation')).toBeTruthy()
})

it.each(['join', 'nothing'] as const)('does not come back when it was closed while networking turned on (offers %s)', async (offers) => {
  const fresh = await openWithoutNetworking(offers, 'slow')
  await press('Connect to Mousse')
  await press('Close')
  await fresh.turnOn()
  await act(async () => undefined)
  expect(useGroupsStore.getState().creation).toBeTruthy()
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  await press('Create or Join')
  expect(field('Group name')).toBeTruthy()
})

const alert = () => host.querySelector('[role="alert"]')?.textContent ?? null

it.each([
  ['networking comes on in Settings and Group creation follows', 'refused', 'turned on'],
  ['the wait for Group creation ran out, and creation comes after all', 'slow', 'turned on'],
  ['another profile is shown', 'refused', 'other profile']
] as const)('the Groups list stops saying why it could not create a Group once %s', async (_case, enable, then) => {
  const fresh = freshProfile(enable)
  await mount(state(false), fresh.answer)
  await act(async () => void (await turnNetworkingOnForGroups({ wait: 1 })))
  await act(async () => undefined)
  expect(alert()).toBeTruthy()
  if (then === 'turned on') {
    await fresh.turnOn()
    await act(async () => undefined)
    expect(useGroupsStore.getState().creation?.scope).toBe('scope')
  } else await act(async () => useAppStore.setState({ profileId: 'another-profile' }))
  expect(alert()).toBeNull()
})

/** Answers the hosted state from a queue: each read waits for the test to settle it, with what was true when asked. */
function heldHostedState(answer: (method: string, input: unknown) => Promise<unknown>) {
  const held: { resolve(value: unknown): void; at: boolean }[] = []
  let ready = false
  return {
    held,
    set ready(value: boolean) {
      ready = value
    },
    answer: async (method: string, input: unknown): Promise<unknown> => {
      if (method !== 'groups.hosted.state') return answer(method, input)
      const at = ready
      return new Promise((resolve) => held.push({ resolve, at }))
    },
    settle: () => act(async () => {
      while (held.length) {
        const next = held.shift()!
        next.resolve(state(next.at))
        await Promise.resolve()
      }
    })
  }
}

it.each(['a hosted read', 'a discovery'] as const)('a networking signal during %s is read again, so creation is offered', async (during) => {
  let capabilities: ((value: unknown) => void) | undefined
  const hosted = heldHostedState(async (method) => {
    if (method === 'groups.list') return { groups: [] }
    if (method === 'groups.capabilities') {
      if (during === 'a discovery' && !capabilities) return new Promise((resolve) => (capabilities = resolve))
      return { capabilities: [] }
    }
    throw Object.assign(new Error('Unexpected ' + method), { code: 'method_not_available' })
  })
  await mount(state(false), hosted.answer)
  if (during === 'a hosted read') {
    // Attached without creation; the first signal starts a hosted read while the helper is not serving Plus yet.
    await hosted.settle()
    expect(useGroupsStore.getState().connected).toBe(true)
    await act(async () => signals.engine.forEach((fn) => fn({})))
  }
  // During the discovery (its capabilities pending) or the hosted read, the helper becomes ready and says so.
  hosted.ready = true
  await act(async () => signals.engine.forEach((fn) => fn({})))
  await hosted.settle()
  capabilities?.({ capabilities: [] })
  await hosted.settle()
  await hosted.settle()
  expect(useGroupsStore.getState().creation?.scope).toBe('scope')
})

it('keeps open Groups and creation when a transient groups.hosted.state probe fails', async () => {
  const sampleGroup = {
    groupId: 'g1',
    name: 'Atlas',
    revision: '1',
    myMemberId: 'm1',
    role: 'owner' as const,
    membersCanAddChannels: true,
    membersCanInvite: true,
    channels: [{ channelId: 'c1', name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
  }
  let failHosted = false
  await mount(state(true), async (method) => {
    if (method === 'groups.list') return { groups: [sampleGroup] }
    if (method === 'groups.hosted.state') {
      if (failHosted) throw Object.assign(new Error('helper busy'), { code: 'unavailable' })
      return state(true)
    }
    throw Object.assign(new Error('Unexpected ' + method), { code: 'method_not_available' })
  })
  expect(useGroupsStore.getState().groups.map((g) => g.groupId)).toEqual(['g1'])
  expect(useGroupsStore.getState().creation?.scope).toBe('scope')

  failHosted = true
  await fire('engine')
  await act(async () => undefined)
  expect(useGroupsStore.getState().groups.map((g) => g.groupId)).toEqual(['g1'])
  expect(useGroupsStore.getState().creation?.scope).toBe('scope')
})

it('attaches hosted creation without wiping already-listed Groups when the helper becomes ready later', async () => {
  const sampleGroup = {
    groupId: 'g1',
    name: 'Atlas',
    revision: '1',
    myMemberId: 'm1',
    role: 'owner' as const,
    membersCanAddChannels: true,
    membersCanInvite: true,
    channels: [{ channelId: 'c1', name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
  }
  let ready = false
  await mount(state(false), async (method) => {
    if (method === 'groups.list') return { groups: [sampleGroup] }
    if (method === 'groups.hosted.state') return state(ready)
    throw Object.assign(new Error('Unexpected ' + method), { code: 'method_not_available' })
  })
  expect(useGroupsStore.getState().groups.map((g) => g.groupId)).toEqual(['g1'])
  expect(useGroupsStore.getState().creation).toBeNull()

  ready = true
  const listCallsBefore = useGroupsStore.getState().groups
  await fire('engine')
  await act(async () => undefined)
  expect(useGroupsStore.getState().creation?.scope).toBe('scope')
  expect(useGroupsStore.getState().groups).toBe(listCallsBefore)
})

it('waits for a sign-in by its own word, also one that comes while it looks, and asks nothing by time', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let listener = () => undefined as void
    let linked = false
    let during: (() => void) | undefined
    let asked = 0
    const call = async () => {
      asked++
      const answer = { state: linked ? 'ready' : 'sign_in' }
      during?.()
      return answer
    }
    const adapter = hostedCreation(state(true), call as never, {
      signIn: async () => undefined,
      onChanged: (heard) => ((listener = heard), () => (listener = () => undefined))
    })
    const confirm = () => adapter['groups.confirm']({ operationId: 'op', decision: 'sign_in' } as never)
    // Signed in after a while: one look before, one at the start of the wait, one at the word.
    const first = confirm()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(asked).toBe(2)
    linked = true
    listener()
    expect(await first).toEqual({ state: 'ready' })
    expect(asked).toBe(3)
    // The word comes while the look that missed it is on its way.
    linked = false
    asked = 0
    const second = confirm()
    during = () => {
      if (asked !== 2) return
      linked = true
      listener()
    }
    expect(await second).toEqual({ state: 'ready' })
    // Nobody signs in: it ends by itself and says so.
    linked = false
    during = undefined
    const third = confirm()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(await third).toEqual({ state: 'sign_in' })
  } finally {
    vi.useRealTimers()
  }
})
