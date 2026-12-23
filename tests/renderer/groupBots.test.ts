// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GroupBots } from '../../src/renderer/components/groups/GroupBots'
import { useSyncGroupBotLooks, wireBotLook } from '../../src/renderer/components/groups/groupBotLooks'
import { useGroupsStore } from '../../src/renderer/stores/groupsStore'
import { createStore } from 'zustand/vanilla'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupConversation } = await import('../../src/renderer/components/groups/GroupConversation')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// ChatComposer sizes its textarea with a ResizeObserver, which jsdom does not have.
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
const groupId = 'a'.repeat(32)
const otherGroupId = '1'.repeat(32)
const me = 'e'.repeat(32)
const jo = 'f'.repeat(32)
const botId = 'b'.repeat(32)
const fresh = (id = groupId) => ({
  group: {
    groupId: id,
    name: 'Atlas',
    revision: '4',
    myMemberId: me,
    role: 'member',
    members: [
      { memberId: me, name: 'Mina', role: 'member' },
      { memberId: jo, name: 'Jo', role: 'member' }
    ],
    bots: [] as { botId: string; name: string; ownerMemberId: string; online: boolean; inactive?: true }[],
    channels: []
  },
  channel: { channelId: 'c'.repeat(32) }
})
let view = fresh()
const localBots = [{ id: 'mousse-bot-1', name: 'Helper', look: { colour: 'teal', accessory: 'glasses', kind: 'mousse' } }]

let host: HTMLElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  view = fresh()
})

function server() {
  const runs = {
    push: (bot: { botId: string; name: string }) =>
      view.group.bots.push({ ...bot, ownerMemberId: me, online: false }),
    splice: (_from: number) => void (view.group.bots = [])
  }
  const bindings: { groupId: string; botId: string; mousseBotId: string; allowed: string[]; tools?: string[] }[] = []
  let registerFails: string | undefined
  let bindingFails: string | undefined
  let committed = false
  const request = vi.fn(async (method: string, input: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case 'groups.bots.bindings.list':
        return { bindings, memory: 'memory:mine' }
      case 'groups.bots.register':
        if (registerFails) {
          committed = true
          runs.push({ botId, name: String(input.name) })
          const code = registerFails
          registerFails = undefined
          throw Object.assign(new Error('lost'), { code })
        }
        runs.push({ botId, name: String(input.name) })
        return { revision: '5', botId }
      case 'groups.commands.status':
        if (!committed) throw Object.assign(new Error('none'), { code: 'unknown_operation' })
        return { opId: input.opId, state: 'committed', result: { revision: '5', botId } }
      case 'groups.bots.bindings.set':
        if (bindingFails) {
          const code = bindingFails
          bindingFails = undefined
          throw Object.assign(new Error('refused'), { code })
        }
        bindings.splice(0, bindings.length, input as never)
        return { binding: input }
      case 'groups.bots.bindings.tools':
        return { tools: [{ id: 'web', kind: 'web', name: 'Web' }, { id: 'app:mail', kind: 'app', name: 'Mail' }] }
      case 'groups.bots.bindings.tools.set': {
        // The service saves memory under a mark of its own for each time it is switched on.
        const on = (input.on as string[]).map((id) => (id.startsWith('memory:') ? `${id}:first` : id))
        const tools = [...(bindings[0].tools ?? []), ...on].filter((id) => !(input.off as string[]).some((off) => off === id || (off === 'memory:' && id.startsWith(off) && !on.includes(id))))
        bindings[0] = { ...bindings[0], tools }
        return { binding: bindings[0] }
      }
      case 'groups.bots.bindings.memory':
        return { id: 'memory:mine', notes: 2 }
      case 'groups.bots.own.remove':
        runs.splice(0)
        return { revision: '6' }
      case 'groups.bots.bindings.remove':
        bindings.splice(0)
        return {}
      default:
        throw new Error('unexpected ' + method)
    }
  })
  return {
    request,
    runs,
    bindings,
    failRegister: (code: string) => (registerFails = code),
    failBinding: (code: string) => (bindingFails = code)
  }
}

const button = (name: string) =>
  [...document.body.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name
  )!
const toggle = (name: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('button[role="switch"]')].find(
    (b) => b.getAttribute('aria-label') === name
  )!
const click = (name: string) => act(async () => button(name).click())
const clickSwitch = (name: string) => act(async () => toggle(name).click())
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))

it('publishes a previously used picture again after changing it', async () => {
  const request = vi.fn(async (_method: string, _input: unknown) => ({ revision: '5' }))
  const bindings = [{ groupId, botId, mousseBotId: localBots[0].id, allowed: [me] }]
  const original = localBots[0].look
  const changed = { ...original, colour: 'coral' }
  function Harness({ step }: { step: number }) {
    const current = fresh()
    current.group.revision = String(4 + step)
    const look = step === 0 ? undefined : wireBotLook(step === 1 ? original : changed)
    const bot = { botId, name: 'Helper', ownerMemberId: me, online: true, look }
    current.group.bots.push(bot)
    const local = [{ ...localBots[0], look: step === 1 ? changed : original }]
    useSyncGroupBotLooks('restore', current as never, bindings, local, true, () => {}, request)
    return null
  }
  for (const step of [0, 1, 2]) {
    await act(async () => root.render(createElement(Harness, { step })))
    await flush()
  }
  expect(request.mock.calls.map(([, input]) => (input as { look: string }).look)).toEqual([
    wireBotLook(original), wireBotLook(changed), wireBotLook(original)
  ])
})

async function mount(
  request: ReturnType<typeof server>['request'],
  onChanged = vi.fn(),
  options?: { localBots?: readonly { id: string; name: string }[]; online?: boolean }
) {
  // Group info reads the Group again after a change: the panel gets the new view.
  const render = () =>
    root.render(
      createElement(GroupBots, {
        view: { ...view } as never,
        request,
        localBots: options?.localBots ?? localBots,
        online: options?.online,
        onChanged: () => (onChanged(), render())
      })
    )
  await act(async () => render())
  await flush()
}

it('adds one of your own bots: registers it under one opId, then binds who may mention it', async () => {
  const s = server()
  await mount(s.request)
  expect(host.textContent).toContain('No bots of yours here')
  await click('Add your bot')
  const combo = document.body.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="Your bot"]')!
  expect(combo.textContent).toContain('Helper')
  // Everyone listed may be chosen; you are chosen to start with.
  expect([toggle('Mina (you)').getAttribute('aria-checked'), toggle('Jo').getAttribute('aria-checked')]).toEqual([
    'true',
    'false'
  ])
  await clickSwitch('Jo')
  await click('Add')
  await flush()
  const register = s.request.mock.calls.find(([m]) => m === 'groups.bots.register')![1]
  expect(register).toMatchObject({ groupId, expectedRevision: '4', name: 'Helper' })
  expect(s.bindings).toEqual([{ groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me, jo] }])
  expect(host.textContent).toContain('Answers as Helper')
  expect(host.textContent).toContain('Everyone can mention it')
})

it("says it can't confirm a lost registration yet, and checks again under the same opId", async () => {
  const s = server()
  await mount(s.request)
  await click('Add your bot')
  s.failRegister('uncertain')
  await click('Add')
  await flush()
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Can't confirm yet")
  const opId = (s.request.mock.calls.find(([m]) => m === 'groups.bots.register')![1] as { opId: string }).opId
  await click('Check again')
  await flush()
  expect(s.request).toHaveBeenCalledWith('groups.commands.status', { groupId, opId })
  expect(s.request.mock.calls.filter(([m]) => m === 'groups.bots.register')).toHaveLength(1)
  expect(s.bindings).toHaveLength(1)
  expect(host.textContent).toContain('Answers as Helper')
})

it('changes who may mention it, and confirms before removing it', async () => {
  const s = server()
  s.runs.push({ botId, name: 'Helper' })
  s.bindings.push({ groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me] })
  const changed = vi.fn()
  await mount(s.request, changed)
  expect(host.textContent).toContain('Only you can mention it')
  await click('Who can mention Helper')
  await clickSwitch('Jo')
  await click('Save')
  await flush()
  expect(s.bindings[0].allowed).toEqual([me, jo])
  expect(host.textContent).toContain('Everyone can mention it')
  // Canceling removal sends nothing.
  await click('Remove Helper')
  await click('Cancel')
  await flush()
  expect(s.request.mock.calls.filter(([m]) => m === 'groups.bots.own.remove')).toHaveLength(0)
  // Confirming removes it.
  await click('Remove Helper')
  await click('Confirm removing Helper')
  await flush()
  expect(s.request.mock.calls.find(([m]) => m === 'groups.bots.own.remove')![1]).toMatchObject({
    groupId,
    botId,
    expectedRevision: '4'
  })
  expect(s.bindings).toEqual([])
  expect(host.textContent).toContain('No bots of yours here')
  expect(changed).toHaveBeenCalled()
})

it('clears the frozen add op when registration committed but saving who can mention failed', async () => {
  const s = server()
  s.failBinding('access_denied')
  const changed = vi.fn()
  await mount(s.request, changed)
  await click('Add your bot')
  await click('Add')
  await flush()
  expect(useGroupsStore.getState().botWrites.get(groupId)).toBeUndefined()
  expect(changed).toHaveBeenCalled()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Set up')
  expect(button('Set up Helper')).toBeTruthy()
})

it('offers nothing to add without a bot of this computer, and disables actions offline', async () => {
  const s = server()
  await mount(s.request, vi.fn(), { localBots: [] })
  expect(button('Add your bot').disabled).toBe(true)
  expect(host.textContent).toContain('Create a bot on this computer')
  await mount(s.request, vi.fn(), { online: false })
  expect(button('Add your bot').disabled).toBe(true)
})

it("keeps a lost registration across closing Group info, and a denied lookup keeps it too with feedback", async () => {
  const s = server()
  await mount(s.request)
  await click('Add your bot')
  s.failRegister('uncertain')
  await click('Add')
  await flush()
  const opId = (s.request.mock.calls.find(([m]) => m === 'groups.bots.register')![1] as { opId: string }).opId
  // Close the panel, then open it again.
  act(() => root.unmount())
  root = createRoot(host)
  await mount(s.request)
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Can't confirm yet")
  expect(button('Add your bot').disabled).toBe(true)
  // A denied status read is not proof either way: it stays frozen and says so.
  s.request.mockImplementationOnce(async () => {
    throw Object.assign(new Error('denied'), { code: 'access_denied' })
  })
  await click('Check again')
  await flush()
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Can't confirm yet")
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Still couldn’t confirm')
  await click('Check again')
  await flush()
  expect(s.request).toHaveBeenLastCalledWith('groups.bots.bindings.list', {})
  expect(s.request.mock.calls.filter(([m]) => m === 'groups.commands.status').map(([, i]) => i)).toEqual([
    { groupId, opId },
    { groupId, opId }
  ])
  expect(s.request.mock.calls.filter(([m]) => m === 'groups.bots.register')).toHaveLength(1)
  expect(s.bindings).toHaveLength(1)
})

it('resets open dialogs when switching Groups', async () => {
  const s = server()
  await mount(s.request)
  await click('Add your bot')
  expect(document.body.querySelector('[role="dialog"]')).toBeTruthy()
  view = fresh(otherGroupId)
  await mount(s.request)
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
})

it('shows the bound bot face picture, a shared directory look, or falls back to an initial', async () => {
  const s = server()
  const otherBot = 'd'.repeat(32)
  const bareBot = '1'.repeat(32)
  s.runs.push({ botId, name: 'Helper' })
  ;(view.group.bots as Record<string, unknown>[]).push(
    { botId: otherBot, name: 'Notes', ownerMemberId: me, online: false, look: 'v1|blue|crown|mouse|star|black' },
    { botId: bareBot, name: 'Blank', ownerMemberId: me, online: false }
  )
  s.bindings.push({ groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me] })
  await mount(s.request)
  const faces = [...host.querySelectorAll('.bot-face')]
  expect(faces).toHaveLength(2)
  expect(faces[0]!.getAttribute('data-colour')).toBe('teal')
  expect(faces[0]!.getAttribute('data-kind')).toBe('mousse')
  expect(faces[1]!.getAttribute('data-colour')).toBe('blue')
  expect(faces[1]!.getAttribute('data-accessory')).toBe('crown')
  const fallback = host.querySelector('.group-initial')
  expect(fallback?.textContent).toBe('B')
  expect(fallback?.querySelector('svg')).toBeNull()
})

it('shows the bot face and name for bot replies and mention chips from message history', async () => {
  const otherBot = 'd'.repeat(32)
  const localView = {
    group: {
      groupId,
      name: 'Atlas',
      revision: '4',
      myMemberId: me,
      role: 'member',
      members: [
        { memberId: me, name: 'Mina', role: 'member' },
        { memberId: jo, name: 'Jo', role: 'member' }
      ],
      bots: [
        { botId, name: 'Helper', ownerMemberId: jo, online: true, look: 'v1|teal|glasses|mousse|round|white' },
        { botId: otherBot, name: 'Plain', ownerMemberId: jo, online: false }
      ],
      channels: []
    },
    channel: { channelId: 'c'.repeat(32), name: 'general', adminsOnly: false }
  }
  const chatStore = createStore(() => ({
    drafts: new Map<string, string>(),
    pending: new Map(),
    liveMentions: new Map(),
    // The messages the chat read, by channel.
    history: new Map([
      [
        'k',
        {
          head: '2',
          messages: [
            { messageId: '1'.repeat(32), sequence: '1', memberId: jo, text: 'ping', mentions: [botId, otherBot] },
            { messageId: '2'.repeat(32), sequence: '2', memberId: jo, botId, text: 'on it' }
          ]
        }
      ]
    ]),
    revision: 0,
    live: 'off' as const
  }))
  const chat = {
    store: chatStore,
    key: () => 'k',
    invalidate: vi.fn(),
    open: vi.fn(async () => {}),
    place: () => undefined,
    sent: () => undefined,
    keepPlace: vi.fn(),
    forgetDrafts: vi.fn(),
    edit: vi.fn(),
    send: vi.fn(),
    discard: vi.fn()
  }
  await act(async () => {
    root.render(createElement(GroupConversation, { chat: chat as never, view: localView as never }))
  })
  await flush()
  const articles = [...host.querySelectorAll('article.chat-participant-message')]
  expect(articles).toHaveLength(2)
  // First message: human sender with ChatAvatar, two mention entries (BotFace chip + plain fallback).
  expect(articles[0]!.querySelector('strong')?.textContent).toBe('Jo')
  expect(articles[0]!.querySelector('.chat-avatar')?.textContent).toBe('J')
  const mentionChip = articles[0]!.querySelector('.bot-tag.is-group')
  expect(mentionChip?.querySelector('.bot-tag-name')?.textContent).toBe('Helper')
  expect(mentionChip?.querySelector('.bot-face')?.getAttribute('data-colour')).toBe('teal')
  expect(articles[0]!.querySelector('.bot-tag.is-gone')?.textContent).toBe('Plain')
  // Second message: bot reply shows bot name and BotFace instead of owner Jo's ChatAvatar.
  expect(articles[1]!.querySelector('strong')?.textContent).toBe('Helper')
  expect(articles[1]!.querySelector('.chat-avatar')).toBeNull()
  expect(articles[1]!.querySelector('.bot-face')?.getAttribute('data-colour')).toBe('teal')
  expect(articles[1]!.querySelector('.bot-face')?.getAttribute('data-kind')).toBe('mousse')
})

it('shows bot bubble actions and run metadata only for bot messages with run details, hides reactions, and quotes replies into the composer', async () => {
  const localView = {
    group: {
      groupId,
      name: 'Atlas',
      revision: '3',
      myMemberId: me,
      role: 'member',
      members: [
        { memberId: me, name: 'Mina', role: 'member' },
        { memberId: jo, name: 'Jo', role: 'member' }
      ],
      bots: [
        { botId, name: 'Helper', ownerMemberId: jo, online: true, look: 'v1|teal|glasses|mousse|round|white' }
      ],
      channels: []
    },
    channel: { channelId: 'c'.repeat(32), name: 'general', adminsOnly: false }
  }
  const chatStore = createStore(() => ({
    drafts: new Map<string, string>(),
    pending: new Map(),
    liveMentions: new Map(),
    // The messages the chat read, by channel.
    history: new Map([
      [
        'k',
        {
          head: '4',
          messages: [
            {
              messageId: '1'.repeat(32),
              sequence: '1',
              memberId: jo,
              text: 'Person message',
              botRun: { workedMs: 60000, chips: [{ icon: 'read', text: 'Should stay hidden' }] }
            },
            {
              messageId: '2'.repeat(32),
              sequence: '2',
              memberId: jo,
              botId,
              text: 'Bot reply with metadata',
              at: '2026-12-20T18:42:00.000Z',
              botRun: { workedMs: 72000, chips: [{ icon: 'read', text: 'Read logs' }] }
            },
            {
              messageId: '3'.repeat(32),
              sequence: '3',
              memberId: jo,
              botId,
              text: 'Plain bot reply'
            },
            {
              messageId: '4'.repeat(32),
              sequence: '4',
              memberId: me,
              text: 'My own message'
            }
          ]
        }
      ]
    ]),
    revision: 0,
    live: 'off' as const
  }))
  const edit = vi.fn((_view: unknown, text: string) => {
    chatStore.setState({ drafts: new Map([['k', text]]) })
  })
  const chat = {
    store: chatStore,
    key: () => 'k',
    invalidate: vi.fn(),
    open: vi.fn(async () => {}),
    place: () => undefined,
    sent: () => undefined,
    keepPlace: vi.fn(),
    forgetDrafts: vi.fn(),
    edit,
    send: vi.fn(),
    discard: vi.fn()
  }
  await act(async () => {
    root.render(createElement(GroupConversation, { chat: chat as never, view: localView as never }))
  })
  await flush()
  const articles = [...host.querySelectorAll('article.chat-participant-message')]
  expect(articles).toHaveLength(4)

  const [personRow, botWithMetaRow, botPlainRow, ownRow] = articles

  // Reactions are hidden everywhere while Spaces has no reaction support.
  expect(host.querySelectorAll('.bot-react-bar')).toHaveLength(0)

  // Incoming person message: Read aloud + Copy + Reply, NO run metadata even if attached.
  expect(personRow!.querySelector('button[aria-label="Read aloud"]')).not.toBeNull()
  expect(personRow!.querySelector('button[aria-label="Copy"]')).not.toBeNull()
  expect(personRow!.querySelector('button[aria-label="Reply"]')).not.toBeNull()
  expect(personRow!.querySelector('.bot-worked')).toBeNull()

  // Bot message with run metadata: Read aloud + Copy + Reply, time, and expandable Worked toggle.
  expect(botWithMetaRow!.querySelector('button[aria-label="Read aloud"]')).not.toBeNull()
  expect(botWithMetaRow!.querySelector('button[aria-label="Copy"]')).not.toBeNull()
  expect(botWithMetaRow!.querySelector('button[aria-label="Reply"]')).not.toBeNull()
  expect(botWithMetaRow!.querySelector('.bot-bubble-time')).not.toBeNull()
  const worked = botWithMetaRow!.querySelector<HTMLButtonElement>('.bot-worked')
  expect(worked?.textContent).toContain('Worked for')
  expect(botWithMetaRow!.querySelector('.bot-steps')).toBeNull()
  await act(async () => {
    worked!.click()
  })
  expect(botWithMetaRow!.querySelector('.bot-steps')?.textContent).toContain('Read logs')

  // Consecutive bot message without metadata: grouped (no start class/name), no Worked toggle, no avatar spacer gap missing.
  expect(botPlainRow!.classList.contains('is-group-start')).toBe(false)
  expect(botPlainRow!.querySelector('.bot-worked')).toBeNull()
  expect(botPlainRow!.querySelector('.bot-bubble-time')).toBeNull()
  expect(botWithMetaRow!.querySelector('.group-avatar-spacer')).not.toBeNull()
  expect(botPlainRow!.querySelector('.bot-face')).not.toBeNull()

  // Own message: right-aligned bot-you bubble with Copy + Reply, no Read aloud, no avatar, no Worked toggle.
  expect(ownRow!.classList.contains('bot-you')).toBe(true)
  expect(ownRow!.querySelector('button[aria-label="Copy"]')).not.toBeNull()
  expect(ownRow!.querySelector('button[aria-label="Reply"]')).not.toBeNull()
  expect(ownRow!.querySelector('button[aria-label="Read aloud"]')).toBeNull()
  expect(ownRow!.querySelector('.bot-worked')).toBeNull()

  // Clicking Reply inserts a Markdown quote into the composer draft.
  await act(async () => {
    botWithMetaRow!.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click()
  })
  expect(edit).toHaveBeenCalledWith(localView, '> Helper: Bot reply with metadata\n\n')

  // Uses the shared bot chat composer: Emoji, Dictation, and Send shown; Attach and Voice chat hidden.
  expect(host.querySelector('.group-input-area .composer .composer-footer')).not.toBeNull()
  expect(host.querySelector('button[aria-label="Emoji"]')).not.toBeNull()
  expect(host.querySelector('button[aria-label="Dictate"]')).not.toBeNull()
  expect(host.querySelector('button[aria-label="Send message"]')).not.toBeNull()
  expect(host.querySelector('button[aria-label="Attach files"]')).toBeNull()
  expect(host.querySelector('input[type="file"]')).toBeNull()
  expect(host.querySelector('button[aria-label="Voice chat"]')).toBeNull()

  // Pending unconfirmed send freezes the textarea read-only and hides Emoji/Dictation while offering Dismiss + Retry send.
  await act(async () => {
    chatStore.setState({
      pending: new Map([['k', { input: { groupId, channelId: 'c'.repeat(32), clientMessageId: '9'.repeat(32), text: 'Held text', mentions: [] }, busy: false }]])
    })
  })
  const ta = host.querySelector<HTMLTextAreaElement>('textarea')!
  expect(ta.readOnly).toBe(true)
  expect(ta.value).toBe('Held text')
  expect(host.querySelector('button[aria-label="Emoji"]')).toBeNull()
  expect(host.querySelector('button[aria-label="Dictate"]')).toBeNull()
  expect(button('Retry send')).toBeTruthy()
  expect(button('Dismiss')).toBeTruthy()
})

it('syncs multiple bot looks sequentially per profile, retries stale revisions, and cancels on unmount', async () => {
  const secondBot = '2'.repeat(32)
  const syncView = {
    group: {
      groupId,
      name: 'Atlas',
      revision: '4',
      myMemberId: me,
      role: 'member',
      members: [{ memberId: me, name: 'Mina', role: 'member' }],
      bots: [
        { botId, name: 'Helper', ownerMemberId: me, online: false },
        { botId: secondBot, name: 'Scout', ownerMemberId: me, online: false }
      ],
      channels: []
    },
    channel: { channelId: 'c'.repeat(32) }
  }
  const syncBindings = [
    { groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me] },
    { groupId, botId: secondBot, mousseBotId: 'mousse-bot-2', allowed: [me] }
  ]
  const syncLocal = [
    { id: 'mousse-bot-1', look: { colour: 'teal', accessory: 'glasses', kind: 'mousse' } },
    { id: 'mousse-bot-2', look: { colour: 'coral', accessory: 'none', kind: 'mouse' } }
  ]
  function Harness({ profileId, onSynced, req }: { profileId: string; onSynced: () => void; req: Request }) {
    useSyncGroupBotLooks(profileId, syncView as never, syncBindings, syncLocal, true, onSynced, req)
    return null
  }
  type Request = (method: string, input: unknown) => Promise<unknown>
  // 1. Sequential sync advances expectedRevision across multiple bots.
  const synced1 = vi.fn()
  const req1 = vi.fn(async (_m: string, input: unknown) => {
    const rev = (input as { expectedRevision: string }).expectedRevision
    return { revision: String(Number(rev) + 1) }
  })
  await act(async () => root.render(createElement(Harness, { profileId: 'p1', onSynced: synced1, req: req1 })))
  await flush()
  expect(req1.mock.calls.map(([, i]) => [(i as { botId: string }).botId, (i as { expectedRevision: string }).expectedRevision])).toEqual([
    [botId, '4'],
    [secondBot, '5']
  ])
  expect(synced1).toHaveBeenCalledTimes(1)

  // 2. Permanent refusal is remembered for that profile, while another profile tries independently.
  const req2 = vi.fn(async () => {
    throw Object.assign(new Error('unsupported'), { code: 'unsupported' })
  })
  const synced2 = vi.fn()
  await act(async () => root.render(createElement(Harness, { profileId: 'p2', onSynced: synced2, req: req2 })))
  await flush()
  expect(req2).toHaveBeenCalledTimes(2)
  expect(synced2).not.toHaveBeenCalled()
  // Re-mounting same profile does not retry permanent refusals.
  await act(async () => root.render(createElement(Harness, { profileId: 'p2', onSynced: synced2, req: req2 })))
  await flush()
  expect(req2).toHaveBeenCalledTimes(2)

  // 3. Stale revision stops the batch without permanently suppressing retry.
  let calls = 0
  const req3 = vi.fn(async () => {
    calls++
    if (calls === 1) throw Object.assign(new Error('stale'), { code: 'stale_revision' })
    return { revision: '6' }
  })
  const synced3 = vi.fn()
  await act(async () => root.render(createElement(Harness, { profileId: 'p3', onSynced: synced3, req: req3 })))
  await flush()
  expect(req3).toHaveBeenCalledTimes(1)
  expect(synced3).not.toHaveBeenCalled()
  // Re-mounting retries cleanly after stale_revision.
  act(() => root.unmount())
  root = createRoot(host)
  await act(async () => root.render(createElement(Harness, { profileId: 'p3', onSynced: synced3, req: req3 })))
  await flush()
  expect(req3).toHaveBeenCalledTimes(3)
  expect(synced3).toHaveBeenCalledTimes(1)

  // 4. Unmounting mid-flight cancels onSynced().
  let resolveReq!: (v: unknown) => void
  const req4 = vi.fn(() => new Promise((resolve) => (resolveReq = resolve)))
  const synced4 = vi.fn()
  act(() => root.unmount())
  root = createRoot(host)
  await act(async () => root.render(createElement(Harness, { profileId: 'p4', onSynced: synced4, req: req4 })))
  act(() => root.unmount())
  root = createRoot(host)
  resolveReq({ revision: '5' })
  await flush()
  expect(synced4).not.toHaveBeenCalled()
})

it('shows an inactive own bot as Inactive with Remove only', async () => {
  const s = server()
  view.group.bots.push({ botId, name: 'Helper', ownerMemberId: me, online: false, inactive: true })
  await act(async () =>
    root.render(
      createElement(GroupBots, {
        view: view as never,
        localBots,
        onChanged: vi.fn(),
        request: s.request
      })
    )
  )
  await flush()
  expect(host.textContent).toContain('Helper')
  expect(host.textContent).toContain('Inactive')
  expect(button('Set up Helper')).toBeUndefined()
  expect(button('Who can mention Helper')).toBeUndefined()
  expect(button('Remove Helper')).toBeTruthy()
})

it('shares no tool until its owner switches it on, and sends only what was switched', async () => {
  const s = server()
  view.group.bots.push({ botId, name: 'Helper', ownerMemberId: me, online: true })
  s.bindings.push({ groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me, jo], tools: ['app:notes'] })
  act(() => root.render(createElement(GroupBots, { view, localBots, onChanged: () => {}, request: s.request } as never)))
  await flush()
  await click('Tools for Helper')
  await flush()
  expect(['Web', 'Mail'].map((name) => toggle(name).getAttribute('aria-checked'))).toEqual(['false', 'false'])
  // Switched on before, and not answering now: shown, and kept unless switched off.
  expect(toggle('An app').getAttribute('aria-checked')).toBe('true')
  await clickSwitch('Mail')
  // Another window takes Jo off while this one is open.
  s.bindings[0].allowed = [me]
  await click('Save')
  await flush()
  expect(s.bindings).toEqual([{ groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me], tools: ['app:notes', 'app:mail'] }])
  expect(s.request).toHaveBeenCalledWith('groups.bots.bindings.tools.set', { groupId, botId, mousseBotId: 'mousse-bot-1', on: ['app:mail'], off: [] })
  await click('Tools for Helper')
  await flush()
  expect(['Web', 'Mail'].map((name) => toggle(name).getAttribute('aria-checked'))).toEqual(['false', 'true'])
})

it('shares no memory until its owner switches it on and saves, and Cancel shares nothing', async () => {
  const s = server()
  view.group.bots.push({ botId, name: 'Helper', ownerMemberId: me, online: true })
  // On for another account only: off for this one, and counted as no tool.
  s.bindings.push({ groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me], tools: ['memory:theirs'] })
  act(() => root.render(createElement(GroupBots, { view, localBots, onChanged: () => {}, request: s.request } as never)))
  await flush()
  expect(button('Tools for Helper').textContent).toBe('Tools')
  expect(button('Memory for Helper').textContent).toBe('Memory')
  const memory = () => document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[role="switch"]')!
  const open = async () => {
    await click('Memory for Helper')
    await flush()
  }
  await open()
  expect(memory().getAttribute('aria-checked')).toBe('false')
  await act(async () => memory().click())
  await click('Cancel')
  expect(s.bindings[0].tools).toEqual(['memory:theirs'])
  await open()
  expect(memory().getAttribute('aria-checked')).toBe('false')
  await act(async () => memory().click())
  await click('Save')
  await flush()
  expect(s.bindings[0].tools).toEqual(['memory:mine:first'])
  expect(button('Memory for Helper').textContent).toBe('Memory · On')
  // Saved again as it is: nothing is sent, so memory switched off in another window meanwhile stays off.
  const changes = () => s.request.mock.calls.filter(([method]) => method === 'groups.bots.bindings.tools.set')
  const before = changes().length
  await open()
  s.bindings[0] = { ...s.bindings[0], tools: [] }
  await click('Save')
  await flush()
  expect(changes()).toHaveLength(before)
  expect(s.bindings[0].tools).toEqual([])
  expect(button('Memory for Helper').textContent).toBe('Memory')
  s.bindings[0] = { ...s.bindings[0], tools: ['memory:mine:first'] }
  act(() => root.render(null))
  act(() => root.render(createElement(GroupBots, { view, localBots, onChanged: () => {}, request: s.request } as never)))
  await flush()
  await open()
  expect(memory().getAttribute('aria-checked')).toBe('true')
  await act(async () => memory().click())
  // Switched on again elsewhere, under a mark this window never saw: off is off all the same.
  s.bindings[0] = { ...s.bindings[0], tools: ['memory:mine:second', 'app:mail'] }
  await click('Save')
  await flush()
  expect(changes().at(-1)![1]).toMatchObject({ on: [], off: ['memory:'] })
  expect(s.bindings[0].tools).toEqual(['app:mail'])
})

it('deletes the notes of the account it showed them for, and says so when that changed', async () => {
  const s = server()
  view.group.bots.push({ botId, name: 'Helper', ownerMemberId: me, online: true })
  s.bindings.push({ groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me], tools: ['memory:mine:first'] })
  const cleared: unknown[] = []
  let refuses = true
  const request = async (method: string, input: Record<string, unknown>) => {
    if (method !== 'groups.bots.bindings.memory.clear') return s.request(method, input)
    cleared.push(input)
    if (refuses) throw Object.assign(new Error('changed'), { code: 'stale_revision' })
    return {}
  }
  act(() => root.render(createElement(GroupBots, { view, localBots, onChanged: () => {}, request } as never)))
  await flush()
  await click('Memory for Helper')
  await flush()
  await click('Delete')
  await click('Delete 2 notes')
  await flush()
  expect(cleared).toEqual([{ groupId, botId, mousseBotId: 'mousse-bot-1', id: 'memory:mine' }])
  expect(document.body.querySelector('[role="dialog"] [role="alert"]')!.textContent).toContain('nothing was deleted')
  refuses = false
  await click('Delete 2 notes')
  await flush()
  expect(document.body.querySelector('[role="dialog"]')!.textContent).not.toContain('Group notes')
})
