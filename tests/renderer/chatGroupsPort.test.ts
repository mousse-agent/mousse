// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import { GROUP_CHAT_METHODS, GROUP_EDIT_METHODS } from '../../src/shared/groups'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { chatGroupJoin, serverHost } = await import('../../src/renderer/stores/chatGroupJoin')
const { displayServerHost } = await import('../../src/renderer/components/groups/groupReview')
const { ChatsSidebar } = await import('../../src/renderer/components/chats/ChatsSidebar')
const { ChatDialogsHost } = await import('../../src/renderer/components/chats/ChatWorkspace')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const locator = 'mousse://spaces/join#msj2_abc'
const fingerprint = 'f'.repeat(64)
const groupId = 'a'.repeat(32)
const memberId = 'b'.repeat(32)
const coded = (code: string) => Object.assign(new Error(), { code })

describe('chat Group join adapter', () => {
  function setup() {
    const call = vi.fn(async (method: string, input: Record<string, unknown>): Promise<unknown> => {
      switch (method) {
        case 'groups.join.preview':
          return { kind: 'standalone', host: 'spaces.example', fingerprint, expires: 99 }
        case 'groups.join':
          return { operationId: input.operationId, state: 'pending', comparison: 'c'.repeat(12), expires: 50 }
        default:
          throw new Error(method)
      }
    })
    return { call, join: chatGroupJoin('chat:p', call as never) }
  }

  it('previews, confirms and applies with the reviewed locator, then reads the join back', async () => {
    const { call, join } = setup()
    const codeHandle = join.protectInput(locator)
    expect(codeHandle).not.toContain('msj2')
    const preview = await join['groups.connect']({ intent: 'join', locator: 'invitation', operationId: 'op', codeHandle })
    expect(preview).toMatchObject({ kind: 'standalone', host: 'spaces.example', fingerprint, expires: 99 })
    expect(call).toHaveBeenLastCalledWith('groups.join.preview', { locator })
    // The handle is used once.
    await expect(join['groups.connect']({ intent: 'join', locator: 'invitation', operationId: 'op', codeHandle })).rejects.toBeTruthy()
    const { candidateId } = preview
    await expect(join['groups.confirm']({ operationId: 'op', candidateId, decision: 'connect' })).resolves.toEqual({
      operationId: 'op', candidateId, state: 'ready'
    })
    await expect(join['groups.confirm']({ operationId: 'op', candidateId: 'other', decision: 'connect' })).resolves.toMatchObject({ state: 'failed' })
    await expect(join['groups.join']({ opId: 'op', candidateId, displayName: 'Jo' })).resolves.toEqual({
      operationId: 'op', candidateId, state: 'pending', comparison: 'c'.repeat(12), expires: 50
    })
    expect(call).toHaveBeenLastCalledWith('groups.join', { operationId: 'op', locator, displayName: 'Jo' })

    call.mockResolvedValueOnce({ operationId: 'op', state: 'joined', groupId, memberId })
    // Status answers for the candidate bound to the operation, never one the caller names.
    await expect(join['groups.status']({ operationId: 'op', candidateId: 'other' })).rejects.toBeTruthy()
    await expect(join['groups.status']({ operationId: 'op', candidateId })).resolves.toEqual({
      operationId: 'op', candidateId, state: 'joined', groupId, memberId
    })
    expect(call).toHaveBeenLastCalledWith('groups.join.status', { operationId: 'op' })
  })

  async function submitted() {
    const { call, join } = setup()
    const codeHandle = join.protectInput(locator)
    const { candidateId } = await join['groups.connect']({ intent: 'join', locator: 'invitation', operationId: 'op', codeHandle })
    await join['groups.confirm']({ operationId: 'op', candidateId, decision: 'connect' })
    await join['groups.join']({ opId: 'op', candidateId, displayName: 'Jo' })
    return { call, join, candidateId }
  }

  it('rejects an uncertain outcome, and reports retry only when the client never journaled the join', async () => {
    const { call, join, candidateId: c } = await submitted()
    call.mockRejectedValueOnce(coded('uncertain'))
    await expect(join['groups.status']({ operationId: 'op', candidateId: c })).rejects.toMatchObject({ code: 'uncertain' })
    call.mockRejectedValueOnce(coded('unknown_operation'))
    await expect(join['groups.status']({ operationId: 'op', candidateId: c })).resolves.toEqual({
      operationId: 'op', candidateId: c, state: 'retry'
    })
    call.mockResolvedValueOnce({ operationId: 'op', state: 'failed', errorCode: 'closed' })
    await expect(join['groups.status']({ operationId: 'op', candidateId: c })).resolves.toMatchObject({ state: 'failed', errorCode: 'closed' })
  })

  it('submits only a confirmed candidate, under the operation it was confirmed for', async () => {
    const { call, join } = setup()
    const codeHandle = join.protectInput(locator)
    const { candidateId } = await join['groups.connect']({ intent: 'join', locator: 'invitation', operationId: 'op', codeHandle })
    await expect(join['groups.join']({ opId: 'op', candidateId, displayName: 'Jo' })).rejects.toBeTruthy()
    await join['groups.confirm']({ operationId: 'op', candidateId, decision: 'connect' })
    await expect(join['groups.confirm']({ operationId: 'other', candidateId, decision: 'connect' })).resolves.toMatchObject({ state: 'failed' })
    await expect(join['groups.join']({ opId: 'other', candidateId, displayName: 'Jo' })).rejects.toBeTruthy()
    expect(call.mock.calls.map(([m]) => m)).toEqual(['groups.join.preview'])
    await expect(join['groups.join']({ opId: 'op', candidateId, displayName: 'Jo' })).resolves.toMatchObject({ state: 'pending' })
  })

  it('cannot submit a discarded preview, even when confirmation finishes after Back', async () => {
    const ready = Promise.withResolvers<{ state: 'ready' }>()
    const call = async (method: string) => {
      if (method === 'groups.join.preview') return { kind: 'managed', expires: 99 }
      if (method === 'groups.join.cancel') return { state: 'cancelled', operationId: 'op' }
      return { state: 'pending', operationId: 'op' }
    }
    const join = chatGroupJoin('chat:p', call as never, () => ({ 'groups.prepare': () => ready.promise }) as never)
    const operationId = 'op'
    const { candidateId } = await join['groups.connect']({
      intent: 'join', locator: 'invitation', operationId, codeHandle: join.protectInput(locator)
    })
    const confirm = join['groups.confirm']({ operationId, candidateId, decision: 'connect' })
    await join['groups.cancel']({ operationId })
    ready.resolve({ state: 'ready' })
    await confirm
    await expect(join['groups.join']({ opId: operationId, candidateId, displayName: 'Jo' })).rejects.toBeTruthy()
  })

  it('shows the client’s server origin as the host the review expects', async () => {
    for (const [origin, host] of [
      ['https://spaces.example:8443', 'spaces.example:8443'],
      ['https://spaces.example', 'spaces.example'],
      ['https://[fd12:3456::7]:8443', '[fd12:3456::7]:8443'],
      ['spaces.example:8443', 'spaces.example:8443']
    ]) {
      expect(serverHost(origin)).toBe(host)
      expect(displayServerHost(serverHost(origin))).toBe(host)
    }
    for (const origin of ['http://spaces.example', 'https://a@spaces.example', 'https://spaces.example/x'])
      expect(() => serverHost(origin)).toThrow()
  })

  it('withdraws a pending join, but never calls a committed approval a withdrawal', async () => {
    const { call, join } = await submitted()
    call.mockResolvedValueOnce({ operationId: 'op', state: 'cancelled' })
    await expect(join['groups.cancel']({ operationId: 'op' })).resolves.toEqual({ state: 'cancelled', operationId: 'op' })
    expect(call).toHaveBeenLastCalledWith('groups.join.cancel', { operationId: 'op' })
    call.mockResolvedValueOnce({ operationId: 'op', state: 'joined', groupId, memberId })
    await expect(join['groups.cancel']({ operationId: 'op' })).rejects.toBeTruthy()
  })

  it('signs in to Mousse Plus before applying to a hosted Group, and treats a lost hosted application as Apply again', async () => {
    const call = vi.fn(async (method: string, input: Record<string, unknown>): Promise<unknown> => {
      if (method === 'groups.join.preview') return { kind: 'managed', expires: 99 }
      if (method === 'groups.join.status') return { operationId: input.operationId, state: 'replay' }
      return { operationId: input.operationId, state: 'pending', comparison: 'c'.repeat(12), expires: 50 }
    })
    let signedIn = false
    const codes: string[] = []
    const plus = {
      protectInput: (value: string) => (codes.push(value), 'h' + codes.length),
      'groups.prepare': vi.fn(async () => (signedIn ? { state: 'ready' } : { state: 'sign_in' })),
      'groups.confirm': vi.fn(async (input: { codeHandle?: string }) => {
        signedIn = !!input.codeHandle
        return signedIn ? { state: 'ready' } : { state: 'sign_in' }
      })
    }
    const join = chatGroupJoin('chat:p', call as never, () => plus as never)
    const preview = await join['groups.connect']({ intent: 'join', locator: 'invitation', operationId: 'op', codeHandle: join.protectInput(locator) })
    expect(preview).toEqual({ candidateId: preview.candidateId, kind: 'managed', expires: 99 })
    const { candidateId } = preview
    await expect(join['groups.confirm']({ operationId: 'op', candidateId, decision: 'connect' })).resolves.toEqual({
      operationId: 'op', candidateId, state: 'sign_in'
    })
    // Not bound yet: nothing can apply before Plus is ready.
    await expect(join['groups.join']({ opId: 'op', candidateId, displayName: 'Jo' })).rejects.toBeTruthy()
    // The pasted sign-in code moves to the Plus adapter's own one-use handle, never into a request.
    const codeHandle = join.protectInput('PLUS-CODE')
    await expect(join['groups.confirm']({ operationId: 'op', candidateId, decision: 'sign_in', codeHandle })).resolves.toEqual({
      operationId: 'op', candidateId, state: 'ready'
    })
    expect(codes).toEqual(['PLUS-CODE'])
    expect(plus['groups.confirm'].mock.calls[0][0]).toEqual({ operationId: 'op', decision: 'sign_in', codeHandle: 'h1' })
    await expect(join['groups.join']({ opId: 'op', candidateId, displayName: 'Jo' })).resolves.toMatchObject({ state: 'pending' })
    expect(call).toHaveBeenCalledWith('groups.join', { operationId: 'op', locator, displayName: 'Jo' })
    await expect(join['groups.status']({ operationId: 'op', candidateId })).resolves.toEqual({ operationId: 'op', candidateId, state: 'retry' })
  })

  it('refuses a hosted invitation when this profile does not offer Mousse Plus Groups', async () => {
    const call = vi.fn(async () => ({ kind: 'managed', expires: 99 }))
    const join = chatGroupJoin('chat:p', call as never)
    const { candidateId } = await join['groups.connect']({ intent: 'join', locator: 'invitation', operationId: 'op', codeHandle: join.protectInput(locator) })
    await expect(join['groups.confirm']({ operationId: 'op', candidateId, decision: 'connect' })).resolves.toMatchObject({
      state: 'failed', errorCode: 'unsupported'
    })
  })

  it('does not join a candidate it never previewed', async () => {
    const { call, join } = setup()
    await expect(join['groups.join']({ opId: 'op', candidateId: 'nope', displayName: 'Jo' })).rejects.toBeTruthy()
    expect(call).not.toHaveBeenCalled()
  })
})

describe('profile port capabilities', () => {
  let host: HTMLElement, root: Root
  let profile = 0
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
  let say: ((reason: 'send' | 'list') => Promise<void>) | undefined
  async function mount(capabilities: readonly string[] | 'older', down: () => boolean | string = () => false) {
    let told: ((change: { profileId: string; reason: string }) => void) | undefined
    say = (reason) => act(async () => told?.({ profileId: 'profile-' + profile, reason }))
    const request = vi.fn(async (method: string) => {
      if (method === 'groups.list') return { groups: [] }
      if (method === 'groups.capabilities') {
        if (capabilities === 'older') throw coded('method_not_available')
        const why = down()
        if (why) throw coded(why === true ? 'unavailable' : why)
        return { capabilities }
      }
      throw coded('unsupported')
    })
    const bots = fakeBots()
    installPreload(bots, { platformRequest: { request }, chats: { onGroupsChanged: (fn: typeof told) => ((told = fn), () => undefined) }, app: {}, netEngine: {} } as never)
    setBotsClient(bots.client)
    await act(async () => {
      const id = 'profile-' + ++profile
      useChatsStore.getState().activate(id)
      root.render(createElement(Link, { id }))
    })
    await act(async () => undefined)
    return request
  }

  it('offers join, invitations and the advertised edits from a version 2 client', async () => {
    await mount([...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS])
    const state = useGroupsStore.getState()
    expect(state.connected).toBe(true)
    expect(state.join?.port.recoveryScope).toMatch(/^chat:/)
    expect(state.invitations).not.toBeNull()
    expect([...(state.edits ?? [])].sort()).toEqual(['groups.channels.create', 'groups.channels.mute', 'groups.channels.posting', 'groups.channels.update', 'groups.delete', 'groups.leave', 'groups.permissions', 'groups.policy.set'])
  })

  // Not known is not none: connected without knowing, what the client can do would be missing.
  it.each(['unavailable', 'busy', 'offline', 'timeout', 'service_timeout', 'invalid_reply'])('connects to nothing while what the client can do is not known (%s), asks again only at a word, and then offers it', async (code) => {
    vi.useFakeTimers()
    try {
      let down = true
      const request = await mount([...GROUP_CHAT_METHODS, 'groups.permissions'], () => down && code)
      const asked = () => request.mock.calls.filter(([method]) => method === 'groups.capabilities').length
      const unknown = { connected: false, chat: null }
      expect(useGroupsStore.getState()).toMatchObject(unknown)
      await act(async () => vi.advanceTimersByTimeAsync(24 * 3_600_000))
      expect(asked()).toBe(1)
      expect(useGroupsStore.getState()).toMatchObject(unknown)
      // A word that came too early: still not known.
      await say!('list')
      expect(asked()).toBe(2)
      expect(useGroupsStore.getState()).toMatchObject(unknown)
      down = false
      await say!('list')
      expect(useGroupsStore.getState()).toMatchObject({ connected: true, edits: new Set(['groups.permissions']) })
      const all = request.mock.calls.length
      await act(async () => vi.advanceTimersByTimeAsync(24 * 3_600_000))
      expect(request.mock.calls.length).toBe(all)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not miss a word said while it asks what the client can do', async () => {
    const first = Promise.withResolvers<boolean>()
    let asked = 0
    const request = await mount([...GROUP_CHAT_METHODS, 'groups.permissions'], () => false)
    act(() => root.render(null))
    const answers = request.getMockImplementation()!
    request.mockImplementation(async (method: string) => {
      if (method === 'groups.capabilities' && ++asked === 1) {
        await first.promise
        throw coded('unavailable')
      }
      return answers(method)
    })
    await act(async () => {
      const id = 'profile-' + ++profile
      useChatsStore.getState().activate(id)
      root.render(createElement(Link, { id }))
    })
    await act(async () => undefined)
    await say!('list')
    expect(useGroupsStore.getState().connected).toBe(false)
    await act(async () => first.resolve(true))
    await act(async () => undefined)
    expect(asked).toBe(2)
    expect(useGroupsStore.getState()).toMatchObject({ connected: true, edits: new Set(['groups.permissions']) })
  })

  it('adds invitations to an open window when the client accepts Plus keys after discovery', async () => {
    const request = await mount(GROUP_CHAT_METHODS)
    const { chat } = useGroupsStore.getState()
    expect(chat).not.toBeNull()
    expect(useGroupsStore.getState().invitations).toBeNull()
    const answer = request.getMockImplementation()!
    request.mockImplementation(async (method) =>
      method === 'groups.list' ? { groups: [], hostedInvites: true } : answer(method)
    )
    await say!('list')
    expect(useGroupsStore.getState().invitations).not.toBeNull()
    expect(useGroupsStore.getState().chat).toBe(chat)
  })

  it('offers only what was advertised', async () => {
    await mount([...GROUP_CHAT_METHODS, 'groups.permissions', 'groups.join.preview', 'groups.join'])
    const state = useGroupsStore.getState()
    expect(state.join).toBeNull()
    expect(state.invitations).toBeNull()
    expect([...(state.edits ?? [])]).toEqual(['groups.permissions'])
  })

  it('keeps today’s read and send only with a version 1 client or an older service', async () => {
    for (const caps of [GROUP_CHAT_METHODS, 'older'] as const) {
      await mount(caps)
      const state = useGroupsStore.getState()
      expect(state.connected).toBe(true)
      expect(state.join).toBeNull()
      expect(state.invitations).toBeNull()
      expect(state.edits?.size).toBe(0)
      act(() => root.render(null))
    }
  })
})

describe('joining through the dialog with a version 2 client', () => {
  let host: HTMLElement, root: Root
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
  const button = (label: string) => {
    const b = [...document.body.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') ?? x.textContent?.trim()) === label)
    if (!b) throw new Error('Missing ' + label)
    return b
  }
  const click = (label: string) => act(async () => button(label).click())
  // Only Join is offered here, so the dialog opens on it.
  const openJoin = () => click('Create or Join')
  const type = (name: string, value: string) =>
    act(async () => {
      const input = document.body.querySelector<HTMLInputElement>('input[aria-label="' + name + '"]')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })

  it('reviews the client’s https origin, and an uncertain request offers only Check again until status finds it', async () => {
    const child = {
      'groups.join.preview': vi.fn(async () => ({ kind: 'standalone', host: 'https://spaces.example:8443', fingerprint, expires: Date.now() + 3600e3 })),
      'groups.join': vi.fn(async (input: { operationId: string }) => {
        throw Object.assign(coded('uncertain'), { input })
      }),
      'groups.join.status': vi.fn(async (): Promise<unknown> => {
        throw coded('uncertain')
      }),
      'groups.join.cancel': vi.fn(async (input: { operationId: string }) => ({ operationId: input.operationId, state: 'cancelled' }))
    }
    const request = vi.fn(async (method: string, input: never) => {
      if (method === 'groups.list') return { groups: [] }
      if (method === 'groups.capabilities') return { capabilities: [...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS] }
      if (method in child) return child[method as keyof typeof child](input)
      throw coded('unsupported')
    })
    const bots = fakeBots()
    installPreload(bots, { platformRequest: { request }, chats: {}, app: {}, netEngine: {} })
    setBotsClient(bots.client)
    await act(async () => {
      useChatsStore.getState().activate('dialog')
      root.render(createElement('div', null, createElement(Link, { id: 'dialog' }), createElement(ChatsSidebar), createElement(ChatDialogsHost)))
    })
    await act(async () => undefined)
    await openJoin()
    // The dialog sits above the workspace, not inside the sidebar's isolated stacking.
    expect(document.querySelector('[role="dialog"]')!.closest('.chats-sidebar-content')).toBeNull()
    await type('Group invitation', 'mousse://spaces/join#msj2_ZXhhbXBsZS1vbmx5')
    await click('Review invitation')
    expect(document.body.textContent).toContain('spaces.example:8443')
    expect(document.body.textContent).not.toContain('https://')
    await click('Continue')
    await type('Display name', 'Jo')
    await click('Join')
    expect(child['groups.join']).toHaveBeenCalledOnce()
    expect(document.body.textContent).toContain('may be waiting for approval')
    expect(document.body.textContent).toContain('cannot be withdrawn yet')
    // Withdraw is not offered while the client cannot find the request.
    expect([...document.body.querySelectorAll('button')].some((b) => /Withdraw|Cancel request/.test(b.textContent ?? ''))).toBe(false)
    await click('Check again')
    // Checking again reads status; it never sends the request again.
    expect(child['groups.join.status']).toHaveBeenCalledOnce()
    expect(child['groups.join']).toHaveBeenCalledOnce()
    expect(child['groups.join.cancel']).not.toHaveBeenCalled()
    // Once status finds it, withdrawing is possible again.
    child['groups.join.status'].mockImplementationOnce(async () => ({
      operationId: child['groups.join'].mock.calls[0][0].operationId, state: 'pending', comparison: 'c'.repeat(12), expires: Date.now() + 60e3
    }))
    await click('Check again')
    // A withdrawal the client cannot place is uncertain too: say so, offer no Withdraw.
    child['groups.join.cancel'].mockRejectedValueOnce(coded('uncertain'))
    await click('Cancel request')
    expect(child['groups.join.cancel']).toHaveBeenCalledOnce()
    expect(document.body.textContent).toContain('cannot be withdrawn yet')
    expect([...document.body.querySelectorAll('button')].some((b) => b.textContent === 'Cancel request')).toBe(false)
  })

  it('shows Apply again when the server holds no request, and resends the same operation only on that press', async () => {
    const child = {
      'groups.join.preview': vi.fn(async () => ({ kind: 'standalone', host: 'https://spaces.example:8443', fingerprint, expires: Date.now() + 3600e3 })),
      'groups.join': vi.fn(async (input: { operationId: string }) => ({ operationId: input.operationId, state: 'pending', comparison: 'c'.repeat(12), expires: Date.now() + 60e3 })),
      'groups.join.status': vi.fn(async (input: { operationId: string }): Promise<unknown> => ({ operationId: input.operationId, state: 'retry' })),
      'groups.join.cancel': vi.fn(async (input: { operationId: string }) => ({ operationId: input.operationId, state: 'cancelled' }))
    }
    const request = vi.fn(async (method: string, input: never) => {
      if (method === 'groups.list') return { groups: [] }
      if (method === 'groups.capabilities') return { capabilities: [...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS] }
      if (method in child) return child[method as keyof typeof child](input)
      throw coded('unsupported')
    })
    const bots = fakeBots()
    installPreload(bots, { platformRequest: { request }, chats: {}, app: {}, netEngine: {} })
    setBotsClient(bots.client)
    await act(async () => {
      useChatsStore.getState().activate('retry')
      root.render(createElement('div', null, createElement(Link, { id: 'retry' }), createElement(ChatsSidebar), createElement(ChatDialogsHost)))
    })
    await act(async () => undefined)
    await openJoin()
    await type('Group invitation', 'mousse://spaces/join#msj2_ZXhhbXBsZS1vbmx5')
    await click('Review invitation')
    await click('Continue')
    await type('Display name', 'Jo')
    await click('Join')
    await click('Check status')
    // Status only reads. The person decides to apply again; the same operation goes through groups.join.
    expect(child['groups.join']).toHaveBeenCalledOnce()
    expect(document.body.textContent).toContain('Your request can be sent again.')
    await click('Apply again')
    expect(child['groups.join']).toHaveBeenCalledTimes(2)
    expect(child['groups.join'].mock.calls[1][0]).toEqual(child['groups.join'].mock.calls[0][0])
  })
})

describe('a join the server no longer holds', () => {
  it('offers Apply again, which resends the same operation through groups.join only when pressed', async () => {
    const { call, join, candidateId } = await (async () => {
      const call = vi.fn(async (method: string, input: Record<string, unknown>): Promise<unknown> => {
        if (method === 'groups.join.preview') return { kind: 'standalone', host: 'spaces.example', fingerprint, expires: 99 }
        if (method === 'groups.join') return { operationId: input.operationId, state: 'pending', comparison: 'c'.repeat(12), expires: 50 }
        if (method === 'groups.join.status') return { operationId: input.operationId, state: 'retry' }
        if (method === 'groups.join.cancel') return { operationId: input.operationId, state: 'retry' }
        throw new Error(method)
      })
      const join = chatGroupJoin('chat:p', call as never)
      const codeHandle = join.protectInput(locator)
      const { candidateId } = await join['groups.connect']({ intent: 'join', locator: 'invitation', operationId: 'op', codeHandle })
      await join['groups.confirm']({ operationId: 'op', candidateId, decision: 'connect' })
      await join['groups.join']({ opId: 'op', candidateId, displayName: 'Jo' })
      return { call, join, candidateId }
    })()
    await expect(join['groups.status']({ operationId: 'op', candidateId })).resolves.toEqual({ operationId: 'op', candidateId, state: 'retry' })
    // Nothing is held on the server: withdrawing has nothing to withdraw.
    await expect(join['groups.cancel']({ operationId: 'op' })).resolves.toEqual({ state: 'cancelled', operationId: 'op' })
    expect(call.mock.calls.filter(([m]) => m === 'groups.join')).toHaveLength(1)
  })
})
