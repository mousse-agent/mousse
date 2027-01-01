// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import type { HostedGroupsState, GroupCachedPage, GroupForgotten, GroupSaveUnsent, GroupSend, GroupUnsent, GroupCalls, GroupMethod, GroupWatchEvent, GroupWatchReply } from '../../src/shared/groups'
import { emptyCopy, packCopy, withPage } from '../../src/shared/groupCopy'
import type { GroupMessage } from '../../src/shared/groupMessages'
import { GROUP_CHAT_METHODS, GROUP_SEND_PASSING } from '../../src/shared/groups'
import { atlas } from '../fixtures/groups/atlas'
import { enableJoin, exampleInvite } from '../fixtures/groups/join'
import { wireEvent, wireMessage, wirePage } from '../fixtures/groups/messages'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({
  MarkdownPreview: () => null
}))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({
  ComposerQuestionModal: () => null
}))
const toasts: string[] = []
vi.mock('../../src/renderer/components/ui/Toast', async (original) => ({
  ...(await original<typeof import('../../src/renderer/components/ui/Toast')>()),
  showToast: ({ message }: { message?: string }) => void toasts.push(message ?? '')
}))
const { ChatsSidebar } = await import('../../src/renderer/components/chats/ChatsSidebar')
const { ChatWorkspace, ChatDialogsHost } =
  await import('../../src/renderer/components/chats/ChatWorkspace')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { repliesBox } = await import('../../src/renderer/stores/groupReplies')
const { useGroupCreations } = await import('../../src/renderer/stores/groupCreations')
const { useBotsStore, setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, api: ReturnType<typeof atlas>
let profile = 0
// A name in a list or a message opens the card of who it is: it is never the control that a test means.
const find = (label: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('button:not(.group-who)')].find(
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
const type = async (name: string, value: string) => {
  const input = document.body.querySelector<HTMLInputElement>('input[aria-label="' + name + '"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const { useProfileGroups, useViewedGroup } = await import('../../src/renderer/stores/profileGroups')
function ProfileLink({ id }: { id: string }) {
  useProfileGroups(id, true)
  return null
}
async function mount(enabled: boolean | 'profile' = true, id = 'profile-' + ++profile) {
  await act(async () => {
    useAppStore.setState({ profileId: id, profileReady: true })
    useChatsStore.getState().activate(id)
    if (enabled === true) await useGroupsStore.getState().connect(id, api)
    root.render(
      createElement(
        'div',
        null,
        enabled === 'profile' ? createElement(ProfileLink, { id }) : null,
        createElement(ChatsSidebar),
        createElement(ChatWorkspace),
        createElement(ChatDialogsHost)
      )
    )
  })
}
/** Opens Group settings from the menu on the Group's row. All its parts are there, the ones not shown too. */
const openSettings = async (name = 'Atlas') => {
  await click('Group menu for ' + name)
  await act(async () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === 'Group settings')!.click())
}
/** Opens Create or Join on its Join side, the only one when this connection cannot create. */
const openJoin = async () => {
  await click('Create or Join')
  const tab = document.body.querySelector<HTMLElement>('[role="tab"]:last-child')
  if (tab) await act(async () => tab.click())
}
// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/chats/ChatWorkspace') }, 120_000)

beforeEach(() => {
  toasts.length = 0
  const bots = fakeBots()
  installPreload(bots, {
    platformRequest: {
      request: async (method: string) => {
        throw new Error('offline')
      }
    }
  })
  setBotsClient(bots.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  api = atlas()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  useAppStore.setState({ projects: [] })
  useChatsStore.setState(useChatsStore.getInitialState())
  useBotsStore.setState(useBotsStore.getInitialState())
  setBotsClient(null)
})

type Asked = { groupId: string; channelId: string; before?: string }
/** What a test says of messages. The rest of each, and of the page or event it comes in, is filled in (`fixtures/groups/messages`). */
type Row = Partial<GroupMessage> & { sequence: string }
type Said = { messages: Row[]; head?: string; floor?: string; older?: true }
const pageWith = (asked: Asked, { messages, ...more }: Said) => wirePage(asked, messages.map(wireMessage), more, asked)
/** New messages of a channel, as MMS tells them. */
const live = (channelId: string, messages: Row[], groupId = 'atlas') =>
  ({ ...wireEvent({ groupId, channelId }, ...messages.map(wireMessage)), known: String(Number(messages[0].sequence) - 1) }) as const
/** What this computer kept of a channel. */
const keptAs = ({ groupId, channelId, myMemberId, members, bots, ...page }: Kept): GroupCachedPage => {
  const whole = pageWith({ groupId, channelId }, page)
  return { groupId, channelId, myMemberId, members, bots, ...packCopy(withPage(emptyCopy({ place: 'at-' + whole.clock, clock: whole.clock }), whole)!) }
}
type Kept = Omit<GroupCachedPage, keyof ReturnType<typeof packCopy>> & Said

const joinRequest = { requestId: 'r'.repeat(32), displayName: 'Sam', comparison: 'abcd1234ef56', expires: 4e12 }
function profileClient(capabilities?: readonly string[], hostedIds: readonly string[] = [],
  options: {
    watch?: boolean
    /** The watch answers only after this. */
    watchAfter?: Promise<unknown>
    full?: boolean
    covers?: string[]
    /** What the watch says of the Group's revision; an older client says nothing. */
    revision?: () => string
    /** The newest number of each channel as its watch starts. */
    head?: () => string
    kept?: (input: { groupId: string; channelId: string }) => Promise<Kept | null>
    history?: (input: Asked & { before: string }) => Promise<Said>
    hosted?: () => HostedGroupsState
    /** What MMS answers to `groups.unsent.*`. */
    unsent?: (method: string, input: never) => Promise<unknown>
    /** Who can read a channel, from a client that can tell. */
    audience?: (input: { channelId: string }) => Promise<unknown>
  } = {}
) {
  const invite = vi.fn(api.enableInvitations())
  const pending = vi.fn(async (input: { groupId: string }) => ({
    groupId: input.groupId,
    requests: input.groupId === 'atlas' ? [joinRequest] : []
  }))
  const decide = vi.fn(async (_input: unknown): Promise<unknown> => ({ revision: '1' }))
  const status = vi.fn(async (_input: { groupId: string; opId: string }): Promise<unknown> => {
    throw Object.assign(new Error(), { code: 'unknown_operation' })
  })
  // Group management: the Groups this profile left or deleted are no longer listed.
  const gone = new Set<string>()
  const depart = (input: { groupId: string; expectedRevision: string }) => {
    gone.add(input.groupId)
    return { revision: String(BigInt(input.expectedRevision) + 1n) }
  }
  const leave = vi.fn(async (input: { groupId: string; opId: string; expectedRevision: string }): Promise<unknown> => depart(input))
  const remove = vi.fn(async (input: { groupId: string; opId: string; expectedRevision: string }): Promise<unknown> => depart(input))
  const listeners = new Set<(state: string) => void>()
  let reopened: (() => void) | undefined
  let pushed: ((event: GroupWatchEvent) => void) | undefined
  // As in the preload: the store and an open Channel info each listen.
  const changed = new Set<(change: { profileId: string; reason: 'send' | 'list' | 'disconnect' }) => void>()
  const accounts = new Set<(change: object) => void>()
  let forgotten: ((what: GroupForgotten & { profileId: string }) => void) | undefined
  const open = vi.fn(async (input: Asked): Promise<Said> => ({ messages: [{ messageId: 'first', memberId: 'jo', sequence: '1', text: 'Notes for ' + input.channelId }] }))
  const read = vi.fn(async ({ groupId, channelId, sequence }: Asked & { sequence: string }) => ({ groupId, channelId, maxRead: sequence, unread: 0 }))
  const send = vi.fn(async (input: GroupSend) => ({
    groupId: input.groupId,
    channelId: input.channelId,
    clientMessageId: input.clientMessageId,
    messageId: 'reply',
    sequence: '2'
  }))
  type Call = { [M in GroupMethod]: [M, GroupCalls[M][0]] }[GroupMethod]
  const request = vi.fn(async (...[method, input]: Call) => {
    const live = method as string
    if (live === 'groups.capabilities' && options.watch) return { capabilities: [...(capabilities ?? ['groups.list']), 'groups.watch'] }
    if (live === 'groups.features' && options.audience) return { methods: ['groups.audience'] }
    if (live === 'groups.audience' && options.audience) return options.audience(input as never)
    if (live === 'groups.watch' && options.full) throw Object.assign(new Error(), { code: 'limit' })
    if (live === 'groups.watch') {
      const watch = input as unknown as { groupId: string; channelIds: string[] }
      await (options.watchAfter ?? new Promise((resolve) => setTimeout(resolve, 5)))
      const ids = options.covers ?? watch.channelIds
      const head = options.head?.() ?? '2'
      return { groupId: watch.groupId, ...(options.revision ? { revision: options.revision() } : {}), channels: ids.map((channelId) => ({ channelId, head, place: 'at-' + head })) }
    }
    if (live === 'groups.unwatch' || live === 'groups.away') return {}
    if (live === 'groups.cached') {
      const page = await options.kept?.(input as never)
      return { page: page ? keptAs(page) : null }
    }
    if (live === 'groups.history' && options.history) return pageWith(input as never, await options.history(input as never))
    if (live === 'groups.messages.read') return read(input as never)
    if (live === 'groups.hosted.state' && options.hosted) return options.hosted()
    if (live === 'groups.hosted.sync' && options.hosted) return { synced: true, active: 0, pruned: 0 }
    if (live === 'groups.bots.notes') return { bots: [] }
    if (live === 'groups.handoffs.read') return { routes: [], requests: [] }
    if (live === 'groups.creator.read') return { account: 'local' }
    // A service from before Group bots; tests/renderer/groupResponders.test.ts has one that runs them.
    if (live.startsWith('groups.responders.')) throw Object.assign(new Error('Domain method is unavailable'), { code: 'method_not_available' })
    if (live.startsWith('groups.unsent.') && options.unsent) return options.unsent(live, input as never)
    switch (method) {
      case 'groups.list': {
        const { groups: all, chatUnavailable } = await api['groups.list']({})
        if (chatUnavailable) return { groups: all, chatUnavailable }
        // MMS marks the Groups hosted by Mousse Plus in a mixed profile.
        const groups = all
          .filter((g) => !gone.has(g.groupId))
          .map((g) => (hostedIds.includes(g.groupId) ? { ...g, hosted: true as const } : g))
        if (groups.length < 2) return input.cursor ? { groups: [] } : { groups }
        return input.cursor
          ? { groups: groups.slice(1) }
          : { groups: groups.slice(0, 1), next: 'more' }
      }
      case 'groups.info':
        return api['groups.info'](input)
      case 'groups.channels.info':
        return api['groups.channels.info'](input)
      case 'groups.open':
        return pageWith(input, await open(input))
      case 'groups.send':
        return send(input)
      default: {
        // A version 2 client: report and serve only what it advertised.
        const m = method as string
        if (capabilities && m === 'groups.capabilities') return { capabilities }
        // As `domainRegistry` answers for a service from before the question.
        if (m === 'groups.capabilities') throw Object.assign(new Error('Domain method is unavailable'), { code: 'method_not_available' })
        if (capabilities?.includes(m) && m === 'groups.invite') return invite(input as never)
        if (capabilities?.includes(m) && m === 'groups.pending.list') return pending(input as never)
        if (capabilities?.includes(m) && m === 'groups.pending.decide') return decide(input)
        if (capabilities?.includes(m) && m === 'groups.commands.status') return status(input as never)
        if (capabilities?.includes(m) && m === 'groups.leave') return leave(input as never)
        if (capabilities?.includes(m) && m === 'groups.delete') return remove(input as never)
        if (capabilities?.includes(m) && m === 'groups.retention') return api['groups.policy.set'](input as never)
        if (capabilities?.includes(m)) return (api as never as Record<string, (i: unknown) => unknown>)[m](input)
        throw Error('Unexpected method')
      }
    }
  })
  installPreload(fakeBots(), {
    platformRequest: {
      // As MMS tells it: what a watch covers comes with the changes, right after its answer.
      request: async (...call: Parameters<typeof request>) => {
        const reply = (await request(...call)) as GroupWatchReply
        if ((call[0] as string) === 'groups.watch') queueMicrotask(() => pushed?.({ groupId: reply.groupId, reason: 'coverage', channels: reply.channels }))
        return reply
      }
    },
    chats: {
      onGroupWatch: (fn: typeof pushed) => {
        pushed = fn
        return () => {
          pushed = undefined
        }
      },
      onGroupsForgotten: (fn: typeof forgotten) => {
        forgotten = fn
        return () => {
          forgotten = undefined
        }
      },
      onGroupsChanged: (fn: Parameters<typeof changed.add>[0]) => {
        changed.add(fn)
        return () => changed.delete(fn)
      }
    },
    netEngine: {
      onChanged: (fn: (change: object) => void) => {
        accounts.add(fn)
        return () => accounts.delete(fn)
      }
    },
    app: {
      onServiceConnectionChanged: (fn: (state: string) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      onWindowReconnected: (fn: () => void) => {
        reopened = fn
        return () => {
          reopened = undefined
        }
      }
    }
  })
  return {
    gone,
    leave,
    remove,
    open,
    read,
    send,
    request,
    invite,
    pending,
    decide,
    status,
    /** As `push`, for a server that says it while it answers a call. */
    tell: (event: GroupWatchEvent) => pushed?.(event),
    push: (event: GroupWatchEvent) =>
      act(async () => {
        pushed?.(event)
      }),
    forget: (what: GroupForgotten) => act(async () => forgotten?.({ ...what, profileId: useGroupsStore.getState().profile! })),
    accountChanged: () => act(async () => accounts.forEach((fn) => fn({}))),
    relist: () => act(async () => changed.forEach((fn) => fn({ profileId: useGroupsStore.getState().profile!, reason: 'list' }))),
    disconnect: (profileId: string) =>
      act(async () => {
        changed.forEach((fn) => fn({ profileId, reason: 'disconnect' }))
      }),
    connection: (state: string) =>
      act(async () => {
        for (const fn of listeners) fn(state)
      }),
    /** Only this window's own connection to the service was opened again. */
    windowReconnected: () => act(async () => reopened?.())
  }
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)))
/** What was asked about Atlas. It is watched once as a listed Group, and again when it is opened. */
const watchCalls = (request: ReturnType<typeof profileClient>['request'], method: string) =>
  request.mock.calls
    .filter(([m, input]) => (m as string) === method && (!/^groups\.(watch|unwatch|info)$/.test(method) || (input as { groupId: string }).groupId === 'atlas'))
    .map(([, input]) => input)

it('watches nothing when the client did not advertise live updates', async () => {
  const { request } = profileClient()
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  expect(host.textContent).toContain('Notes for design')
  expect(watchCalls(request, 'groups.watch')).toEqual([])
})

it('watches the open Group and shows what comes without asking for it', async () => {
  const { request, open, push } = profileClient(undefined, [], { watch: true })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await settle()
  expect(watchCalls(request, 'groups.watch').at(-1)).toEqual({ groupId: 'atlas', channelIds: ['design', 'general'] })
  // While the live watch is connected and healthy, the manual refresh button and bar stay hidden.
  expect(host.querySelector('.group-history-actions')).toBeNull()
  expect(host.textContent).not.toContain('Refresh messages')
  const reads = open.mock.calls.length
  await push(message('4', 'general'))
  await push(message('5', 'design', 'second'))
  await push(message('2'))
  expect(host.textContent).toContain('Message 2')
  expect(host.textContent).not.toContain('Message 4')
  expect(host.textContent).not.toContain('Message 5')
  expect(open).toHaveBeenCalledTimes(reads)
  // Roster or settings changed: the Group's details are read again, under the same watch.
  const infos = watchCalls(request, 'groups.info').length
  await push({ groupId: 'atlas', reason: 'revision', revision: '9' })
  expect(watchCalls(request, 'groups.info').length).toBe(infos + 1)
  expect(watchCalls(request, 'groups.watch')).toHaveLength(2)
  expect(host.textContent).toContain('Notes for design')
  // Ended on purpose (`groups.unwatch`): no Reconnecting…, and nothing to press.
  await push({ groupId: 'atlas', reason: 'ended', error: 'unwatched' })
  expect(host.textContent).not.toContain('Reconnecting…')
  expect(host.querySelector('.group-history-actions')).toBeNull()
  // The watch stopped: the view says Reconnecting…, recovers by itself and stays open.
  await push({ groupId: 'atlas', reason: 'ended', error: 'unavailable' })
  expect(host.textContent).toContain('Reconnecting…')
  expect(host.querySelector('.group-history-actions button')).toBeNull()
  expect(host.textContent).toContain('Notes for design')
})

it('shows who a message that came live mentions', async () => {
  const { push } = profileClient(undefined, [], { watch: true })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await settle()
  await push(live('design', [{ sequence: '2', memberId: 'jo', text: 'Build, please check this', mentions: ['build'] }]))
  const articles = [...host.querySelectorAll('article.chat-participant-message')]
  expect(articles).toHaveLength(2)
  expect(articles[0].querySelector('.bot-tag')).toBeNull()
  expect(articles[1].querySelector('.bot-tag')?.textContent).toBe('@Build')
})

it('asks for the looks of bots with the Group', async () => {
  const { request } = profileClient(['groups.bots.look', 'groups.commands.status'])
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await settle()
  expect(request).toHaveBeenCalledWith('groups.info', { groupId: 'atlas', includeLook: true })
})

it('shows nothing of a Group whose watch ends with lost access, and lets the watch go', async () => {
  const { request, push } = profileClient(undefined, [], { watch: true })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await settle()
  vi.spyOn(api, 'groups.info').mockRejectedValue({ code: 'access_denied' })
  await push({ groupId: 'atlas', reason: 'ended', error: 'access_denied' })
  expect(host.textContent).not.toContain('Notes for design')
  expect(watchCalls(request, 'groups.unwatch')).toEqual([{ groupId: 'atlas' }])
})

it('reads the messages that arrived before the watch started', async () => {
  let read!: () => void
  const { open } = profileClient(undefined, [], { watch: true, watchAfter: new Promise<void>((resolve) => (read = resolve)) })
  // The watch starts after the first read, and nobody told what came between them: it is read once more.
  open.mockImplementationOnce(async () => {
    setTimeout(read)
    return { messages: [{ sequence: '1' }] }
  })
  open.mockImplementationOnce(async () => ({ messages: [{ sequence: '1' }, { sequence: '2' }] }))
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await settle()
  expect(open).toHaveBeenCalledTimes(2)
  expect(host.textContent).toContain('Message 2')
})

it('does not call a channel outside the watch live', async () => {
  const { request } = profileClient(undefined, [], { watch: true, covers: ['general'] })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await settle()
  expect(watchCalls(request, 'groups.watch')).toHaveLength(2)
  expect(useGroupsStore.getState().chat?.store.getState().live).toBe('off')
  await click('Open #general')
  await settle()
  expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
})

it('reads the Groups again and watches again once when only the chat Group client restarted', async () => {
  const { request, disconnect } = profileClient(undefined, [], { watch: true })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await settle()
  const watchesBefore = watchCalls(request, 'groups.watch').length
  const listsBefore = watchCalls(request, 'groups.list').length
  const infosBefore = watchCalls(request, 'groups.info').length
  await disconnect(useGroupsStore.getState().profile!)
  await settle()
  expect(host.textContent).toContain('Notes for design')
  // Two Groups paginate groups.list across 2 pages per single refresh (previously refreshed twice = 4 calls).
  expect(watchCalls(request, 'groups.list').length).toBe(listsBefore + 2)
  expect(watchCalls(request, 'groups.info').length).toBe(infosBefore + 1)
  expect(watchCalls(request, 'groups.watch')).toHaveLength(watchesBefore + 1)
  expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
})

it('shows nothing of a Group whose lost-access end was dropped, once the windows read their Groups again', async () => {
  const { disconnect } = profileClient(undefined, [], { watch: true })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await settle()
  // Removed from Atlas; its \`ended\` never reached this window. MMS then tells the windows to read again.
  vi.spyOn(api, 'groups.info').mockRejectedValue({ code: 'access_denied' })
  const list = api['groups.list']
  vi.spyOn(api, 'groups.list').mockImplementation(async (input) => {
    const page = await list(input)
    return { ...page, groups: page.groups.filter((g) => g.groupId !== 'atlas') }
  })
  await disconnect(useGroupsStore.getState().profile!)
  await settle()
  expect(host.textContent).not.toContain('Notes for design')
})

it('says when the client watches too many Groups for this one to update live', async () => {
  profileClient(undefined, [], { watch: true, full: true })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  expect(host.textContent).toContain('Notes for design')
  expect(host.textContent).toContain('Too many Groups open for live updates.')
  expect(host.querySelector('.group-history-actions button')).toBeNull()
})

it('reads a channel without live updates again when the window comes back, never by time', async () => {
  vi.useFakeTimers()
  try {
    const { open, request } = profileClient()
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    const reads = open.mock.calls.length
    const asked = request.mock.calls.length
    open.mockImplementationOnce(async (input) => ({
      ...input,
      head: '2',
      messages: [{ messageId: 'later', memberId: 'jo', sequence: '2', text: 'Found on return' }]
    }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 3_600_000)
    })
    expect(request.mock.calls.slice(asked)).toEqual([])
    expect(open.mock.calls.length).toBe(reads)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(20)
    })
    expect(host.textContent).toContain('Found on return')
  } finally {
    vi.useRealTimers()
  }
})

/** Hides and shows the window for as long as `run` takes. */
async function withVisibility(run: (show: (visible: boolean) => Promise<void>, settle: (ms?: number) => Promise<void>) => Promise<void>) {
  vi.useFakeTimers()
  const before = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  let hidden = false
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') })
  const settle = (ms = 20) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  try {
    await run(async (visible) => {
      hidden = !visible
      await act(async () => void document.dispatchEvent(new Event('visibilitychange')))
    }, settle)
  } finally {
    if (before) Object.defineProperty(document, 'visibilityState', before)
    else Reflect.deleteProperty(document, 'visibilityState')
    vi.useRealTimers()
  }
}
const message = (head: string, channelId = 'design', groupId = 'atlas') => live(channelId, [{ sequence: head }], groupId)

it('marks nothing as read while the window is hidden, and what came once when it shows again', () =>
  withVisibility(async (show, settle) => {
    const { open, read, push, relist } = profileClient(undefined, [], { watch: true, revision: () => '9007199254740993' })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await settle()
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
    const reads = open.mock.calls.length
    await show(false)
    await push(message('2'))
    await push(message('3'))
    await relist()
    await settle(3_600_000)
    // They are there when the person comes back, and still unread.
    expect(host.textContent).toContain('Message 3')
    expect(read).not.toHaveBeenCalled()
    await show(true)
    await settle()
    expect(read.mock.calls.map(([input]) => input)).toEqual([{ groupId: 'atlas', channelId: 'design', sequence: '3' }])
    // Nothing is due any more: hidden and shown again, it asks nothing.
    await show(false)
    await show(true)
    await settle()
    expect(read).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(reads)
  }))

it('holds the next read when the window hides during one, and one that was turned back, until the window shows', () =>
  withVisibility(async (show, settle) => {
    const { open, request } = profileClient(undefined, [], { watch: true, revision: () => '9007199254740993' })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await settle()
    const reads = open.mock.calls.length
    const first = Promise.withResolvers<Awaited<ReturnType<typeof open>>>()
    open.mockImplementationOnce(() => first.promise)
    await refreshMessages()
    await refreshMessages()
    expect(open).toHaveBeenCalledTimes(reads + 1)
    await show(false)
    // MMS had not sent it yet, and did not.
    first.reject({ code: 'withdrawn' })
    await settle(3_600_000)
    expect(open).toHaveBeenCalledTimes(reads + 1)
    expect(host.querySelector('.group-history-actions [role="alert"]')).toBeNull()
    expect(host.textContent).toContain('Notes for design')
    // MMS hears that it shows before it is asked.
    const asked = request.mock.calls.length
    await show(true)
    await settle()
    expect(open).toHaveBeenCalledTimes(reads + 2)
    const since = request.mock.calls.slice(asked).map(([method]) => method as string)
    expect(since.indexOf('groups.away')).toBeLessThan(since.indexOf('groups.open'))
    expect(since).toContain('groups.away')
    // Turned back although it shows: once more, then it says so instead of asking on and on.
    open.mockRejectedValue({ code: 'withdrawn' })
    await refreshMessages()
    await settle(3_600_000)
    expect(open).toHaveBeenCalledTimes(reads + 4)
  }))

/**
 * What MMS knows of this window: while it takes it for hidden, it turns every read back. A page that is loaded again
 * keeps the connection, and what the page before said on it as it went. Inputs: how the new page starts (visible,
 * hidden, before the service can be asked), and an answer to an older word that comes late.
 */
function takenForHidden(client: ReturnType<typeof profileClient>) {
  const service = { away: true, reachable: true, answer: undefined as (() => Promise<void>) | undefined }
  const base = client.request.getMockImplementation()!
  client.request.mockImplementation(async (method: string, input: unknown) => {
    if (!service.reachable) throw Object.assign(new Error(), { code: 'service_connection_lost' })
    if (method === 'groups.away') {
      service.away = (input as { away: boolean }).away
      await service.answer?.()
    }
    if (method === 'groups.open' && service.away) throw Object.assign(new Error(), { code: 'withdrawn' })
    return base(method as never, input as never)
  })
  return service
}
const calledFor = (client: ReturnType<typeof profileClient>, method: string) => client.request.mock.calls.filter(([m]) => (m as string) === method).length

it('shows the messages of every Group after the page was loaded again, although the page before said that it is hidden', () =>
  withVisibility(async (_show, settle) => {
    const client = profileClient(undefined, [], { watch: true })
    takenForHidden(client)
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await settle()
    expect(host.textContent).toContain('Notes for design')
    await act(async () => useGroupsStore.getState().open('second'))
    await settle()
    expect(useGroupsStore.getState().view?.group.groupId).toBe('second')
    expect(host.textContent).toContain('Notes for general')
    expect(host.querySelector('.group-history-actions')).toBeNull()
    // Said once, and nothing more by time.
    expect(calledFor(client, 'groups.away')).toBe(1)
    const asked = client.request.mock.calls.length
    await settle(24 * 3_600_000)
    expect(client.request.mock.calls.slice(asked)).toEqual([])
  }))

it('reports a visible reload again before reading if the service missed it, then stays quiet', () =>
  withVisibility(async (_show, settle) => {
    const client = profileClient(undefined, [], { watch: true })
    const service = takenForHidden(client)
    const base = client.request.getMockImplementation()!
    let failures = 2
    client.request.mockImplementation(async (method: string, input: unknown) => {
      if (method === 'groups.away' && failures-- > 0) throw Object.assign(new Error(), { code: 'unavailable' })
      return base(method as never, input as never)
    })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await settle(5000)
    expect(host.textContent).toContain('Notes for design')
    expect(service.away).toBe(false)
    expect(calledFor(client, 'groups.away')).toBe(3)
    const calls = client.request.mock.calls.map(([method]) => String(method))
    expect(calls.indexOf('groups.open')).toBeGreaterThan(calls.lastIndexOf('groups.away'))
    await settle(24 * 3_600_000)
    expect(calledFor(client, 'groups.away')).toBe(3)
  }))

it('reads nothing in a page that starts hidden, says so, and reads once when it shows', () =>
  withVisibility(async (show, settle) => {
    await show(false)
    const client = profileClient(undefined, [], { watch: true, revision: () => '9007199254740993' })
    const service = takenForHidden(client)
    service.away = false
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await client.push(message('2'))
    await settle(24 * 3_600_000)
    expect(service.away).toBe(true)
    expect(client.open).not.toHaveBeenCalled()
    await show(true)
    await settle()
    expect(service.away).toBe(false)
    expect(host.textContent).toContain('Notes for design')
    const reads = client.open.mock.calls.length
    await settle(24 * 3_600_000)
    expect(client.open).toHaveBeenCalledTimes(reads)
  }))

it('says that it shows once the service can be asked, when the page was loaded without it', () =>
  withVisibility(async (_show, settle) => {
    const client = profileClient(undefined, [], { watch: true })
    const service = takenForHidden(client)
    service.reachable = false
    await mount('profile')
    await client.connection('reconnecting')
    await settle(60_000)
    service.reachable = true
    await client.connection('ready')
    await settle()
    await click('Expand Atlas')
    await click('Open #design')
    await settle()
    expect(host.textContent).toContain('Notes for design')
    expect(host.querySelector('.group-history-actions')).toBeNull()
  }))

it('reads nothing when the answer that it shows comes after the window was hidden, and reads once it shows again', () =>
  withVisibility(async (show, settle) => {
    const client = profileClient(undefined, [], { watch: true, revision: () => '9007199254740993' })
    const service = takenForHidden(client)
    const answers: (() => void)[] = []
    service.answer = () => new Promise((resolve) => answers.push(resolve))
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await settle()
    // The first read waits for it.
    expect(answers).toHaveLength(1)
    expect(client.open).not.toHaveBeenCalled()
    await show(false)
    await act(async () => answers[0]())
    await settle(3_600_000)
    expect(calledFor(client, 'groups.open')).toBe(0)
    await show(true)
    await settle()
    expect(calledFor(client, 'groups.open')).toBe(0)
    await act(async () => { answers[1](); answers[2]() })
    await settle()
    expect(service.away).toBe(false)
    expect(client.open).toHaveBeenCalled()
    expect(host.textContent).toContain('Notes for design')
    expect(host.querySelector('.group-history-actions')).toBeNull()
  }))

it('asks what the client offers once, and again only when MMS says that it runs', async () => {
  vi.useFakeTimers()
  try {
    const { request, relist } = profileClient(undefined, [], { watch: true })
    const base = request.getMockImplementation()!
    let runs = false
    request.mockImplementation(async (method: string, input: unknown) => {
      if (method === 'groups.capabilities' && !runs) throw Object.assign(new Error(), { code: 'unavailable' })
      return base(method as never, input as never)
    })
    const asked = () => request.mock.calls.filter(([m]) => (m as string) === 'groups.capabilities').length
    await mount('profile')
    await act(async () => vi.advanceTimersByTimeAsync(2 * 3_600_000))
    expect(asked()).toBe(1)
    runs = true
    await relist()
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(asked()).toBe(2)
    await click('Expand Atlas')
    await click('Open #design')
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
  } finally {
    vi.useRealTimers()
  }
})

it.each(['stale_revision', 'access_denied'])('watches the channels a Group has now when a watch is refused with %s, and never the old list again', async (code) => {
  const { request } = profileClient(undefined, [], { watch: true })
  const base = request.getMockImplementation()!
  let armed = false
  let taken = false
  request.mockImplementation(async (method: string, input: unknown) => {
    const watch = input as { groupId: string; channelIds: string[] }
    // Access to #design is taken away after the window read the Group, and before the server hears of the watch.
    if (method === 'groups.watch' && armed && watch.groupId === 'atlas') {
      armed = false
      taken = true
      api.group.channels = api.group.channels.filter((c) => c.channelId !== 'design')
    }
    if (method === 'groups.watch' && taken && watch.channelIds.includes('design')) throw coded(code)
    return base(method as never, input as never)
  })
  await mount('profile')
  await click('Expand Atlas')
  await settle()
  armed = true
  vi.useFakeTimers()
  try {
    await click('Open #general')
    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    expect(watchCalls(request, 'groups.watch').at(-1)).toMatchObject({ channelIds: ['general'] })
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
    const old = () => watchCalls(request, 'groups.watch').filter((input) => (input as unknown as { channelIds: string[] }).channelIds.includes('design')).length
    const before = old()
    expect(taken).toBe(true)
    await act(async () => vi.advanceTimersByTimeAsync(3_600_000))
    expect(old()).toBe(before)
    expect(find('Open #design')).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

it('asks nothing for two hours while an open Group is live', async () => {
  vi.useFakeTimers()
  try {
    const { request } = profileClient(undefined, [], { watch: true })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
    const asked = request.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 3_600_000)
    })
    expect(request.mock.calls.slice(asked)).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

it('reads messages again by itself after the server was busy, keeping those on screen, and at once when asked or told', async () => {
  vi.useFakeTimers()
  try {
    const { open, relist, request } = profileClient()
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    const alert = () => host.querySelector('.group-history-actions [role="alert"]')
    const fail = (times: number) => { for (let i = 0; i < times; i++) open.mockRejectedValueOnce({ code: 'busy' }) }
    fail(3)
    const start = open.mock.calls.length
    await refreshMessages()
    expect(alert()).toBeTruthy()
    expect(host.textContent).toContain('Notes for design')
    // 1, 2 and 4 seconds, each a little shorter.
    await pass(6_900)
    expect(open).toHaveBeenCalledTimes(start + 4)
    expect(alert()).toBeNull()
    expect(host.textContent).toContain('Notes for design')
    const asked = request.mock.calls.length
    await pass(24 * 3_600_000)
    expect(request.mock.calls.slice(asked)).toEqual([])
    // Neither the person nor a word has to wait for the pause, and what was waiting is not asked a second time.
    for (const now of [() => click('Retry'), relist]) {
      fail(1)
      const before = open.mock.calls.length
      await refreshMessages()
      await now()
      expect(open).toHaveBeenCalledTimes(before + 2)
      expect(alert()).toBeNull()
      await pass(24 * 3_600_000)
      expect(open).toHaveBeenCalledTimes(before + 2)
    }
  } finally {
    vi.useRealTimers()
  }
})

it('reads messages again at once when a word came during a read that then failed', async () => {
  vi.useFakeTimers()
  try {
    const { open, relist } = profileClient()
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    const slow = Promise.withResolvers<never>()
    const answers = open.getMockImplementation()!
    // It failed once, and the next try is on its way for longer than the pause it did not wait for.
    open.mockReset().mockImplementation(answers).mockRejectedValueOnce({ code: 'busy' }).mockReturnValueOnce(slow.promise)
    await refreshMessages()
    await refreshMessages()
    await pass(60_000)
    expect(open).toHaveBeenCalledTimes(2)
    await relist()
    await act(async () => slow.reject({ code: 'busy' }))
    expect(open).toHaveBeenCalledTimes(3)
    expect(host.querySelector('.group-history-actions')).toBeNull()
    // Nothing was said, and the read that took longer than the pause worked: it is not done once more.
    const works = Promise.withResolvers<Awaited<ReturnType<typeof answers>>>()
    open.mockRejectedValueOnce({ code: 'busy' }).mockReturnValueOnce(works.promise)
    await refreshMessages()
    await refreshMessages()
    await pass(60_000)
    await act(async () => works.resolve(await answers({ groupId: 'atlas', channelId: 'design' })))
    await pass(60_000)
    expect(open).toHaveBeenCalledTimes(5)
  } finally {
    vi.useRealTimers()
  }
})

it('does not read again for a channel that was left before its read failed', async () => {
  vi.useFakeTimers()
  try {
    const { open } = profileClient()
    await mount('profile')
    await click('Expand Atlas')
    const slow = Promise.withResolvers<never>()
    open.mockReturnValueOnce(slow.promise)
    await click('Open #design')
    await click('Open #general')
    expect(host.textContent).toContain('Notes for general')
    const asked = open.mock.calls.length
    await act(async () => slow.reject({ code: 'busy' }))
    await pass(24 * 3_600_000)
    expect(open).toHaveBeenCalledTimes(asked)
    expect(host.querySelector('.group-history-actions')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('asks for no messages before the wait the server asked for is over, unless the person does', async () => {
  vi.useFakeTimers()
  try {
    const { open, relist } = profileClient(undefined, [], { watch: true })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await pass(100)
    const start = open.mock.calls.length
    const later = { code: 'busy', details: { retryAfterMs: 30_000 } }
    open.mockRejectedValueOnce(later)
    await refreshMessages()
    for (let second = 0; second < 29; second++) {
      await refreshMessages()
      if (second === 9) await relist()
      await pass(1_000)
    }
    expect(open).toHaveBeenCalledTimes(start + 1)
    await pass(9_000)
    expect(open).toHaveBeenCalledTimes(start + 2)
    expect(host.querySelector('.group-history-actions')).toBeNull()
    open.mockRejectedValueOnce(later)
    await refreshMessages()
    await click('Retry')
    expect(open).toHaveBeenCalledTimes(start + 4)
    expect(host.querySelector('.group-history-actions')).toBeNull()
    await pass(3_600_000)
    expect(open).toHaveBeenCalledTimes(start + 4)
  } finally {
    vi.useRealTimers()
  }
})

it('asks nothing for the profile before once another one is open, however its reads failed', async () => {
  vi.useFakeTimers()
  try {
    const client = profileClient(undefined, [], { watch: true })
    const base = client.request.getMockImplementation()!
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await pass(100)
    client.request.mockImplementation(async (method: string, input: unknown) => {
      if (method === 'groups.info' || method === 'groups.open') throw Object.assign(new Error(), { code: 'busy' })
      return base(method as never, input as never)
    })
    await client.push(message('2'))
    await client.push(message('2', 'general', 'second'))
    await client.push(message('2', 'general'))
    await pass(100)
    client.request.mockImplementation(base)
    client.request.mockClear()
    await mount('profile')
    await pass(100)
    // The new profile has no Group open: it only lists and follows them.
    const methods = client.request.mock.calls.map(([m]) => m as string)
    expect(methods).not.toContain('groups.open')
    const asked = client.request.mock.calls.length
    await pass(24 * 3_600_000)
    expect(client.request.mock.calls.slice(asked)).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

it('watches again with backoff after a watch drops, reads nothing until it is back, then catches up once', async () => {
  vi.useFakeTimers()
  try {
    let head = '2'
    const { request, open, push } = profileClient(undefined, [], { watch: true, revision: () => '9007199254740993', head: () => head })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20)
    })
    expect(watchCalls(request, 'groups.watch')).toHaveLength(2)
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')

    // The watch drops: show Reconnecting…, do not flash Loading messages…, and watch again.
    await push({ groupId: 'atlas', reason: 'ended', error: 'unavailable' })
    expect(host.textContent).toContain('Reconnecting…')
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('reconnecting')

    const opensBefore = open.mock.calls.length
    head = '3'
    open.mockImplementationOnce(async () => ({ messages: [{ sequence: '3', text: 'Arrived meanwhile' }], older: true }))
    // The first try fails: nothing is read for it.
    const baseImpl = request.getMockImplementation()!
    let failNextWatch = true
    request.mockImplementation(async (method: string, input: unknown) => {
      if (method === 'groups.watch' && failNextWatch) {
        failNextWatch = false
        throw Object.assign(new Error('unavailable'), { code: 'unavailable' })
      }
      return baseImpl(method, input)
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(open.mock.calls.length).toBe(opensBefore)
    expect(host.textContent).not.toContain('Loading messages…')
    expect(watchCalls(request, 'groups.watch').length).toBeGreaterThanOrEqual(1)
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('reconnecting')

    // Second retry succeeds: watch is back on and Reconnecting… clears.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100)
    })
    expect(open.mock.calls.length).toBe(opensBefore + 1)
    expect(host.textContent).toContain('Arrived meanwhile')
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
    expect(host.textContent).not.toContain('Reconnecting…')

    // Nothing more once the live watch is back.
    const opensAfterReconnect = open.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35000)
    })
    expect(open.mock.calls.length).toBe(opensAfterReconnect)
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['server_update_required', "This Group's server needs an update.", 'Needs an update'],
  ['update_required', 'This Group needs a newer version of Mousse.', 'Update Mousse']
])('says by itself which side needs an update (%s) in the channel and on the row, keeps what is there, and goes on after it', async (code, words, short) => {
  vi.useFakeTimers()
  try {
    const { request, open, push, send } = profileClient(undefined, [], { watch: true, revision: () => '9007199254740993' })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
    await wait(20)
    const row = () => host.querySelector('section[aria-label="Atlas"] .group-off')?.textContent
    const base = request.getMockImplementation()!
    const opening = open.getMockImplementation()!
    const sending = send.getMockImplementation()!
    const old = async () => {
      throw Object.assign(new Error(), { code })
    }
    request.mockImplementation((async (...call: Parameters<typeof base>) => ((call[0] as string) === 'groups.watch' ? old() : base(...call))) as typeof base)
    open.mockImplementation(old)
    await push({ groupId: 'atlas', reason: 'ended', error: 'unavailable' })
    expect([host.querySelector('.group-history-actions')?.textContent, row()]).toEqual(['Reconnecting…', undefined])
    await wait(2100)
    expect([host.querySelector('.group-history-actions')?.textContent, row()]).toEqual([words, short])
    expect(host.textContent).toContain('Notes for design')
    // Another channel can't be read, and says the same. The list is read again meanwhile, and says nothing of it.
    await act(async () => void (await useGroupsStore.getState().refresh()))
    await click('Open #general')
    await wait(100)
    expect(host.querySelector('.group-history-actions [role="alert"]')?.textContent).toBe(words)
    expect(row()).toBe(short)
    // What is written meanwhile goes out as soon as the live updates start, however long that took.
    send.mockImplementation(old)
    const { chat, view } = useGroupsStore.getState()
    chat!.outbox.add(chat!.key(view!), { groupId: 'atlas', channelId: 'general', clientMessageId: 'waits', text: 'Written meanwhile', mentions: [] })
    await wait(20 * 60_000)
    expect(host.textContent).not.toMatch(/not have been sent|Not sent/)
    request.mockImplementation(base)
    open.mockImplementation(opening)
    const tried = send.mock.calls.length
    send.mockImplementation(sending)
    await wait(31_000)
    expect(send.mock.calls.length - tried).toBe(1)
    expect([host.querySelector('.group-history-actions'), row()]).toEqual([null, undefined])
    expect(host.textContent).toContain('Notes for general')
  } finally {
    vi.useRealTimers()
  }
})

it('says by itself in the open channel and on the row that Mousse is too old for the Group, and keeps what is written', async () => {
  vi.useFakeTimers()
  try {
    const { request, open, push, send } = profileClient(undefined, [], { watch: true, revision: () => '9007199254740993' })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
    await wait(20)
    const said = () => [host.querySelector('.group-history-actions')?.textContent, host.querySelector('section[aria-label="Atlas"] .group-off')?.textContent]
    const base = request.getMockImplementation()!
    const opening = open.getMockImplementation()!
    const old = async () => {
      throw Object.assign(new Error(), { code: 'update_required' })
    }
    request.mockImplementation((async (...call: Parameters<typeof base>) => ((call[0] as string) === 'groups.watch' ? old() : base(...call))) as typeof base)
    open.mockImplementation(old)
    send.mockImplementation(old)
    await push({ groupId: 'atlas', reason: 'ended', error: 'unavailable' })
    expect(said()).toEqual(['Reconnecting…', undefined])
    const { chat, view } = useGroupsStore.getState()
    await act(async () => chat!.outbox.add(chat!.key(view!), { groupId: 'atlas', channelId: 'design', clientMessageId: 'waits', text: 'Written meanwhile', mentions: [] }))
    await wait(2100)
    const words = ['This Group needs a newer version of Mousse.', 'Update Mousse']
    expect(said()).toEqual(words)
    await wait(20 * 60_000)
    expect(said()).toEqual(words)
    expect(host.textContent).toContain('Notes for design')
    expect(host.textContent).toContain('Written meanwhile')
    expect(host.textContent).not.toMatch(/not have been sent|Not sent/)
    await act(async () => void chat!.outbox.park())
    // The server went back to the version from before.
    request.mockImplementation(base)
    open.mockImplementation(opening)
    await wait(31_000)
    expect(said()).toEqual([undefined, undefined])
  } finally {
    vi.useRealTimers()
  }
})

it('pauses watch retries while hidden and resumes immediately when visible again', async () => {
  vi.useFakeTimers()
  const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  let hidden = false
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible')
  })
  try {
    const { push, open } = profileClient(undefined, [], { watch: true })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20)
    })
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')

    hidden = true
    await push({ groupId: 'atlas', reason: 'ended', error: 'unavailable' })
    const opensWhileHidden = open.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000)
    })
    expect(open.mock.calls.length).toBe(opensWhileHidden)
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('reconnecting')

    // Becoming visible resumes immediately.
    hidden = false
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(20)
    })
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
    expect(host.textContent).not.toContain('Reconnecting…')
  } finally {
    if (visibility) Object.defineProperty(document, 'visibilityState', visibility)
    else Reflect.deleteProperty(document, 'visibilityState')
    vi.useRealTimers()
  }
})

it('watches again when the initial groups.watch call fails, then reads what came', async () => {
  vi.useFakeTimers()
  try {
    let head = '2'
    const { request, open } = profileClient(undefined, [], { watch: true, revision: () => '9007199254740993', head: () => head })
    const baseImpl = request.getMockImplementation()!
    let failFirst = false
    request.mockImplementation(async (method: string, input: unknown) => {
      if (method === 'groups.watch' && failFirst) {
        failFirst = false
        throw Object.assign(new Error('timeout'), { code: 'timeout' })
      }
      return baseImpl(method, input)
    })
    await mount('profile')
    await click('Expand Atlas')
    failFirst = true
    await click('Open #design')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20)
    })
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('reconnecting')
    expect(host.textContent).toContain('Reconnecting…')

    head = '3'
    open.mockImplementationOnce(async () => ({ messages: [{ sequence: '3', text: 'Recovered live message' }], older: true }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
    expect(host.textContent).not.toContain('Reconnecting…')
    expect(host.textContent).toContain('Recovered live message')
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['the same', '9007199254740993', 0],
  ['another', '9007199254740999', 1],
  ['not said by an older client', undefined, 1]
])('reads the details of a Group once after its watch is back when its revision is %s', async (_what, revision, reads) => {
  vi.useFakeTimers()
  try {
    const { request, push } = profileClient(undefined, [], { watch: true, ...(revision ? { revision: () => revision } : {}) })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20)
    })
    const infos = watchCalls(request, 'groups.info').length
    await push({ groupId: 'atlas', reason: 'ended', error: 'unavailable' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
    expect(watchCalls(request, 'groups.info')).toHaveLength(infos + reads)
    // Once, however long it stays.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_600_000)
    })
    expect(watchCalls(request, 'groups.info')).toHaveLength(infos + reads)
    expect(host.textContent).toContain('Notes for design')
  } finally {
    vi.useRealTimers()
  }
})

it('counts new messages of Groups and channels not on screen as they come, and never by time', async () => {
  vi.useFakeTimers()
  try {
    const { request, push } = profileClient(undefined, [], { watch: true })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await act(async () => vi.advanceTimersByTimeAsync(100))
    const all = (method: string) => request.mock.calls.filter(([m]) => (m as string) === method).map(([, input]) => (input as { groupId: string }).groupId)
    expect(all('groups.watch')).toContain('second')
    const info = api['groups.info']
    let unread = 3
    vi.spyOn(api, 'groups.info').mockImplementation(async (input) => {
      const now = await info(input)
      return { ...now, channels: now.channels.map((c) => ({ ...c, unread })) }
    })
    const counts = (groupId: string) => useGroupsStore.getState().groups.find((g) => g.groupId === groupId)!.channels.map((c) => c.unread)
    const asked = request.mock.calls.length
    await act(async () => vi.advanceTimersByTimeAsync(2 * 3_600_000))
    expect(request.mock.calls.slice(asked)).toEqual([])
    await push(message('9', 'general', 'second'))
    await act(async () => vi.advanceTimersByTimeAsync(20))
    // One read, of that Group only.
    expect(request.mock.calls.slice(asked)).toEqual([['groups.info', { groupId: 'second' }]])
    expect(counts('second').every((n) => n === 3)).toBe(true)
    // Another channel of the Group on screen: the open one stays read, and its view is not touched.
    const { view } = useGroupsStore.getState()
    unread = 5
    await push(message('9', 'general'))
    await act(async () => vi.advanceTimersByTimeAsync(20))
    const atlas = useGroupsStore.getState().groups.find((g) => g.groupId === 'atlas')!
    expect(atlas.channels.find((c) => c.channelId === 'general')!.unread).toBe(5)
    expect(atlas.channels.find((c) => c.channelId === 'design')!.unread).toBe(0)
    expect(useGroupsStore.getState().view).toBe(view)
  } finally {
    vi.useRealTimers()
  }
})

/**
 * A server that keeps messages and unread counts, and pushes a message only for the channels the window's watch covers.
 * The counts are its own: a message pushed and read again still counts once, and one this person wrote never does.
 */
type Author = { memberId: string; botId?: string }
function liveServer(client: ReturnType<typeof profileClient>, takes: (groupId: string, channelIds: string[]) => string[] = (_, ids) => ids) {
  const watched = new Map<string, Set<string>>()
  const posted = new Map<string, (Author & { text: string })[]>()
  const read = new Map<string, number>()
  const at = (groupId: string, channelId: string) => groupId + '/' + channelId
  const count = <G extends { groupId: string; channels: { channelId: string; unread: number }[] }>(group: G): G => ({
    ...group,
    channels: group.channels.map((c) => {
      const id = at(group.groupId, c.channelId)
      return { ...c, unread: (posted.get(id) ?? []).slice(read.get(id) ?? 0).filter((m) => m.botId || m.memberId !== 'mina').length }
    })
  })
  const base = client.request.getMockImplementation()!
  // What the server knows, however slow a test makes the window's own reads.
  const info = api['groups.info']
  /** Runs before a watch is answered. */
  const hooks: { watching?: (groupId: string, channelIds: string[]) => unknown } = {}
  client.request.mockImplementation(async (method: string, input: unknown) => {
    const { groupId, channelIds } = input as { groupId: string; channelIds: string[] }
    if (method === 'groups.watch') await hooks.watching?.(groupId, channelIds)
    const reply = await base(method as never, input as never)
    if (method === 'groups.unwatch') watched.delete(groupId)
    if (method === 'groups.info') return count(reply as never)
    if (method === 'groups.list') return { ...(reply as object), groups: (reply as { groups: never[] }).groups.map(count) } as never
    if (method !== 'groups.watch') return reply
    const covered = new Set([...(watched.get(groupId) ?? []), ...takes(groupId, channelIds)])
    watched.set(groupId, covered)
    return { groupId, revision: (await info({ groupId })).revision, channels: [...covered].map((channelId) => ({ channelId, head: headOf(groupId, channelId), place: 'at-' + headOf(groupId, channelId) })) } as never
  })
  const headOf = (groupId: string, channelId: string) => String(posted.get(at(groupId, channelId))?.length ?? 0)
  const rowsOf = (groupId: string, channelId: string) => (posted.get(at(groupId, channelId)) ?? []).map((m, i) => ({ messageId: channelId + i, sequence: String(i + 1), ...m }))
  client.open.mockImplementation(async ({ groupId, channelId }) => {
    const messages = rowsOf(groupId, channelId)
    read.set(at(groupId, channelId), messages.length)
    return { messages }
  })
  client.read.mockImplementation(async ({ groupId, channelId, sequence }) => {
    read.set(at(groupId, channelId), Number(sequence))
    return { groupId, channelId, maxRead: sequence, unread: Number(headOf(groupId, channelId)) - Number(sequence) }
  })
  const post = async (groupId: string, channelId: string, text: string, by: Author = { memberId: 'jo' }) => {
    const id = at(groupId, channelId)
    posted.set(id, [...(posted.get(id) ?? []), { text, ...by }])
    if (watched.get(groupId)?.has(channelId)) client.tell(live(channelId, rowsOf(groupId, channelId).slice(-1), groupId))
  }
  return {
    hooks,
    post,
    say: (groupId: string, channelId: string, text: string, by?: Author) => act(async () => post(groupId, channelId, text, by)),
    lose: async (groupId: string) => {
      watched.delete(groupId)
      await client.push({ groupId, reason: 'ended', error: 'unavailable' })
    },
    /** The service forgets every watch of a window whose connection closed, and can't tell it. */
    drop: () => watched.clear(),
    /** Another device makes a channel this person is in. Nothing says so here. */
    add: async (groupId: string, name: string) => {
      const { revision } = await info({ groupId })
      return (await api['groups.channels.create']({ groupId, opId: name, expectedRevision: revision, name, memberIds: ['mina'], botIds: [] } as never) as { channelId: string }).channelId
    },
    unread: (groupId: string, channelId: string) =>
      useGroupsStore.getState().groups.find((g) => g.groupId === groupId)?.channels.find((c) => c.channelId === channelId)?.unread,
    watches: (groupId: string) =>
      client.request.mock.calls
        .filter(([m, input]) => (m as string) === 'groups.watch' && (input as { groupId: string }).groupId === groupId)
        .map(([, input]) => (input as unknown as { channelIds: string[] }).channelIds)
  }
}
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
/** The messages on screen, in order. */
const messagesShown = () => [...host.querySelectorAll('article.chat-participant-message')].map((a) => /(before|between|after|open) \w+/.exec(a.textContent ?? '')?.[0])

describe('a channel added while the connection was lost', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())
  const openAtlas = async (client: ReturnType<typeof profileClient>, takes?: Parameters<typeof liveServer>[1]) => {
    const server = liveServer(client, takes)
    await mount('profile')
    await pass(100)
    await click('Expand Atlas')
    await click('Open #design')
    await pass(100)
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
    return server
  }

  it('is live in the Group on screen: every message counts once, and shows once when it is opened', async () => {
    const client = profileClient(undefined, [], { watch: true })
    const server = await openAtlas(client)
    await server.lose('atlas')
    const added = await server.add('atlas', 'later')
    await server.post('atlas', added, 'before live')
    // One more comes after the Group was read again and before the channel is live.
    server.hooks.watching = async (groupId, ids) => {
      if (groupId !== 'atlas' || !ids.includes(added)) return
      server.hooks.watching = undefined
      await server.post('atlas', added, 'between both')
    }
    await pass(2_100)
    expect(server.watches('atlas').at(-1)).toContain(added)
    expect(server.unread('atlas', added)).toBe(2)
    await server.say('atlas', added, 'after live')
    await pass(20)
    expect(server.unread('atlas', added)).toBe(3)
    // The open channel stayed as it was, and nothing is asked again.
    expect(useGroupsStore.getState().view?.channel.channelId).toBe('design')
    const asked = client.request.mock.calls.length
    await pass(2 * 3_600_000)
    expect(client.request.mock.calls.slice(asked)).toEqual([])
    await click('Open #later')
    await pass(100)
    await server.say('atlas', added, 'open now')
    await pass(20)
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
    expect(messagesShown()).toEqual(['before live', 'between both', 'after live', 'open now'])
    expect(server.unread('atlas', added)).toBe(0)
  })

  it.each([
    ['its own live connection was lost', async (_client: ReturnType<typeof profileClient>, server: ReturnType<typeof liveServer>) => server.lose('second')],
    ['this window connected to the service again', async (client: ReturnType<typeof profileClient>, server: ReturnType<typeof liveServer>) => {
      server.drop()
      await client.windowReconnected()
    }]
  ])('counts as unread in a Group not on screen after %s', async (_what, reconnect) => {
    const client = profileClient(undefined, [], { watch: true })
    const server = await openAtlas(client)
    const added = await server.add('second', 'later')
    await server.post('second', added, 'before live')
    await reconnect(client, server)
    await pass(5_000)
    expect(server.unread('second', added)).toBe(1)
    await server.say('second', added, 'after live')
    await pass(20)
    expect(server.unread('second', added)).toBe(2)
    const asked = client.request.mock.calls.length
    await pass(2 * 3_600_000)
    expect(client.request.mock.calls.slice(asked)).toEqual([])
  })

  it('leaves the Groups not on screen that got no channel live too, after this window connected to the service again', async () => {
    const client = profileClient(undefined, [], { watch: true })
    const server = await openAtlas(client)
    server.drop()
    await client.windowReconnected()
    await pass(100)
    await server.say('second', 'general', 'after live')
    await pass(20)
    expect(server.unread('second', 'general')).toBe(1)
  })

  it('is live when its Group left the screen before its details were read again', async () => {
    const client = profileClient(undefined, [], { watch: true })
    const server = await openAtlas(client)
    await server.lose('atlas')
    const added = await server.add('atlas', 'later')
    const info = api['groups.info']
    const slow = Promise.withResolvers<void>()
    const spy = vi.spyOn(api, 'groups.info').mockImplementation(async (input) => {
      if (input.groupId === 'atlas') await slow.promise
      return info(input)
    })
    // The list is behind too, as when it was read a moment before.
    const list = await api['groups.list']({})
    vi.spyOn(api, 'groups.list').mockResolvedValue({ groups: list.groups.map((g) => ({ ...g, revision: '9007199254740993', channels: g.channels.filter((c) => c.channelId !== added) })) })
    await pass(2_100)
    const second = useGroupsStore.getState().groups.find((g) => g.groupId === 'second')!
    await act(async () => void useGroupsStore.getState().open('second', second.channels[0].channelId))
    spy.mockImplementation(info)
    slow.resolve()
    await pass(100)
    expect(useGroupsStore.getState().target?.groupId).toBe('second')
    await server.say('atlas', added, 'after live')
    await pass(20)
    expect(server.unread('atlas', added)).toBe(1)
  })

  it.each(['atlas', 'second'])('is asked for once when the client of %s cannot watch it', async (groupId) => {
    const client = profileClient(undefined, [], { watch: true })
    const server = await openAtlas(client, (_, ids) => ids.filter((id) => !id.startsWith('channel-')))
    await server.lose(groupId)
    const added = await server.add(groupId, 'later')
    await pass(5_000)
    expect(server.watches(groupId).filter((ids) => ids.includes(added))).toHaveLength(1)
    const asked = client.request.mock.calls.length
    await pass(2 * 3_600_000)
    expect(client.request.mock.calls.slice(asked)).toEqual([])
  })
})

describe('what the server could not answer, or came while the connection was lost', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())
  const openAtlas = async () => {
    const client = profileClient(undefined, [], { watch: true })
    const server = liveServer(client)
    await mount('profile')
    await pass(100)
    await click('Expand Atlas')
    await click('Open #design')
    await pass(100)
    const base = client.request.getMockImplementation()!
    /** Refuses the next `times` of these requests as busy. */
    const busy = (method: string, groupId: string, times: number) =>
      client.request.mockImplementation(async (asked: string, input: unknown) => {
        if (asked === method && (input as { groupId: string }).groupId === groupId && times-- > 0) throw Object.assign(new Error(), { code: 'busy' })
        return base(asked as never, input as never)
      })
    const since = async (run: () => Promise<unknown>) => {
      const from = client.request.mock.calls.length
      await run()
      return client.request.mock.calls.slice(from).map(([method, input]) => [method as string, (input as { groupId?: string }).groupId].join(' '))
    }
    return { client, server, busy, since }
  }
  const quietDay = async (since: Awaited<ReturnType<typeof openAtlas>>['since']) => expect(await since(() => pass(24 * 3_600_000))).toEqual([])

  it.each([
    ['another channel of the open Group', 'atlas'],
    ['a Group not on screen', 'second']
  ])('gets the unread count of %s right by itself after its reads failed', async (_what, groupId) => {
    const { server, busy, since } = await openAtlas()
    busy('groups.info', groupId, 3)
    await server.say(groupId, 'general', 'after live')
    await pass(20)
    expect(server.unread(groupId, 'general')).toBe(0)
    await pass(7_000)
    expect(server.unread(groupId, 'general')).toBe(1)
    await quietDay(since)
  })

  it('shows a change made on another device by itself after its details could not be read, over what is on screen', async () => {
    const { client, busy, since } = await openAtlas()
    await typeMessage('Not sent yet')
    api.group.name = 'Atlas two'
    api.group.revision = '9007199254740999'
    busy('groups.channels.info', 'atlas', 2)
    await client.push({ groupId: 'atlas', reason: 'revision', revision: api.group.revision })
    await pass(20)
    expect(host.textContent).toContain('Groups are busy right now.')
    expect(document.body.querySelector('textarea')?.value).toBe('Not sent yet')
    await pass(3_100)
    expect(host.textContent).not.toContain('Groups are busy right now.')
    expect(useGroupsStore.getState().view?.group.name).toBe('Atlas two')
    expect(document.body.querySelector('textarea')?.value).toBe('Not sent yet')
    await quietDay(since)
  })

  it('counts what came in another channel of the open Group while it was away, with one read and only when something did', async () => {
    const { server, busy, since } = await openAtlas()
    const back = () => pass(2_100)
    // Nothing came: nothing is read. Only in the open channel: its messages are read, and no details.
    await server.lose('atlas')
    expect(await since(back)).toEqual(['groups.watch atlas'])
    await server.lose('atlas')
    await server.post('atlas', 'design', 'between one')
    expect(await since(back)).toEqual(['groups.watch atlas', 'groups.open atlas'])
    expect(messagesShown()).toEqual(['between one'])

    const { view } = useGroupsStore.getState()
    await server.lose('atlas')
    await server.post('atlas', 'general', 'between two')
    await server.post('atlas', 'general', 'between three')
    expect((await since(back)).sort()).toEqual(['groups.info atlas', 'groups.watch atlas'])
    expect(server.unread('atlas', 'general')).toBe(2)
    expect(useGroupsStore.getState().view).toBe(view)
    // One more is counted once, and the next reconnect has nothing to catch up.
    await server.say('atlas', 'general', 'after live')
    await pass(20)
    expect(server.unread('atlas', 'general')).toBe(3)
    await server.lose('atlas')
    expect(await since(back)).toEqual(['groups.watch atlas'])

    // The Group itself changed too: reading that brings the counts, and they are not read apart.
    await server.lose('atlas')
    await server.post('atlas', 'general', 'between more')
    api.group.revision = '9007199254740999'
    expect((await since(back)).filter((asked) => asked === 'groups.info atlas')).toHaveLength(1)
    expect(server.unread('atlas', 'general')).toBe(4)

    // Also when that one read fails.
    await server.lose('atlas')
    await server.post('atlas', 'general', 'between four')
    busy('groups.info', 'atlas', 2)
    await back()
    expect(server.unread('atlas', 'general')).toBe(4)
    await pass(3_100)
    expect(server.unread('atlas', 'general')).toBe(5)
    await quietDay(since)
  })

  it('counts what came in another channel before the open Group could be followed for the first time', async () => {
    const client = profileClient(undefined, [], { watch: true })
    const server = liveServer(client)
    let refuse = true
    server.hooks.watching = async (groupId) => {
      if (groupId === 'atlas' && refuse) throw Object.assign(new Error(), { code: 'unavailable' })
    }
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await pass(100)
    await server.post('atlas', 'general', 'before live')
    refuse = false
    await pass(5_000)
    expect(server.unread('atlas', 'general')).toBe(1)
  })

  it('counts what came before the Group was followed again after this window connected to the service again', async () => {
    const { client, server, since } = await openAtlas()
    server.drop()
    // After the list was read, and before the server follows the Group.
    server.hooks.watching = async (groupId) => {
      if (groupId !== 'atlas') return
      server.hooks.watching = undefined
      await server.post('atlas', 'general', 'between both')
    }
    await client.windowReconnected()
    await pass(100)
    expect(server.unread('atlas', 'general')).toBe(1)
    await quietDay(since)
  })
})

describe('unread counts around messages this person sends', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())
  const me = { memberId: 'mina' }
  /** #design is open. A message sent here reaches the server, which tells every window, once `arrive` is called. */
  const openDesign = async () => {
    const client = profileClient(undefined, [], { watch: true })
    const server = liveServer(client)
    const gate = Promise.withResolvers<void>()
    client.send.mockImplementation(async ({ groupId, channelId, clientMessageId, text }) => {
      await gate.promise
      await server.post(groupId, channelId, text, me)
      return { groupId, channelId, clientMessageId, messageId: channelId + '0', sequence: '1' }
    })
    await mount('profile')
    await pass(100)
    await click('Expand Atlas')
    await click('Open #design')
    await pass(100)
    const arrive = async () => {
      gate.resolve()
      await pass(100)
    }
    const leave = async () => {
      await act(async () => void useGroupsStore.getState().open('second', 'general'))
      await pass(100)
      expect(useGroupsStore.getState().target?.groupId).toBe('second')
    }
    return { client, server, arrive, leave }
  }

  it('stay as they are when a message arrives after its channel was left, and keep what others wrote around it', async () => {
    const { client, server, arrive, leave } = await openDesign()
    await composeMessage('after mine')
    await leave()
    const reads = () => client.open.mock.calls.filter(([input]) => input.groupId === 'atlas').length
    const before = reads()
    await arrive()
    expect(client.send).toHaveBeenCalledTimes(1)
    expect(server.unread('atlas', 'design')).toBe(0)
    await server.say('atlas', 'design', 'after theirs')
    await pass(20)
    expect(server.unread('atlas', 'design')).toBe(1)
    // From another computer of this person: it neither counts nor marks the one before it as read.
    await server.say('atlas', 'design', 'after elsewhere', me)
    await pass(20)
    expect(server.unread('atlas', 'design')).toBe(1)
    await server.say('atlas', 'design', 'after bot', { ...me, botId: 'notes' })
    await pass(20)
    expect(server.unread('atlas', 'design')).toBe(2)
    expect(reads()).toBe(before)
  })

  it('stay at none in the open channel while its messages are still being read, and in another keep what others wrote', async () => {
    const { client, server, arrive } = await openDesign()
    await server.say('atlas', 'general', 'before theirs')
    await pass(20)
    const open = client.open.getMockImplementation()!
    const slow = Promise.withResolvers<void>()
    client.open.mockImplementation(async (input) => {
      await slow.promise
      return open(input)
    })
    await composeMessage('after mine')
    await arrive()
    await client.relist()
    await pass(100)
    expect(server.unread('atlas', 'design')).toBe(0)
    expect(server.unread('atlas', 'general')).toBe(1)
    slow.resolve()
    await pass(100)
    expect(messagesShown()).toEqual(['after mine'])
    expect(server.unread('atlas', 'design')).toBe(0)
    expect(server.unread('atlas', 'general')).toBe(1)
  })

  it('are right after a lost connection, and after late word of a message that was read', async () => {
    const { client, server, leave } = await openDesign()
    await server.say('atlas', 'design', 'before read')
    await pass(100)
    await leave()
    await client.push(message('1'))
    await pass(20)
    expect(server.unread('atlas', 'design')).toBe(0)
    await server.lose('atlas')
    await server.post('atlas', 'design', 'between theirs')
    await server.post('atlas', 'design', 'between mine', me)
    await server.post('atlas', 'design', 'between more')
    await pass(5_000)
    expect(server.unread('atlas', 'design')).toBe(2)
  })
})

it('takes no answer to a watch the window gave up', async () => {
  vi.useFakeTimers()
  try {
    const client = profileClient(undefined, [], { watch: true })
    const base = client.request.getMockImplementation()!
    const late: { groupId: string; answer: (reply: unknown) => void }[] = []
    let hold = false
    client.request.mockImplementation(async (method: string, input: unknown) => {
      if (method !== 'groups.watch' || !hold) return base(method as never, input as never)
      return new Promise((answer) => late.push({ groupId: (input as { groupId: string }).groupId, answer })) as never
    })
    await mount('profile')
    await pass(100)
    await click('Expand Atlas')
    hold = true
    await click('Open #design')
    await pass(20)
    const open = (groupId: string, channelId: string) => act(async () => void useGroupsStore.getState().open(groupId, channelId))
    await open('second', 'general')
    await pass(20)
    await open('atlas', 'design')
    await pass(20)
    const [first, ...rest] = late.filter((w) => w.groupId === 'atlas')
    expect(rest.length).toBeGreaterThan(0)
    const live = () => useGroupsStore.getState().chat?.store.getState().live
    const reply = { groupId: 'atlas', channels: [{ channelId: 'design', head: '1', place: 'at-1' }] }
    await act(async () => first.answer(reply))
    // Also the one asked while the Group was not on screen for a moment.
    for (const watch of rest.slice(0, -1)) await act(async () => watch.answer(reply))
    expect(live()).toBe('off')
    await act(async () => rest.at(-1)!.answer({ groupId: 'atlas', channels: ['design', 'general'].map((channelId) => ({ channelId, head: '1', place: 'at-1' })) }))
    expect(live()).toBe('on')
  } finally {
    vi.useRealTimers()
  }
})

it.each(['access_denied', 'trust_failed'])('shows nothing of a listed Group once its live updates end with %s, until it answers again', async (error) => {
  vi.useFakeTimers()
  try {
    const { request, push } = profileClient(undefined, [], { watch: true })
    const base = request.getMockImplementation()!
    let denied = false
    request.mockImplementation(async (method: string, input: unknown) => {
      if (denied && method !== 'groups.list' && (input as { groupId?: string }).groupId === 'second') throw Object.assign(new Error(), { code: 'access_denied' })
      return base(method as never, input as never)
    })
    const info = api['groups.info']
    vi.spyOn(api, 'groups.info').mockImplementation(async (input) => {
      const now = await info(input)
      return { ...now, channels: now.channels.map((c) => ({ ...c, unread: 3 })) }
    })
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #design')
    await act(async () => vi.advanceTimersByTimeAsync(100))
    const second = () => [...host.querySelectorAll('.groups-tree section')].filter((s) => s.getAttribute('aria-label') === 'Atlas')[1]
    await act(async () => second().querySelector<HTMLElement>('[aria-label="Expand Atlas"]')!.click())
    await push(message('8', 'general', 'second'))
    await act(async () => vi.advanceTimersByTimeAsync(20))
    expect(second().textContent).toContain('general')
    expect(second().textContent).toContain('3')
    // A read of it is on its way when access ends.
    denied = true
    await push(message('9', 'general', 'second'))
    await push({ groupId: 'second', reason: 'ended', error })
    expect(second().textContent).toContain('No access')
    expect(second().textContent).not.toContain('general')
    expect(second().textContent).not.toContain('3')
    const asked = request.mock.calls.length
    await act(async () => vi.advanceTimersByTimeAsync(2 * 3_600_000))
    expect(request.mock.calls.slice(asked)).toEqual([])
    expect(second().textContent).toContain('No access')
    // The person comes back to the window: still refused, then allowed again.
    const back = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(20) })
    await back()
    expect(second().textContent).toContain('No access')
    denied = false
    await back()
    expect(second().textContent).not.toContain('No access')
    expect(second().textContent).toContain('general')
    expect(second().textContent).toContain('3')
  } finally {
    vi.useRealTimers()
  }
})

it('keeps the Send button enabled while the channel is read again', async () => {
  const { open } = profileClient(undefined, [], { watch: true })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await settle()
  await typeMessage('Still composing')
  const held = Promise.withResolvers<Awaited<ReturnType<typeof open>>>()
  open.mockImplementationOnce(() => held.promise)
  await refreshMessages()
  expect(host.textContent).not.toContain('Loading messages…')
  expect(button('Send message').hasAttribute('disabled')).toBe(false)
  await act(async () => {
    held.resolve({ messages: [{ sequence: '2', text: 'Background update' }] })
    await Promise.resolve()
  })
  expect(host.textContent).toContain('Background update')
})

/** What a live update, a send or the timer does: the open channel is read again. */
const refreshMessages = () => act(async () => useGroupsStore.getState().chat!.invalidate())

async function typeMessage(text: string) {
  const input = document.body.querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function composeMessage(text: string) {
  await typeMessage(text)
  await click('Send message')
}

it('uses signed Group text rules without trimming valid messages', async () => {
  const { send } = profileClient()
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #general')
  for (const text of ['\u0085', ' \n\u0085', '\ud800', 'λ'.repeat(8193)]) {
    await typeMessage(text)
    expect(button('Send message').disabled).toBe(true)
  }
  expect(send).not.toHaveBeenCalled()
  for (const text of ['\uFEFF', ' \u0085e\u0301 \n', 'λ'.repeat(8192)]) {
    await typeMessage(text)
    expect(button('Send message').disabled).toBe(false)
    await click('Send message')
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text }))
  }
  expect(send).toHaveBeenCalledTimes(3)
})

it('keeps Chats when profile discovery is unavailable', async () => {
  const { request } = profileClient()
  request.mockRejectedValueOnce({ code: 'unsupported' })
  await mount('profile')
  expect(request).toHaveBeenCalledWith('groups.list', {})
  expect(find('Refresh Groups')).toBeUndefined()
  expect(document.body.querySelector('[role="alert"]')).toBeNull()
})

it('reads all directory pages, and shows what each page of messages brings', async () => {
  const { request, open } = profileClient()
  await mount('profile')
  expect(request).toHaveBeenCalledWith('groups.list', { cursor: 'more' })
  await click('Expand Atlas')
  for (const name of ['Create or Join', 'Add channel'])
    expect(find(name)).toBeUndefined()
  await click('Open #design')
  expect(document.body.textContent).toContain('Notes for design')
  expect(document.body.querySelector('[aria-label="2 unread"]')).toBeNull()
  await click('Channel info')
  expect(find('Manage access')).toBeUndefined()
  expect(document.body.querySelector('[role="switch"]')).toBeNull()
  open.mockResolvedValueOnce({ messages: [{ messageId: 'first', sequence: '1', memberId: 'jo', text: 'Notes for design' }, { sequence: '2', text: 'Next message' }] })
  await refreshMessages()
  expect(document.body.textContent).toContain('Next message')
  expect(document.body.textContent).toContain('Notes for design')
  // More is new than one page holds: it starts over at the latest messages, without asking.
  open.mockResolvedValueOnce({ messages: [{ sequence: '60', text: 'Much later' }], older: true })
  await refreshMessages()
  expect(open).toHaveBeenLastCalledWith({ groupId: 'atlas', channelId: 'design' })
  expect(document.body.textContent).toContain('Much later')
  expect(document.body.textContent).not.toContain('Next message')
})

it('keeps unsent text through Refresh Groups only in its own channel and consumes it on send', async () => {
  const { send } = profileClient()
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  const note = ' \uFEFFReview\nnext steps  '
  await typeMessage(note)
  await click('Refresh Groups')
  expect(document.body.querySelector('textarea')?.value).toBe(note)
  await click('Open #general')
  expect(document.body.querySelector('textarea')?.value).toBe('')
  await typeMessage('General notes')
  await click('Open #design')
  expect(document.body.querySelector('textarea')?.value).toBe(note)
  expect(send).not.toHaveBeenCalled()
  await click('Send message')
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: note }))
  await click('Refresh Groups')
  expect(document.body.querySelector('textarea')?.value).toBe('')
  await click('Open #general')
  expect(document.body.querySelector('textarea')?.value).toBe('General notes')
})

it('forgets a removed channel draft even when the same ID is granted again', async () => {
  profileClient()
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await typeMessage('Before revocation')
  const removed = api.group.channels.shift()!
  await click('Refresh Groups')
  expect(find('Open #design')).toBeUndefined()
  expect(
    document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message #general"]')?.value
  ).toBe('')
  api.group.channels.unshift(removed)
  await click('Refresh Groups')
  await click('Open #design')
  expect(document.body.querySelector('textarea')?.value).toBe('')
})

it('never revives a former membership or profile draft under matching channel IDs', async () => {
  profileClient()
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await typeMessage('First member')
  api.group.myMemberId = 'jo'
  api.group.role = 'member'
  await click('Refresh Groups')
  expect(document.body.querySelector('textarea')?.value).toBe('')
  api.group.myMemberId = 'mina'
  api.group.role = 'owner'
  await click('Refresh Groups')
  expect(document.body.querySelector('textarea')?.value).toBe('')
  await typeMessage('First profile')
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  expect(document.body.querySelector('textarea')?.value).toBe('')
})

it('clears a draft when the Group answers but refuses its channel, even when the directory still lists it', async () => {
  profileClient()
  await openDesign()
  await typeMessage('Restricted notes')
  vi.spyOn(api, 'groups.channels.info').mockRejectedValueOnce({ code: 'access_denied' })
  await click('Refresh Groups')
  await click('Open #design')
  expect(document.body.querySelector('textarea')?.value).toBe('')
})

it('does not restore a member draft after posting access is withdrawn and restored', async () => {
  const { send } = profileClient()
  api.group.myMemberId = 'jo'
  api.group.role = 'member'
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await typeMessage('Before posting restriction')
  const detail = api['groups.channels.info']
  vi.spyOn(api, 'groups.channels.info').mockImplementationOnce(async (input) => ({
    ...(await detail(input)),
    adminsOnly: true
  }))
  await click('Refresh Groups')
  expect(document.body.textContent).toContain('Only admins can post')
  await click('Refresh Groups')
  expect(document.body.querySelector('textarea')?.value).toBe('')
  expect(send).not.toHaveBeenCalled()
})

it('ignores a stale history denial after a newer authorized refresh', async () => {
  const { open } = profileClient()
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await typeMessage('Before refresh')
  let deny!: () => void
  open.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        deny = () => reject({ code: 'access_denied' })
      })
  )
  await refreshMessages()
  await click('Refresh Groups')
  await typeMessage('New text')
  await act(async () => deny())
  await click('Refresh Groups')
  expect(document.body.querySelector('textarea')?.value).toBe('New text')
})

const bubbles = () => [...host.querySelectorAll('.group-row.is-own .group-message-text')].map((b) => b.textContent)
const channelMessage = (messageId: string, sequence: string, text: string, memberId = 'mina') => ({ messageId, memberId, sequence, text })

const clocks = () => [...host.querySelectorAll('.group-row.is-own')].map((row) => !!row.querySelector('[role="img"][aria-label="Sending"]'))

it('shows a message at once, with only a clock on it until its delivery is confirmed', async () => {
  const { send, open } = profileClient()
  const answers: (() => void)[] = []
  send.mockImplementation((input) => {
    const n = answers.length + 2
    return new Promise((resolve) =>
      answers.push(() => resolve({ groupId: input.groupId, channelId: input.channelId, clientMessageId: input.clientMessageId, messageId: 'sent-' + n, sequence: String(n) }))
    )
  })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  const texts = ['One', 'Same', 'Same']
  for (const [i, text] of texts.entries()) {
    await composeMessage(text)
    expect(bubbles()).toEqual(texts.slice(0, i + 1))
    expect(document.body.querySelector('textarea')?.value).toBe('')
    expect(document.body.querySelector('textarea')?.disabled).toBe(false)
  }
  // Apart from the clock, and the time that its server took it, the row is the same before and after its confirmation.
  const looks = () =>
    [...host.querySelectorAll('.group-row.is-own')].map((row) => {
      const copy = row.cloneNode(true) as HTMLElement
      copy.querySelector('.bot-bubble-sending')?.remove()
      copy.querySelector('time')!.removeAttribute('datetime')
      copy.querySelector('time')!.replaceChildren()
      // It can be replied to, changed and get a reaction only once the server has it. Reply keeps its place until then.
      copy.querySelector('.bot-react-bar')?.remove()
      copy.querySelector('.group-row-more')?.remove()
      copy.querySelector('[data-reply-action]')!.removeAttribute('disabled')
      return copy.innerHTML
    })
  expect(clocks()).toEqual([true, true, true])
  const waiting = looks()
  expect(host.querySelector('.group-history-actions, .composer-notice, .bot-not-sent, [aria-busy="true"]')).toBeNull()
  // One at a time, in order.
  expect(send).toHaveBeenCalledTimes(1)
  const rows = [...host.querySelectorAll('.group-row.is-own')]
  for (const answer of [0, 1, 2]) {
    await act(async () => answers[answer]!())
    expect(clocks()).toEqual([0, 1, 2].map((row) => row > answer))
  }
  expect(send.mock.calls.map(([input]) => input.text)).toEqual(texts)
  expect(new Set(send.mock.calls.map(([input]) => input.clientMessageId)).size).toBe(3)
  open.mockImplementation(async () => ({ messages: texts.map((text, i) => channelMessage('sent-' + (i + 2), String(i + 2), text)) }))
  await refreshMessages()
  expect(bubbles()).toEqual(texts)
  expect(looks()).toEqual(waiting)
  // The server's copies took the place of the same rows: nothing was removed and drawn again.
  expect([...host.querySelectorAll('.group-row.is-own')]).toEqual(rows)
  expect(rows.every((row) => row.isConnected)).toBe(true)
  expect(rows.map((row) => row.getAttribute('data-message-id'))).toEqual(['sent-2', 'sent-3', 'sent-4'])
  expect(useGroupsStore.getState().chat!.outbox.store.getState().channels.size).toBe(0)
})

it('keeps sending after switching channels, and shows the message only in its own channel', async () => {
  const { send } = profileClient()
  let answer!: () => void
  const held = new Promise<void>((resolve) => (answer = resolve))
  const reply = send.getMockImplementation()!
  send.mockImplementationOnce(async (input) => {
    await held
    return reply(input)
  })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await composeMessage('For design')
  await composeMessage('Also for design')
  await click('Open #general')
  expect(bubbles()).toEqual([])
  await composeMessage('For general')
  expect(bubbles()).toEqual(['For general'])
  await act(async () => answer())
  expect(send.mock.calls.map(([input]) => [input.channelId, input.text])).toEqual([
    ['design', 'For design'],
    ['general', 'For general'],
    ['design', 'Also for design']
  ])
})

it('delivers by itself after a reconnect, with the same ID, once the Groups were listed again', async () => {
  const { send, connection, open } = profileClient()
  send.mockRejectedValueOnce({ code: 'service_timeout' })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await composeMessage('Report')
  const first = send.mock.calls[0]![0]
  expect(first).toEqual({
    groupId: 'atlas',
    channelId: 'design',
    text: 'Report',
    mentions: [],
    clientMessageId: expect.stringMatching(/^[a-f0-9]{32}$/)
  })
  expect(find('Retry')).toBeUndefined()
  await connection('disconnected')
  expect(document.body.textContent).not.toContain('Notes for design')
  expect(send).toHaveBeenCalledOnce()
  // The first attempt had arrived: the channel already shows it when it is sent again.
  open.mockImplementation(async () => ({ messages: [channelMessage('reply', '2', 'Report')] }))
  await connection('ready')
  expect(send.mock.calls).toEqual([[first], [first]])
  expect(bubbles()).toEqual(['Report'])
  expect(document.body.querySelector('textarea')?.value).toBe('')
})

it('says a refused message was not sent, and sends it again only when asked', async () => {
  const { send } = profileClient()
  send.mockRejectedValueOnce({ code: 'invalid_request' })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await composeMessage('Refused')
  await composeMessage('Accepted')
  // The refused one stays in its place above the one delivered after it.
  expect(bubbles()).toEqual(['Refused', 'Accepted'])
  const failed = host.querySelectorAll('.bot-not-sent')
  expect(failed).toHaveLength(1)
  expect(failed[0]!.closest('article')!.textContent).toContain('Refused')
  expect(send).toHaveBeenCalledTimes(2)
  expect(clocks()).toEqual([false, false])
  let answer!: () => void
  const reply = send.getMockImplementation()!
  send.mockImplementationOnce(async (input) => {
    await new Promise<void>((resolve) => (answer = resolve))
    return { ...(await reply(input)), messageId: 'retried', sequence: '3' }
  })
  await click('Retry')
  expect(send.mock.calls[2]).toEqual(send.mock.calls[0])
  expect(host.querySelector('.bot-not-sent')).toBeNull()
  // On its way again, as the newest message, until it is confirmed.
  expect(bubbles()).toEqual(['Accepted', 'Refused'])
  expect(clocks()).toEqual([false, true])
  await act(async () => answer())
  expect(clocks()).toEqual([false, false])
  send.mockRejectedValueOnce({ code: 'invalid_request' })
  await composeMessage('Unwanted')
  await click('Remove')
  expect(bubbles()).not.toContain('Unwanted')
})

it('keeps an undelivered message for its own profile, and warns once before the window closes', async () => {
  const { send } = profileClient()
  const reply = send.getMockImplementation()!
  send.mockImplementation(() => new Promise(() => {}))
  const close = () => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }
  await mount('profile')
  const mine = useGroupsStore.getState().profile!
  await click('Expand Atlas')
  await click('Open #design')
  expect(close()).toBe(false)
  await composeMessage('Do not lose me')
  await mount('profile')
  expect(host.textContent).not.toContain('Do not lose me')
  expect([close(), close()]).toEqual([true, false])
  send.mockImplementation(reply)
  await mount('profile', mine)
  if (find('Expand Atlas')) await click('Expand Atlas')
  await click('Open #design')
  expect(bubbles()).toEqual(['Do not lose me'])
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
  expect(close()).toBe(false)
})

it('reports no delivery failure to another profile, and sends nothing after the switch', async () => {
  const { send } = profileClient()
  send.mockRejectedValueOnce({ code: 'unavailable' })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await composeMessage('First profile')
  const { outbox } = useGroupsStore.getState().chat!
  await mount('profile')
  expect(outbox.store.getState().channels.size).toBe(0)
  await click('Expand Atlas')
  await click('Open #design')
  expect(bubbles()).toEqual([])
  expect(send).toHaveBeenCalledOnce()
})

it('drops a late history page after switching channels and clears the draft on profile change', async () => {
  const { open, send } = profileClient()
  let release!: () => void
  const gate = new Promise<void>((done) => {
    release = done
  })
  open.mockImplementationOnce(async () => {
    await gate
    return {
      groupId: 'atlas',
      channelId: 'design',
      head: '1',
      messages: [{ messageId: 'held', memberId: 'jo', sequence: '1', text: 'Old notes' }]
    }
  })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await click('Open #general')
  await act(async () => release())
  expect(document.body.textContent).not.toContain('Old notes')
  expect(document.body.textContent).toContain('Notes for general')
  send.mockRejectedValueOnce({ code: 'unavailable' })
  await composeMessage('Private draft')
  await act(async () => useChatsStore.getState().activate('other-profile'))
  expect(document.body.textContent).not.toContain('Private draft')
  expect(document.body.textContent).not.toContain('Notes for general')
})

it('invalidates only the affected profile and fences a late send receipt', async () => {
  const { send, disconnect } = profileClient()
  let release!: () => void
  const gate = new Promise<void>((done) => {
    release = done
  })
  send.mockImplementationOnce(async (input) => {
    await gate
    return {
      groupId: input.groupId,
      channelId: input.channelId,
      clientMessageId: input.clientMessageId,
      messageId: 'delayed',
      sequence: '2'
    }
  })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #general')
  await composeMessage('Held')
  await disconnect('different')
  expect(document.body.textContent).toContain('Notes for general')
  await disconnect(useGroupsStore.getState().profile!)
  expect(document.body.textContent).not.toContain('Notes for general')
  await click('Refresh Groups')
  await act(async () => release())
  // The late answer belongs to the client that ended. The new one was asked again, under the same ID.
  expect(bubbles()).toEqual(['Held'])
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
  expect([...useGroupsStore.getState().chat!.outbox.store.getState().written.keys()]).toEqual(['reply'])
})

it('does not offer a member a composer when only admins can post', async () => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  const detail = api['groups.channels.info']
  vi.spyOn(api, 'groups.channels.info').mockImplementation(async (input) => ({
    ...(await detail(input)),
    adminsOnly: true
  }))
  const { send } = profileClient()
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #general')
  expect(document.body.textContent).toContain('Only admins can post')
  expect(document.body.textContent).toContain('Notes for general')
  expect(find('Send message')).toBeUndefined()
  expect(send).not.toHaveBeenCalled()
})

it('keeps the Groups section without a session', async () => {
  await mount(false)
  expect(find('Add channel')).toBeUndefined()
  expect(document.body.textContent).toContain('No groups')
})

it('opens a keyboard-selected channel, creates a subset and confirms scoped removal', async () => {
  const create = vi.spyOn(api, 'groups.channels.create')
  await mount()
  const expand = button('Expand Atlas')
  expand.focus()
  await act(async () => {
    expand.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  })
  expect(
    button('Open #general').compareDocumentPosition(button('Open #design')) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  await click('Add channel')
  await type('Channel name', ' Launch ')
  expect(button('Mina').disabled).toBe(true)
  await click('Jo')
  // No bot is given to a new channel.
  expect(find('Notes')).toBeUndefined()
  await click('Create channel')
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      groupId: 'atlas',
      expectedRevision: '9007199254740993',
      name: 'Launch',
      memberIds: ['mina', 'jo'],
      botIds: []
    })
  )
  expect(button('Open #Launch').getAttribute('aria-current')).toBe('true')
  await click('Channel info for Launch')
  const panel = () => document.body.querySelector('aside')!.textContent!
  expect(panel()).not.toContain('Notes')
  expect(panel()).not.toContain('Build')
  await click('Manage access')
  await click('Jo')
  await click('Save changes')
  expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Jo')
  await click('Confirm removal')
  expect(panel()).not.toContain('Jo')
  await openSettings()
  expect(panel()).toContain('Jo')
  // The server reports Build as not online, as it does every bot: that is not known to be offline.
  expect(panel()).toContain('Build')
  expect(panel()).not.toContain('Offline')
})

it('keeps a bot chat chosen during a disconnect when Groups reconnect', async () => {
  await mount()
  await click('Expand Atlas')
  await click('Open #design')
  api.online = () => false
  vi.spyOn(api, 'groups.list').mockRejectedValueOnce(new Error('offline'))
  await act(async () => api.changed())
  expect(useGroupsStore.getState().view).toBeNull()

  await act(async () => useChatsStore.getState().openBot('review-bot'))
  api.online = () => true
  await act(async () => api.changed())
  expect(button('Open #design').hasAttribute('aria-current')).toBe(false)
  expect(useChatsStore.getState().activeBotId).toBe('review-bot')
})

it('separates Group policy, channel posting and private mute, and protects general', async () => {
  const mute = vi.spyOn(api, 'groups.channels.mute')
  await mount()
  await openSettings()
  await click('Members can add channels')
  await click('Members can invite people')
  expect(api.group.membersCanAddChannels).toBe(false)
  expect(api.group.membersCanInvite).toBe(true)
  await click('Channel info for general')
  expect(find('Manage access')).toBeUndefined()
  expect(document.body.querySelector('aside')?.textContent).toContain('Build')
  await click('Mute notifications')
  expect(mute).toHaveBeenCalledWith({
    groupId: 'atlas',
    channelId: 'general',
    muted: true,
    opId: expect.any(String)
  })
  await click('Only admins can post')
  expect(button('Only admins can post').getAttribute('aria-checked')).toBe('true')
  await click('Channel info for design')
  expect(button('Mute notifications').getAttribute('aria-checked')).toBe('false')
})

it('lets a member disable only their own bot without exposing Group edits', async () => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  const remove = vi.spyOn(api, 'groups.bots')
  await mount()
  await openSettings()
  expect(document.body.querySelector('input[aria-label="Group name"]')).toBeNull()
  expect(find('Remove Build')).toBeUndefined()
  await click('Remove Notes')
  expect(remove).not.toHaveBeenCalled()
  await click('Remove from Group')
  expect(remove).toHaveBeenCalledWith(
    expect.objectContaining({ groupId: 'atlas', botId: 'notes', action: 'bot.remove' })
  )
  expect(find('Remove Notes')).toBeUndefined()
  expect(document.body.querySelector('aside')?.textContent).toContain('Build')
})

it('keeps a rejected name editable and drops a stale roster before another save', async () => {
  await mount()
  await click('Expand Atlas')
  await click('Add channel')
  await type('Channel name', 'design')
  await click('Create channel')
  expect(document.body.querySelector<HTMLInputElement>('input[aria-label="Channel name"]')!.value).toBe(
    'design'
  )
  await type('Channel name', 'Planning')
  api.group.revision = '9007199254740994'
  api.group.members.pop()
  await click('Create channel')
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(find('Open #Planning')).toBeUndefined()
  await click('Add channel')
  expect(find('Sam')).toBeUndefined()
})

it('requires a Group confirmation before removing a member and their bots', async () => {
  const moderate = vi.spyOn(api, 'groups.moderate')
  await mount()
  await openSettings()
  expect(find('Remove Mina')).toBeUndefined()
  await click('Remove Jo')
  expect(moderate).not.toHaveBeenCalled()
  expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Build')
  await click('Remove from Group')
  expect(moderate).toHaveBeenCalledWith(
    expect.objectContaining({
      groupId: 'atlas',
      action: 'member.remove',
      memberId: 'jo',
      expectedRevision: '9007199254740993'
    })
  )
  expect(document.body.querySelector('aside')?.textContent).not.toContain('Jo')
  expect(document.body.querySelector('aside')?.textContent).not.toContain('Build')
  await click('Channel info for design')
  expect(document.body.querySelector('aside')?.textContent).toContain('Notes')
})

it('discards a late create after switching profiles', async () => {
  let finish!: () => void
  api['groups.channels.create'] = () =>
    new Promise((resolve) => {
      finish = () => resolve({ channelId: 'design', revision: '42' })
    })
  await mount()
  await click('Expand Atlas')
  await click('Add channel')
  await type('Channel name', 'Planning')
  await click('Create channel')
  expect(button('Create channel').disabled).toBe(true)
  await act(async () => {
    useChatsStore.getState().activate('other')
    finish()
  })
  expect(document.body.textContent).not.toContain('Atlas')
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
})

function pressEnter(field: HTMLInputElement, isComposing = false) {
  const event = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
    isComposing
  })
  field.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(!isComposing)
}

async function startCreation(name = 'Launch') {
  const port = api.enableCreation()
  await mount()
  await click('Create or Join')
  await type('Group name', name)
  return port
}

it('creates with no agents from the keyboard and opens the new owner’s general by ID', async () => {
  const port = await startCreation('  Atlas  ')
  const create = vi.spyOn(port, 'groups.create')
  expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Operators can read')
  const field = document.body.querySelector<HTMLInputElement>('input[aria-label="Group name"]')!
  await act(async () => {
    pressEnter(field, true)
    expect(create).not.toHaveBeenCalled()
    pressEnter(field)
    pressEnter(field)
  })
  expect(create).toHaveBeenCalledTimes(1)
  const [{ opId }] = create.mock.calls[0]
  expect(opId).toMatch(/^[a-f0-9]{32}$/)
  expect(create).toHaveBeenCalledWith({
    opId,
    target: 'hosted',
    name: 'Atlas',
    displayName: 'Mina'
  })
  expect(useGroupsStore.getState().view?.channel).toMatchObject({
    groupId: 'created-2',
    isGeneral: true
  })
  expect(useGroupsStore.getState().expanded.has('created-2')).toBe(true)
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(document.body.querySelector('.group-workspace header')?.textContent).toContain('#general')
})

/** The rows of the Groups list with this name: a Group being set up and the real one are never both there. */
const groupRows = (name = 'Launch') =>
  [...document.body.querySelectorAll('.groups-tree section')].filter((s) => s.getAttribute('aria-label') === name)
const pendingView = () => document.body.querySelector('.group-workspace[aria-busy] header')?.textContent
const items = () => useGroupCreations.getState().items
/** Holds the service's answer to a create that already went through. */
function holdCreate(port: ReturnType<typeof api.enableCreation>) {
  const submit = port['groups.create']
  const gate = Promise.withResolvers<void>()
  const create = vi.spyOn(port, 'groups.create').mockImplementationOnce(async (request) => {
    const receipt = await submit(request)
    await gate.promise
    return receipt
  })
  return { create, release: () => act(async () => gate.resolve()) }
}
/** MMS says that this profile's Groups changed. */
const say = () => act(async () => useGroupsStore.setState((now) => ({ words: now.words + 1 })))

async function onFakeTime(test: (pass: (ms: number) => Promise<void>) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    await test((ms) => act(async () => void (await vi.advanceTimersByTimeAsync(ms))))
  } finally {
    vi.useRealTimers()
  }
}

it('closes the form and opens the Group at once, and puts the real one in its place once', async () => {
  const port = await startCreation()
  const { create, release } = holdCreate(port)
  const status = vi.spyOn(port, 'groups.status')
  await onFakeTime(async (pass) => {
    await click('Create Group')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(pendingView()).toBe('#generalLaunch')
    expect(groupRows()).toHaveLength(1)
    expect(button('Open #general in Launch').getAttribute('aria-current')).toBe('true')
    expect(find('Cancel')).toBeUndefined()
    // The list is read while the answer is still on its way, and has the Group already.
    await act(async () => useGroupsStore.getState().refresh())
    expect(useGroupsStore.getState().groups.some((g) => g.name === 'Launch')).toBe(true)
    expect(groupRows()).toHaveLength(1)
    expect(pendingView()).toBe('#generalLaunch')
    await pass(30_000)
    expect(document.body.querySelector('[role="alert"]')).toBeNull()
    expect(document.body.textContent).toContain('You can leave, it keeps going.')
    await release()
    await pass(3_600_000)
  })
  // It worked: nothing was asked a second time, neither while it took long nor after.
  expect(create).toHaveBeenCalledTimes(1)
  expect(status).not.toHaveBeenCalled()
  expect(items()).toEqual([])
  expect(groupRows()).toHaveLength(1)
  expect(useGroupsStore.getState().view?.channel).toMatchObject({ groupId: 'created-2', isGeneral: true })
  await act(async () => useGroupsStore.getState().refresh())
  expect(groupRows()).toHaveLength(1)
})

it('settles a create whose answer was lost from what this computer saved, before asking anyone to check', async () => {
  const port = await startCreation('Atlas')
  const submit = port['groups.create']
  vi.spyOn(port, 'groups.create').mockImplementationOnce(async (request) => {
    await submit(request)
    throw Object.assign(new Error(), { code: 'unavailable' })
  })
  const status = vi.spyOn(port, 'groups.status')
  await click('Create Group')
  expect(status).toHaveBeenCalledTimes(1)
  expect(document.body.querySelector('[role="alert"]')).toBeNull()
  expect(useGroupsStore.getState().view?.channel).toMatchObject({ groupId: 'created-2', isGeneral: true })
})

/** Presses Create, on the person's own server when asked for. */
async function createOn(mode: 'hosted' | 'server') {
  if (mode === 'hosted') return click('Create Group')
  await click('selfhost your spaces')
  await type('Setup link', crypto.randomUUID())
  await type('Setup code', '123456')
  await click('Review server')
  await click('Connect')
  await click('Create on spaces.atlas.example')
}
/** The dialog that asks before a Group that was not set up is removed. */
const question = () => document.body.querySelector('[role="dialog"][aria-modal="true"]')
const answer = (label: string) =>
  act(async () => [...question()!.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === label)!.click())
const reconnect = () => act(async () => useGroupsStore.getState().connect(useGroupsStore.getState().profile!, api))
const noAnswer = () => Object.assign(new Error('internal transport detail'), { code: 'unavailable' })

it.each([
  ['hosted', 'made it'],
  ['server', 'made it'],
  ['hosted', 'never got it'],
  ['server', 'never got it']
] as const)('opens a %s Group by itself when the answer is lost and the server %s', async (mode, how) => {
  const port = await startCreation()
  const { 'groups.create': submit, 'groups.status': look } = port
  const create = vi.spyOn(port, 'groups.create').mockImplementationOnce(async (request) => {
    if (how === 'made it') await submit(request)
    throw noAnswer()
  })
  // Not reachable for a while after that.
  const status = vi
    .spyOn(port, 'groups.status')
    .mockResolvedValueOnce({ state: 'pending' })
    .mockRejectedValueOnce(noAnswer())
    .mockResolvedValueOnce({ state: 'pending' })
    .mockImplementation(async (input) => {
      const known = await look(input)
      return known.state === 'failed' ? { state: 'retry' } : known
    })
  await onFakeTime(async (pass) => {
    await createOn(mode)
    expect(document.body.textContent).not.toContain('internal transport detail')
    expect(status).toHaveBeenCalledTimes(1)
    await pass(10_000)
  })
  expect(useGroupsStore.getState().view?.group.name).toBe('Launch')
  expect(groupRows()).toHaveLength(1)
  expect(items()).toEqual([])
  expect(create).toHaveBeenCalledTimes(how === 'made it' ? 1 : 2)
  expect(new Set(create.mock.calls.map(([request]) => JSON.stringify(request))).size).toBe(1)
})

it('asks less and less often while nobody answers, and at once when something is heard', async () => {
  const port = await startCreation()
  vi.spyOn(port, 'groups.create').mockRejectedValue(noAnswer())
  const status = vi.spyOn(port, 'groups.status').mockResolvedValue({ state: 'pending' })
  await onFakeTime(async (pass) => {
    await click('Create Group')
    await pass(60_000)
    const first = status.mock.calls.length
    expect(first).toBeGreaterThan(4)
    expect(first).toBeLessThan(9)
    await pass(3_600_000)
    const hour = status.mock.calls.length - first
    // Never more than a minute apart, and never much less.
    expect(hour).toBeGreaterThanOrEqual(59)
    expect(hour).toBeLessThan(85)
    await say()
    expect(status).toHaveBeenCalledTimes(first + hour + 1)
    // Removed with its account: nothing waits any more.
    act(() => useChatsStore.getState().activate('closed'))
    await pass(3_600_000)
    expect(status).toHaveBeenCalledTimes(first + hour + 1)
  })
})

it('opens a Group that could not be read right after it was made, without a click, also after a restart', async () => {
  await startCreation()
  const { open } = unreadable('unavailable')
  await onFakeTime(async (pass) => {
    await click('Create Group')
    await pass(60_000)
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('can’t be opened yet')
    await reconnect()
    open()
    await pass(60_000)
  })
  expect(groupRows()).toHaveLength(1)
  expect(items()).toEqual([])
})

it('takes a server that is busy for no refusal, and a refusal for one, always with the same operation', async () => {
  const port = await startCreation()
  const { 'groups.create': submit } = port
  const create = vi.spyOn(port, 'groups.create').mockImplementationOnce(async (request) => {
    await submit(request)
    throw noAnswer()
  })
  // The Group is there, but the server is too busy to say so, and then it no longer lets this computer ask.
  const status = vi
    .spyOn(port, 'groups.status')
    .mockResolvedValueOnce({ state: 'failed', errorCode: 'busy' })
    .mockRejectedValueOnce(Object.assign(new Error(), { code: 'access_denied' }))
    .mockResolvedValueOnce({ state: 'failed', errorCode: 'access_denied' })
  await onFakeTime(async (pass) => {
    await createOn('server')
    expect(find('Try again')).toBeUndefined()
    await pass(1_000)
    expect(find('Try again')).toBeDefined()
    await pass(3_600_000)
    expect(status).toHaveBeenCalledTimes(2)
    await click('Try again')
    expect(find('Try again')).toBeDefined()
    await click('Try again')
  })
  expect(create).toHaveBeenCalledTimes(1)
  expect(useGroupsStore.getState().view?.group.name).toBe('Launch')
  expect(groupRows()).toHaveLength(1)
})

it.each(['hosted', 'server'] as const)('stops for good when a %s server is not the right one, and tries the same operation when asked', async (mode) => {
  const port = await startCreation()
  const { 'groups.create': submit, 'groups.status': look } = port
  const unproven = { state: 'failed', errorCode: 'trust_failed' } as const
  // The Group can have been made all the same.
  const create = vi.spyOn(port, 'groups.create').mockImplementationOnce(async (request) => {
    await submit(request)
    return unproven
  })
  // The profile holds a hosted create it can't tell the end of; your own server is asked itself.
  const status = vi.spyOn(port, 'groups.status').mockResolvedValue(mode === 'hosted' ? { state: 'retry' } : unproven)
  await onFakeTime(async (pass) => {
    await createOn(mode)
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('couldn’t prove')
    const asked = status.mock.calls.length
    await pass(3_600_000)
    await say()
    await reconnect()
    await pass(3_600_000)
    expect(status).toHaveBeenCalledTimes(asked)
    expect(create).toHaveBeenCalledTimes(1)
    status.mockImplementation(look)
    await click('Open Launch, not set up')
    await click('Try again')
  })
  expect(new Set(create.mock.calls.map(([request]) => request.opId)).size).toBe(1)
  expect(useGroupsStore.getState().view?.group.name).toBe('Launch')
  expect(groupRows()).toHaveLength(1)
})

it('goes on when a hosted create is refused for a moment, and stops once that lasts', async () => {
  const port = await startCreation()
  const { 'groups.create': submit } = port
  let refused = true
  const create = vi.spyOn(port, 'groups.create').mockImplementation(async (request) =>
    refused ? { state: 'failed', errorCode: 'access_denied' } : submit(request)
  )
  vi.spyOn(port, 'groups.status').mockResolvedValue({ state: 'retry' })
  await onFakeTime(async (pass) => {
    await click('Create Group')
    await pass(10_000)
    expect(find('Try again')).toBeUndefined()
    await pass(50_000)
    expect(find('Try again')).toBeDefined()
    const asked = create.mock.calls.length
    await reconnect()
    await pass(3_600_000)
    expect(create).toHaveBeenCalledTimes(asked)
    refused = false
    await click('Open Launch, not set up')
    await click('Try again')
  })
  expect(new Set(create.mock.calls.map(([request]) => request.opId)).size).toBe(1)
  expect(groupRows()).toHaveLength(1)
})

/** A Group that was made, but can't be read here until `open`. */
function unreadable(code: string) {
  const read = api['groups.info']
  const list = api['groups.list']
  let away = true
  const info = vi.fn(async (input: { groupId: string }) => {
    if (away && input.groupId.startsWith('created')) throw Object.assign(new Error(), { code })
    return read(input)
  })
  api['groups.info'] = info as typeof read
  api['groups.list'] = async (input) => {
    const { groups } = await list(input)
    return { groups: away ? groups.filter((g) => g.name !== 'Launch') : groups }
  }
  return { info, open: () => void (away = false) }
}

it('asks about removing the setup only while it is one: a Group that opens meanwhile stays', async () => {
  await startCreation()
  const { open } = unreadable('unavailable')
  await onFakeTime(async (pass) => {
    await click('Create Group')
    await pass(60_000)
    await click('Remove')
    expect(question()?.textContent).toContain('The Group itself stays')
    const [asked] = items()
    open()
    await pass(60_000)
    expect(question()).toBeNull()
    // An answer that was already on its way.
    const { removeGroup } = await import('../../src/renderer/stores/groupCreations')
    act(() => removeGroup(asked))
  })
  expect(useGroupsStore.getState().view?.group.name).toBe('Launch')
  expect(groupRows()).toHaveLength(1)
})

it.each(['another account', 'the same setup, tried again'])('removes nothing when the answer is for a setup that is now of %s', async (now) => {
  const port = await startCreation()
  port['groups.create'] = async () => ({ state: 'failed', errorCode: 'no_capacity' })
  await click('Create Group')
  const [asked] = items()
  const { removeGroup } = await import('../../src/renderer/stores/groupCreations')
  await click('Remove')
  if (now === 'another account') {
    port.recoveryScope = crypto.randomUUID()
    // The same operation there: only the account tells them apart.
    localStorage.setItem(`mousse-group-creation:${port.recoveryScope}:${asked.request.opId}`, JSON.stringify({ ...asked, scope: port.recoveryScope }))
    await reconnect()
  } else {
    act(() => useGroupCreations.setState({ items: [{ ...asked, error: undefined }] }))
  }
  expect(question()).toBeNull()
  act(() => removeGroup(asked))
  expect(items()).toHaveLength(1)
  expect(localStorage.getItem(`mousse-group-creation:${asked.scope}:${asked.request.opId}`)).toBeTruthy()
})

it('leaves a newer run going when an older one of the same Group ends late', async () => {
  const port = await startCreation()
  const { 'groups.status': look, 'groups.create': submit } = port
  const create = vi.spyOn(port, 'groups.create').mockImplementationOnce(async (request) => {
    await submit(request)
    return { state: 'pending' }
  })
  const older = Promise.withResolvers<{ state: 'failed'; errorCode: string }>()
  const status = vi.spyOn(port, 'groups.status').mockResolvedValue({ state: 'pending' }).mockReturnValueOnce(older.promise)
  await onFakeTime(async (pass) => {
    await createOn('server')
    await pass(1_000)
    expect(status).toHaveBeenCalledTimes(1)
    // The connection is made again, and a new run waits after its first answer.
    await reconnect()
    expect(status.mock.calls.length).toBeGreaterThan(1)
    await act(async () => older.resolve({ state: 'failed', errorCode: 'access_denied' }))
    expect(find('Try again')).toBeUndefined()
    status.mockImplementation(look)
    // It still hears.
    await say()
  })
  expect(create).toHaveBeenCalledTimes(1)
  expect(items()).toEqual([])
  expect(groupRows()).toHaveLength(1)
})

it('says so when the server refuses the create before it is sent', async () => {
  const port = await startCreation()
  const create = vi.spyOn(port, 'groups.create').mockRejectedValue(Object.assign(new Error(), { code: 'access_denied' }))
  vi.spyOn(port, 'groups.status').mockResolvedValue({ state: 'retry' })
  await onFakeTime(async (pass) => {
    await createOn('server')
    expect(find('Try again')).toBeDefined()
    await pass(3_600_000)
  })
  expect(create).toHaveBeenCalledTimes(1)
})

it('keeps private input out of the draft and reviews the verified server before creating there', async () => {
  const port = await startCreation()
  const prepare = vi.spyOn(port, 'groups.prepare')
  const confirm = vi.spyOn(port, 'groups.confirm')
  const create = vi.spyOn(port, 'groups.create')
  await click('selfhost your spaces')
  const field = document.body.querySelector<HTMLInputElement>('input[type="password"]')!
  await type('Setup link', crypto.randomUUID())
  await type('Setup code', '123456')
  await click('Back')
  expect(field.value).toBe('')
  expect(document.activeElement).toBe(document.body.querySelector('input[aria-label="Group name"]'))
  expect((document.activeElement as HTMLInputElement).value).toBe('Launch')
  await click('selfhost your spaces')
  const link = document.body.querySelector<HTMLInputElement>('input[type="password"]')!
  await type('Setup link', crypto.randomUUID())
  await type('Setup code', '123456')
  await act(async () => {
    pressEnter(link, true)
    expect(link.value).not.toBe('')
    pressEnter(link)
  })
  expect(link.value).toBe('')
  expect(document.body.textContent).toContain('spaces.atlas.example')
  expect(document.body.textContent).toContain('AB12 CD34')
  expect(confirm).not.toHaveBeenCalled()
  await click('Connect')
  expect(confirm).toHaveBeenCalledWith(
    expect.objectContaining({ decision: 'connect', candidateId: 'review' })
  )
  expect(create).not.toHaveBeenCalled()
  expect(find('Create Group')).toBeUndefined()
  await click('Create on spaces.atlas.example')
  expect(prepare).not.toHaveBeenCalled()
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ target: { serverHandle: 'atlas-server' }, name: 'Launch' })
  )
  expect(useGroupsStore.getState().view?.group.name).toBe('Launch')
  await click('Create or Join')
  expect(button('Create Group').disabled).toBe(true)
})

it.each([
  ['[fd00::5]', '[fd00::5]'],
  ['[fd00::5]:8443', '[fd00::5]:8443'],
  ['[fd00::5]:443', '[fd00::5]:443'],
  ['[2001:db8:0:0:0:0:0:1]:8443', '[2001:db8::1]:8443'],
  ['[FD00:0:0:0:0:0:0:5]:443', '[fd00::5]:443']
])('shows the verified IPv6 destination %s before connecting', async (address, displayed) => {
  const port = await startCreation()
  const read = port['groups.connect']
  port['groups.connect'] = async (input) => ({ ...(await read(input)), host: address })
  const confirm = vi.spyOn(port, 'groups.confirm')
  await click('selfhost your spaces')
  await type('Setup link', crypto.randomUUID())
  await type('Setup code', '123456')
  await click('Review server')
  expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(displayed)
  expect(confirm).not.toHaveBeenCalled()
  await click('Connect')
  expect(button('Create on ' + displayed).disabled).toBe(false)
})

it.each(['fd00::5', '[fd00:::5]', '[fd00::5]:0', '[fd00::5]:65536', '[fd00::5]/', 'a@[fd00::5]'])(
  'does not offer confirmation for a malformed server address %s',
  async (address) => {
    const port = await startCreation()
    const read = port['groups.connect']
    port['groups.connect'] = async (input) => ({ ...(await read(input)), host: address })
    await click('selfhost your spaces')
    await type('Setup link', crypto.randomUUID())
    await type('Setup code', '123456')
    await click('Review server')
    expect(find('Connect')).toBeUndefined()
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('verified server')
  }
)

it.each(['unverified', 'join only'])('blocks a %s server before confirmation', async (mode) => {
  const port = await startCreation()
  const read = port['groups.connect']
  port['groups.connect'] = async (input) => ({
    ...(await read(input)),
    trust: mode === 'unverified' ? 'mismatch' : 'verified',
    capabilities: mode === 'join only' ? ['join'] : ['create']
  })
  const confirm = vi.spyOn(port, 'groups.confirm')
  await click('selfhost your spaces')
  await type('Setup link', crypto.randomUUID())
  await type('Setup code', '123456')
  await click('Review server')
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('permission')
  expect(find('Connect')).toBeUndefined()
  expect(confirm).not.toHaveBeenCalled()
})

it.each(['a bot', 'another Group', 'a thread'])('lists a Group that is ready without taking the person away from %s', async (place) => {
  const port = await startCreation()
  const { create, release } = holdCreate(port)
  await click('Create Group')
  await act(async () => {
    if (place === 'a bot') await useChatsStore.getState().openBot('review-bot')
    else if (place === 'another Group') await useChatsStore.getState().openGroup('atlas', 'design')
    else useAppStore.getState().setSidebarMode('projects')
  })
  await release()
  expect(create).toHaveBeenCalledTimes(1)
  expect(items()).toEqual([])
  expect(groupRows()).toHaveLength(1)
  if (place === 'a bot') {
    expect(useChatsStore.getState().activeBotId).toBe('review-bot')
    expect(useGroupsStore.getState().target).toBeNull()
  } else if (place === 'another Group')
    expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'design' })
  else expect(useAppStore.getState().sidebarMode).toBe('projects')
})

it('comes back to a Group still being set up from the list', async () => {
  const port = await startCreation()
  const { release } = holdCreate(port)
  await click('Create Group')
  await act(async () => useChatsStore.getState().openGroup('atlas', 'design'))
  expect(pendingView()).toBeUndefined()
  await click('Open Launch, being set up')
  expect(pendingView()).toBe('#generalLaunch')
  await release()
  expect(useGroupsStore.getState().target?.groupId).toBe('created-2')
})

it('keeps two Groups of the same name apart', async () => {
  const port = await startCreation()
  const first = holdCreate(port)
  await click('Create Group')
  const second = Promise.withResolvers<void>()
  const submit = port['groups.create']
  port['groups.create'] = async (request) => {
    await second.promise
    return submit(request)
  }
  await click('Create or Join')
  await type('Group name', 'Launch')
  await click('Create Group')
  expect(groupRows()).toHaveLength(2)
  await first.release()
  expect(groupRows()).toHaveLength(2)
  await act(async () => second.resolve())
  expect(groupRows()).toHaveLength(2)
  expect(items()).toEqual([])
})

it('says why a Group was not created, and tries again or removes it on request', async () => {
  const port = await startCreation()
  const submit = port['groups.create']
  let refuse = true
  const create = vi.spyOn(port, 'groups.create').mockImplementation(async (request) =>
    refuse ? { state: 'failed', errorCode: 'no_capacity' } : submit(request)
  )
  vi.spyOn(port, 'groups.status').mockResolvedValue({ state: 'failed', errorCode: 'no_capacity' })
  await click('Create Group')
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe('Mousse has no room for new Groups right now. Try again later.')
  expect(groupRows()).toHaveLength(1)
  refuse = false
  await click('Try again')
  // The profile keeps a refused operation refused: trying again is a new one with the same choices.
  const [[before], [after]] = create.mock.calls
  expect(after).toEqual({ ...before, opId: expect.not.stringMatching(before.opId) })
  expect(useGroupsStore.getState().view?.group.name).toBe('Launch')
  expect(groupRows()).toHaveLength(1)

  refuse = true
  await click('Create or Join')
  await type('Group name', 'Extra')
  await click('Create Group')
  const [extra] = items()
  const key = `mousse-group-creation:${extra.scope}:${extra.request.opId}`
  const saved = localStorage.getItem(key)
  // Asked first. Every way out of the question but Remove keeps it, on disk too.
  for (const leave of ['Keep', 'Close', 'Escape']) {
    await click('Remove')
    expect(question()?.textContent).toContain('Remove Extra?')
    if (leave === 'Escape') await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    else await answer(leave)
    expect(question()).toBeNull()
    expect(items()).toEqual([extra])
    expect(localStorage.getItem(key)).toBe(saved)
  }
  await click('Remove')
  await answer('Remove')
  expect(groupRows('Extra')).toHaveLength(0)
  expect(items()).toEqual([])
  expect(localStorage.getItem(key)).toBeNull()
  await act(async () => useGroupsStore.getState().connect(useGroupsStore.getState().profile!, api))
  expect(groupRows('Extra')).toHaveLength(0)
})

it('asks for each step of a setup to be written to disk at once: its operation before the server is asked, and its removal', async () => {
  const port = await startCreation()
  // What was there when a write was asked for. Without that, Chromium writes localStorage up to a minute later.
  let disk: string[] = []
  ;(window.mousse.app as { flushStorage: () => Promise<void> }).flushStorage = async () => {
    disk = Object.keys(localStorage).filter((key) => key.startsWith(`mousse-group-creation:${port.recoveryScope}:`)).map((key) => localStorage.getItem(key)!)
  }
  let asked: string[] | undefined
  port['groups.create'] = async () => {
    asked = disk
    return { state: 'failed', errorCode: 'no_capacity' }
  }
  await click('Create Group')
  const [{ request }] = items()
  expect(asked?.map((saved) => JSON.parse(saved).request)).toEqual([request])
  expect(disk.map((saved) => JSON.parse(saved).error)).toEqual(['no_capacity'])
  await click('Remove')
  await answer('Remove')
  expect(disk).toEqual([])
})

it('drops a failed Group another window tried again, so it is not made twice', async () => {
  const port = await startCreation()
  port['groups.create'] = async () => ({ state: 'failed', errorCode: 'no_capacity' })
  await click('Create Group')
  const [{ scope, request }] = items()
  const key = `mousse-group-creation:${scope}:${request.opId}`
  expect(localStorage.getItem(key)).toBeTruthy()
  await act(async () => void window.dispatchEvent(new StorageEvent('storage', { key, newValue: null })))
  expect(find('Try again')).toBeUndefined()
  expect(groupRows()).toHaveLength(0)
})

it('uses one operation when two windows try the same failed Group again', async () => {
  const port = await startCreation()
  const refused = { state: 'failed', errorCode: 'no_capacity' } as const
  const create = vi.spyOn(port, 'groups.create').mockResolvedValue(refused)
  vi.spyOn(port, 'groups.status').mockResolvedValue(refused)
  await click('Create Group')
  const failed = items()
  await click('Try again')
  // The other window still has the failed one, and had not heard of this retry when it was pressed there.
  act(() => useGroupCreations.setState({ items: failed, shown: failed[0].request.opId }))
  await click('Try again')
  const [first, here, there] = create.mock.calls.map(([request]) => request.opId)
  expect(here).toMatch(/^[a-f0-9]{32}$/)
  expect(here).not.toBe(first)
  expect(there).toBe(here)
})

it('does not take a cancel for done while the helper is away', async () => {
  const port = await startCreation()
  port['groups.create'] = async () => ({ state: 'pending' })
  port['groups.status'] = async () => ({ state: 'pending' })
  const cancel = vi.spyOn(port, 'groups.cancel').mockResolvedValue({ state: 'cancelling' })
  const away = { ...port, 'groups.cancel': vi.fn(async () => ({ state: 'cancelled' as const })) }
  await onFakeTime(async (pass) => {
    await click('Create Group')
    await pass(20_000)
    await click('Cancel')
    const { creation } = useGroupsStore.getState()
    act(() => useGroupsStore.setState({ creation: { port: away, scope: 'signed-out', away: true } }))
    await pass(60_000)
    expect(away['groups.cancel']).not.toHaveBeenCalled()
    expect(items()).toHaveLength(1)
    cancel.mockResolvedValue({ state: 'cancelled' })
    await act(async () => useGroupsStore.setState({ creation: { ...creation! } }))
  })
  expect(cancel).toHaveBeenCalledTimes(2)
  expect(items()).toEqual([])
})

it('does not create while every hosted Group is used', async () => {
  const port = api.enableCreation()
  port.usage = async () => ({ used: 3, limit: 3 })
  const create = vi.spyOn(port, 'groups.create')
  await mount()
  await click('Create or Join')
  await type('Group name', 'Launch')
  expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('3 of 3 hosted Groups used')
  expect(button('Create Group').disabled).toBe(true)
  await act(async () => pressEnter(document.body.querySelector<HTMLInputElement>('input[aria-label="Group name"]')!))
  expect(create).not.toHaveBeenCalled()
  expect(items()).toEqual([])
  expect(document.body.querySelector('[role="dialog"]')).toBeTruthy()
})

it.each(['hosted', 'server'] as const)('keeps a Group that is over the limit of a %s server, says why, and tries it again', async (mode) => {
  const port = await startCreation()
  let used = 2
  port.usage = async () => ({ used, limit: 3 })
  const { 'groups.create': submit } = port
  const gate = Promise.withResolvers<{ state: 'failed'; errorCode: string }>()
  const create = vi.spyOn(port, 'groups.create').mockReturnValueOnce(gate.promise)
  vi.spyOn(port, 'groups.status').mockResolvedValue(mode === 'hosted' ? { state: 'failed', errorCode: 'limit' } : { state: 'retry' })
  await createOn(mode)
  // A new form is open, and someone types in it, as the refusal comes.
  await click('Create or Join')
  await type('Group name', 'Next')
  const field = document.body.querySelector<HTMLInputElement>('input[aria-label="Group name"]')!
  field.focus()
  expect(button('Create Group').disabled).toBe(false)
  used = 3
  await act(async () => gate.resolve({ state: 'failed', errorCode: 'limit' }))
  expect(toasts).toEqual([])
  expect(document.body.querySelector('.group-workspace [role="alert"]')?.textContent).toContain('Group limit')
  expect(groupRows()).toHaveLength(1)
  // The limit is read again, and nothing typed is lost.
  expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('3 of 3 hosted Groups used')
  expect(button('Create Group').disabled).toBe(true)
  expect(document.activeElement).toBe(field)
  expect(field.value).toBe('Next')
  await click('Close')
  // Still there after a restart, without asking anyone.
  await reconnect()
  expect(create).toHaveBeenCalledTimes(1)
  await click('Open Launch, not set up')
  create.mockImplementation(submit)
  await click('Try again')
  const [[before], [after]] = create.mock.calls
  // Plus refused that operation for good. Your own server is asked for the same one.
  expect(after).toEqual({ ...before, opId: mode === 'hosted' ? expect.not.stringMatching(before.opId) : before.opId })
  expect(useGroupsStore.getState().view?.group.name).toBe('Launch')
  expect(groupRows()).toHaveLength(1)
})

it('stays out of the way of a bot clicked while the ready Group is read', async () => {
  await startCreation()
  const read = api['groups.channels.info']
  const held = Promise.withResolvers<void>()
  api['groups.channels.info'] = async (input) => {
    await held.promise
    return read(input)
  }
  await click('Create Group')
  act(() => useChatsStore.setState({ openingBotId: 'review-bot' }))
  await act(async () => held.resolve())
  expect(useGroupsStore.getState().target).toBeNull()
  expect(groupRows()).toHaveLength(1)
})

it('sends nothing after a cancel that overtakes a status read', async () => {
  const port = await startCreation()
  const held = Promise.withResolvers<{ state: 'failed'; errorCode: string }>()
  const create = vi.spyOn(port, 'groups.create').mockRejectedValueOnce(new Error('service restarted'))
  const status = vi.spyOn(port, 'groups.status').mockResolvedValueOnce({ state: 'pending' }).mockReturnValue(held.promise)
  await onFakeTime(async (pass) => {
    await click('Create Group')
    await say()
    expect(status).toHaveBeenCalledTimes(2)
    const { cancelGroup } = await import('../../src/renderer/stores/groupCreations')
    await act(async () => cancelGroup(create.mock.calls[0][0].opId))
    await act(async () => held.resolve({ state: 'failed', errorCode: 'not_found' }))
    await pass(60_000)
  })
  expect(create).toHaveBeenCalledTimes(1)
  expect(groupRows()).toHaveLength(0)
})

it.each(['is still being read', 'was read in part'])('hides no Group of the same name when the list %s', async (how) => {
  const port = await startCreation('Studio')
  api.other.name = 'Studio'
  port['groups.create'] = () => new Promise(() => {})
  const read = api['groups.list']
  const held = Promise.withResolvers<void>()
  api['groups.list'] = async (input) => {
    if (how === 'was read in part') return { groups: (await read(input)).groups.slice(0, 1), chatUnavailable: true }
    await held.promise
    return read(input)
  }
  // Signed in just now, as the account before was still being read: the new account's list is still to come.
  await act(async () => {
    void useGroupsStore.getState().refresh()
    void useGroupsStore.getState().connect(useGroupsStore.getState().profile!, api)
  })
  await click('Create or Join')
  await type('Group name', 'Studio')
  await click('Create Group')
  api['groups.list'] = read
  await act(async () => held.resolve())
  await act(async () => useGroupsStore.getState().refresh())
  expect(groupRows('Studio')).toHaveLength(2)
})

it('shows one row when a discovery lists the Group being made as one of another device', async () => {
  const port = await startCreation()
  const { release } = holdCreate(port)
  const read = api['groups.list']
  let made = false
  api['groups.list'] = async (input) => {
    const { groups } = await read(input)
    const others = groups.filter((g) => g.name !== 'Launch')
    const found = { ...groups[0], groupId: 'space', name: 'Launch', channels: [], discovered: true as const, owned: true }
    return { groups: made ? groups : [...others, found] }
  }
  await click('Create Group')
  await act(async () => void (await useGroupsStore.getState().relist()))
  expect(useGroupsStore.getState().groups.some((g) => g.groupId === 'space')).toBe(true)
  expect(groupRows()).toHaveLength(1)
  made = true
  await release()
  expect(useGroupsStore.getState().view?.group.groupId).toBe('created-2')
  expect(groupRows()).toHaveLength(1)
})

it('drops what a discovery read before the Group was made, when it comes back after', async () => {
  const port = await startCreation()
  const { release } = holdCreate(port)
  await click('Create Group')
  await act(async () => useChatsStore.getState().openGroup('atlas', 'design'))
  const read = api['groups.list']
  const held = Promise.withResolvers<void>()
  api['groups.list'] = async (input) => {
    const { groups } = await read(input)
    await held.promise
    const found = { ...groups[0], groupId: 'space', name: 'Launch', channels: [], discovered: true as const, owned: true }
    return { groups: [...groups.filter((g) => g.name !== 'Launch'), found] }
  }
  const older = useGroupsStore.getState().relist()
  await release()
  await act(async () => held.resolve())
  // False: the window owes itself a newer list, and reads it.
  expect(await older).toBe(false)
  api['groups.list'] = read
  await act(async () => void (await useGroupsStore.getState().relist()))
  expect(groupRows()).toHaveLength(1)
  expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'design' })
})

it('shows one row when a list read since before Create already has the new Group', async () => {
  const port = await startCreation()
  const read = api['groups.list']
  const held = Promise.withResolvers<void>()
  api['groups.list'] = async (input) => {
    await held.promise
    return read(input)
  }
  act(() => void useGroupsStore.getState().refresh())
  const { release } = holdCreate(port)
  await click('Create Group')
  await act(async () => held.resolve())
  expect(useGroupsStore.getState().groups.some((g) => g.name === 'Launch')).toBe(true)
  expect(groupRows()).toHaveLength(1)
  await release()
  expect(groupRows()).toHaveLength(1)
})

it('does not show a Group that is ready while a bot is opening over it', async () => {
  const port = await startCreation()
  const { release } = holdCreate(port)
  await click('Create Group')
  act(() => useChatsStore.setState({ openingBotId: 'review-bot' }))
  await release()
  expect(useGroupsStore.getState().target).toBeNull()
  await act(async () => {
    useChatsStore.setState({ activeBotId: 'review-bot', openingBotId: null })
    await new Promise((resolve) => setTimeout(resolve, 80))
  })
  expect(useGroupsStore.getState().target).toBeNull()
  expect(groupRows()).toHaveLength(1)
  expect(items()).toEqual([])
})

it('does not call a create over while the profile still holds it, so no second Group is made', async () => {
  const port = await startCreation()
  const create = vi.spyOn(port, 'groups.create').mockResolvedValueOnce({ state: 'failed', errorCode: 'unauthorized' })
  vi.spyOn(port, 'groups.status').mockResolvedValue({ state: 'retry' })
  await onFakeTime(async (pass) => {
    await click('Create Group')
    expect(find('Try again')).toBeUndefined()
    await pass(1_000)
  })
  expect(create.mock.calls[1][0].opId).toBe(create.mock.calls[0][0].opId)
  expect(groupRows()).toHaveLength(1)
})

it('sends a create again that never reached the profile', async () => {
  const port = await startCreation()
  const create = vi.spyOn(port, 'groups.create').mockRejectedValueOnce(new Error('service restarted'))
  await onFakeTime(async (pass) => {
    await click('Create Group')
    expect(find('Try again')).toBeUndefined()
    await pass(1_000)
  })
  expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0])
  expect(useGroupsStore.getState().view?.group.name).toBe('Launch')
  expect(groupRows()).toHaveLength(1)
})

it.each([
  ['hosted', 'access_denied', 'isn’t allowed to open it'],
  ['server', 'access_denied', 'isn’t allowed to open it'],
  ['server', 'trust_failed', 'Your Group was made, but the server couldn’t prove']
] as const)('never opens a Group a %s server answers %s for, and stops asking, also after a restart', async (mode, code, says) => {
  await startCreation()
  const { info } = unreadable(code)
  await onFakeTime(async (pass) => {
    await createOn(mode)
    await pass(60_000)
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(says)
    const asked = info.mock.calls.length
    await pass(3_600_000)
    await reconnect()
    await say()
    await pass(3_600_000)
    expect(info).toHaveBeenCalledTimes(asked)
  })
  expect(useGroupsStore.getState().target).toBeNull()
})

it.each(['trust_failed', 'access_denied'])('still says that a Group was made when the server then answers nothing but %s', async (code) => {
  const port = await startCreation()
  unreadable(code)
  await onFakeTime(async (pass) => {
    await createOn('server')
    // The server is asked about the operation too, and refuses that as well.
    port['groups.status'] = async () => ({ state: 'failed', errorCode: code })
    for (const again of [false, true]) {
      if (again) {
        await reconnect()
        await click(`Open Launch, ${code === 'trust_failed' ? 'not trusted' : 'no access'}`)
        await click('Try again')
      }
      await pass(60_000)
      expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('Your Group was made')
      await click('Remove')
      expect(question()?.textContent).toContain('The Group itself stays')
      await answer('Keep')
    }
  })
})

it.each(['cancelled', 'cancelling', 'active', 'lost'] as const)('cancels a slow create the service answers %s for', async (answer) => {
  const port = await startCreation()
  const submit = port['groups.create']
  const create = vi.spyOn(port, 'groups.create').mockResolvedValueOnce({ state: 'pending' })
  vi.spyOn(port, 'groups.status').mockResolvedValue({ state: 'pending' })
  const cancel = vi.spyOn(port, 'groups.cancel').mockResolvedValue({ state: answer === 'active' ? 'active' : 'cancelled' })
  if (answer === 'cancelling') cancel.mockResolvedValueOnce({ state: 'cancelling' })
  // Not even the cancel arrived, and nothing was saved of the create: it must not be sent now.
  if (answer === 'lost') {
    cancel.mockRejectedValueOnce(new Error('service restarted'))
    port['groups.status'] = async () => ({ state: 'pending' })
  }
  await onFakeTime(async (pass) => {
    await click('Create Group')
    await pass(20_000)
    if (answer === 'active') {
      const receipt = await submit(create.mock.calls[0][0])
      port['groups.status'] = async () => receipt
    }
    if (answer === 'lost') port['groups.status'] = async () => ({ state: 'failed', errorCode: 'not_found' })
    await click('Cancel')
    expect(cancel).toHaveBeenCalledTimes(1)
    await pass(3_600_000)
  })
  expect(cancel).toHaveBeenCalledTimes(answer === 'cancelling' || answer === 'lost' ? 2 : 1)
  expect(create).toHaveBeenCalledTimes(1)
  expect(items()).toEqual([])
  expect(groupRows()).toHaveLength(answer === 'active' ? 1 : 0)
})

it.each(['Back', 'Close', 'profile', 'session'])(
  'ignores sign-in completion after %s',
  async (mode) => {
    const port = await startCreation()
    port.signedIn = false
    const ready = Promise.withResolvers<{ state: 'ready' }>()
    port['groups.confirm'] = () => ready.promise
    const cancel = vi.spyOn(port, 'groups.cancel')
    const create = vi.spyOn(port, 'groups.create')
    await click('Create Group')
    await click('Continue in browser')
    if (mode === 'profile') act(() => useChatsStore.getState().activate('next'))
    else if (mode === 'session')
      await act(async () =>
        useGroupsStore.getState().connect(useGroupsStore.getState().profile!, api)
      )
    else await click(mode)
    await act(async () => {
      ready.resolve({ state: 'ready' })
    })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(create).not.toHaveBeenCalled()
    if (mode === 'Back') expect(button('Create Group').disabled).toBe(false)
    else expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  }
)

it('resumes the prepared draft after sign-in', async () => {
  const port = await startCreation()
  const local = { id: 'project', name: 'Workspace', path: '', createdAt: '', order: 0 }
  act(() => useAppStore.setState({ projects: [{ ...local, id: 'remote', node: 'remote' }, local] }))
  await act(async () => {
    button('Project').dispatchEvent(new KeyboardEvent('keydown', { key: 'w', bubbles: true }))
  })
  port.signedIn = false
  const confirm = vi.spyOn(port, 'groups.confirm')
  const create = vi.spyOn(port, 'groups.create')
  const cancel = vi.spyOn(port, 'groups.cancel')
  await click('Create Group')
  expect(create).not.toHaveBeenCalled()
  await type('Paste code', crypto.randomUUID())
  await act(async () =>
    pressEnter(document.body.querySelector<HTMLInputElement>('input[aria-label="Paste code"]')!)
  )
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(create).not.toHaveBeenCalled()
  const draftId = confirm.mock.calls[0][0].operationId
  // The account that signed in replaces the session, and the dialog with it.
  port.recoveryScope = crypto.randomUUID()
  await act(async () => useGroupsStore.getState().connect(useGroupsStore.getState().profile!, api))
  expect(document.body.querySelector('input[aria-label="Paste code"]')).toBeNull()
  const { opId } = create.mock.calls[0][0]
  // The dialog that closed withdraws what it had prepared, never the Group that just started.
  expect(cancel.mock.calls).toEqual([[{ operationId: draftId }]])
  expect(opId).not.toBe(draftId)
  expect(confirm).toHaveBeenCalledWith({
    operationId: draftId,
    decision: 'sign_in',
    codeHandle: expect.any(String)
  })
  expect(create).toHaveBeenCalledWith({
    opId,
    displayName: 'Mina',
    target: 'hosted',
    name: 'Launch',
    projectId: 'project'
  })
  expect(useGroupsStore.getState().view?.group.bots).toEqual([])
})

it('clears an unsubmitted server link when the same adapter reconnects', async () => {
  await startCreation()
  await click('selfhost your spaces')
  const input = document.body.querySelector<HTMLInputElement>('input[type="password"]')!
  await type('Setup link', crypto.randomUUID())
  await type('Setup code', '123456')
  expect(input.value.length).toBeGreaterThan(0)
  await act(async () => useGroupsStore.getState().connect(useGroupsStore.getState().profile!, api))
  expect(input.value).toBe('')
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
})

it('does not open a late receipt over a newer choice', async () => {
  await startCreation()
  const read = api['groups.channels.info']
  const held = Promise.withResolvers<void>()
  const info = vi.spyOn(api, 'groups.channels.info').mockImplementationOnce(async (input) => {
    const snapshot = await read(input)
    await held.promise
    return snapshot
  })
  await click('Create Group')
  expect(info).toHaveBeenCalledWith({ groupId: 'created-2', channelId: 'general' })
  await act(async () => useChatsStore.getState().openGroup('atlas', 'design'))
  await act(async () => held.resolve())
  expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'design' })
  expect(groupRows()).toHaveLength(1)
  expect(items()).toEqual([])
})

it.each([
  ['the connection', true],
  ['a restart', true],
  ['another account', false],
  ['another profile', false]
])('after %s goes on with the same operation only for the same account', async (what, same) => {
  const port = await startCreation()
  const { create, release } = holdCreate(port)
  const status = vi.spyOn(port, 'groups.status')
  await click('Create Group')
  const [request] = create.mock.calls[0]
  const profileId = useGroupsStore.getState().profile!
  const scope = port.recoveryScope
  // The answer the old attachment waits for never counts: only what the profile saved does.
  await act(async () => {
    if (what === 'a restart') useChatsStore.getState().activate('closed')
    if (what === 'another profile') useChatsStore.getState().activate('other')
    if (what === 'another account') port.recoveryScope = crypto.randomUUID()
    const list = api['groups.list']
    if (!same) api['groups.list'] = async (input) => ({ groups: (await list(input)).groups.slice(0, 2) })
    if (what === 'a restart') useChatsStore.getState().activate(profileId)
    if (what === 'another profile') api.creation = { ...port, recoveryScope: crypto.randomUUID() }
    await useGroupsStore.getState().connect(useGroupsStore.getState().profile!, api)
  })
  expect(create).toHaveBeenCalledTimes(1)
  if (same) {
    expect(status).toHaveBeenCalledWith({ operationId: request.opId })
    expect(groupRows()).toHaveLength(1)
    expect(items()).toEqual([])
  } else {
    expect(status).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('Launch')
    await release()
    expect(document.body.textContent).not.toContain('Launch')
    // Back in the account it was started under, it is found again.
    port.recoveryScope = scope
    await act(async () => {
      useChatsStore.getState().activate(profileId)
      await useGroupsStore.getState().connect(profileId, { ...api, creation: port })
    })
    expect(status).toHaveBeenCalledWith({ operationId: request.opId })
    expect(items()).toEqual([])
  }
})

function enableInvites() {
  const invite = vi.fn(api.enableInvitations())
  api['groups.invite'] = invite
  return invite
}

const inviteLink = () => document.body.querySelector<HTMLInputElement>('input[aria-label="Invite link"]')
const inviteQR = () => document.body.querySelector('svg[aria-label="Group invitation QR code"] path')

it('invites once after verified creation', async () => {
  const invite = enableInvites()
  await startCreation()
  await click('Create Group')
  expect(invite).toHaveBeenCalledTimes(1)
  expect(invite).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'invite.issue',
      groupId: 'created-2',
      purpose: 'member',
      opId: expect.stringMatching(/^[a-f0-9]{32}$/)
    })
  )
  expect(inviteLink()?.value).toMatch(/^mousse:\/\/spaces\/join#msj2_/)
  await click('Done')
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(useGroupsStore.getState().view?.channel.isGeneral).toBe(true)
})

it('retries a lost issuance with the identical operation while general stays open', async () => {
  const invite = enableInvites().mockRejectedValueOnce(new Error('raw server text'))
  await startCreation()
  await click('Create Group')
  expect(document.body.textContent).not.toContain('raw server text')
  expect(document.body.querySelector('.group-workspace header')?.textContent).toContain('#general')
  expect(inviteLink()).toBeNull()
  await click('Try creating the link again')
  expect(invite.mock.calls[1][0]).toEqual(invite.mock.calls[0][0])
  expect(inviteLink()).toBeTruthy()
})

it('copies and encodes the same invitation and retires it immediately on revoke', async () => {
  const invite = enableInvites()
  await mount()
  await openSettings()
  await click('Invite people')
  const locator = inviteLink()!.value
  expect(document.body.textContent).toContain('One use')
  expect(document.body.textContent).toContain('Expires')
  const before = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const writeText = vi.fn(async () => undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  try {
    await click('Copy link')
    expect(writeText).toHaveBeenCalledWith(locator)
  } finally {
    if (before) Object.defineProperty(navigator, 'clipboard', before)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
  await click('Show QR')
  const { qrSvgPath } = await import('../../src/renderer/lib/plusQr')
  expect(inviteQR()?.getAttribute('d')).toBe(qrSvgPath(locator).path)
  expect(invite).toHaveBeenCalledTimes(1)
  const issued = invite.mock.calls[0][0]
  invite.mockRejectedValueOnce({ code: 'timeout' })
  await click('Revoke link')
  expect(inviteQR()).toBeNull()
  expect(inviteLink()).toBeNull()
  expect(find('Copy link')).toBeUndefined()
  const revoke = invite.mock.calls[1][0]
  expect(revoke).toMatchObject({
    action: 'invite.revoke',
    groupId: 'atlas',
    inviteId: 'example-' + issued.opId
  })
  expect(revoke.opId).not.toBe(issued.opId)
  await click('Try revoking again')
  expect(invite.mock.calls[2][0]).toEqual(revoke)
  expect(document.body.textContent).toContain('Link revoked')
})

it.each(['Done', 'navigation', 'session', 'profile', 'permission loss', 'disconnect'])(
  'does not display late invitation data after %s',
  async (mode) => {
    const gate = Promise.withResolvers<void>()
    const issue = api.enableInvitations()
    api['groups.invite'] = async (request) => {
      const result = await issue(request)
      await gate.promise
      return result
    }
    await mount()
    await openSettings()
    await click('Invite people')
    expect(document.body.textContent).toContain('Creating link')
    if (mode === 'Done') await click('Done')
    else
      await act(async () => {
        const state = useGroupsStore.getState()
        if (mode === 'navigation') await useChatsStore.getState().openGroup('second', 'general')
        if (mode === 'session') await state.connect(state.profile!, api)
        if (mode === 'profile') useChatsStore.getState().activate('other')
        if (mode === 'permission loss') {
          api.group.role = api.group.members[0].role = 'member'
          api.group.members[1].role = 'owner'
          await state.refresh()
        }
        if (mode === 'disconnect') {
          api.online = () => false
          await state.refresh()
        }
      })
    await act(async () => {
      gate.resolve()
    })
    expect(inviteLink()).toBeNull()
    expect(find('Copy link')).toBeUndefined()
    expect(document.body.querySelector('.group-invitation')).toBeNull()
  }
)

it('clears an expired link and its QR without another request', async () => {
  const issue = api.enableInvitations()
  api['groups.invite'] = async (request) => {
    const result = await issue(request)
    return 'locator' in result ? { ...result, expires: Date.now() + 1000 } : result
  }
  await mount()
  await openSettings()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    await click('Invite people')
    await click('Show QR')
    expect(inviteQR()).toBeTruthy()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(inviteLink()).toBeNull()
    expect(inviteQR()).toBeNull()
    expect(document.body.textContent).toContain('expired')
  } finally {
    vi.useRealTimers()
  }
})

it.each(['wrong Group', 'web address', 'device link'])(
  'rejects a mismatched invitation (%s)',
  async (mode) => {
    const issue = api.enableInvitations()
    api['groups.invite'] = async (request) => {
      const result = await issue(request)
      if (!('locator' in result)) return result
      if (mode === 'wrong Group') return { ...result, groupId: 'second' }
      return {
        ...result,
        locator:
          mode === 'web address'
            ? 'https://example.invalid/'
            : 'mousse://spaces/device#msd2_example'
      }
    }
    await mount()
    await openSettings()
    await click('Invite people')
    expect(document.body.textContent).toContain('invitation is unavailable')
    expect(inviteLink()).toBeNull()
    expect(find('Show QR')).toBeUndefined()
  }
)

it('reconciles the same operation when reopening Group info and clears the link on invalidation', async () => {
  const invite = enableInvites()
  await mount()
  await openSettings()
  await click('Invite people')
  const original = inviteLink()!.value
  await click('Done')
  await openSettings()
  await click('Invite people')
  expect(invite.mock.calls[1][0]).toEqual(invite.mock.calls[0][0])
  expect(inviteLink()?.value).toBe(original)
  await click('Show QR')
  expect(inviteQR()).toBeTruthy()
  await act(async () => {
    api.changed()
  })
  expect(inviteLink()).toBeNull()
  expect(inviteQR()).toBeNull()
  expect(find('Revoke link')).toBeUndefined()
})

async function openInvitations(name = 'Atlas') {
  await openSettings(name)
  await click('Invite people')
}

it('recovers a committed issue after a cloned list refresh without sending on refresh or reopen', async () => {
  const issue = api.enableInvitations()
  const invite = enableInvites().mockImplementationOnce(async (request) => {
    await issue(request)
    throw { code: 'timeout' }
  })
  await mount()
  await openInvitations()
  const before = useGroupsStore.getState().groups[0]
  await act(async () => useGroupsStore.getState().refresh())
  const after = useGroupsStore.getState().groups[0]
  expect(after).toEqual(before)
  expect(after).not.toBe(before)
  expect(document.body.querySelector('.group-invitation')).toBeNull()
  await openInvitations()
  expect(invite).toHaveBeenCalledTimes(1)
  expect(inviteLink()).toBeNull()
  await click('Try creating the link again')
  expect(invite.mock.calls[1][0]).toEqual(invite.mock.calls[0][0])
  expect(inviteLink()).toBeTruthy()
})

const limited = { code: 'rate_limited', canRetry: true, retryAfterMs: 1500 }

it.each(['issue', 'revoke', 'reopen revoke', 'refresh issue'])(
  'waits for manual retry of the identical rate-limited operation (%s)',
  async (mode) => {
    const invite = enableInvites()
    await mount()
    const revoke = mode.includes('revoke')
    const retry = revoke ? 'Try revoking again' : 'Try creating the link again'
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      if (!revoke) invite.mockRejectedValueOnce(limited)
      await openInvitations()
      if (revoke) {
        await click('Show QR')
        invite.mockRejectedValueOnce(limited)
        await click('Revoke link')
      }
      const attempts = revoke ? 2 : 1
      const request = structuredClone(invite.mock.calls[attempts - 1][0])
      expect(request.action).toBe(revoke ? 'invite.revoke' : 'invite.issue')
      expect(button(retry).disabled).toBe(true)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500)
      })
      if (mode === 'reopen revoke') {
        await click('Done')
        await openInvitations()
      }
      if (mode === 'refresh issue') {
        await act(async () => useGroupsStore.getState().refresh())
        await openInvitations()
      }
      expect(inviteLink()).toBeNull()
      expect(inviteQR()).toBeNull()
      expect(find('Copy link')).toBeUndefined()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(999)
      })
      expect(button(retry).disabled).toBe(true)
      await click(retry)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(button(retry).disabled).toBe(false)
      expect(invite).toHaveBeenCalledTimes(attempts)
      await click(retry)
      expect(invite).toHaveBeenCalledTimes(attempts + 1)
      expect(invite.mock.calls[attempts][0]).toEqual(request)
      if (revoke) expect(document.body.textContent).toContain('Link revoked.')
      else expect(inviteLink()).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  }
)

it('ignores a timed-out success while the same issue is awaiting manual retry', async () => {
  const gate = Promise.withResolvers<void>()
  const issue = api.enableInvitations()
  const invite = enableInvites().mockImplementationOnce(async (request) => {
    const result = await issue(request)
    await gate.promise
    return result
  })
  await mount()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    await openInvitations()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000)
      gate.resolve()
    })
    expect(inviteLink()).toBeNull()
    expect(invite).toHaveBeenCalledTimes(1)
    await click('Try creating the link again')
    expect(invite.mock.calls[1][0]).toEqual(invite.mock.calls[0][0])
    expect(inviteLink()).toBeTruthy()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps a late no-retry decision after closing and refreshing a pending revoke', async () => {
  const invite = enableInvites()
  await mount()
  await openInvitations()
  const gate = Promise.withResolvers<never>()
  invite.mockImplementationOnce(() => gate.promise)
  await click('Revoke link')
  await click('Done')
  await openInvitations()
  expect(document.body.textContent).toContain('Revoking link')
  await act(async () => {
    gate.reject({ ...limited, canRetry: false })
  })
  await act(async () => useGroupsStore.getState().refresh())
  await openInvitations()
  expect(invite).toHaveBeenCalledTimes(2)
  expect(inviteLink()).toBeNull()
  expect(find('Try revoking again')).toBeUndefined()
  expect(document.body.textContent).toContain('invitation is unavailable')
})

it('expires a rate-limited revoke at the actual link expiry before retry is available', async () => {
  const issue = api.enableInvitations()
  const invite = enableInvites().mockImplementationOnce(async (request) => {
    const result = await issue(request)
    return 'locator' in result ? { ...result, expires: Date.now() + 1000 } : result
  })
  await mount()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    await openInvitations()
    invite.mockRejectedValueOnce(limited)
    await click('Revoke link')
    await click('Done')
    await openInvitations()
    expect(button('Try revoking again').disabled).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(document.body.textContent).toContain('expired')
    expect(find('Try revoking again')).toBeUndefined()
    expect(inviteLink()).toBeNull()
    expect(invite).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it('isolates pending requests by Group, even for the same member', async () => {
  api.other.name = 'Orbit'
  const invite = enableInvites().mockRejectedValueOnce({ code: 'timeout' })
  await mount()
  await openInvitations()
  await click('Done')
  await openInvitations('Orbit')
  expect(invite.mock.calls[1][0].groupId).toBe('second')
  expect(invite.mock.calls[1][0].opId).not.toBe(invite.mock.calls[0][0].opId)
  await click('Done')
  await openInvitations()
  await click('Try creating the link again')
  expect(invite.mock.calls[2][0]).toEqual(invite.mock.calls[0][0])
})

it.each(['member', 'permission', 'profile', 'session'])(
  'retires invitation recovery after a change of %s',
  async (mode) => {
    const invite = enableInvites().mockRejectedValueOnce(limited)
    await mount()
    await openInvitations()
    await click('Done')
    if (mode === 'profile') await mount()
    else
      await act(async () => {
        const state = useGroupsStore.getState()
        if (mode === 'session') return state.connect(state.profile!, api)
        api.group.role = api.group.members[0].role = 'member'
        api.group.members[1].role = 'owner'
        if (mode === 'member') {
          api.group.myMemberId = 'jo'
          api.group.role = 'owner'
        } else {
          await state.refresh()
          api.group.membersCanInvite = true
        }
        await state.refresh()
      })
    await openInvitations()
    expect(invite).toHaveBeenCalledTimes(2)
    expect(invite.mock.calls[1][0].opId).not.toBe(invite.mock.calls[0][0].opId)
    expect(inviteLink()).toBeTruthy()
  }
)

it('shows Invite people in the Group header for owners, admins, and members only when allowed', async () => {
  enableInvites()
  await mount()
  await click('Expand Atlas')
  await click('Open #general')
  const headerInvite = () => host.querySelector('.chat-conversation-header button[aria-label="Invite people"]')
  expect(headerInvite()).toBeTruthy()
  await act(async () => {
    api.group.role = api.group.members[0].role = 'admin'
    api.group.membersCanInvite = false
    await useGroupsStore.getState().refresh()
  })
  expect(headerInvite()).toBeTruthy()
  await act(async () => {
    api.group.role = api.group.members[0].role = 'member'
    api.group.membersCanInvite = false
    await useGroupsStore.getState().refresh()
  })
  expect(headerInvite()).toBeNull()
  await act(async () => {
    api.group.membersCanInvite = true
    await useGroupsStore.getState().refresh()
  })
  expect(headerInvite()).toBeTruthy()
})

it('creates another invite link, lists earlier session invites as pending, and revokes a pending invite', async () => {
  const invite = enableInvites()
  await mount()
  await openInvitations()
  const firstOp = invite.mock.calls[0][0].opId
  const firstLink = inviteLink()!.value
  await click('New invite link')
  expect(invite).toHaveBeenCalledTimes(2)
  expect(invite.mock.calls[1][0].opId).not.toBe(firstOp)
  expect(document.body.textContent).toContain('Pending invites · 1')
  const before = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const writeText = vi.fn(async () => undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  try {
    await click('Copy pending link')
    expect(writeText).toHaveBeenCalledWith(firstLink)
  } finally {
    if (before) Object.defineProperty(navigator, 'clipboard', before)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
  await click('Revoke')
  expect(invite.mock.calls[2][0]).toMatchObject({
    action: 'invite.revoke',
    groupId: 'atlas',
    inviteId: 'example-' + firstOp
  })
  expect(document.body.textContent).not.toContain('Pending invites')
})

it.each([
  ['limit', 'no room for another invite'],
  ['access_denied', "don't have permission"],
  ['timeout', 'timed out']
])('explains invite %s failures in plain words', async (code, expected) => {
  const invite = enableInvites().mockRejectedValueOnce({ code, canRetry: code === 'timeout' })
  await mount()
  await openInvitations()
  expect(invite).toHaveBeenCalledTimes(1)
  expect(document.body.textContent).toContain(expected)
})

it('finishes a pending-invite revoke even when a new invite link starts while it is in flight', async () => {
  const issue = api.enableInvitations()
  const gate = Promise.withResolvers<void>()
  const invite = vi.fn(async (request: Parameters<typeof issue>[0]) => {
    const result = await issue(request)
    if (request.action === 'invite.revoke') await gate.promise
    return result
  })
  api['groups.invite'] = invite
  await mount()
  await openInvitations()
  const firstOp = invite.mock.calls[0][0].opId
  await click('New invite link')
  expect(document.body.textContent).toContain('Pending invites · 1')
  await click('Revoke')
  expect(document.body.textContent).toContain('Revoking…')
  await click('New invite link')
  await act(async () => {
    gate.resolve()
  })
  expect(invite.mock.calls[2][0]).toMatchObject({ action: 'invite.revoke', inviteId: 'example-' + firstOp })
  expect(document.body.textContent).not.toContain('Revoking…')
  expect(document.body.textContent).toContain('Pending invites · 1')
})

it.each([
  ['existing', 'already a member', false],
  ['already_member', 'already a member', false],
  ['forbidden', 'not allowed to join', false],
  ['not_allowed', 'not allowed to join', false],
  ['closed', 'cancelled or denied', false],
  ['hosted_not_ready', 'still getting ready', true],
  ['not_plus', 'Mousse Plus plan', true],
  ['trust_failed', 'Could not verify this server', true]
])('explains join %s failures in plain words', async (code, expected, keepsPending) => {
  const join = enableJoin(api, 'join-private')
  join['groups.join'] = async () => {
    throw { code }
  }
  await mount()
  await openJoin()
  await type('Group invitation', exampleInvite)
  await click('Review invitation')
  await click('Continue')
  await type('Display name', 'Jo')
  await click('Join')
  expect(document.body.textContent).toContain(expected)
  expect(!!useGroupsStore.getState().pendingJoin).toBe(keepsPending)
})

const dialog = () => document.body.querySelector('[role="dialog"]')
const tab = () => document.body.querySelector('[role="tab"][aria-selected="true"]')?.textContent
const valueOf = (label: string) => document.body.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)?.value

it('opens on Create, keeps what each side holds while the other is looked at, and joins from there', async () => {
  api.enableCreation()
  enableJoin(api, 'join-returning')
  await mount()
  await click('Create or Join')
  expect(tab()).toBe('Create a Group')
  await type('Group name', 'Launch')
  await click('Join a Group')
  await type('Group invitation', exampleInvite)
  await click('Create a Group')
  expect(valueOf('Group name')).toBe('Launch')
  await click('Join a Group')
  expect(valueOf('Group invitation')).toBe(exampleInvite)
  await click('Review invitation')
  await click('Continue')
  await type('Display name', 'Jo')
  await click('Join')
  expect(useGroupsStore.getState().target).toEqual(joinedTarget)
  expect(dialog()).toBeNull()
})

it.each(['its code was refused', 'its browser sign-in is still open'])('signing in to join makes no Group left at the sign-in of Create, when %s', async (how) => {
  const creation = api.enableCreation()
  creation.signedIn = false
  const port = enableJoin(api, 'join-signin')
  const create = vi.spyOn(creation, 'groups.create')
  const cancel = vi.spyOn(creation, 'groups.cancel')
  const confirm = vi.spyOn(creation, 'groups.confirm')
  await mount()
  await click('Create or Join')
  await type('Group name', 'Launch')
  await click('Create Group')
  if (how === 'its code was refused') {
    confirm.mockRejectedValueOnce(new Error())
    await type('Paste code', crypto.randomUUID())
    await click('Use code')
    expect(document.body.textContent).toContain('Sign-in unavailable')
  } else {
    confirm.mockReturnValueOnce(new Promise(() => {}))
    await click('Continue in browser')
  }
  await click('Join a Group')
  expect(cancel).toHaveBeenCalledWith({ operationId: confirm.mock.calls[0][0].operationId })
  // The name is kept, one step back.
  expect(valueOf('Group name')).toBe('Launch')
  await type('Group invitation', exampleInvite)
  await click('Review invitation')
  await click('Continue')
  // The sign-in there links this computer, so the window attaches again under the new account.
  const { profile } = useGroupsStore.getState()
  await act(async () => {
    Object.assign(creation, { signedIn: true, recoveryScope: 'signed-in' })
    Object.assign(port, { recoveryScope: 'signed-in' })
    await useGroupsStore.getState().connect(profile!, api)
  })
  expect(create).not.toHaveBeenCalled()
  expect(items()).toEqual([])
})

it('offers Join with the Group limit used up', async () => {
  const creation = api.enableCreation()
  creation.usage = async () => ({ used: 3, limit: 3 })
  enableJoin(api)
  await mount()
  await reviewInvitation()
  expect(document.body.textContent).toContain('[fd12:3456::7]:8443')
})

it.each([
  ['an invitation is read', async (port: ReturnType<typeof enableJoin>) => {
    const gate = Promise.withResolvers<void>()
    const connect = port['groups.connect']
    port['groups.connect'] = async (input) => (await gate.promise, connect(input))
    await openJoin()
    await type('Group invitation', exampleInvite)
    await click('Review invitation')
    return gate
  }],
  ['a withdrawn request is settled', async (port: ReturnType<typeof enableJoin>) => {
    const gate = Promise.withResolvers<void>()
    const cancel = port['groups.cancel']
    await openJoin()
    await type('Group invitation', exampleInvite)
    await click('Review invitation')
    await click('Continue')
    await type('Display name', 'Jo')
    await click('Join')
    port['groups.cancel'] = async (input) => (await gate.promise, cancel(input))
    await click('Cancel request')
    return gate
  }],
  ['a checked request turns out withdrawn', async (port: ReturnType<typeof enableJoin>) => {
    const gate = Promise.withResolvers<void>()
    await openJoin()
    await type('Group invitation', exampleInvite)
    await click('Review invitation')
    await click('Continue')
    await type('Display name', 'Jo')
    await click('Join')
    port['groups.status'] = async (binding) => (await gate.promise, { ...binding, state: 'cancelled' })
    await click('Check status')
    return gate
  }],
  ['a checked request turns out approved', async (port: ReturnType<typeof enableJoin>) => {
    const gate = Promise.withResolvers<void>()
    await openJoin()
    await type('Group invitation', exampleInvite)
    await click('Review invitation')
    await click('Continue')
    await type('Display name', 'Jo')
    await click('Join')
    const status = port['groups.status']
    port['groups.status'] = async (binding) => (await gate.promise, status(binding))
    await click('Check status')
    return gate
  }]
])('leaves a new Group being named alone when %s late', async (_case, start) => {
  api.enableCreation()
  const port = enableJoin(api)
  await mount()
  const gate = await start(port)
  await click('Create a Group')
  await type('Group name', 'Launch')
  const field = document.body.querySelector<HTMLInputElement>('input[aria-label="Group name"]')!
  field.focus()
  await act(async () => gate.resolve())
  expect(tab()).toBe('Create a Group')
  expect(field.value).toBe('Launch')
  expect(document.activeElement).toBe(field)
})

it.each(['Create a Group', 'Join a Group'])('withdraws a review still under way when closed from %s, and keeps nothing of it', async (from) => {
  api.enableCreation()
  const port = enableJoin(api)
  const gate = Promise.withResolvers<void>()
  const read = port['groups.connect']
  const connect = vi.spyOn(port, 'groups.connect').mockImplementationOnce(async (input) => (await gate.promise, read(input)))
  const cancel = vi.spyOn(port, 'groups.cancel')
  await mount()
  await reviewInvitation()
  await click(from)
  await click('Close')
  const [{ operationId }] = connect.mock.calls[0]
  expect(cancel.mock.calls).toEqual([[{ operationId }]])
  await act(async () => gate.resolve())
  expect(dialog()).toBeNull()
  await openJoin()
  expect(valueOf('Group invitation')).toBe('')
  expect(useGroupsStore.getState().pendingJoin).toBeNull()
})

it('opened on a waiting request, focuses none of its buttons and gives the focus back to +', async () => {
  // jsdom lays nothing out: every element that is not in a hidden part counts as visible.
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return (this.closest('[hidden]') ? [] : [{}]) as unknown as DOMRectList
  })
  try {
    enableJoin(api)
    await prepareJoin()
    await click('Join')
    await click('Close')
    button('Create or Join').focus()
    await click('Create or Join')
    expect(find('Cancel request')).toBeTruthy()
    expect(dialog()!.contains(document.activeElement)).toBe(true)
    expect(document.activeElement?.closest('button')).toBeNull()
    await click('Close')
    expect(document.activeElement).toBe(button('Create or Join'))
  } finally {
    vi.restoreAllMocks()
  }
})

it('keeps a new Group being named when joining is no longer offered', async () => {
  api.enableCreation()
  enableJoin(api)
  await mount()
  await click('Create or Join')
  await type('Group name', 'Launch')
  delete api.join
  await act(async () => useGroupsStore.getState().refresh())
  expect(document.body.querySelector('[role="tab"]')).toBeNull()
  expect(valueOf('Group name')).toBe('Launch')
})

it.each(['create', 'join'] as const)('with %s open, a helper that comes back restarts only creation', async (side) => {
  api.enableCreation()
  enableJoin(api)
  await mount()
  await click('Create or Join')
  await type('Group name', 'Launch')
  if (side === 'join') {
    await click('Join a Group')
    await type('Group invitation', exampleInvite)
  }
  // As profileGroups does when only the hosted service changed: the Groups connection stays.
  const { creation } = useGroupsStore.getState()
  await act(async () => useGroupsStore.setState({ creation: { ...creation! } }))
  if (side === 'create') return expect(dialog()).toBeNull()
  expect(tab()).toBe('Join a Group')
  expect(valueOf('Group invitation')).toBe(exampleInvite)
  // A name typed for the other connection does not carry over to this one.
  expect(valueOf('Group name')).toBe('')
})

async function reviewInvitation() {
  await openJoin()
  await type('Group invitation', exampleInvite)
  await click('Review invitation')
}

async function prepareJoin() {
  await mount()
  await reviewInvitation()
  await click('Continue')
  await type('Display name', ' Jo ')
}

const joinedTarget = { groupId: 'second', channelId: 'studio-home' }

it('reviews the private endpoint offline without sending the pasted material or contacting it', async () => {
  const port = enableJoin(api)
  const preview = vi.spyOn(port, 'groups.connect')
  const confirm = vi.spyOn(port, 'groups.confirm')
  const join = vi.spyOn(port, 'groups.join')
  api.online = () => false
  await mount()
  await openJoin()
  const field = document.body.querySelector<HTMLInputElement>('input[aria-label="Group invitation"]')!
  await type('Group invitation', 'mousse://spaces/join#' + exampleInvite)
  expect(preview).not.toHaveBeenCalled()
  await act(async () => {
    pressEnter(field, true)
    pressEnter(field)
  })
  expect(field.value).toBe('')
  expect(preview).toHaveBeenCalledOnce()
  expect(JSON.stringify(preview.mock.calls)).not.toContain(exampleInvite)
  expect(document.body.textContent).toContain('[fd12:3456::7]:8443')
  expect(document.body.textContent).toContain('ad01'.repeat(16))
  expect(document.body.textContent).toContain('server operator')
  expect(button('Continue').disabled).toBe(true)
  expect(confirm).not.toHaveBeenCalled()
  api.online = () => true
  await act(async () => useGroupsStore.getState().refresh())
  await click('Continue')
  expect(confirm).toHaveBeenCalledOnce()
  expect(find('Continue in browser')).toBeUndefined()
  expect(button('Join').disabled).toBe(true)
  expect(join).not.toHaveBeenCalled()
})

it('rejects other purposes before protected input and clears malformed or expired invitations', async () => {
  const port = enableJoin(api, 'join-expired')
  const protect = vi.spyOn(port, 'protectInput')
  const confirm = vi.spyOn(port, 'groups.confirm')
  await mount()
  await openJoin()
  for (const value of [
    'mousse-join.v1',
    'msc2_AA',
    'mousse://spaces/device#msj2_AA',
    'mousse://spaces/join#msd2_AA',
    ' ' + exampleInvite,
    exampleInvite + '?query',
    'msj2_' + 'a'.repeat(4092)
  ]) {
    await type('Group invitation', value)
    await click('Review invitation')
    expect(
      document.body.querySelector<HTMLInputElement>('input[aria-label="Group invitation"]')!.value
    ).toBe('')
  }
  expect(protect).not.toHaveBeenCalled()
  await type('Group invitation', exampleInvite)
  await click('Review invitation')
  expect(document.body.textContent).toContain('has expired')
  expect(confirm).not.toHaveBeenCalled()
})

it.each([
  { remaining: -1, accepted: false },
  { remaining: 0, accepted: false },
  { remaining: 1, accepted: true },
  { remaining: 86400000, accepted: true },
  { remaining: 86400001, accepted: false }
])(
  'reviews a Group invitation with $remaining ms left only within the strict window',
  async ({ remaining, accepted }) => {
    const port = enableJoin(api)
    const preview = port['groups.connect']
    port['groups.connect'] = async (input) => ({
      ...(await preview(input)),
      expires: Date.now() + remaining
    })
    const confirm = vi.spyOn(port, 'groups.confirm')
    const join = vi.spyOn(port, 'groups.join')
    const status = vi.spyOn(port, 'groups.status')
    await mount()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      await reviewInvitation()
      expect(!!find('Continue')).toBe(accepted)
      if (!accepted) expect(document.body.querySelector('.group-join [role="alert"]')).toBeTruthy()
      if (remaining === 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1)
        })
        expect(find('Continue')).toBeUndefined()
        expect(document.body.textContent).toContain('has expired')
      }
      expect(confirm).not.toHaveBeenCalled()
      expect(join).not.toHaveBeenCalled()
      expect(status).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  }
)

it('requires explicit hosted sign-in, cancels Back and ignores a late browser reply', async () => {
  const port = enableJoin(api, 'join-signin')
  const cancel = vi.spyOn(port, 'groups.cancel')
  const confirm = vi.spyOn(port, 'groups.confirm')
  const join = vi.spyOn(port, 'groups.join')
  await mount()
  await reviewInvitation()
  expect(document.body.textContent).toContain('Hosted by Mousse')
  expect(document.body.textContent).toContain('can also read')
  expect(confirm).not.toHaveBeenCalled()
  await click('Continue')
  expect(confirm).toHaveBeenCalledOnce()
  const gate = Promise.withResolvers<void>()
  confirm.mockImplementationOnce(async ({ operationId, candidateId }) => {
    await gate.promise
    return { state: 'ready', operationId, candidateId }
  })
  await click('Continue in browser')
  await click('Back')
  expect(cancel).toHaveBeenCalledWith({ operationId: confirm.mock.calls[0][0].operationId })
  await act(async () => {
    gate.resolve()
  })
  expect(find('Review invitation')).toBeTruthy()
  await type('Group invitation', exampleInvite)
  await click('Review invitation')
  await click('Continue')
  await type('Paste code', 'example')
  await click('Use code')
  expect(confirm.mock.calls.at(-1)![0]).toMatchObject({ decision: 'sign_in', codeHandle: 'other' })
  expect(button('Join').disabled).toBe(true)
  expect(join).not.toHaveBeenCalled()
})

it.each(['sign-in', 'different candidate'])('stops private confirmation on %s', async (mode) => {
  const port = enableJoin(api)
  port['groups.confirm'] = async ({ operationId, candidateId }) => ({
    operationId,
    candidateId: mode === 'sign-in' ? candidateId : 'other',
    state: mode === 'sign-in' ? 'sign_in' : 'ready'
  })
  const join = vi.spyOn(port, 'groups.join')
  await mount()
  await reviewInvitation()
  await click('Continue')
  expect(find('Continue in browser')).toBeUndefined()
  expect(find('Join')).toBeUndefined()
  expect(document.body.textContent).toContain('invitation is unavailable')
  expect(join).not.toHaveBeenCalled()
})

it('keeps pending approval through dismissal, then freshly opens the actual general as a member', async () => {
  const port = enableJoin(api)
  const join = vi.spyOn(port, 'groups.join')
  const status = vi.spyOn(port, 'groups.status')
  const details = vi.spyOn(api, 'groups.channels.info')
  await prepareJoin()
  await click('Join')
  const request = join.mock.calls[0][0]
  expect(request.displayName).toBe('Jo')
  expect(document.body.textContent).toContain('A74B91F32E8D')
  expect(useGroupsStore.getState().target).toBeNull()
  await click('Close')
  await openJoin()
  expect(status).not.toHaveBeenCalled()
  expect(join).toHaveBeenCalledOnce()
  await click('Check status')
  expect(status).toHaveBeenCalledWith({
    operationId: request.opId,
    candidateId: request.candidateId
  })
  expect(details).toHaveBeenCalledWith(joinedTarget)
  expect(useGroupsStore.getState().target).toEqual(joinedTarget)
  expect(useGroupsStore.getState().view?.group.role).toBe('member')
  expect(useGroupsStore.getState().pendingJoin).toBeNull()
  expect(document.body.querySelector('.group-join')).toBeNull()
})

it.each(['cancel', 'denied', 'returning'])('handles %s without another join', async (mode) => {
  const port = enableJoin(api, 'join-' + mode)
  const join = vi.spyOn(port, 'groups.join')
  const cancel = vi.spyOn(port, 'groups.cancel')
  await prepareJoin()
  await click('Join')
  if (mode === 'cancel') {
    await click('Cancel request')
    expect(cancel).toHaveBeenCalledWith({ operationId: join.mock.calls[0][0].opId })
  }
  if (mode === 'denied') expect(document.body.textContent).toContain('denied')
  expect(useGroupsStore.getState().pendingJoin).toBeNull()
  expect(useGroupsStore.getState().target).toEqual(mode === 'returning' ? joinedTarget : null)
  expect(join).toHaveBeenCalledOnce()
})

it('checks a lost reply and requires a separate retry with the frozen request', async () => {
  const port = enableJoin(api)
  const join = vi.spyOn(port, 'groups.join').mockRejectedValueOnce(new Error('raw private error'))
  vi.spyOn(port, 'groups.status').mockImplementationOnce(async (binding) => ({
    ...binding,
    state: 'retry'
  }))
  await prepareJoin()
  await click('Join')
  expect(document.body.textContent).not.toContain('raw private error')
  await click('Check status')
  expect(join).toHaveBeenCalledOnce()
  await click('Apply again')
  expect(join.mock.calls[1][0]).toBe(join.mock.calls[0][0])
  expect(document.body.textContent).toContain('Waiting for approval')
})

it.each(['candidate', 'operation', 'member', 'channel', 'roster'])(
  'does not select on a mismatched %s',
  async (mismatch) => {
    const port = enableJoin(api, 'join-returning')
    port['groups.join'] = async ({ opId, candidateId }) => ({
      state: 'existing',
      operationId: mismatch === 'operation' ? 'other' : opId,
      candidateId: mismatch === 'candidate' ? 'other' : candidateId,
      groupId: 'second',
      memberId: mismatch === 'member' ? 'mina' : 'jo',
      channelId: mismatch === 'channel' ? 'design' : 'studio-home'
    })
    await prepareJoin()
    if (mismatch === 'roster') api.other.members = api.other.members.slice(0, 1)
    await click('Join')
    expect(useGroupsStore.getState().target).toBeNull()
    expect(button('Check status').disabled).toBe(false)
  }
)

async function reattachGroups() {
  const state = useGroupsStore.getState()
  await act(async () => state.connect(state.profile!, api))
}

it.each(['lost acknowledgement', 'pending approval'])(
  'recovers the original application after trusted reattachment with %s',
  async (mode) => {
    const port = enableJoin(api)
    const submit = port['groups.join']
    const join = vi.spyOn(port, 'groups.join')
    if (mode === 'lost acknowledgement')
      join.mockImplementationOnce(async (request) => {
        await submit(request)
        throw { code: 'timeout' }
      })
    const confirm = vi.spyOn(port, 'groups.confirm')
    const status = vi.spyOn(port, 'groups.status')
    await prepareJoin()
    await click('Join')
    const saved = useGroupsStore.getState().pendingJoin!
    expect(saved.request).toBe(join.mock.calls[0][0])
    expect(saved.comparison).toBe(mode === 'pending approval' ? 'A74B91F32E8D' : undefined)
    await click('Close')
    await reattachGroups()
    await openJoin()
    expect(useGroupsStore.getState().pendingJoin).toBe(saved)
    if (saved.comparison) expect(document.body.textContent).toContain(saved.comparison)
    expect(status).not.toHaveBeenCalled()
    await click('Check status')
    expect(status).toHaveBeenCalledWith({
      operationId: saved.request.opId,
      candidateId: saved.request.candidateId
    })
    expect(join).toHaveBeenCalledOnce()
    expect(confirm).toHaveBeenCalledOnce()
    expect(useGroupsStore.getState().target).toEqual(joinedTarget)
    expect(useGroupsStore.getState().pendingJoin).toBeNull()
  }
)

it('retires an outstanding status reply while keeping cancellation available on reattachment', async () => {
  const port = enableJoin(api)
  const gate = Promise.withResolvers<void>()
  const lookup = port['groups.status']
  const status = vi.spyOn(port, 'groups.status').mockImplementationOnce(async (binding) => {
    const receipt = await lookup(binding)
    await gate.promise
    return receipt
  })
  const cancel = vi.spyOn(port, 'groups.cancel')
  await prepareJoin()
  await click('Join')
  await click('Check status')
  const saved = useGroupsStore.getState().pendingJoin!
  await reattachGroups()
  expect(document.body.querySelector('.group-join')).toBeNull()
  await openJoin()
  await act(async () => {
    gate.resolve()
  })
  expect(useGroupsStore.getState().target).toBeNull()
  expect(useGroupsStore.getState().pendingJoin).toBe(saved)
  expect(status).toHaveBeenCalledOnce()
  expect(cancel).not.toHaveBeenCalled()
  await click('Cancel request')
  expect(cancel).toHaveBeenCalledWith({ operationId: saved.request.opId })
  expect(useGroupsStore.getState().pendingJoin).toBeNull()
})

it('lets an approval win a failed withdrawal without another submission', async () => {
  const port = enableJoin(api)
  const join = vi.spyOn(port, 'groups.join')
  const lookup = port['groups.status']
  const status = vi.spyOn(port, 'groups.status')
  const cancel = vi.spyOn(port, 'groups.cancel').mockImplementationOnce(async ({ operationId }) => {
    await lookup({ operationId, candidateId: join.mock.calls[0][0].candidateId })
    throw { code: 'access_denied' }
  })
  await prepareJoin()
  await click('Join')
  const [request] = join.mock.calls[0]
  await click('Cancel request')
  expect(cancel).toHaveBeenCalledWith({ operationId: request.opId })
  expect(document.body.textContent).toContain('Cancellation is unconfirmed')
  expect(document.body.textContent).not.toContain('was denied')
  expect(useGroupsStore.getState().pendingJoin?.request).toBe(request)
  await click('Close')
  await reattachGroups()
  await openJoin()
  expect(status).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('Cancellation is unconfirmed')
  await click('Check status')
  expect(status).toHaveBeenCalledWith({
    operationId: request.opId,
    candidateId: request.candidateId
  })
  expect(join).toHaveBeenCalledOnce()
  expect(useGroupsStore.getState().target).toEqual(joinedTarget)
  expect(useGroupsStore.getState().pendingJoin).toBeNull()
})

it.each(['valid', 'expired'])(
  'releases a withdrawn, unsent request on authoritative status (%s)',
  async (mode) => {
    const port = enableJoin(api)
    const join = vi.spyOn(port, 'groups.join').mockRejectedValueOnce({ code: 'timeout' })
    vi.spyOn(port, 'groups.cancel').mockRejectedValueOnce({ code: 'access_denied' })
    const status = vi
      .spyOn(port, 'groups.status')
      .mockImplementationOnce(async (binding) => ({ ...binding, state: 'retry' }))
    await prepareJoin()
    await click('Join')
    await click('Cancel request')
    const [request] = join.mock.calls[0]
    expect(useGroupsStore.getState().pendingJoin?.request).toBe(request)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      if (mode === 'expired') vi.setSystemTime(useGroupsStore.getState().pendingJoin!.expires + 1)
      await click('Check status')
      expect(status).toHaveBeenCalledWith({
        operationId: request.opId,
        candidateId: request.candidateId
      })
      expect(useGroupsStore.getState().pendingJoin).toBeNull()
      expect(document.body.textContent).not.toContain('was denied')
      expect(document.body.querySelector('.group-join')).toBeNull()
      await openJoin()
      expect(document.body.querySelector('input[aria-label="Group invitation"]')).toBeTruthy()
      expect(join).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  }
)

it('keeps an uncertain withdrawal through a mismatched acknowledgement and a failed status check', async () => {
  const port = enableJoin(api)
  const join = vi.spyOn(port, 'groups.join').mockRejectedValueOnce({ code: 'timeout' })
  vi.spyOn(port, 'groups.cancel').mockResolvedValueOnce({
    state: 'cancelled',
    operationId: 'another'
  })
  const status = vi
    .spyOn(port, 'groups.status')
    .mockRejectedValueOnce({ code: 'timeout' })
    .mockRejectedValueOnce({ code: 'access_denied' })
  await prepareJoin()
  await click('Join')
  await click('Cancel request')
  await click('Check status')
  expect(find('Apply again')).toBeUndefined()
  expect(useGroupsStore.getState().pendingJoin?.request).toBe(join.mock.calls[0][0])
  await click('Check status')
  expect(status).toHaveBeenCalledTimes(2)
  expect(join).toHaveBeenCalledOnce()
  expect(document.body.textContent).toContain('was denied')
  expect(useGroupsStore.getState().pendingJoin).toBeNull()
})

it('rejects a contradictory unsent result after approval was requested', async () => {
  const port = enableJoin(api)
  const join = vi.spyOn(port, 'groups.join')
  vi.spyOn(port, 'groups.cancel').mockRejectedValueOnce({ code: 'access_denied' })
  vi.spyOn(port, 'groups.status').mockImplementationOnce(async (binding) => ({
    ...binding,
    state: 'retry'
  }))
  await prepareJoin()
  await click('Join')
  await click('Cancel request')
  await click('Check status')
  expect(useGroupsStore.getState().pendingJoin?.request).toBe(join.mock.calls[0][0])
  expect(find('Apply again')).toBeUndefined()
  await click('Check status')
  expect(useGroupsStore.getState().target).toEqual(joinedTarget)
  expect(join).toHaveBeenCalledOnce()
})

async function delayedWithdrawal() {
  const port = enableJoin(api)
  const gate = Promise.withResolvers<void>()
  const withdraw = port['groups.cancel']
  const cancel = vi.spyOn(port, 'groups.cancel').mockImplementationOnce(async (input) => {
    await gate.promise
    return withdraw(input)
  })
  const join = vi.spyOn(port, 'groups.join')
  await prepareJoin()
  await click('Join')
  await click('Cancel request')
  expect(cancel).toHaveBeenCalledWith({ operationId: join.mock.calls[0][0].opId })
  return {
    port,
    join,
    cancel,
    acknowledge: async () =>
      act(async () => {
        gate.resolve()
      })
  }
}

it.each([
  { reattach: false, first: 'pending' },
  { reattach: true, first: 'pending' },
  { reattach: false, first: 'cancelled' },
  { reattach: true, first: 'cancelled' }
])(
  'retires the comparison when $first arrives first after reopening (reattach $reattach)',
  async ({ reattach, first }) => {
    const { port, join, cancel, acknowledge } = await delayedWithdrawal()
    const gate = Promise.withResolvers<void>()
    const status = vi.spyOn(port, 'groups.status').mockImplementationOnce(async (binding) => {
      await gate.promise
      return {
        ...binding,
        state: 'pending',
        comparison: 'A74B91F32E8D',
        expires: Date.now() + 10000
      }
    })
    await click('Close')
    if (reattach) await reattachGroups()
    await openJoin()
    await click('Check status')
    expect(status).toHaveBeenCalledOnce()
    if (first === 'pending') {
      await act(async () => {
        gate.resolve()
      })
      expect(document.body.textContent).toContain('A74B91F32E8D')
    }
    await acknowledge()
    expect(document.body.querySelector('.group-join')).toBeNull()
    expect(useGroupsStore.getState().pendingJoin).toBeNull()
    await openJoin()
    if (first === 'cancelled')
      await act(async () => {
        gate.resolve()
      })
    expect(document.body.querySelector('input[aria-label="Group invitation"]')).toBeTruthy()
    expect(document.body.textContent).not.toContain('A74B91F32E8D')
    expect(useGroupsStore.getState().pendingJoin).toBeNull()
    expect(useGroupsStore.getState().target).toBeNull()
    expect(join).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
  }
)

it('keeps the application at the cancellation deadline and settles a later confirmation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const { acknowledge, join } = await delayedWithdrawal()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000)
    })
    expect(document.body.textContent).toContain('Cancellation is unconfirmed')
    expect(useGroupsStore.getState().pendingJoin?.request).toBe(join.mock.calls[0][0])
    expect(button('Check status').disabled).toBe(false)
    await acknowledge()
    expect(useGroupsStore.getState().pendingJoin).toBeNull()
    expect(document.body.querySelector('.group-join')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('fences a held membership read when cancellation wins and leaves the selected chat alone', async () => {
  const { acknowledge } = await delayedWithdrawal()
  await click('Close')
  await act(async () => useChatsStore.getState().openGroup('atlas', 'design'))
  const gate = Promise.withResolvers<void>()
  const read = api['groups.channels.info']
  const detail = vi.spyOn(api, 'groups.channels.info').mockImplementationOnce(async (input) => {
    const result = await read(input)
    await gate.promise
    return result
  })
  await openJoin()
  await click('Check status')
  expect(detail).toHaveBeenCalledWith(joinedTarget)
  await acknowledge()
  await act(async () => {
    gate.resolve()
  })
  expect(document.body.querySelector('.group-join')).toBeNull()
  expect(useGroupsStore.getState().pendingJoin).toBeNull()
  expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'design' })
})

it.each(['same account', 'new scope'])(
  'does not apply an older cancellation to a new application (%s)',
  async (mode) => {
    const { port, join, acknowledge } = await delayedWithdrawal()
    if (mode === 'new scope') {
      await click('Close')
      Object.assign(port, { recoveryScope: 'another-account' })
      await reattachGroups()
    } else {
      vi.spyOn(port, 'groups.status').mockImplementationOnce(async (binding) => ({
        ...binding,
        state: 'cancelled'
      }))
      await click('Close')
      await openJoin()
      await click('Check status')
    }
    await reviewInvitation()
    await click('Continue')
    await type('Display name', 'Jo')
    await click('Join')
    expect(join.mock.calls[1][0].opId).not.toBe(join.mock.calls[0][0].opId)
    await acknowledge()
    expect(useGroupsStore.getState().pendingJoin?.request).toBe(join.mock.calls[1][0])
    expect(document.body.textContent).toContain('Waiting for approval')
  }
)

it('keeps overlapping waits independent when a pending status arrives before cancellation is available', async () => {
  const port = enableJoin(api)
  const status = vi
    .spyOn(port, 'groups.status')
    .mockRejectedValueOnce(limited)
    .mockImplementationOnce(async (binding) => ({
      ...binding,
      state: 'pending',
      comparison: 'A74B91F32E8D',
      expires: Date.now() + 60000
    }))
  const cancel = vi
    .spyOn(port, 'groups.cancel')
    .mockRejectedValueOnce({ ...limited, retryAfterMs: 3000 })
  await prepareJoin()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const tick = async (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  try {
    await click('Join')
    await click('Check status')
    await tick(500)
    await click('Cancel request')
    expect(button('Check status').disabled).toBe(true)
    expect(button('Cancel request').disabled).toBe(true)
    await tick(1000)
    expect(button('Check status').disabled).toBe(false)
    expect(status).toHaveBeenCalledOnce()
    await click('Check status')
    expect(document.body.textContent).toContain('Waiting for approval')
    expect(document.body.textContent).toContain('Try cancelling after')
    await tick(1999)
    expect(button('Cancel request').disabled).toBe(true)
    await tick(1)
    expect(button('Cancel request').disabled).toBe(false)
    expect(cancel).toHaveBeenCalledOnce()
    expect(status).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it('applies a delayed cancellation limit only to the same application, even after dismissal', async () => {
  const port = enableJoin(api)
  const gate = Promise.withResolvers<never>()
  const cancel = vi.spyOn(port, 'groups.cancel').mockImplementationOnce(() => gate.promise)
  await prepareJoin()
  await click('Join')
  await click('Cancel request')
  await click('Close')
  await act(async () => {
    gate.reject({ ...limited, retryAfterMs: 30000 })
  })
  await openJoin()
  expect(button('Cancel request').disabled).toBe(true)
  expect(button('Check status').disabled).toBe(false)
  await click('Close')
  Object.assign(port, { recoveryScope: 'new-account' })
  await reattachGroups()
  await reviewInvitation()
  await click('Continue')
  await type('Display name', 'Jo')
  await click('Join')
  expect(button('Cancel request').disabled).toBe(false)
  expect(cancel).toHaveBeenCalledOnce()
})

it('does not shorten the status retry delay when reattaching', async () => {
  const port = enableJoin(api)
  const status = vi.spyOn(port, 'groups.status').mockRejectedValueOnce(limited)
  await prepareJoin()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    await click('Join')
    await click('Check status')
    await click('Close')
    await reattachGroups()
    await openJoin()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(limited.retryAfterMs - 1)
    })
    expect(button('Check status').disabled).toBe(true)
    expect(button('Cancel request').disabled).toBe(false)
    expect(document.body.textContent).toContain('Check status after')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(status).toHaveBeenCalledOnce()
    expect(button('Check status').disabled).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  'profile',
  'session',
  'applicant',
  'scope rotation',
  'disconnect',
  'capability',
  'navigation',
  'close'
])('fences late admission after %s', async (mode) => {
  const port = enableJoin(api)
  const gate = Promise.withResolvers<void>()
  const lookup = port['groups.status']
  port['groups.status'] = async (binding) => {
    await gate.promise
    return lookup(binding)
  }
  await prepareJoin()
  await click('Join')
  await click('Check status')
  expect(button('Check status').disabled).toBe(true)
  if (mode === 'close') await click('Close')
  await act(async () => {
    const state = useGroupsStore.getState()
    if (mode === 'profile') useChatsStore.getState().activate('different')
    if (mode === 'session') await state.connect(state.profile!, { ...api })
    if (mode === 'applicant') {
      api.join = { ...port }
      await state.connect(state.profile!, api)
    }
    if (mode === 'scope rotation') {
      Object.assign(port, { recoveryScope: 'another-account' })
      await state.connect(state.profile!, api)
    }
    if (mode === 'disconnect') {
      await state.connect(state.profile!, null)
      await state.connect(state.profile!, api)
    }
    if (mode === 'capability') {
      delete api.join
      await state.refresh()
    }
    if (mode === 'navigation') await useChatsStore.getState().openGroup('atlas', 'design')
    gate.resolve()
  })
  expect(useGroupsStore.getState().target).toEqual(
    mode === 'navigation' ? { groupId: 'atlas', channelId: 'design' } : null
  )
  if (mode === 'navigation' || mode === 'close')
    expect(useGroupsStore.getState().pendingJoin).toBeTruthy()
  else {
    expect(useGroupsStore.getState().pendingJoin).toBeNull()
    expect(document.body.querySelector('.group-join')).toBeNull()
  }
  if (mode === 'capability') expect(find('Create or Join')).toBeUndefined()
})

it('bounds receipt verification and ignores a late general detail until a fresh check', async () => {
  enableJoin(api, 'join-returning')
  const gate = Promise.withResolvers<void>()
  const read = api['groups.channels.info']
  vi.spyOn(api, 'groups.channels.info').mockImplementationOnce(async (input) => {
    await gate.promise
    return read(input)
  })
  await prepareJoin()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await click('Join')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000)
    })
    expect(button('Check status').disabled).toBe(false)
    await act(async () => {
      gate.resolve()
    })
    expect(useGroupsStore.getState().target).toBeNull()
    await click('Check status')
    expect(useGroupsStore.getState().target).toEqual(joinedTarget)
  } finally {
    vi.useRealTimers()
  }
})

it('offers a version 2 client exactly the edits it advertised, and saves them through it', async () => {
  const { request, invite } = profileClient([
    ...GROUP_CHAT_METHODS,
    'groups.channels.create',
    'groups.channels.update',
    'groups.permissions',
    'groups.invite'
  ])
  await mount('profile')
  await click('Expand Atlas')
  await click('Add channel')
  await type('Channel name', 'Launch')
  await click('Jo')
  await click('Create channel')
  expect(request).toHaveBeenCalledWith(
    'groups.channels.create',
    expect.objectContaining({ groupId: 'atlas', name: 'Launch', memberIds: ['mina', 'jo'], botIds: [] })
  )
  await openSettings()
  // Rename, retention and removals are not offered by the client.
  for (const label of ['Group name', 'Retention days']) expect(document.body.querySelector(`input[aria-label="${label}"]`)).toBeNull()
  expect(find('Remove Jo')).toBeUndefined()
  const before = api.group.membersCanAddChannels
  await click('Members can add channels')
  expect(request).toHaveBeenCalledWith(
    'groups.permissions',
    expect.objectContaining({ groupId: 'atlas', membersCanAddChannels: !before })
  )
  await openSettings()
  await click('Invite people')
  expect(invite).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'invite.issue', purpose: 'member' }))
  expect(inviteLink()).toBeTruthy()
  await click('Revoke link')
  expect(invite).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'invite.revoke', groupId: 'atlas' }))
  await act(async () => useGroupsStore.getState().show(null))
  await click('Open #design')
  await click('Channel info')
  expect(find('Manage access')).toBeTruthy()
  // Posting and mute stay read-only text.
  expect(host.querySelectorAll('[role="switch"]')).toHaveLength(0)
})

it('hides every edit a version 2 client did not advertise', async () => {
  profileClient([...GROUP_CHAT_METHODS, 'groups.permissions'])
  await mount('profile')
  await click('Expand Atlas')
  expect(find('Add channel')).toBeUndefined()
  await openSettings()
  expect(find('Invite people')).toBeUndefined()
  expect(host.querySelectorAll('[role="switch"]')).toHaveLength(2)
  await act(async () => useGroupsStore.getState().show('create'))
  expect(useGroupsStore.getState().panel).toBe('group')
})

const lost = () => Object.assign(new Error(), { code: 'unavailable' })
it('reads a lost channel edit back under the same opId and never re-issues it with a new one', async () => {
  const create = vi.spyOn(api, 'groups.channels.create')
  create.mockRejectedValueOnce(lost())
  const { status } = profileClient([...GROUP_CHAT_METHODS, 'groups.channels.create', 'groups.commands.status'])
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #general')
  const view = useGroupsStore.getState().view!
  const change = { kind: 'create', name: 'Launch', memberIds: [view.group.myMemberId], botIds: [] } as const
  await act(async () => useGroupsStore.getState().save(view, change))
  expect(create).toHaveBeenCalledOnce()
  const opId = create.mock.calls[0][0].opId
  // The lost reply is read back right away under the same opId.
  expect(status).toHaveBeenLastCalledWith({ groupId: 'atlas', opId })
  // The retry checks status first; the receipt settles it without sending the edit again.
  status.mockImplementationOnce(async (input) => ({ opId: input.opId, state: 'committed', result: { revision: '9', channelId: 'design' } }))
  await click('Open #general')
  await act(async () => useGroupsStore.getState().save(useGroupsStore.getState().view!, change))
  expect(status).toHaveBeenLastCalledWith({ groupId: 'atlas', opId })
  expect(create).toHaveBeenCalledOnce()
  expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'design' })
})

it('resends an edit the journal never saw under its original opId and revision', async () => {
  const create = vi.spyOn(api, 'groups.channels.create')
  create.mockRejectedValueOnce(lost())
  profileClient([...GROUP_CHAT_METHODS, 'groups.channels.create', 'groups.commands.status'])
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #general')
  const view = useGroupsStore.getState().view!
  const change = { kind: 'create', name: 'Launch', memberIds: [view.group.myMemberId], botIds: [] } as const
  await act(async () => useGroupsStore.getState().save(view, change))
  await click('Open #general')
  await act(async () => useGroupsStore.getState().save(useGroupsStore.getState().view!, change))
  expect(create).toHaveBeenCalledTimes(2)
  expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0])
})

it('offers a hosted Group invitations and non-advertised hosted edits stay off in a profile that has both', async () => {
  profileClient([...GROUP_CHAT_METHODS, 'groups.channels.create', 'groups.channels.update', 'groups.permissions', 'groups.invite'], ['second'])
  await mount('profile')
  await click('Expand Atlas')
  expect(find('Add channel')).toBeTruthy()
  const hosted = host.querySelectorAll('nav.groups-tree section')[1]!
  await act(async () => hosted.querySelector<HTMLButtonElement>('button[aria-label^="Expand"]')!.click())
  expect(hosted.querySelectorAll('.group-link').length).toBeGreaterThan(1)
  expect([...hosted.querySelectorAll('button')].some((b) => b.textContent?.includes('Add channel'))).toBe(false)
  // Both are named Atlas here.
  await act(async () => hosted.querySelector<HTMLButtonElement>('button[aria-label^="Group menu for"]')!.click())
  await act(async () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === 'Group settings')!.click())
  expect(useGroupsStore.getState().target?.groupId).toBe('second')
  expect(find('Invite people')).toBeTruthy()
  expect(host.querySelectorAll('[role="switch"]')).toHaveLength(0)
  await act(async () => useGroupsStore.getState().show('create'))
  expect(useGroupsStore.getState().panel).toBe('group')
})

it('keeps each lost edit under its own opId while other edits are saved', async () => {
  const create = vi.spyOn(api, 'groups.channels.create')
  create.mockRejectedValueOnce(lost())
  const { status, request } = profileClient([...GROUP_CHAT_METHODS, 'groups.channels.create', 'groups.permissions', 'groups.commands.status'])
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #general')
  const view = useGroupsStore.getState().view!
  const a = { kind: 'create', name: 'Launch', memberIds: [view.group.myMemberId], botIds: [] } as const
  await act(async () => useGroupsStore.getState().save(view, a))
  const opA = create.mock.calls[0][0].opId
  // Edit B is lost too, then edit B settles; A's pending opId survives both.
  const permissions = vi.spyOn(api, 'groups.permissions').mockRejectedValueOnce(lost())
  await click('Open #general')
  const b = { kind: 'permissions', membersCanAddChannels: true, membersCanInvite: true } as const
  await act(async () => useGroupsStore.getState().save(useGroupsStore.getState().view!, b))
  await click('Open #general')
  await act(async () => useGroupsStore.getState().save(useGroupsStore.getState().view!, b))
  const opB = permissions.mock.calls[0][0].opId
  expect(opB).not.toBe(opA)
  status.mockImplementationOnce(async (input) => ({ opId: input.opId, state: 'committed', result: { revision: '9', channelId: 'design' } }))
  await click('Open #general')
  await act(async () => useGroupsStore.getState().save(useGroupsStore.getState().view!, a))
  expect(status).toHaveBeenLastCalledWith({ groupId: 'atlas', opId: opA })
  expect(create).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledWith('groups.permissions', expect.objectContaining({ opId: opB }))
})

it('retries a lost Group-wide edit from another channel by reading its original receipt first', async () => {
  const create = vi.spyOn(api, 'groups.channels.create')
  create.mockRejectedValueOnce(lost())
  const { status } = profileClient([...GROUP_CHAT_METHODS, 'groups.channels.create', 'groups.commands.status'])
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #general')
  const view = useGroupsStore.getState().view!
  const change = { kind: 'create', name: 'Launch', memberIds: [view.group.myMemberId], botIds: [] } as const
  await act(async () => useGroupsStore.getState().save(view, change))
  const opId = create.mock.calls[0][0].opId
  status.mockImplementationOnce(async (input) => ({ opId: input.opId, state: 'committed', result: { revision: '9', channelId: 'design' } }))
  await click('Open #design')
  await act(async () => useGroupsStore.getState().save(useGroupsStore.getState().view!, change))
  expect(status).toHaveBeenLastCalledWith({ groupId: 'atlas', opId })
  expect(create).toHaveBeenCalledOnce()
})

it('opens the channel editor on the first Add channel click after the invitation dialog closes', async () => {
  profileClient([...GROUP_CHAT_METHODS, 'groups.channels.create', 'groups.invite'])
  await mount('profile')
  await click('Expand Atlas')
  await openSettings()
  await click('Invite people')
  expect(inviteLink()).toBeTruthy()
  // Like the real server: issuing and revoking an invitation each commit a new Group revision.
  await click('Revoke link')
  api.group.revision = String(BigInt(api.group.revision) + 2n)
  await click('Close')
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  await click('Add channel')
  expect(document.body.querySelector('input[aria-label="Channel name"]')).toBeTruthy()
})

const approvals = [...GROUP_CHAT_METHODS, 'groups.pending.list', 'groups.pending.decide', 'groups.commands.status']
it('shows an owner or admin who is waiting to join, and approves with an operation ID', async () => {
  const { request, pending, decide } = profileClient(approvals)
  await mount('profile')
  // One click on the count shows them.
  await click('1 join request in Atlas')
  expect(document.body.querySelector('[data-section="people"]')!.hasAttribute('hidden')).toBe(false)
  expect(host.textContent).toContain('Join requests · 1')
  expect(host.textContent).toContain('Code abcd 1234 ef56')
  pending.mockResolvedValue({ groupId: 'atlas', requests: [] })
  await click('Approve Sam')
  expect(decide).toHaveBeenCalledWith(
    expect.objectContaining({ groupId: 'atlas', requestId: joinRequest.requestId, approve: true, opId: expect.stringMatching(/^[a-f0-9]{32}$/) })
  )
  expect(host.textContent).not.toContain('Join requests')
  expect(host.querySelector('[aria-label="1 join request"]')).toBeNull()
  expect(request).not.toHaveBeenCalledWith('groups.commands.status', expect.anything())
})

it('reads a lost decision back from the journal instead of deciding again', async () => {
  const { decide, status } = profileClient(approvals)
  decide.mockRejectedValueOnce(Object.assign(new Error(), { code: 'unavailable' }))
  status.mockImplementationOnce(async (input) => ({ opId: input.opId, state: 'committed', result: { revision: '2' } }))
  await mount('profile')
  await openSettings()
  await click('Deny Sam')
  expect(decide).toHaveBeenCalledTimes(1)
  expect(status).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'atlas', opId: decide.mock.calls[0][0] && (decide.mock.calls[0][0] as { opId: string }).opId }))
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it('says when a decision did not land, and offers no approvals to members or without the client', async () => {
  const first = profileClient(approvals)
  first.decide.mockRejectedValueOnce(Object.assign(new Error(), { code: 'unavailable' }))
  await mount('profile')
  await openSettings()
  await click('Approve Sam')
  expect(host.textContent).toContain('Could not save the decision. Try again.')
  expect(button('Approve Sam').disabled).toBe(false)
  act(() => root.render(null))

  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  const member = profileClient(approvals)
  await mount('profile')
  await openSettings()
  expect(host.textContent).not.toContain('Join requests')
  expect(member.pending).not.toHaveBeenCalledWith(expect.objectContaining({ groupId: 'atlas' }))
})

it('reads join requests of a hosted Group when the client advertises approvals', async () => {
  const { pending } = profileClient(approvals, ['second'])
  await mount('profile')
  expect(pending).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'atlas' }))
  expect(pending).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'second' }))
})

it('offers no approvals when the client does not advertise them', async () => {
  const { pending } = profileClient([...GROUP_CHAT_METHODS, 'groups.pending.list'])
  await mount('profile')
  await openSettings()
  expect(host.textContent).not.toContain('Join requests')
  expect(pending).not.toHaveBeenCalled()
  expect(host.querySelector('[aria-label="1 join request"]')).toBeNull()
})

it('reads the original decision back before writing anything when both its reply and its status were lost', async () => {
  const { decide, status } = profileClient(approvals)
  decide.mockRejectedValueOnce(lost())
  status.mockRejectedValueOnce(lost())
  await mount('profile')
  await openSettings()
  await click('Approve Sam')
  expect(host.textContent).toContain('Could not save the decision. Try again.')
  const opId = (decide.mock.calls[0][0] as { opId: string }).opId
  status.mockImplementationOnce(async (input) => ({ opId: input.opId, state: 'committed', result: { revision: '2' } }))
  await click('Approve Sam')
  expect(status).toHaveBeenLastCalledWith({ groupId: 'atlas', opId })
  expect(decide).toHaveBeenCalledOnce()
})

it('reads the Group again after every decision, and keeps the row busy through a list refresh', async () => {
  const { decide, request, pending } = profileClient(approvals)
  let land!: () => void
  decide.mockImplementationOnce(() => new Promise((resolve) => (land = () => resolve({ revision: '2' }))))
  await mount('profile')
  await openSettings()
  await act(async () => {
    button('Deny Sam').click()
  })
  // A refresh while the decision is in flight keeps its row busy.
  await act(async () => useGroupsStore.getState().loadRequests('atlas'))
  expect(button('Deny Sam').disabled).toBe(true)
  expect(button('Approve Sam').disabled).toBe(true)
  const before = request.mock.calls.filter(([m]) => m === 'groups.info').length
  pending.mockResolvedValue({ groupId: 'atlas', requests: [] })
  await act(async () => land())
  // A denial also changes the revision: the Group is read again.
  expect(request.mock.calls.filter(([m]) => m === 'groups.info').length).toBeGreaterThan(before)
})

it('moves focus to the next request when a row goes, and to the panel title after the last', async () => {
  const two = [joinRequest, { ...joinRequest, requestId: 'l'.repeat(32), displayName: 'Lee' }]
  const { pending } = profileClient(approvals)
  pending.mockImplementation(async (input: { groupId: string }) => ({ groupId: input.groupId, requests: input.groupId === 'atlas' ? two : [] }))
  await mount('profile')
  await click('2 join requests in Atlas')
  two.shift()
  await click('Approve Sam')
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Deny Lee')
  two.shift()
  await click('Deny Lee')
  expect(document.activeElement?.tagName).toBe('H2')
})

it('reads the latest decision’s receipt after switching from a lost approve to a lost deny', async () => {
  const { decide, status } = profileClient(approvals)
  decide.mockRejectedValueOnce(lost())
  await mount('profile')
  await openSettings()
  await click('Approve Sam')
  // Status proved Approve never landed (unknown_operation). Deny is a new decision, and its reply is lost too.
  decide.mockRejectedValueOnce(lost())
  status
    .mockRejectedValueOnce(Object.assign(new Error(), { code: 'unknown_operation' }))
    .mockRejectedValueOnce(lost())
  await click('Deny Sam')
  const deny = decide.mock.calls[1][0] as { opId: string; approve: boolean }
  expect(deny.approve).toBe(false)
  expect(deny.opId).not.toBe((decide.mock.calls[0][0] as { opId: string }).opId)
  // The lost Deny is read back under Deny's own opId, not the old Approve.
  expect(status).toHaveBeenLastCalledWith({ groupId: 'atlas', opId: deny.opId })
  status.mockImplementationOnce(async (input) => ({ opId: input.opId, state: 'committed', result: { revision: '2' } }))
  await click('Deny Sam')
  expect(status).toHaveBeenLastCalledWith({ groupId: 'atlas', opId: deny.opId })
  expect(decide).toHaveBeenCalledTimes(2)
})

it('keeps every request busy until a pending decision settles, even when a refresh leaves its row out', async () => {
  const two = [joinRequest, { ...joinRequest, requestId: 'l'.repeat(32), displayName: 'Lee' }]
  const { decide, pending } = profileClient(approvals)
  pending.mockImplementation(async (input: { groupId: string }) => ({ groupId: input.groupId, requests: input.groupId === 'atlas' ? two : [] }))
  let land!: () => void
  decide.mockImplementationOnce(() => new Promise((resolve) => (land = () => resolve({ revision: '2' }))))
  await mount('profile')
  await openSettings()
  await act(async () => {
    button('Approve Sam').click()
  })
  two.shift()
  await act(async () => useGroupsStore.getState().loadRequests('atlas'))
  expect(button('Approve Lee').disabled).toBe(true)
  await act(async () => land())
  expect(button('Approve Lee').disabled).toBe(false)
})

it('keeps decisions disabled through a failed and then a successful refresh until the write settles', async () => {
  const two = [joinRequest, { ...joinRequest, requestId: 'l'.repeat(32), displayName: 'Lee' }]
  const { decide, pending } = profileClient(approvals)
  pending.mockImplementation(async (input: { groupId: string }) => ({ groupId: input.groupId, requests: input.groupId === 'atlas' ? two : [] }))
  let land!: () => void
  decide.mockImplementationOnce(() => new Promise((resolve) => (land = () => resolve({ revision: '2' }))))
  await mount('profile')
  await openSettings()
  await act(async () => {
    button('Approve Sam').click()
  })
  pending.mockRejectedValueOnce(lost())
  await act(async () => useGroupsStore.getState().loadRequests('atlas'))
  await act(async () => useGroupsStore.getState().loadRequests('atlas'))
  expect(button('Approve Lee').disabled).toBe(true)
  expect(button('Deny Sam').disabled).toBe(true)
  two.shift()
  await act(async () => land())
  expect(button('Approve Lee').disabled).toBe(false)
})

it('offers your own server only when the client can pair with it, and sends the link and code together once', async () => {
  const port = await startCreation()
  const protect = vi.spyOn(port, 'protectInput')
  await click('selfhost your spaces')
  await type('Setup link', 'mousse:setup/abc')
  await type('Setup code', '123456')
  await click('Review server')
  expect(protect).toHaveBeenCalledExactlyOnceWith('mousse:setup/abc 123456')
  expect(document.body.querySelector<HTMLInputElement>('input[aria-label="Setup code"]')).toBeNull()
})

it('keeps the reviewed server while pairing is still finishing, and asks to connect again', async () => {
  const port = await startCreation()
  port['groups.confirm'] = async () => ({ state: 'failed', errorCode: 'pairing_pending' })
  await click('selfhost your spaces')
  await type('Setup link', crypto.randomUUID())
  await type('Setup code', '123456')
  await click('Review server')
  await click('Connect')
  expect(document.body.textContent).toContain('still finishing pairing')
  expect(button('Connect')).toBeTruthy()
})

it('returns to the link with a clear message when the setup code is refused', async () => {
  const port = await startCreation()
  port['groups.confirm'] = async () => ({ state: 'failed', errorCode: 'pairing_failed' })
  await click('selfhost your spaces')
  await type('Setup link', crypto.randomUUID())
  await type('Setup code', '000000')
  await click('Review server')
  await click('Connect')
  expect(document.body.textContent).toContain('The setup code was not accepted')
  expect(button('Review server')).toBeTruthy()
})

const newServer = { host: 'groups.example', fingerprint: 'ab'.repeat(32), network: 'private' as const, expires: Date.now() + 3600e3 }
function joinNewServer(trust: 'new' | 'changed' = 'new') {
  const port = enableJoin(api)
  port['groups.connect'] = async () => ({
    kind: 'standalone', candidateId: 'c1', expires: Date.now() + 3600e3, host: newServer.host, fingerprint: newServer.fingerprint, trust
  })
  const confirm = vi.fn(async (input: Parameters<typeof port['groups.confirm']>[0]) => {
    const { operationId, candidateId, decision } = input
    return decision === 'connect'
      ? { operationId, candidateId, state: 'trust' as const, server: newServer }
      : { operationId, candidateId, state: 'ready' as const }
  })
  port['groups.confirm'] = confirm
  return { port, confirm }
}

it('trusts a new private server only from what it answered, and then goes on to the name', async () => {
  const { confirm } = joinNewServer()
  await mount()
  await reviewInvitation()
  expect(document.body.textContent).toContain('You haven’t used this server before')
  expect(find('Trust server')).toBeUndefined()
  await click('Continue')
  expect(document.body.textContent).toContain('Trust this server?')
  expect(document.body.textContent).toContain('on your own network')
  expect(document.body.textContent).toContain(newServer.fingerprint)
  expect(find('Join')).toBeUndefined()
  await click('Trust server')
  expect(confirm.mock.calls.map(([input]) => input.decision)).toEqual(['connect', 'trust'])
  expect(confirm.mock.calls[1][0]).toMatchObject({ fingerprint: newServer.fingerprint })
  expect(button('Join')).toBeTruthy()
})

it.each([
  ['not_confirmed', 'was not confirmed', 'Continue'],
  ['unavailable', 'Could not reach this server', 'Continue'],
  ['expired', 'took too long', 'Continue'],
  ['blocked_address', 'can’t connect to this address', 'Continue'],
  ['changed', 'match a server you already trust', 'Review invitation'],
  ['trust_failed', 'not the one the link names', 'Review invitation']
])('says why a new server was not trusted (%s), and where to go on', async (errorCode, words, next) => {
  const { port, confirm } = joinNewServer()
  const join = vi.spyOn(port, 'groups.join')
  await mount()
  await reviewInvitation()
  await click('Continue')
  confirm.mockImplementationOnce(async ({ operationId, candidateId }) => ({ operationId, candidateId, state: 'failed', errorCode }) as never)
  await click('Trust server')
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(words)
  expect(button(next)).toBeTruthy()
  expect(find('Join')).toBeUndefined()
  expect(join).not.toHaveBeenCalled()
})

it('checks a new server again when the answer to trusting it was lost', async () => {
  const { confirm } = joinNewServer()
  await mount()
  await reviewInvitation()
  await click('Continue')
  confirm.mockRejectedValueOnce(new Error())
  await click('Trust server')
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('Could not tell whether this server was added')
  expect(find('Trust server')).toBeUndefined()
  // It was saved: nobody is asked a second time.
  confirm.mockImplementationOnce(async ({ operationId, candidateId }) => ({ operationId, candidateId, state: 'ready' }))
  await click('Continue')
  expect(button('Join')).toBeTruthy()
})

it('offers no way on when the server of an invitation has another identity than the trusted one', async () => {
  const { confirm } = joinNewServer('changed')
  await mount()
  await reviewInvitation()
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('match a server you already trust')
  expect(find('Continue')).toBeUndefined()
  expect(find('Trust server')).toBeUndefined()
  await click('Back')
  expect(button('Review invitation')).toBeTruthy()
  expect(confirm).not.toHaveBeenCalled()
})

it('refuses to show a server for trust that is not the one in the invitation', async () => {
  const { confirm } = joinNewServer()
  confirm.mockImplementationOnce(async ({ operationId, candidateId }) => ({
    operationId, candidateId, state: 'trust', server: { ...newServer, fingerprint: 'cd'.repeat(32) }
  }))
  await mount()
  await reviewInvitation()
  await click('Continue')
  expect(find('Trust server')).toBeUndefined()
  expect(document.body.textContent).toContain('not the one the link names')
})

const deviceLink = 'mousse://spaces/device#msd2_ZXhhbXBsZS1vbmx5'
function addComputer(trust?: 'new') {
  const port = enableJoin(api)
  port.protectInput = () => 'device'
  port['groups.connect'] = async () => ({
    kind: 'standalone', device: true, candidateId: 'c1', expires: Date.now() + 300e3, host: newServer.host, fingerprint: newServer.fingerprint, ...(trust && { trust })
  })
  const confirm = vi.spyOn(port, 'groups.confirm')
  const join = vi.spyOn(port, 'groups.join')
  const status = vi.spyOn(port, 'groups.status')
  return { port, confirm, join, status }
}
const openDeviceLink = async () => {
  await openJoin()
  await type('Group invitation', deviceLink)
  await click('Review invitation')
}

it('adds this computer from a device link: no name is asked, and the other device approves by the code', async () => {
  const { join, status } = addComputer()
  await mount()
  await openDeviceLink()
  expect(document.body.textContent).toContain('Review device link')
  expect(join).not.toHaveBeenCalled()
  await click('Continue')
  expect(join).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ candidateId: 'c1' }))
  expect(document.body.querySelector('input[aria-label="Display name"]')).toBeNull()
  expect(document.body.textContent).toContain('A74B 91F3 2E8D')
  expect(document.body.textContent).toContain('On your other device')
  expect(document.body.textContent).not.toContain('Group admin')
  await click('Check status')
  expect(status).toHaveBeenCalledOnce()
  expect(useGroupsStore.getState().target).toEqual(joinedTarget)
  expect(useGroupsStore.getState().pendingJoin).toBeNull()
})

it('asks to trust a new server before this computer asks to be added there', async () => {
  const { confirm, join } = addComputer('new')
  confirm.mockImplementationOnce(async ({ operationId, candidateId }) => ({ operationId, candidateId, state: 'trust', server: newServer }))
  await mount()
  await openDeviceLink()
  await click('Continue')
  expect(document.body.textContent).toContain('Trust this server?')
  expect(document.body.textContent).toContain('Trust it only if your other device has the same one')
  expect(join).not.toHaveBeenCalled()
  await click('Trust server')
  expect(join).toHaveBeenCalledOnce()
  expect(document.body.textContent).toContain('A74B 91F3 2E8D')
})

it('takes another code only once the first ran out, and stopping leaves nothing behind', async () => {
  const { port, join, status } = addComputer()
  const cancel = vi.spyOn(port, 'groups.cancel')
  const pending = (comparison: string, left: number) => async (it: { operationId: string; candidateId: string }) =>
    ({ operationId: it.operationId, candidateId: it.candidateId, state: 'pending' as const, comparison, expires: Date.now() + left })
  join.mockImplementationOnce(({ opId: operationId, candidateId }) => pending('a'.repeat(12), 600e3)({ operationId, candidateId }))
  await mount()
  await openDeviceLink()
  await click('Continue')
  // Another code while the first still counts would be another request than the one on screen.
  status.mockImplementationOnce(pending('b'.repeat(12), 600e3))
  await click('Check status')
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('Could not confirm your request')
  expect(document.body.textContent).toContain('AAAA AAAA AAAA')
  await act(async () => useGroupsStore.setState((s) => ({ pendingJoin: { ...s.pendingJoin!, expires: Date.now() - 1 } })))
  // The dialog's own timer tells it.
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(document.body.textContent).toContain('This code has run out')
  })
  status.mockImplementationOnce(pending('b'.repeat(12), 600e3))
  await click('Check again')
  expect(document.body.textContent).toContain('BBBB BBBB BBBB')
  await click('Stop waiting')
  expect(cancel).toHaveBeenCalled()
  expect(useGroupsStore.getState().pendingJoin).toBeNull()
})

it.each([
  ['device_existing', 'already has this Group'],
  ['device_access_denied', 'Make a new device link']
])('says why this computer was not added (%s)', async (errorCode, words) => {
  const { join } = addComputer()
  join.mockImplementationOnce(async ({ opId: operationId, candidateId }) => ({ operationId, candidateId, state: 'failed', errorCode }))
  await mount()
  await openDeviceLink()
  await click('Continue')
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(words)
  expect(useGroupsStore.getState().pendingJoin).toBeNull()
})

it('trusts a new server of its own before pairing, and Back from there trusts nothing', async () => {
  const port = await startCreation()
  port['groups.connect'] = async () => ({ candidateId: 'c1', host: newServer.host, fingerprint: newServer.fingerprint, trust: 'new', capabilities: ['create'] })
  const confirm = vi.fn(async (input: Parameters<typeof port['groups.confirm']>[0]) =>
    input.decision === 'connect' ? { state: 'trust' as const, server: newServer } : { state: 'ready' as const, serverHandle: 'own' })
  port['groups.confirm'] = confirm
  const link = async () => {
    await type('Setup link', crypto.randomUUID())
    await type('Setup code', '123456')
    await click('Review server')
    await click('Connect')
  }
  await click('selfhost your spaces')
  await link()
  expect(document.body.textContent).toContain('Trust this server?')
  await click('Back')
  expect(button('Review server')).toBeTruthy()
  expect(confirm.mock.calls.map(([input]) => input.decision)).toEqual(['connect'])
  await link()
  await click('Trust server')
  expect(button('Create on ' + newServer.host)).toBeTruthy()
})

it('hides your own server when the client does not offer pairing', async () => {
  const port = api.enableCreation()
  delete port.servers
  await mount()
  await click('Create or Join')
  expect(button('Create Group')).toBeTruthy()
  expect(find('selfhost your spaces')).toBeUndefined()
})

it('drops messages the server purged when a refresh returns a floor', async () => {
  const { open } = profileClient()
  const row = (sequence: string) => ({ messageId: 'm' + sequence, memberId: 'jo', sequence, text: 'Purged ' + sequence })
  open.mockImplementationOnce(async (input) => ({ ...input, head: '3', messages: [row('1'), row('2'), row('3')] }))
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  expect(document.body.textContent).toContain('Purged 3')
  open.mockImplementationOnce(async (input) => ({ ...input, head: '3', floor: '3', messages: [] }))
  await refreshMessages()
  expect(document.body.textContent).not.toContain('Purged')
})

const management = [...GROUP_CHAT_METHODS, 'groups.commands.status', 'groups.retention', 'groups.channels.posting', 'groups.channels.mute', 'groups.leave', 'groups.delete']
const opIdOf = /^[a-f0-9]{32}$/

it('offers Group management only as the client advertises it', async () => {
  profileClient([...GROUP_CHAT_METHODS])
  await mount('profile')
  await openSettings()
  for (const label of ['Leave Group', 'Delete Group', 'Remove Jo', 'Remove Notes']) expect(find(label)).toBeUndefined()
  act(() => root.render(null))
  profileClient(management)
  await mount('profile')
  await openSettings()
  expect(find('Leave Group')).toBeUndefined()
  expect(find('Delete Group')).toBeTruthy()
  // Only retention is offered here: no renaming, no removals.
  expect(document.body.querySelector('input[aria-label="Group name"]')).toBeNull()
  expect(document.body.querySelector('input[aria-label="Retention days"]')).toBeTruthy()
})

it('sets retention, admins-only posting and a mute, each frozen under its own opId', async () => {
  const { request } = profileClient(management)
  await mount('profile')
  await openSettings()
  await type('Retention days', '7')
  await click('Change retention')
  await click('Confirm retention')
  expect(request).toHaveBeenCalledWith('groups.retention', expect.objectContaining({ groupId: 'atlas', retentionDays: 7, opId: expect.stringMatching(opIdOf) }))
  await click('Expand Atlas')
  await click('Open #design')
  await click('Channel info')
  await click('Only admins can post')
  expect(request).toHaveBeenCalledWith('groups.channels.posting', expect.objectContaining({ groupId: 'atlas', channelId: 'design', adminsOnly: true, opId: expect.stringMatching(opIdOf) }))
  await click('Mute notifications')
  expect(request).toHaveBeenCalledWith('groups.channels.mute', { groupId: 'atlas', channelId: 'design', muted: true, opId: expect.stringMatching(opIdOf) })
})

it('shows 0-day retention as Forever and allows saving 0 while refusing blank input', async () => {
  api.group.retentionDays = 0
  const { request } = profileClient(management)
  await mount('profile')
  await openSettings()
  expect(document.body.textContent).toContain('Forever')
  expect(document.body.textContent).not.toContain('0 days')
  await type('Retention days', '00')
  expect(find('Change retention')).toBeUndefined()
  await type('Retention days', '')
  expect(find('Change retention')?.disabled).toBe(true)
  await type('Retention days', '1')
  await click('Change retention')
  expect(document.body.textContent).toContain('1 day may be deleted')
  await click('Confirm retention')
  expect(document.body.textContent).toContain('1 day')
  await type('Retention days', '0')
  await click('Change retention')
  expect(document.body.textContent).toContain('kept forever')
  await click('Confirm retention')
  expect(request).toHaveBeenCalledWith('groups.retention', expect.objectContaining({ groupId: 'atlas', retentionDays: 0, opId: expect.stringMatching(opIdOf) }))
  expect(document.body.textContent).toContain('Forever')
})

it('leaves a Group after a confirm, and the Group is gone', async () => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  const { leave } = profileClient(management, ['atlas'])
  await mount('profile')
  await openSettings()
  await click('Leave Group')
  expect(leave).not.toHaveBeenCalled()
  await click('Confirm leaving Atlas')
  expect(leave).toHaveBeenCalledWith({ groupId: 'atlas', opId: expect.stringMatching(opIdOf), expectedRevision: expect.any(String) })
  // The fixture's other Group is also called Atlas: check by ID.
  expect(useGroupsStore.getState().groups.map((g) => g.groupId)).not.toContain('atlas')
})

it('says it cannot confirm a lost leave yet, and reads its receipt before trying again', async () => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  const { leave, status, gone } = profileClient(management)
  // The leave commits on the server, but its reply is lost.
  leave.mockImplementationOnce(async (input) => {
    gone.add(input.groupId)
    throw Object.assign(new Error(), { code: 'uncertain' })
  })
  await mount('profile')
  await openSettings()
  await click('Leave Group')
  await click('Confirm leaving Atlas')
  expect(document.body.textContent).toContain("Can't confirm yet")
  const opId = (leave.mock.calls[0][0] as { opId: string }).opId
  status.mockImplementationOnce(async (input) => ({ opId: input.opId, state: 'committed', result: { revision: '9' } }))
  await click('Check again')
  expect(status).toHaveBeenLastCalledWith({ groupId: 'atlas', opId })
  expect(leave).toHaveBeenCalledOnce()
  // The fixture's other Group is also called Atlas: check by ID.
  expect(useGroupsStore.getState().groups.map((g) => g.groupId)).not.toContain('atlas')
})

it('deletes a Group only after its owner types the name', async () => {
  const { remove } = profileClient(management, ['atlas'])
  await mount('profile')
  await openSettings()
  await click('Delete Group')
  expect(button('Confirm deleting Atlas').disabled).toBe(true)
  await type('Type the Group name', 'atlas ')
  expect(button('Confirm deleting Atlas').disabled).toBe(true)
  await type('Type the Group name', 'Atlas')
  await click('Confirm deleting Atlas')
  expect(remove).toHaveBeenCalledWith({ groupId: 'atlas', opId: expect.stringMatching(opIdOf), expectedRevision: expect.any(String) })
  // The fixture's other Group is also called Atlas: check by ID.
  expect(useGroupsStore.getState().groups.map((g) => g.groupId)).not.toContain('atlas')
})

it('offers no delete to an admin who is not the owner', async () => {
  api.group.role = api.group.members[0].role = 'admin'
  api.group.members[1].role = 'owner'
  profileClient(management)
  await mount('profile')
  await openSettings()
  expect(find('Leave Group')).toBeTruthy()
  expect(find('Delete Group')).toBeUndefined()
})

it('says older messages were removed when retention cut the history', async () => {
  const { open } = profileClient(management)
  open.mockImplementationOnce(async (input) => ({ ...input, head: '5', floor: '4', messages: [{ messageId: 'kept', memberId: 'jo', sequence: '5', text: 'Still here' }] }))
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  expect(document.body.textContent).toContain('Older messages were removed.')
  expect(document.body.textContent).toContain('Still here')
})

it('keeps a lost write and its opId when the receipt read is denied, and never sends it again under a new one', async () => {
  const { request, status } = profileClient(management)
  const mute = vi.spyOn(api, 'groups.channels.mute').mockRejectedValueOnce(Object.assign(new Error(), { code: 'unavailable' }))
  status.mockRejectedValueOnce(Object.assign(new Error(), { code: 'access_denied' }))
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await click('Channel info')
  await click('Mute notifications')
  const first = mute.mock.calls[0][0].opId
  status.mockRejectedValueOnce(Object.assign(new Error(), { code: 'access_denied' }))
  await click('Mute notifications')
  expect(mute).toHaveBeenCalledOnce()
  expect(request.mock.calls.filter(([m]) => m === 'groups.commands.status').map(([, i]) => (i as { opId: string }).opId)).toEqual([first, first])
})

it('never resends a lost leave to a client that cannot read receipts', async () => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  const { leave } = profileClient(management.filter((m) => m !== 'groups.commands.status'))
  leave.mockRejectedValueOnce(Object.assign(new Error(), { code: 'uncertain' }))
  await mount('profile')
  await openSettings()
  await click('Leave Group')
  await click('Confirm leaving Atlas')
  expect(document.body.textContent).toContain("Can't confirm yet")
  await click('Check again')
  expect(leave).toHaveBeenCalledOnce()
  expect(document.body.textContent).toContain("Can't confirm yet")
})

it('does not let a receipt of another kind settle a lost leave', async () => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  const { leave, status } = profileClient(management)
  leave.mockRejectedValueOnce(Object.assign(new Error(), { code: 'uncertain' }))
  await mount('profile')
  await openSettings()
  await click('Leave Group')
  await click('Confirm leaving Atlas')
  status.mockImplementationOnce(async (input) => ({ opId: input.opId, state: 'committed', result: { groupId: 'atlas', channelId: 'design', muted: true } }))
  await click('Check again')
  expect(document.body.textContent).toContain("Can't confirm yet")
  expect(useGroupsStore.getState().groups.map((g) => g.groupId)).toContain('atlas')
  expect(leave).toHaveBeenCalledOnce()
})

it('keeps a pending leave recoverable when the watch says access was lost', async () => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  const { leave, status, push, gone } = profileClient(management, [], { watch: true })
  leave.mockImplementationOnce(async (input) => {
    gone.add(input.groupId)
    throw Object.assign(new Error(), { code: 'uncertain' })
  })
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  await settle()
  await openSettings()
  await click('Leave Group')
  await click('Confirm leaving Atlas')
  expect(document.body.querySelector('aside')).toBeTruthy()
  await push({ groupId: 'atlas', reason: 'ended', error: 'access_denied' })
  expect(document.body.textContent).toContain("Can't confirm yet")
  expect(document.body.textContent).not.toContain('Notes for design')
  status.mockImplementationOnce(async (input) => ({ opId: input.opId, state: 'committed', result: { revision: '9' } }))
  await click('Check again')
  expect(leave).toHaveBeenCalledOnce()
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(useGroupsStore.getState().groups.map((g) => g.groupId)).not.toContain('atlas')
})

it('drops a live purge from the transcript and says older messages were removed', async () => {
  const { open } = profileClient(management)
  const row = (sequence: string) => ({ messageId: 'm' + sequence, memberId: 'jo', sequence, text: 'Purged ' + sequence })
  open.mockImplementationOnce(async (input) => ({ ...input, head: '3', messages: [row('1'), row('2'), row('3')] }))
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
  expect(document.body.textContent).not.toContain('Older messages were removed.')
  open.mockImplementationOnce(async (input) => ({ ...input, head: '4', floor: '3', messages: [row('4')] }))
  await refreshMessages()
  expect(document.body.textContent).not.toContain('Purged 3')
  expect(document.body.textContent).toContain('Purged 4')
  expect(document.body.textContent).toContain('Older messages were removed.')
})

it.each([
  ['hosted_unsupported', 'Mousse Plus Groups need a newer Mousse on this computer.'],
  ['hosted_not_ready', 'Mousse Plus Groups are still getting ready on this computer. Try again in a minute.']
])('says why a Mousse Plus Group cannot be created when the profile answers %s', async (code, message) => {
  const port = await startCreation()
  port['groups.create'] = async () => ({ state: 'failed', errorCode: code })
  await click('Create Group')
  expect(document.body.textContent).toContain(message)
})

it('explains a required update without offering a channel retry', async () => {
  profileClient()
  await mount('profile')
  await click('Expand Atlas')
  vi.spyOn(api, 'groups.channels.info').mockRejectedValueOnce({ code: 'update_required' })
  await click('Open #design')
  expect(host.textContent).toContain('This Group needs a newer version of Mousse.')
  expect(find('Retry')).toBeUndefined()
})

it('keeps the Group listed and shows a plain-word retry state instead of "No groups" when opening a channel fails', async () => {
  const { request } = profileClient()
  await mount('profile')
  await click('Expand Atlas')
  const forget = vi.spyOn(useGroupsStore.getState().chat!, 'forgetDrafts')
  const detail = api['groups.channels.info']
  vi.spyOn(api, 'groups.channels.info')
    .mockRejectedValueOnce(Object.assign(new Error('trust_failed'), { code: 'trust_failed' }))
    .mockImplementationOnce(detail)
  await click('Open #design')
  expect(host.textContent).toContain('Atlas')
  expect(host.textContent).not.toContain('No groups')
  expect(host.textContent).not.toContain('Could not open this channel. Refresh Groups.')
  expect(host.textContent).toContain("Could not verify this Group's server. Check that your computer's clock is accurate.")
  expect(forget).not.toHaveBeenCalled()
  await click('Retry')
  expect(host.textContent).toContain('Notes for design')
  expect(request).toHaveBeenCalled()
})

it('does not show "No groups" while refreshing or when the Groups refresh failed', async () => {
  profileClient()
  vi.spyOn(api, 'groups.list').mockResolvedValueOnce({ groups: [] })
  await mount('profile')
  expect(host.textContent).toContain('No groups')

  const held = Promise.withResolvers<{ groups: [] }>()
  vi.spyOn(api, 'groups.list').mockImplementationOnce(() => held.promise)
  let refreshPromise!: Promise<void>
  await act(async () => {
    refreshPromise = useGroupsStore.getState().refresh()
  })
  expect(host.textContent).not.toContain('No groups')
  await act(async () => {
    held.reject(Object.assign(new Error('offline'), { code: 'unavailable' }))
    await refreshPromise
  })
  expect(host.textContent).toContain('Could not refresh Groups. Try again.')
  expect(host.textContent).not.toContain('No groups')
})

it('turns the refresh button into a warning when listed Groups could not be read again, and pressing it tries again', async () => {
  profileClient()
  await mount('profile')
  const button = () => host.querySelector<HTMLButtonElement>('[aria-label="Refresh Groups"]')!
  expect(button().title).toBe('Refresh Groups')
  vi.spyOn(api, 'groups.list').mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'unavailable' }))
  await click('Refresh Groups')
  expect(host.textContent).toContain('Atlas')
  expect(button().title).toBe('Could not refresh Groups. Try again.')
  expect(button().classList).toContain('groups-refresh-failed')
  expect(host.querySelector('.groups-tree .chat-empty-hint')).toBeNull()
  expect(find('Retry')).toBeUndefined()
  await click('Refresh Groups')
  expect(button().title).toBe('Refresh Groups')
  expect(button().classList).not.toContain('groups-refresh-failed')
})

it('shows a removed bot as Inactive, never Offline', async () => {
  api.group.bots.push({ botId: 'revoked', name: 'OldBot', ownerMemberId: 'jo', online: false, inactive: true })
  profileClient()
  await mount('profile')
  await openSettings()
  const row = [...document.body.querySelectorAll('aside .settings-item')].find((el) => el.textContent?.includes('OldBot'))
  expect(row?.textContent).toContain('Inactive')
  expect(row?.textContent).not.toContain('Offline')
})

// Kept messages: what a channel shows before and while the server answers.
const row = (n: number, text = 'Message ' + n) => ({ messageId: 'm' + n, memberId: 'jo', sequence: String(n), text })
const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i))
const kept = (messages: Row[], more: Partial<Kept> = {}): Kept => ({
  groupId: 'atlas', channelId: 'design', myMemberId: 'mina', messages,
  members: [{ memberId: 'jo', name: 'Jo', role: 'member' }], bots: [], ...more
})
/** The newest twelve messages of #design, of 1 to `head()`. */
const serves = (head: () => number, floor = 0) => async (): Promise<Said> => {
  const from = Math.max(floor, head() - 12)
  return { messages: rows(from + 1, head()), head: String(head()), ...(floor ? { floor: String(floor) } : {}), ...(from > floor ? { older: true } : {}) }
}
const shown = () => [...host.querySelectorAll('[data-message-id]')].map((m) => Number(m.getAttribute('data-message-id')!.slice(1)))
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
/** A reply that waits until it is let go. */
function held<T>() {
  let release!: (value: T) => void, refuse!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => ((release = done), (refuse = fail)))
  return { promise, release: (value: T) => act(async () => release(value)), refuse: (error: unknown) => act(async () => refuse(error)) }
}
async function openDesign() {
  await mount('profile')
  await click('Expand Atlas')
  await click('Open #design')
}

it('shows kept messages while a slow server answers, then only adds what is new', async () => {
  const { open, send } = profileClient(undefined, [], { kept: async () => kept(rows(1, 3)) })
  const detail = held<void>(), page = held<Said>()
  const info = api['groups.info']
  vi.spyOn(api, 'groups.info').mockImplementation(async (input) => (await detail.promise, info(input)))
  open.mockImplementation(() => page.promise)
  await openDesign()
  // After a restart, with neither the Group's details nor its messages answered yet.
  expect(shown()).toEqual([1, 2, 3])
  expect(host.querySelector('[role="log"]')!.textContent).toContain('Jo')
  // Nothing can be sent before the server said this member may still post.
  expect(document.body.querySelector('textarea')?.disabled).toBe(true)
  await detail.release()
  expect(shown()).toEqual([1, 2, 3])
  expect(open).toHaveBeenCalledOnce()
  await page.release({ messages: rows(3, 5), older: true })
  expect(shown()).toEqual([1, 2, 3, 4, 5])
  expect(send).not.toHaveBeenCalled()
})

it('shows each channel at once when switching back, and reads it once', async () => {
  const { open } = profileClient()
  await openDesign()
  await click('Open #general')
  expect(host.textContent).toContain('Notes for general')
  const details = held<never>()
  vi.spyOn(api, 'groups.info').mockImplementationOnce(() => details.promise)
  open.mockClear()
  await click('Open #design')
  expect(host.textContent).toContain('Notes for design')
  expect(host.textContent).not.toContain('Notes for general')
  expect(open.mock.calls.map(([input]) => input.channelId)).toEqual(['design'])
  await click('Open #general')
  expect(open.mock.calls.map(([input]) => input.channelId)).toEqual(['design', 'general'])
})

it('never shows kept messages in another channel, or ones kept for another member', async () => {
  const late = held<Kept | null>()
  const { open } = profileClient(undefined, [], {
    kept: ({ channelId }) => (channelId === 'design' ? late.promise : Promise.resolve(kept(rows(7, 8), { channelId, myMemberId: 'jo' })))
  })
  open.mockImplementation(() => new Promise(() => {}))
  await openDesign()
  await click('Open #general')
  await late.release(kept(rows(1, 3)))
  expect(shown()).toEqual([])
})

it('starts at the latest messages when more are new than one page holds', async () => {
  const { open } = profileClient(undefined, [], { kept: async () => kept(rows(1, 5)) })
  open.mockImplementation(serves(() => 40))
  await openDesign()
  expect(shown()).toEqual(range(29, 40))
  expect(document.body.querySelector('textarea')?.disabled).toBe(false)
})

it.each<[string, Parameters<typeof serves>, number[]]>([
  ['what retention removed since', [() => 3, 2], [3]],
  ['what a restored server no longer has', [() => 2], [1, 2]]
])('drops %s from the kept messages', async (_name, server, expected) => {
  const { open } = profileClient(undefined, [], { kept: async () => kept(rows(1, 3)) })
  open.mockImplementation(serves(...server))
  await openDesign()
  expect(shown()).toEqual(expected)
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it('starts over when a restored server went on with other messages', async () => {
  const { open } = profileClient(undefined, [], { kept: async () => kept(rows(1, 8)) })
  // Restored to message 6, then four others were sent: 7 and 8 here are not 7 and 8 there.
  const now = [...rows(5, 6), ...rows(7, 10).map((m) => ({ ...m, messageId: 'm' + (Number(m.sequence) + 100) }))]
  open.mockImplementation(async () => ({ messages: now, older: true }))
  await openDesign()
  expect(shown()).toEqual([1, 2, 3, 4, 5, 6, 107, 108, 109, 110])
})

it('adds the kept messages to those of the server, when the server answered first', async () => {
  const late = held<Kept | null>()
  const { open } = profileClient(undefined, [], { kept: () => late.promise })
  open.mockImplementation(serves(() => 5))
  await openDesign()
  expect(shown()).toEqual([])
  await late.release(kept(rows(1, 3)))
  await settle()
  expect(shown()).toEqual(range(1, 5))
  expect(open).toHaveBeenCalledOnce()
})

it('takes messages off screen for good when another account signs in, also from a Group that stays', async () => {
  let account = 'one'
  const late = held<Kept | null>()
  let slow = false
  const { open, accountChanged } = profileClient(undefined, [], {
    hosted: () => ({ available: true, linked: true, recoveryScope: account, displayName: 'Mina' }) as HostedGroupsState,
    kept: () => {
      if (!slow) return Promise.resolve(null)
      slow = false
      return late.promise
    }
  })
  await openDesign()
  expect(host.textContent).toContain('Notes for design')
  vi.spyOn(api, 'groups.info').mockImplementation(() => new Promise(() => {}))
  open.mockImplementation(() => new Promise(() => {}))
  slow = true
  await click('Open #general')
  account = 'two'
  await accountChanged()
  await settle()
  expect(host.textContent).not.toContain('Notes for general')
  // Asked for as the first account, answered after the second signed in.
  await click('Open #general')
  await late.release(kept(rows(1, 3), { channelId: 'general' }))
  expect(shown()).toEqual([])
  await click('Open #design')
  expect(host.textContent).not.toContain('Notes for design')
  expect(useGroupsStore.getState().chat!.history.store.getState().channels.size).toBeLessThanOrEqual(1)
})

it.each(['the account changes', 'access is lost while a leave is unconfirmed'])('shows nothing from a read answered after %s', async (when) => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  const answer = held<Said>()
  const { open, push, leave, forget } = profileClient(management, [], { watch: true })
  await openDesign()
  await settle()
  open.mockImplementation(() => new Promise(() => {}))
  open.mockImplementationOnce(() => answer.promise)
  await refreshMessages()
  // MMS tells the window before the window itself finds another account.
  if (when === 'the account changes') await forget({})
  else {
    leave.mockRejectedValueOnce(Object.assign(new Error(), { code: 'uncertain' }))
    await openSettings()
    await click('Leave Group')
    await click('Confirm leaving Atlas')
    await push({ groupId: 'atlas', reason: 'ended', error: 'access_denied' })
  }
  await answer.release({ messages: rows(2, 2) })
  expect(shown()).toEqual([])
  expect(useGroupsStore.getState().chat!.history.store.getState().channels.size).toBe(0)
})

it('rebuilds nothing of the last account from a read that fails after the account changed', async () => {
  const answer = held<Said>()
  const { open, forget } = profileClient(undefined, [], { watch: true })
  await openDesign()
  await settle()
  open.mockImplementation(() => new Promise(() => {}))
  open.mockImplementationOnce(() => answer.promise)
  await refreshMessages()
  await forget({})
  open.mockClear()
  // The one failure a read goes on from by itself: it would join the new answer to what it still holds.
  await answer.refuse({ code: 'invalid_request' })
  // Only a new read, which knows nothing of what was shown before.
  expect(open.mock.calls).toEqual([[{ groupId: 'atlas', channelId: 'design' }]])
  expect(shown()).toEqual([])
})

it('drops messages another window was refused, even while the server does not answer here', async () => {
  const late = held<Kept | null>()
  const { forget } = profileClient(undefined, [], { kept: () => late.promise })
  vi.spyOn(api, 'groups.info').mockImplementation(() => new Promise(() => {}))
  await openDesign()
  await forget({ groupId: 'atlas' })
  // Asked for before the refusal, answered after it.
  await late.release(kept(rows(1, 3)))
  expect(shown()).toEqual([])
})

it('goes on reading a channel while another one is forgotten', async () => {
  const answer = held<Said>()
  const { open, forget } = profileClient()
  open.mockImplementation(() => answer.promise)
  await openDesign()
  await forget({ groupId: 'atlas', channelId: 'general' })
  await forget({ groupId: 'second' })
  await answer.release({ messages: rows(1, 3) })
  expect(shown()).toEqual([1, 2, 3])
  expect(host.querySelector('[role="alert"]')).toBeNull()
  expect(open).toHaveBeenCalledOnce()
})

/**
 * #design on a server whose client can say which messages are sends of this window (`clientMessageIds`), by its own
 * record of them. `way`: what is lost of a send. `other`: the same person writes from another device.
 */
function design(options: { kept?: () => Promise<Kept | null>; hosted?: () => HostedGroupsState; keeper?: ReturnType<typeof keeper> } = {}) {
  const all: (Row & { sentAs?: string })[] = rows(1, 3)
  const asked: { method: string; ids: string[] }[] = []
  const state = { way: 'good' as 'good' | 'answer' | 'request', names: true }
  const post = (text: string, sentAs?: string) => {
    const n = all.length + 1
    all.push({ messageId: 'm' + n, memberId: 'mina', sequence: String(n), text, sentAs })
    return all[n - 1]!
  }
  /** The twelve messages before a number, or the newest ones. */
  const page = (method: string, { before = all.length + 1, clientMessageIds: ids = [] }: { before?: string | number; clientMessageIds?: string[] }): Said => {
    asked.push({ method, ids })
    expect(ids.length).toBeLessThanOrEqual(64)
    const messages = all.slice(Math.max(0, Number(before) - 13), Number(before) - 1)
    return {
      messages: messages.map(({ sentAs, ...m }) => ({ ...m, ...(state.names && sentAs && ids.includes(sentAs) ? { clientMessageId: sentAs } : {}) })),
      head: String(all.length), ...(Number(before) > 13 ? { older: true } : {})
    }
  }
  const client = profileClient(['groups.history', ...(options.keeper ? ['groups.send.recoverable'] : [])], [], {
    watch: true,
    kept: options.kept,
    hosted: options.hosted,
    unsent: options.keeper && ((method, input) => options.keeper!.answer(method, input, client.send as never)),
    history: async (input) => page('groups.history', input)
  })
  client.open.mockImplementation(async (input) => page('groups.open', input))
  client.send.mockImplementation(async (input) => {
    if (state.way === 'request') throw coded('unavailable')
    const { messageId, sequence } = all.find((m) => m.sentAs === input.clientMessageId) ?? post(input.text, input.clientMessageId)
    if (state.way === 'answer') throw coded('unavailable')
    return { groupId: input.groupId, channelId: input.channelId, clientMessageId: input.clientMessageId, messageId, sequence }
  })
  const reread = () => act(async () => useGroupsStore.getState().chat!.invalidate())
  return { ...client, all, asked, state, post, reread }
}
/** This person's messages on screen: the words, the row's own name, and what is said about it. */
const mine = () =>
  [...host.querySelectorAll('.group-row.is-own')].map((row) => ({
    text: row.querySelector('.group-message-text')!.textContent,
    key: row.getAttribute('data-row')!,
    says: row.querySelector('[role="alert"]') ? 'not sent' : row.querySelector('[aria-label="Sending"]') ? 'on its way' : 'sent'
  }))
const said = () => mine().map(({ text, says }) => `${text}: ${says}`)

it.each(['a read that was asked before it was sent', 'a read asked for after it'])('shows a message once when it is read back before its answer, by %s', async (by) => {
  const { all, open, send, post, reread } = design({ kept: async () => kept(rows(1, 3)) })
  const early = held<void>()
  const answers = open.getMockImplementation()!
  const answer = held<never>()
  send.mockImplementation((input) => (post(input.text, input.clientMessageId), answer.promise))
  if (by.startsWith('a read that')) open.mockImplementationOnce(async (input) => (await early.promise, answers(input)))
  await openDesign()
  expect(shown()).toEqual([1, 2, 3])
  await composeMessage('Hello')
  const [{ key }] = mine()
  await early.release()
  if (!by.startsWith('a read that')) await reread()
  await settle()
  expect(mine()).toEqual([{ text: 'Hello', key, says: 'sent' }])
  expect(shown()).toEqual([1, 2, 3, 4])
  // No answer, or a bad one, comes too late to change that, and nothing is sent again.
  await answer.refuse(coded('unavailable'))
  await reread()
  await settle()
  expect(mine()).toEqual([{ text: 'Hello', key, says: 'sent' }])
  expect(send).toHaveBeenCalledOnce()
  expect(all).toHaveLength(4)
})

it('keeps one row for a message whose answer is lost, beside the same words from another device, however the channel is read again', async () => {
  const { all, asked, state, post, reread, relist, push, send } = design()
  vi.useFakeTimers()
  try {
    await openDesign()
    await act(async () => vi.advanceTimersByTimeAsync(20))
    state.way = 'answer'
    await composeMessage('Same')
    const [{ key }] = mine()
    post('Same')
    // The live word does not say which of them this window sent. It waits for the receipt a moment, then the server is asked.
    await push(live('design', all.slice(3).map(({ sentAs: _, ...m }) => m)))
    expect(said()).toEqual(['Same: on its way'])
    await pass(1_600)
    const both = ['Same: sent', 'Same: sent']
    expect(said()).toEqual(both)
    expect(mine()[0]!.key).toBe(key)
    for (const again of [
      reread,
      relist,
      () => click('Refresh Groups'),
      async () => (await click('Open #general'), await click('Open #design')),
      () => act(async () => void (await vi.advanceTimersByTimeAsync(120_000)))
    ]) {
      await again()
      await act(async () => vi.advanceTimersByTimeAsync(100))
      expect(said()).toEqual(both)
      expect(mine()[0]!.key).toBe(key)
    }
    // Asked about once: nothing is unsure any more. The words of the other device never were.
    expect(asked.filter(({ ids }) => ids.length).map(({ ids }) => ids)).toEqual([[key]])
    expect(new Set(send.mock.calls.map(([input]) => input.clientMessageId))).toEqual(new Set([key]))
    expect(all).toHaveLength(5)
  } finally {
    vi.useRealTimers()
  }
})

it('does not take the same words from another device for a message that never arrived', async () => {
  const { all, state, post, reread, send } = design()
  vi.useFakeTimers()
  try {
    await openDesign()
    await act(async () => vi.advanceTimersByTimeAsync(20))
    state.way = 'request'
    await composeMessage('Same')
    const [{ key }] = mine()
    post('Same')
    await reread()
    expect(said()).toEqual(['Same: sent', 'Same: on its way'])
    await act(async () => vi.advanceTimersByTimeAsync(60_000))
    await reread()
    expect(said()).toEqual(['Same: sent', 'Same: not sent'])
    state.way = 'good'
    await click('Retry')
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(said()).toEqual(['Same: sent', 'Same: sent'])
    expect(mine()[1]!.key).toBe(key)
    expect(all.map((m) => m.sentAs)).toEqual([undefined, undefined, undefined, undefined, key])
    expect(new Set(send.mock.calls.map(([input]) => input.clientMessageId))).toEqual(new Set([key]))
  } finally {
    vi.useRealTimers()
  }
})

/**
 * MMS as `UnsentMessages` keeps messages: beyond any window, each for the account it was written under. `refuse`: why it
 * can't keep one now. `calls`: what it was asked, in order.
 */
function keeper(owner: () => string = () => 'mina') {
  const entries = new Map<string, GroupUnsent & { owner: string }>()
  const saves: GroupSend[] = []
  const calls: string[] = []
  /** Refused, but the disk still says that they wait. */
  const unwritten = new Set<string>()
  const state = { refuse: undefined as string | undefined, unreadable: [] as string[], stuck: false, full: false, before: async (_method: string) => {} }
  let order = 0
  return {
    entries,
    saves,
    calls,
    state,
    texts: () => [...entries.values()].sort((a, b) => a.order - b.order).map((m) => `${m.input.text}: ${m.state}`),
    async answer(method: string, input: never, send: (input: GroupSend) => Promise<unknown>) {
      const { clientMessageId: id } = input as { clientMessageId: string }
      calls.push(method.slice('groups.unsent.'.length))
      await state.before(method)
      if (method === 'groups.unsent.save') {
        saves.push((input as GroupSaveUnsent).input)
        if (state.refuse) throw coded(state.refuse)
        const { owner: whose, ...message } = input as GroupSaveUnsent
        if (whose !== owner()) throw coded('stale_revision')
        const before = entries.get(message.input.clientMessageId)
        if (!before) entries.set(message.input.clientMessageId, { ...message, owner: whose, order: ++order, state: 'queued', maybe: false })
        return { order: before?.order ?? order }
      }
      if (method === 'groups.unsent.list') {
        if ((input as { owner: string }).owner !== owner()) throw coded('stale_revision')
        const messages = [...entries.values()].filter((m) => m.owner === owner()).sort((a, b) => a.order - b.order)
        return { messages: messages.map(({ owner: _, ...m }) => ({ ...structuredClone(m), ...(unwritten.has(m.input.clientMessageId) ? { unwritten: true as const } : {}) })), unreadable: state.unreadable }
      }
      const entry = entries.get(id)
      if (!entry) throw coded('not_found')
      if (entry.owner !== owner()) throw coded('stale_revision')
      if (method === 'groups.unsent.mark') {
        const { state: next, maybe } = input as { state: 'queued' | 'failed'; maybe: boolean }
        if (state.full) throw coded('storage_unavailable')
        unwritten.delete(id)
        entries.set(id, { ...entry, state: next, maybe, order: next === 'queued' ? ++order : entry.order })
        return { order }
      }
      if (method === 'groups.unsent.remove') {
        if (state.stuck) throw coded('storage_unavailable')
        entries.delete(id)
        return {}
      }
      if (entry.state !== 'queued') throw coded('held')
      const receipt = await send(entry.input).catch((error) => {
        // A refusal is kept before the window hears of it.
        if (!GROUP_SEND_PASSING.has(error.code)) {
          entries.set(id, { ...entry, state: 'failed', maybe: error.code === 'id_conflict' })
          if (state.full) unwritten.add(id)
        }
        throw error
      })
      entries.delete(id)
      return receipt
    }
  }
}
/** The window ends with all it holds, and another one opens on the same profile. */
async function restart() {
  const mine = useGroupsStore.getState().profile!
  await act(async () => root.render(null))
  await mount('profile', mine)
  await settle()
  if (find('Expand Atlas')) await click('Expand Atlas')
  if (find('Open #design')) await click('Open #design')
  await settle()
}
const box = () => host.querySelector('textarea')!.value
/** Whether closing this window would lose a message, which it then says first. */
const losing = () => useGroupsStore.getState().chat!.losing()
const hostedBy = (account: () => string) => (): HostedGroupsState => ({ available: true, linked: true, groupsOwner: account(), recoveryScope: account(), displayName: account() })

it('refuses to skip saving while MMS cannot tell whose Groups these are, and saves once it can', async () => {
  const mms = keeper()
  let owner: string | null = null
  const { relist } = design({ keeper: mms, hosted: () => ({ ...hostedBy(() => 'mina')(), groupsOwner: owner }) })
  await openDesign()
  await settle()
  await composeMessage('Hello')
  expect([box(), said(), losing(), !!find('Send anyway')]).toEqual(['Hello', [], false, false])
  expect(host.querySelector('.composer-notice')!.textContent).toContain('can’t save this message right now')
  // Even a direct bypass call must not send while the owner is unknown.
  await act(async () => useGroupsStore.getState().chat!.send(useGroupsStore.getState().view!, 'Hello', true))
  expect([box(), said(), losing(), mms.calls]).toEqual(['Hello', [], false, []])
  owner = 'mina'
  await act(async () => relist())
  await settle()
  await composeMessage('Again')
  await settle()
  expect(mms.calls.includes('save')).toBe(true)
  expect(said()).toEqual(['Again: sent'])
})

it('can still send on an older service that does not report whose Groups these are, once the person knows it is not kept', async () => {
  const mms = keeper()
  const { state, relist } = design({ keeper: mms, hosted: () => ({ ...hostedBy(() => 'mina')(), groupsOwner: undefined }) })
  await openDesign()
  await settle()
  await composeMessage('Hello')
  expect([box(), said()]).toEqual(['Hello', []])
  state.way = 'request'
  await click('Send anyway')
  expect([box(), said(), losing()]).toEqual(['', ['Hello: on its way'], true])
  state.way = 'good'
  await vi.waitFor(() => expect(said()).toEqual(['Hello: sent']), { timeout: 5000 })
  expect(mms.calls).toEqual([])
  await act(async () => relist())
  await settle()
  await composeMessage('Again')
  await settle()
  expect([!!find('Send anyway'), mms.calls.includes('save')]).toEqual([true, false])
  await click('Send anyway')
  await settle()
  expect(said()).toEqual(['Hello: sent', 'Again: sent'])
})

const composerKey = async (key: string, isComposing = false) => {
  await act(async () => {
    host.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true }))
  })
}

// Only choices address bots. A matching name can also be typed, quoted, pasted over a choice or edited back.
it('addresses only the bot picked in this channel, even with duplicate names and a draft in another channel', async () => {
  const { send } = profileClient()
  api.group.bots.push(
    { botId: 'other', name: 'Notes', ownerMemberId: 'jo', online: true },
    { botId: 'gone', name: 'Notes', ownerMemberId: 'jo', online: true, inactive: true }
  )
  await api['groups.channels.update']({ groupId: 'atlas', channelId: 'design', opId: 'before', expectedRevision: api.group.revision, name: 'design', memberIds: ['mina', 'jo'], botIds: ['notes', 'other', 'gone'] })
  await openDesign()
  await typeMessage('@No')
  const options = [...host.querySelectorAll('[role="listbox"] [role="option"]')]
  expect(options.map((o) => o.textContent)).toEqual([expect.stringContaining('Your bot'), expect.stringContaining('Jo’s bot')])
  await composerKey('ArrowDown')
  expect(host.querySelector('textarea')!.getAttribute('aria-activedescendant')).toBe(options[1]!.id)
  await composerKey('Enter', true)
  expect(box()).toBe('@No')
  await composerKey('Enter')
  expect(box()).toBe('@Notes ')
  await typeMessage('Hi @Notes ')
  await typeMessage('Hi @Notes please review')
  await click('Open #general')
  await composeMessage('Hi @Notes please review')
  await click('Open #design')
  expect(box()).toBe('Hi @Notes please review')
  await composerKey('Enter')
  expect(send.mock.calls.map(([m]) => [m.channelId, m.text, m.mentions])).toEqual([
    ['general', 'Hi @Notes please review', []],
    ['design', 'Hi @Notes please review', ['other']]
  ])
  await typeMessage('@No')
  await composerKey('Tab')
  await typeMessage('@Nots ')
  await composeMessage('@Notes ')
  expect(send.mock.lastCall![0]).toMatchObject({ text: '@Notes ', mentions: [] })

  // Backspacing just the space after a pick must not offer the first namesake to Enter again.
  await typeMessage('@No')
  await composerKey('ArrowDown')
  await composerKey('Enter')
  await typeMessage('@Notes')
  await composerKey('Enter')
  expect(send.mock.lastCall![0]).toMatchObject({ text: '@Notes', mentions: ['other'] })
})

it('drops a pick when the same words are pasted over it, or the bot is gone when the channel reopens', async () => {
  const { send } = profileClient()
  await openDesign()
  const pick = async () => {
    await typeMessage('@No')
    await act(async () => host.querySelector<HTMLButtonElement>('[role="listbox"] [role="option"]')!.click())
    expect(box()).toBe('@Notes ')
  }
  await pick()
  await act(async () => {
    const field = host.querySelector('textarea')!
    field.select()
    const paste = { inputType: 'insertFromPaste', data: field.value, bubbles: true }
    field.dispatchEvent(new InputEvent('beforeinput', paste))
    field.setSelectionRange(field.value.length, field.value.length)
    field.dispatchEvent(new InputEvent('input', paste))
  })
  await click('Send message')
  await pick()
  await click('Open #general')
  api.group.bots.find((bot) => bot.botId === 'notes')!.inactive = true
  await click('Open #design')
  await click('Send message')
  expect(send.mock.calls.map(([m]) => [m.text, m.mentions])).toEqual([['@Notes ', []], ['@Notes ', []]])
})

it('keeps a picked bot on retry after restart and gives the same words a new ID when the choice changes', async () => {
  const mms = keeper()
  const { send } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  const { saves } = mms
  mms.state.refuse = 'storage_unavailable'
  await composeMessage('@Notes check')
  await typeMessage('@No')
  await composerKey('Tab')
  await typeMessage('@Notes check')
  await click('Send message')
  expect(saves.map((m) => m.mentions)).toEqual([[], ['notes']])
  expect(saves[1]!.clientMessageId).not.toBe(saves[0]!.clientMessageId)
  mms.state.refuse = undefined
  send.mockRejectedValueOnce(coded('id_conflict'))
  await click('Send message')
  await settle()
  expect([...mms.entries.values()].map((m) => m.input)).toEqual([saves[1]])
  await restart()
  await click('Retry')
  await settle()
  expect(send.mock.calls.map(([m]) => m)).toEqual([saves[1], saves[1]])
  expect(said()).toEqual(['@Notes check: sent'])
})

it('keeps a new choice made while the same words are being saved as plain text', async () => {
  const mms = keeper()
  const { send } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  const saved = held<void>()
  mms.state.before = (method) => method === 'groups.unsent.save' ? saved.promise : Promise.resolve()
  await composeMessage('@Notes ')
  await typeMessage('@No')
  await composerKey('Tab')
  await saved.release()
  await settle()
  expect(box()).toBe('@Notes ')
  await click('Send message')
  await settle()
  expect(send.mock.calls.map(([m]) => [m.text, m.mentions])).toEqual([['@Notes ', []], ['@Notes ', ['notes']]])
})

it('empties the box only once the message is kept, keeps what is typed meanwhile, and takes a second press for none', async () => {
  const mms = keeper()
  const { send } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  const saved = held<void>()
  mms.state.before = (method) => (method === 'groups.unsent.save' ? saved.promise : Promise.resolve())
  await composeMessage('Hello')
  expect([box(), said(), losing()]).toEqual(['Hello', [], true])
  await composeMessage('Hello')
  await typeMessage('Hello and more')
  await saved.release()
  await settle()
  expect([box(), said(), losing()]).toEqual([' and more', ['Hello: sent'], false])
  expect(mms.calls.filter((call) => call !== 'list')).toEqual(['save', 'send'])
  expect(send).toHaveBeenCalledOnce()
  expect(send.mock.calls[0]![0]).toEqual({
    groupId: 'atlas', channelId: 'design', clientMessageId: expect.stringMatching(/^[0-9a-f]{32}$/), createdAt: expect.any(Number), text: 'Hello', mentions: []
  })
  expect(mms.entries.size).toBe(0)
})

it.each([['before it reaches the server', 'request' as const], ['after the server has it, before its answer', 'answer' as const]])(
  'goes on with what was sent when the window ends %s: once, unchanged and in order',
  async (_when, way) => {
    const mms = keeper()
    const { all, state, send } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
    await openDesign()
    await settle()
    state.way = way
    await composeMessage('First')
    await composeMessage('Second')
    const keys = mine().map((m) => m.key)
    expect(mms.texts()).toEqual(['First: queued', 'Second: queued'])
    expect(losing()).toBe(false)
    const [before] = send.mock.calls.map(([input]) => input)
    state.way = 'good'
    await restart()
    await composeMessage('Third')
    await settle()
    expect(said()).toEqual(['First: sent', 'Second: sent', 'Third: sent'])
    expect(all.slice(3).map((m) => m.sentAs)).toEqual([...keys, mine()[2]!.key])
    for (const [input] of send.mock.calls) if (input.clientMessageId === keys[0]) expect(input).toEqual(before)
    expect(mms.entries.size).toBe(0)
  }
)

it('sends nothing new before it knows what still waits', async () => {
  const mms = keeper()
  const { all, state } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  state.way = 'request'
  await composeMessage('First')
  state.way = 'good'
  const listed = held<void>()
  mms.state.before = (method) => (method === 'groups.unsent.list' ? listed.promise : Promise.resolve())
  await restart()
  await composeMessage('Second')
  await settle()
  expect(all).toHaveLength(3)
  await listed.release()
  await settle()
  expect(all.slice(3).map((m) => m.text)).toEqual(['First', 'Second'])
  expect(said()).toEqual(['First: sent', 'Second: sent'])
})

it('shows a message to nobody but the account it was written under, and sends it for no other', async () => {
  let account = 'mina'
  const mms = keeper(() => account)
  const { all, state, accountChanged } = design({ keeper: mms, hosted: hostedBy(() => account) })
  await openDesign()
  await settle()
  state.way = 'request'
  await composeMessage('For Mina')
  for (const other of ['kim', 'local']) {
    account = other
    await accountChanged()
    await settle()
    expect(useGroupsStore.getState().chat!.outbox.store.getState().channels.size).toBe(0)
    state.way = 'good'
    await restart()
    expect(document.body.textContent).not.toContain('For Mina')
    expect(find('Unsent messages1')).toBeUndefined()
  }
  expect(all).toHaveLength(3)
  expect(mms.texts()).toEqual(['For Mina: queued'])
  account = 'mina'
  await accountChanged()
  await restart()
  expect(said()).toEqual(['For Mina: sent'])
  expect(all).toHaveLength(4)
})

it.each(['is not listed any more', 'is joined anew as another member'])('never sends a message elsewhere when its Group %s, and leaves it to its owner', async (how) => {
  const mms = keeper()
  const { all, gone, state } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  state.way = 'request'
  await composeMessage('Written before')
  if (how.startsWith('is not')) gone.add('atlas')
  else {
    api.group.members[0].memberId = api.group.myMemberId = 'mina-again'
    api.group.bots = []
  }
  state.way = 'good'
  await restart()
  expect(all).toHaveLength(3)
  expect(said()).toEqual([])
  await click('Unsent messages1')
  const dialog = document.body.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain('Atlas · #design')
  expect(dialog.textContent).toContain('Written before')
  expect(dialog.querySelector('[aria-label="Copy"]')).not.toBeNull()
  mms.state.stuck = true
  await click('Remove')
  expect(toasts.at(-1)).toContain('couldn’t remove')
  expect(dialog.textContent).toContain('Written before')
  mms.state.stuck = false
  await click('Remove')
  expect(mms.entries.size).toBe(0)
  expect(find('Unsent messages1')).toBeUndefined()
  expect(all).toHaveLength(3)
})

it.each(['access_denied', 'id_conflict'])('leaves a message refused with %s to its owner, also after a restart', async (code) => {
  const mms = keeper()
  const { all, send, state } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  const works = send.getMockImplementation()!
  send.mockRejectedValue(coded(code))
  await composeMessage('Refused')
  await settle()
  expect(said()).toEqual(['Refused: not sent'])
  // A conflict does not say that the first attempt failed.
  expect(host.querySelector('.bot-not-sent')!.textContent).toContain(code === 'id_conflict' ? 'May not have been sent' : 'Not sent')
  expect(mms.texts()).toEqual(['Refused: failed'])
  send.mockClear()
  send.mockImplementation(works)
  await restart()
  expect(said()).toEqual(['Refused: not sent'])
  expect(send).not.toHaveBeenCalled()
  state.way = 'request'
  await click('Retry')
  expect(mms.texts()).toEqual(['Refused: queued'])
  state.way = 'good'
  await restart()
  expect(said()).toEqual(['Refused: sent'])
  expect(all).toHaveLength(4)
})

it('holds back what follows a refused message until the channel can be read again', async () => {
  const mms = keeper()
  const { open, send } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  const answer = held<never>()
  send.mockImplementationOnce(() => answer.promise)
  await composeMessage('First')
  await composeMessage('Second')
  const reads = open.getMockImplementation()!
  open.mockRejectedValue(coded('access_denied'))
  await answer.refuse(coded('access_denied'))
  await settle()
  expect(send).toHaveBeenCalledOnce()
  expect(mms.texts()).toEqual(['First: failed', 'Second: queued'])
  open.mockImplementation(reads)
})

it.each([
  ['without a keyring', 'unprotected', 'kim'],
  ['without a keyring, while nobody can tell who is signed in', 'unprotected', null],
  ['kept on this computer', undefined, 'kim']
])('neither shows nor sends a message, %s, to another account, and gives it back to its own', async (_how, refuse, next) => {
  let account: string | null = 'mina'
  const mms = keeper(() => account ?? 'unknown')
  const { all, state, send, accountChanged, relist } = design({ keeper: mms, hosted: () => ({ ...hostedBy(() => account ?? 'mina')(), groupsOwner: account }) })
  await openDesign()
  await settle()
  mms.state.refuse = refuse
  state.way = 'request'
  await composeMessage('Only Mina')
  if (refuse) await click('Send anyway')
  expect(said()).toEqual(['Only Mina: on its way'])
  send.mockClear()
  // The way is good again, and the same private Group is listed for whoever is here now.
  state.way = 'good'
  account = next
  await accountChanged()
  await relist()
  await settle()
  expect([said(), send.mock.calls, document.body.textContent!.includes('Only Mina')]).toEqual([[], [], false])
  // Closing the window would still lose it.
  expect(losing()).toBe(!!refuse)
  if (next && refuse) {
    // That the last person sent without a keyring says nothing about this one.
    await composeMessage('From Kim')
    expect([box(), !!find('Send anyway')]).toEqual(['From Kim', true])
    await typeMessage('')
  }
  account = 'mina'
  await accountChanged()
  await relist()
  await settle()
  if (find('Open #design')) await click('Open #design')
  await vi.waitFor(() => expect(said()).toEqual(['Only Mina: sent']))
  expect(all.slice(3).map((m) => m.text)).toEqual(['Only Mina'])
})

it('sends nothing of the account before when the Groups are listed again before the window hears of the change', async () => {
  let account = 'mina', told = 'mina'
  const mms = keeper(() => account)
  const { state, send, relist, accountChanged } = design({ keeper: mms, hosted: hostedBy(() => told) })
  await openDesign()
  await settle()
  mms.state.refuse = 'unprotected'
  state.way = 'request'
  await composeMessage('Only Mina')
  await click('Send anyway')
  send.mockClear()
  state.way = 'good'
  account = 'kim'
  // The Group's client restarted for Kim. This window still thinks that it is Mina's.
  await act(async () => useGroupsStore.getState().chat!.interrupt())
  await relist()
  await settle()
  expect(send).not.toHaveBeenCalled()
  told = 'kim'
  await accountChanged()
  await settle()
  expect([send.mock.calls, said()]).toEqual([[], []])
})

it.each(['its Group is gone', 'its Group goes while this window lists it', 'its Group was joined anew', 'its Group is still there'])('tries a message that only opens later by the newest list alone: %s', async (how) => {
  const mms = keeper()
  const { all, state, gone, send, relist } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  state.way = 'request'
  await composeMessage('Written before')
  const [[id, entry]] = [...mms.entries]
  mms.entries.clear()
  mms.state.unreadable = [id!]
  if (how.endsWith('is gone')) gone.add('atlas')
  if (how.endsWith('anew')) {
    api.group.members[0].memberId = api.group.myMemberId = 'mina-again'
    api.group.bots = []
  }
  await restart()
  await relist()
  if (how.includes('goes')) gone.add('atlas')
  send.mockClear()
  // The keyring opens, or the window that had it closed.
  mms.entries.set(id!, entry!)
  mms.state.unreadable = []
  state.way = 'good'
  const there = how.endsWith('there')
  for (let n = 0; n < 2; n++) {
    await relist()
    await settle()
    expect(send).toHaveBeenCalledTimes(there ? 1 : 0)
  }
  expect(all).toHaveLength(there ? 4 : 3)
  expect(!!find('Unsent messages1')).toBe(!there)
})

it('sends nothing by itself that was written while no account was ever known, once its window is back in the profile', async () => {
  const mms = keeper()
  let owner: string | null = null
  const { state, send, relist } = design({ keeper: mms, hosted: () => ({ ...hostedBy(() => 'mina')(), groupsOwner: owner }) })
  await openDesign()
  await settle()
  state.way = 'request'
  await composeMessage('Whose')
  expect([box(), said(), losing(), !!find('Send anyway')]).toEqual(['Whose', [], false, false])
  expect(host.querySelector('.composer-notice')!.textContent).toContain('can’t save this message right now')
  // Retrying while the owner is still unknown keeps it unsent and unsaved.
  await click('Try again')
  await settle()
  expect([box(), said(), losing(), mms.calls]).toEqual(['Whose', [], false, []])
  send.mockClear()
  state.way = 'good'
  await restart()
  expect([said(), send.mock.calls]).toEqual([[], []])
  owner = 'mina'
  await act(async () => relist())
  await settle()
  expect([said(), send.mock.calls]).toEqual([[], []])
  await composeMessage('Whose')
  await settle()
  expect(mms.calls.includes('save')).toBe(true)
  expect(said()).toEqual(['Whose: sent'])
})

it('gives a draft, its mentions and its notice to nobody when the first account becomes known', async () => {
  const mms = keeper()
  let owner: string | null = null
  const { send, relist } = design({ keeper: mms, hosted: () => ({ ...hostedBy(() => 'mina')(), groupsOwner: owner }) })
  await openDesign()
  await settle()
  await act(async () => useGroupsStore.getState().chat!.edit(useGroupsStore.getState().view!, '@Notes hello', { start: 0, end: 6, botId: 'notes' }))
  await composerKey('Enter')
  expect([box(), said(), losing(), !!find('Send anyway')]).toEqual(['@Notes hello', [], false, false])
  expect(host.querySelector('.composer-name')!.textContent).toBe('@Notes')
  expect(host.querySelector('.group-composer-notices')!.textContent).toContain('can’t save this message right now')
  expect(find('Try again')).toBeDefined()
  expect([mms.saves, send.mock.calls]).toEqual([[], []])
  // Even a direct bypass call while unknown never saves or sends.
  await act(async () => useGroupsStore.getState().chat!.send(useGroupsStore.getState().view!, '@Notes hello', true))
  expect([mms.saves, send.mock.calls]).toEqual([[], []])
  owner = 'mina'
  await act(async () => relist())
  await settle()
  const { store } = useGroupsStore.getState().chat!
  expect([box(), said(), losing(), store.getState().drafts.size, store.getState().notKept.size]).toEqual(['', [], false, 0, 0])
  expect(onScreen()).not.toContain('@Notes hello')
  expect(host.querySelector('.composer-name')).toBeNull()
  expect(host.querySelector('.composer-notice')).toBeNull()
  expect([mms.saves, send.mock.calls]).toEqual([[], []])
})

it('keeps an unavailable draft and its notice when the same verified account returns, and retries once with the same ID', async () => {
  let account: string | null = 'mina'
  const mms = keeper(() => account ?? 'unknown')
  const { send, accountChanged, relist } = design({ keeper: mms, hosted: () => ({ ...hostedBy(() => account ?? 'mina')(), groupsOwner: account }) })
  await openDesign()
  await settle()
  mms.state.refuse = 'unavailable'
  await act(async () => useGroupsStore.getState().chat!.edit(useGroupsStore.getState().view!, '@Notes hello', { start: 0, end: 6, botId: 'notes' }))
  await composerKey('Enter')
  expect([box(), said(), losing(), !!find('Send anyway')]).toEqual(['@Notes hello', [], false, false])
  expect(host.querySelector('.composer-name')!.textContent).toBe('@Notes')
  expect(host.querySelector('.group-composer-notices')!.textContent).toContain('can’t save this message right now')
  expect(find('Try again')).toBeDefined()
  expect(mms.saves).toHaveLength(1)
  const firstId = mms.saves[0]!.clientMessageId
  expect(send.mock.calls).toEqual([])
  account = null
  await accountChanged()
  await relist()
  await settle()
  expect(onScreen()).not.toContain('@Notes hello')
  expect(host.querySelector('.composer-notice')).toBeNull()
  mms.state.refuse = undefined
  account = 'mina'
  await accountChanged()
  await relist()
  await settle()
  expect([box(), said(), losing()]).toEqual(['@Notes hello', [], false])
  expect(host.querySelector('.composer-name')!.textContent).toBe('@Notes')
  expect(host.querySelector('.group-composer-notices')!.textContent).toContain('can’t save this message right now')
  expect(find('Try again')).toBeDefined()
  expect(mms.saves).toHaveLength(1)
  expect(send.mock.calls).toEqual([])
  await click('Try again')
  await settle()
  expect(mms.saves).toHaveLength(2)
  expect(mms.saves[1]!.clientMessageId).toBe(firstId)
  expect(mms.saves[1]!.mentions).toEqual(['notes'])
  expect(send.mock.calls).toHaveLength(1)
  expect(send.mock.calls[0]![0].clientMessageId).toBe(firstId)
  expect(send.mock.calls[0]![0].mentions).toEqual(['notes'])
  expect(said()).toEqual(['@Notes hello: sent'])
})

it.each(['directly', 'through unknown'])('shows and sends nothing from an unavailable draft when another account replaces it %s', async (how) => {
  let account: string | null = 'mina'
  const mms = keeper(() => account ?? 'unknown')
  const { send, accountChanged, relist } = design({ keeper: mms, hosted: () => ({ ...hostedBy(() => account ?? 'mina')(), groupsOwner: account }) })
  await openDesign()
  await settle()
  mms.state.refuse = 'unavailable'
  await composeMessage('For Mina')
  expect(find('Try again')).toBeDefined()
  if (how === 'through unknown') {
    account = null
    await accountChanged()
    await relist()
    await settle()
  }
  send.mockClear()
  mms.state.refuse = undefined
  account = 'kim'
  await accountChanged()
  await relist()
  await settle()
  expect([box(), said(), send.mock.calls, document.body.textContent!.includes('For Mina')]).toEqual(['', [], [], false])
  expect(host.querySelector('.composer-notice')).toBeNull()
})

it('drops an in-flight Try again save when another account replaces the first one', async () => {
  let account = 'mina'
  const mms = keeper(() => account)
  const save = held<void>()
  const { send, accountChanged, relist } = design({ keeper: mms, hosted: hostedBy(() => account) })
  await openDesign()
  await settle()
  mms.state.refuse = 'unavailable'
  await composeMessage('For Mina')
  expect(find('Try again')).toBeDefined()
  mms.state.refuse = undefined
  const originalAnswer = mms.answer
  mms.answer = async (method, input, sendMessage) => {
    if (method === 'groups.unsent.save') {
      mms.calls.push('save')
      await save.promise
      mms.answer = originalAnswer
      return { order: 1 }
    }
    return originalAnswer(method, input, sendMessage)
  }
  const savesBefore = mms.calls.filter((c) => c === 'save').length
  await click('Try again')
  expect(mms.calls.filter((c) => c === 'save')).toHaveLength(savesBefore + 1)
  send.mockClear()
  account = 'kim'
  await accountChanged()
  await relist()
  await settle()
  await save.release()
  await settle()
  expect([box(), said(), send.mock.calls, document.body.textContent!.includes('For Mina')]).toEqual(['', [], [], false])
  expect(host.querySelector('.composer-notice')).toBeNull()
  await composeMessage('From Kim')
  await settle()
  expect(said()).toEqual(['From Kim: sent'])
})

it.each(['its save', 'the list of what waits'])('sends nothing to a Group that the newest list lacks while %s is on its way, and goes on once it is back', async (what) => {
  const mms = keeper()
  const { all, gone, state, relist, send } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  const answer = held<void>()
  vi.useFakeTimers()
  try {
    await openDesign()
    await pass(50)
    state.way = 'request'
    if (what === 'its save') mms.state.before = (method) => (method === 'groups.unsent.save' ? answer.promise : Promise.resolve())
    await composeMessage('No longer allowed')
    await pass(50)
    send.mockClear()
    gone.add('atlas')
    if (what !== 'its save') mms.state.before = (method) => (method === 'groups.unsent.list' ? answer.promise : Promise.resolve())
    const asked = mms.calls.length
    await relist()
    await pass(50)
    expect(mms.calls.slice(asked)).toContain('list')
    state.way = 'good'
    if (what === 'its save') await answer.release()
    await pass(10_000)
    expect([send.mock.calls, all.length]).toEqual([[], 3])
    await answer.release()
    await pass(1000)
    expect([send.mock.calls, mms.texts()]).toEqual([[], ['No longer allowed: queued']])
    gone.delete('atlas')
    await relist()
    await pass(9000)
    expect(all.slice(3).map((m) => m.text)).toEqual(['No longer allowed'])
    expect(mms.entries.size).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('has the next window keep a refusal that the disk did not take, and warns until it is kept', async () => {
  const mms = keeper()
  const { send } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  mms.state.full = true
  send.mockRejectedValue(coded('access_denied'))
  await composeMessage('Refused')
  await settle()
  send.mockClear()
  toasts.length = 0
  await restart()
  const warned = () => toasts.filter((toast) => toast.includes('may be sent by itself after a restart')).length
  expect([said(), losing(), warned()]).toEqual([['Refused: not sent'], true, 1])
  // Said once, also when it fails again.
  await click('Refresh Groups')
  await settle()
  expect([losing(), warned()]).toEqual([true, 1])
  mms.state.full = false
  await click('Refresh Groups')
  await settle()
  expect([said(), losing(), mms.texts()]).toEqual([['Refused: not sent'], false, ['Refused: failed']])
  expect(send).not.toHaveBeenCalled()
})

it('sends nothing from the notice of a box that is closed, and keeps its text', async () => {
  const mms = keeper()
  const { all, open, reread } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  mms.state.refuse = 'storage_unavailable'
  await composeMessage('Not safe')
  const works = open.getMockImplementation()!
  open.mockRejectedValue(coded('access_denied'))
  await reread()
  await settle()
  expect([host.querySelector('textarea')!.disabled, box()]).toEqual([true, 'Not safe'])
  expect(button('Send anyway').disabled).toBe(true)
  await act(async () => button('Send anyway').click())
  await settle()
  expect([box(), said(), all.length, losing()]).toEqual(['Not safe', [], 3, false])
  open.mockImplementation(works)
  await click('Retry')
  await settle()
  await click('Send anyway')
  await settle()
  expect([box(), all.slice(3).map((m) => m.text)]).toEqual(['', ['Not safe']])
})

it('says so when it can not be kept that a message was given up, and closing is no quiet way out', async () => {
  const mms = keeper()
  const { send, state, relist } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  mms.state.full = true
  const works = send.getMockImplementation()!
  send.mockRejectedValue(coded('id_conflict'))
  await composeMessage('Refused')
  await settle()
  expect([said(), losing()]).toEqual([['Refused: not sent'], true])
  expect(toasts.at(-1)).toContain('may be sent by itself after a restart')
  // Nor is it sent again before MMS knows.
  send.mockClear()
  send.mockImplementation(works)
  await click('Retry')
  await settle()
  expect([said(), send.mock.calls]).toEqual([['Refused: not sent'], []])
  mms.state.full = false
  await relist()
  await settle()
  expect([said(), losing()]).toEqual([['Refused: not sent'], false])
  state.way = 'good'
  await click('Retry')
  await settle()
  expect(said()).toEqual(['Refused: sent'])
})

it('lets go of a message that another window removed or confirmed', async () => {
  const mms = keeper()
  const { all, state, relist } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  vi.useFakeTimers()
  try {
    await openDesign()
    await act(async () => vi.advanceTimersByTimeAsync(50))
    state.way = 'request'
    await composeMessage('First')
    await composeMessage('Second')
    const [first, second] = [...mms.entries.keys()]
    mms.entries.delete(first!)
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(said()).toEqual(['Second: on its way'])
    mms.entries.delete(second!)
    await relist()
    await act(async () => vi.advanceTimersByTimeAsync(50))
    expect(said()).toEqual([])
    state.way = 'good'
    await act(async () => vi.advanceTimersByTimeAsync(60_000))
    expect(all).toHaveLength(3)
  } finally {
    vi.useRealTimers()
  }
})

it.each([['unprotected', false], ['storage_unavailable', true]])('leaves a message that can not be kept (%s) in its box and says so, until the person sends it anyway', async (code, asksAgain) => {
  const mms = keeper()
  const { all, state } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  mms.state.refuse = code
  await composeMessage('Not safe')
  expect([box(), said()]).toEqual(['Not safe', []])
  expect(host.querySelector('.composer-notice')!.textContent).toMatch(/it is lost if Mousse closes too soon/)
  expect(all).toHaveLength(3)
  await click('Send anyway')
  await settle()
  expect([box(), said()]).toEqual(['', ['Not safe: sent']])
  expect(host.querySelector('.composer-notice')).toBeNull()
  // It is told once that this computer has no vault. A disk that failed is news each time.
  state.way = 'request'
  await composeMessage('The next')
  expect(!!find('Send anyway')).toBe(asksAgain)
  if (asksAgain) await click('Send anyway')
  expect(said()).toEqual(['Not safe: sent', 'The next: on its way'])
  // Only this window has it.
  expect(losing()).toBe(true)
  expect(mms.entries.size).toBe(0)
})

it.each([
  ['limit', 'Too many messages'],
  ['stale_revision', 'can’t send this just now'],
  ['invalid_params', 'can’t be saved on this computer'],
  ['invalid_request', 'can’t be saved on this computer'],
  ['id_conflict', 'can’t be saved on this computer']
])('keeps the box as it is when MMS answers a save with %s', async (code, says) => {
  const mms = keeper()
  const { all } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  mms.state.refuse = code
  await composeMessage('Later')
  expect(box()).toBe('Later')
  expect(host.querySelector('.composer-notice')!.textContent).toContain(says)
  expect(find('Send anyway')).toBeUndefined()
  expect(find('Try again')).toBeUndefined()
  mms.state.refuse = undefined
  await composeMessage('Later')
  await settle()
  expect([box(), said()]).toEqual(['', ['Later: sent']])
  expect(all).toHaveLength(4)
})

it('does not offer Send anyway or bypass saving when MMS answers a save with unavailable, and retries cleanly', async () => {
  const mms = keeper()
  const { all } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  mms.state.refuse = 'unavailable'
  await composeMessage('Wait')
  expect([box(), said(), losing()]).toEqual(['Wait', [], false])
  expect(host.querySelector('.composer-notice')!.textContent).toContain('can’t save this message right now')
  expect(find('Send anyway')).toBeUndefined()
  // Even a direct bypass call must not skip saving after an unavailable refusal.
  await act(async () => useGroupsStore.getState().chat!.send(useGroupsStore.getState().view!, 'Wait', true))
  expect([box(), said(), losing()]).toEqual(['Wait', [], false])
  mms.state.refuse = undefined
  await click('Try again')
  await settle()
  expect([box(), said()]).toEqual(['', ['Wait: sent']])
  expect(all).toHaveLength(4)
})

it('refuses a stale Send anyway bypass once the owner becomes unknown after a storage failure', async () => {
  const mms = keeper()
  const { all } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  mms.state.refuse = 'storage_unavailable'
  await composeMessage('Stale')
  expect(find('Send anyway')).toBeDefined()
  mms.state.refuse = undefined
  await act(async () => {
    const chat = useGroupsStore.getState().chat!
    chat.identify(null)
    await chat.send(useGroupsStore.getState().view!, 'Stale', true)
  })
  expect([said(), losing()]).toEqual([[], false])
  expect(all).toHaveLength(3)
})

it('takes a message out of the box that was kept although the answer to its save was lost', async () => {
  const mms = keeper()
  const { all } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  const answer = mms.answer
  mms.answer = async (method, input, send) => {
    const reply = await answer(method, input, send)
    if (method === 'groups.unsent.save') throw coded('service_connection_lost')
    return reply
  }
  await composeMessage('Kept')
  expect(box()).toBe('Kept')
  mms.answer = answer
  await click('Refresh Groups')
  await settle()
  expect([box(), said()]).toEqual(['', ['Kept: sent']])
  expect(all).toHaveLength(4)
})

it('says once that some messages can not be read, and keeps its own', async () => {
  const mms = keeper()
  const { state, relist } = design({ keeper: mms, hosted: hostedBy(() => 'mina') })
  await openDesign()
  await settle()
  state.way = 'request'
  await composeMessage('Mine')
  mms.state.unreadable = [mine()[0]!.key, 'e'.repeat(32)]
  mms.entries.clear()
  await relist()
  await relist()
  await settle()
  expect(said()).toEqual(['Mine: on its way'])
  expect(toasts.filter((toast) => toast.includes('can’t read some unsent'))).toHaveLength(1)
})

it('lets go of a message whose answer was lost, once more came after it than one page holds', async () => {
  const { all, state, post, send } = design()
  vi.useFakeTimers()
  try {
    await openDesign()
    await pass(20)
    state.way = 'answer'
    await composeMessage('Same')
    const [{ key }] = mine()
    await click('Open #general')
    for (let n = 0; n < 20; n++) all.push(row(all.length + 1))
    post('Same')
    state.way = 'good'
    await click('Open #design')
    await pass(60_000)
    // Sent again under the same ID, it is the one the server had: it stands where it was written, above this page.
    expect(shown()).toEqual(range(14, 25))
    expect(said()).toEqual(['Same: sent'])
    expect(new Set(send.mock.calls.map(([input]) => input.clientMessageId))).toEqual(new Set([key]))
    expect(all).toHaveLength(25)
  } finally {
    vi.useRealTimers()
  }
})

it('shows no kept message beside a send that it may be, and takes none for proof', async () => {
  let keeps: Kept | null = null
  const { all, open, state, connection } = design({ kept: async () => keeps })
  await openDesign()
  await settle()
  state.way = 'answer'
  state.names = false
  // The answer is lost, and the connection to the service too, before the channel was read again.
  open.mockImplementation(() => new Promise(() => {}))
  await composeMessage('Same')
  const [{ key }] = mine()
  keeps = kept(all.map(({ sentAs: _, ...m }) => m))
  await connection('reconnecting')
  await connection('ready')
  await settle()
  await act(async () => useGroupsStore.getState().refresh())
  await settle()
  // Nothing was read from the server since, so nothing says that it arrived.
  expect(shown().filter((n) => n <= 3)).toEqual([1, 2, 3])
  expect(mine()).toEqual([{ text: 'Same', key, says: 'on its way' }])
})

it('asks about every message without an answer, never about more than 64 at once', async () => {
  const { asked, all, reread, post } = design()
  await openDesign()
  await settle()
  const { chat, view } = useGroupsStore.getState()
  const id = (n: number) => n.toString(16).padStart(32, '0')
  const unsure = range(1, 130).map((n) => ({
    input: { groupId: 'atlas', channelId: 'design', clientMessageId: id(n), text: 'Same', mentions: [] }, state: 'failed' as const, since: 0, after: '3', maybe: true
  }))
  await act(async () => chat!.outbox.store.setState({ channels: new Map([[chat!.key(view!), unsure]]) }))
  for (const n of [1, 70, 130]) post('Same', id(n))
  asked.length = 0
  await reread()
  await settle()
  expect(asked.map(({ method, ids }) => [method, ids.length])).toEqual([['groups.open', 64], ['groups.history', 64], ['groups.history', 2]])
  expect(new Set(asked.flatMap(({ ids }) => ids)).size).toBe(130)
  const sent = mine().filter(({ says }) => says === 'sent')
  expect(sent.map(({ key }) => key)).toEqual([1, 70, 130].map(id))
  expect(mine()).toHaveLength(130)
  expect(all).toHaveLength(6)
})

it.each(['access to the channel was lost', 'another account signed in'])('takes no word about a message from a read that ends after %s', async (what) => {
  const { state, open, reread, forget } = design()
  await openDesign()
  await settle()
  state.way = 'answer'
  await composeMessage('Same')
  const late = held<void>()
  const answers = open.getMockImplementation()!
  open.mockImplementationOnce(async (input) => (await late.promise, answers(input)))
  open.mockImplementation(() => new Promise(() => {}))
  await reread()
  const { chat, view } = useGroupsStore.getState()
  if (what.startsWith('access')) await forget({ groupId: 'atlas', channelId: 'design' })
  else await act(async () => chat!.forgetAllHistory())
  await late.release()
  await settle()
  expect(chat!.outbox.store.getState().channels.get(chat!.key(view!))!.map((m) => m.state)).toEqual(['queued'])
  expect(shown()).not.toContain(4)
})

it.each<[string, GroupForgotten, number[]]>([
  ['the refused channel', { groupId: 'atlas', channelId: 'design' }, []],
  ['everything', {}, []],
  ['messages past the retention', { groupId: 'atlas', channelId: 'design', before: '3' }, [3]],
  ['another channel', { groupId: 'atlas', channelId: 'general' }, [1, 2, 3]],
  ['another Group', { groupId: 'second' }, [1, 2, 3]]
])('drops %s from a channel left on screen, and asks the server again', async (_name, what, expected) => {
  const { open, forget } = profileClient(undefined, [], { kept: async () => null })
  open.mockImplementation(serves(() => 3))
  await openDesign()
  expect(shown()).toEqual([1, 2, 3])
  open.mockClear()
  open.mockImplementation(() => new Promise(() => {}))
  await forget(what)
  expect(shown()).toEqual(expected)
  expect(open).toHaveBeenCalledTimes(expected.length === 3 ? 0 : 1)
})

it('keeps the reader in place for a message of theirs from another device, not for one sent here', async () => {
  const mine = (n: number) => ({ ...row(n), memberId: 'mina' })
  let all = rows(1, 3)
  const { open, push, send } = profileClient(undefined, [], { watch: true, kept: async () => kept(rows(1, 3)) })
  open.mockImplementation(async () => ({ messages: all }))
  await openDesign()
  await settle()
  const chat = useGroupsStore.getState().chat!
  // jsdom has no layout: scroll by telling the list how tall it is.
  const list = host.querySelector<HTMLElement>('.group-transcript')!
  Object.defineProperties(list, { scrollHeight: { value: 900 }, clientHeight: { value: 100 } })
  list.querySelector('[data-message-id]')!.getBoundingClientRect = () => ({ top: 5, bottom: 20 }) as DOMRect
  // The first is the browser's, for the new size. The second is the reader's.
  await act(async () => void list.dispatchEvent(new Event('scroll')))
  expect(chat.place()).toBeUndefined()
  list.scrollTop = 0
  await act(async () => void list.dispatchEvent(new Event('scroll')))
  expect(chat.place()).toMatchObject({ messageId: 'm1' })
  all = [...all, mine(4)]
  await push(live('design', [mine(4)]))
  expect(shown()).toEqual([1, 2, 3, 4])
  expect(chat.place()).toMatchObject({ messageId: 'm1' })
  send.mockImplementationOnce(async (input) => {
    all = [...all, mine(5)]
    return { groupId: input.groupId, channelId: input.channelId, clientMessageId: input.clientMessageId, messageId: 'm5', sequence: '5' }
  })
  await composeMessage('Mine')
  await settle()
  expect(shown()).toEqual([1, 2, 3, 4, 5])
  expect(chat.place()).toBeUndefined()
})

it.each(['details', 'messages', 'list'])('takes kept messages off screen when the %s are refused', async (by) => {
  const { open } = profileClient(undefined, [], { kept: async () => (denied ? null : kept(rows(1, 3))) })
  let denied = false
  const answer = held<never>()
  const refused = { code: 'access_denied' }
  open.mockImplementation(() => answer.promise)
  if (by !== 'messages') vi.spyOn(api, 'groups.info').mockImplementation(() => answer.promise)
  await openDesign()
  expect(shown()).toEqual([1, 2, 3])
  denied = true
  if (by === 'list') {
    api.group.channels.shift()
    await click('Refresh Groups')
  } else await answer.refuse(refused)
  await settle()
  expect(shown()).toEqual([])
  expect(host.textContent).not.toContain('Message 1')
  if (by === 'list') return
  // Opened again while the server is silent: nothing of what was refused comes back.
  open.mockImplementation(() => new Promise(() => {}))
  vi.spyOn(api, 'groups.info').mockImplementation(() => new Promise(() => {}))
  await click('Open #design')
  expect(shown()).toEqual([])
})

it('drops kept messages that arrive after their channel was refused', async () => {
  const late = held<Kept | null>()
  let asked = 0
  const { open } = profileClient(undefined, [], { kept: async ({ channelId }) => (channelId === 'design' && !asked++ ? late.promise : null) })
  const detail = api['groups.channels.info']
  vi.spyOn(api, 'groups.channels.info').mockImplementation(async (input) => {
    if (input.channelId === 'design') throw { code: 'access_denied' }
    return detail(input)
  })
  await openDesign()
  await settle()
  expect(host.textContent).toContain('Notes for general')
  await late.release(kept(rows(1, 3)))
  open.mockImplementation(() => new Promise(() => {}))
  for (const silent of ['groups.info', 'groups.channels.info'] as const)
    vi.spyOn(api, silent).mockImplementation(() => new Promise(() => {}))
  await click('Open #design')
  expect(shown()).toEqual([])
})

it('keeps the messages of a channel where only admins can post', async () => {
  api.group.myMemberId = 'jo'
  api.group.role = 'member'
  const detail = api['groups.channels.info']
  vi.spyOn(api, 'groups.channels.info').mockImplementation(async (input) => ({ ...(await detail(input)), adminsOnly: true }))
  const { open } = profileClient(undefined, [], { kept: async () => kept(rows(1, 3), { myMemberId: 'jo' }) })
  open.mockImplementation(serves(() => 3))
  await openDesign()
  expect(open).toHaveBeenCalledOnce()
  expect(shown()).toEqual([1, 2, 3])
})

it('says why a channel cannot be read above its kept messages', async () => {
  const { open } = profileClient(undefined, [], { kept: async () => kept(rows(1, 3)) })
  open.mockRejectedValue({ code: 'timeout' })
  vi.spyOn(api, 'groups.info').mockRejectedValue({ code: 'timeout' })
  await openDesign()
  expect(shown()).toEqual([1, 2, 3])
  expect(host.querySelector('.group-history-actions')?.textContent).toContain("Could not reach this Group's server")
  expect(find('Retry')).toBeTruthy()
  expect(document.body.querySelector('textarea')?.disabled).toBe(true)
})

it('shows a live message once when its word comes twice, and a read brings it too', async () => {
  const { open, push } = profileClient(undefined, [], { watch: true, kept: async () => kept(rows(1, 3)) })
  open.mockImplementation(serves(() => 4))
  await openDesign()
  await settle()
  await push(live('design', [row(4)]))
  await push(live('design', [row(4)]))
  await refreshMessages()
  expect(shown()).toEqual([1, 2, 3, 4])
})

/** Whether the pane shows, or showed at any moment since, the screen of no chat at all: the one that offers a new bot. */
function newBotScreen() {
  const offered = () => [...host.querySelectorAll('.chat-workspace button')].some((b) => b.textContent === 'New bot')
  let seen = offered()
  new MutationObserver(() => { seen ||= offered() }).observe(host, { childList: true, subtree: true })
  return { now: offered, ever: () => seen || offered() }
}
const coded = (code: string) => Object.assign(new Error(), { code })
const openChannel = () => useGroupsStore.getState().target

// Nobody closed the Group and nobody lost access to it: each of these is something the computer did on its own.
it.each([
  'the networking helper restarts',
  'the account is named later',
  'the service reconnects',
  'the Group client restarts',
  'the list needs a pass the helper cannot give yet',
  'the server is busy',
  'one list leaves the Group out',
  'one list leaves the Group out and its storage is busy',
  'one list leaves the Group out as the account is named',
  'one list leaves the Group out as the account is named, and nothing answers',
  'the Group changes while it is read, twice'
])('keeps the open Group open, and never shows the New bot screen, when %s', async (what) => {
  vi.useFakeTimers()
  try {
    let hosted = { available: true, linked: true, recoveryScope: what.includes('named') ? 'linked' : 'mina', displayName: 'Mina' }
    const client = profileClient(undefined, [], { watch: true, hosted: () => hosted })
    await openDesign()
    expect(host.textContent).toContain('Notes for design')
    const screen = newBotScreen()
    const list = vi.spyOn(api, 'groups.list')
    const refresh = () => act(async () => useGroupsStore.getState().refresh())
    if (what === 'the networking helper restarts') {
      // As MMS reports it: no helper, then one that has not read its sign-in yet, then the same account.
      const before = hosted
      for (const next of [{ ...before, available: false, linked: false, recoveryScope: 'signed-out' }, { ...before, linked: false, recoveryScope: 'signed-out' }, before]) {
        hosted = next
        await client.accountChanged()
        expect(openChannel()).toEqual({ groupId: 'atlas', channelId: 'design' })
      }
    } else if (what.includes('the account is named')) {
      if (what.startsWith('one list')) list.mockResolvedValueOnce({ groups: [api.other] })
      if (what.endsWith('nothing answers')) vi.spyOn(api, 'groups.info').mockRejectedValueOnce(coded('unavailable'))
      hosted = { ...hosted, recoveryScope: 'mina' }
      await client.accountChanged()
    } else if (what === 'the service reconnects') {
      await client.connection('disconnected')
      expect(openChannel()).toEqual({ groupId: 'atlas', channelId: 'design' })
      await client.connection('ready')
    } else if (what === 'the Group client restarts') await client.disconnect(useGroupsStore.getState().profile!)
    else if (what.startsWith('one list')) {
      if (what.endsWith('busy')) vi.spyOn(api, 'groups.info').mockRejectedValueOnce(coded('storage_unavailable'))
      list.mockResolvedValueOnce({ groups: [api.other] })
      await refresh()
    } else if (what.startsWith('the Group changes')) {
      const info = api['groups.info']
      const ahead = async (input: { groupId: string }) => ({ ...(await info(input)), revision: '9007199254740999' })
      vi.spyOn(api, 'groups.info').mockImplementationOnce(ahead).mockImplementationOnce(ahead)
      await refresh()
    } else {
      list.mockRejectedValueOnce(coded(what === 'the server is busy' ? 'busy' : 'pass_required'))
      await refresh()
    }
    // It comes back by itself: nobody presses anything. Nothing is asked by time either.
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    const asked = client.request.mock.calls.length
    await act(async () => vi.advanceTimersByTimeAsync(600_000))
    expect(client.request.mock.calls.length).toBe(asked)
    // What MMS says after a request failed and something changed (`GroupService.mayWorkNow`).
    if (/pass|busy|nothing answers/.test(what)) await client.relist()
    else if (what.startsWith('the Group changes')) await client.push({ groupId: 'atlas', reason: 'revision', revision: '9007199254740999' })
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(screen.ever()).toBe(false)
    expect(openChannel()).toEqual({ groupId: 'atlas', channelId: 'design' })
    expect(host.textContent).toContain('Notes for design')
    expect(button('Open #design').getAttribute('aria-current')).toBe('true')
    expect(host.querySelector('.chat-workspace [role="alert"]')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('still sends in another Group, and keeps the draft, while the open Group is left out and does not answer', async () => {
  let account = 'linked'
  const { accountChanged, send } = profileClient(undefined, [], {
    hosted: () => ({ available: true, linked: true, groupsOwner: 'mina', recoveryScope: account, displayName: 'Mina' })
  })
  await openDesign()
  await typeMessage('Not sent yet')
  vi.spyOn(api, 'groups.list').mockResolvedValueOnce({ groups: [api.other] })
  vi.spyOn(api, 'groups.info').mockRejectedValueOnce(coded('unavailable'))
  account = 'mina'
  await accountChanged()
  await act(async () => useChatsStore.getState().openGroup('second', 'general'))
  await composeMessage('Elsewhere')
  expect(send.mock.calls.map(([input]) => [input.groupId, input.text])).toEqual([['second', 'Elsewhere']])
  await act(async () => useGroupsStore.getState().refresh())
  await act(async () => useChatsStore.getState().openGroup('atlas', 'design'))
  expect(document.body.querySelector('textarea')?.value).toBe('Not sent yet')
})

it('shows the Group until the bot opened from it is ready, not the New bot screen', async () => {
  profileClient()
  await openDesign()
  const screen = newBotScreen()
  const messages = Promise.withResolvers<void>()
  const loadChat = vi.spyOn(useBotsStore.getState(), 'loadChat').mockReturnValue(messages.promise)
  useBotsStore.setState({ loadChat })
  let opening!: Promise<void>
  await act(async () => { opening = useChatsStore.getState().openBot('review-bot') })
  expect(useChatsStore.getState().openingBotId).toBe('review-bot')
  expect(host.textContent).toContain('Notes for design')
  expect(screen.ever()).toBe(false)
  await act(async () => { messages.resolve(); await opening })
  expect(openChannel()).toBeNull()
  expect(useChatsStore.getState().activeBotId).toBe('review-bot')
})

it('asks for Groups made on other devices when the window comes back and is signed in, never while it just stays open', async () => {
  let linked = true
  const client = profileClient(undefined, [], { watch: true, hosted: () => ({ available: true, linked, recoveryScope: linked ? 'mina' : 'signed-out', displayName: 'Mina' }) })
  const asked = () => client.request.mock.calls.filter(([method]) => (method as string) === 'groups.hosted.sync').length
  const comesBack = () => act(async () => void window.dispatchEvent(new Event('focus')))
  vi.useFakeTimers()
  try {
    await openDesign()
    let before = asked()
    await act(async () => vi.advanceTimersByTimeAsync(3_600_000))
    expect(asked()).toBe(before)
    await comesBack()
    expect(asked()).toBe(before + 1)
    const shown = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    before = asked()
    await comesBack()
    expect(asked()).toBe(before)
    shown.mockRestore()
    linked = false
    await client.accountChanged()
    before = asked()
    await comesBack()
    expect(asked()).toBe(before)
  } finally {
    vi.useRealTimers()
  }
})

it('adds and removes Groups of another device without touching the open Group, its editor or the text being written', async () => {
  const client = profileClient(undefined, [], { watch: true })
  await openDesign()
  await settle()
  await typeMessage('Not sent yet')
  await act(async () => useGroupsStore.setState({ panel: 'channel' }))
  const before = useGroupsStore.getState()
  const calls = client.request.mock.calls.length
  const made = { groupId: 'd'.repeat(32), spaceId: 'e'.repeat(32), name: 'Bororo', discovered: true as const, owned: true, epoch: 0, channels: [] }
  const real = api['groups.list'].bind(api)
  const list = vi.spyOn(api, 'groups.list')
  list.mockImplementation(async (input) => ({ groups: [...(await real(input)).groups, made as never] }))
  await client.relist()
  await settle()
  expect(host.textContent).toContain('Bororo')
  // A list that fails takes nothing away.
  list.mockRejectedValue(coded('unavailable'))
  await client.relist()
  await settle()
  expect(host.textContent).toContain('Bororo')
  list.mockImplementation(real)
  await client.relist()
  await settle()
  expect(host.textContent).not.toContain('Bororo')
  const after = useGroupsStore.getState()
  expect(after.view).toBe(before.view)
  expect(after.panel).toBe('channel')
  expect(document.body.querySelector('textarea')?.value).toBe('Not sent yet')
  // Only the lists were read, with the schedules Channel info shows: the open Group's live updates were never dropped.
  expect(new Set(client.request.mock.calls.slice(calls).map(([method]) => method as string))).toEqual(
    new Set(['groups.list', 'groups.schedules.list', 'groups.rollups.schedules'])
  )
})

it('shows the names of Groups of another device by itself, while the person writes in another Group', async () => {
  const client = profileClient(undefined, [], { watch: true })
  await openDesign()
  await settle()
  await typeMessage('Not sent yet')
  const text = document.body.querySelector('textarea')!
  text.focus()
  text.setSelectionRange(4, 8)
  const before = useGroupsStore.getState()
  const opened = client.open.mock.calls.length
  const real = api['groups.list'].bind(api)
  const [atlasRow] = (await real({})).groups
  const unread = { spaceId: 'e'.repeat(32), name: 'Group from another device', discovered: true as const, owned: true, epoch: 0, channels: [] }
  const joined = (groupId: string, name: string) => ({ ...atlasRow, groupId, name, channels: atlasRow.channels.map((c) => ({ ...c, channelId: groupId + c.channelId })) })
  let extra: unknown[] = [{ ...unread, groupId: 'found-1' }, { ...unread, groupId: 'found-2' }]
  vi.spyOn(api, 'groups.list').mockImplementation(async (input) => ({ groups: [...(await real(input)).groups, ...(extra as never[])] }))
  const rows = () => [...host.querySelectorAll('.groups-tree .chat-list-name')].map((row) => row.textContent)
  const others = () => rows().filter((name) => name !== atlasRow.name && !before.groups.some((g) => g.name === name))
  await client.relist()
  await settle()
  expect(others()).toEqual(['Group from another device', 'Group from another device'])
  // MMS read the first name; the server of the other did not answer.
  extra = [joined('joined-1', 'Bororo'), { groupId: 'joined-2', name: 'Group from another device', unreachable: 'unavailable', channels: [] }]
  await client.relist()
  await settle()
  expect(others()).toEqual(['Bororo', 'Group from another device'])
  extra = [joined('joined-1', 'Bororo'), joined('joined-2', 'Cinder')]
  await client.relist()
  await settle()
  expect(others()).toEqual(['Bororo', 'Cinder'])
  // Nobody opened one, and what the person does was left alone.
  expect(client.open.mock.calls.slice(opened).filter(([input]) => input.groupId.startsWith('joined'))).toEqual([])
  expect(useGroupsStore.getState().view).toBe(before.view)
  expect(document.activeElement).toBe(text)
  expect([text.value, text.selectionStart, text.selectionEnd]).toEqual(['Not sent yet', 4, 8])
})

it('keeps one row for a Group whose server first did not answer and then refused this device', async () => {
  const client = profileClient(undefined, [], { watch: true })
  await openDesign()
  await settle()
  const real = api['groups.list'].bind(api)
  const name = 'Group from another device'
  // The client lists it by its key while it can't be reached, and by its Space once it is refused.
  let row: unknown = { groupId: 'by-key', name, unreachable: 'unavailable', channels: [] }
  vi.spyOn(api, 'groups.list').mockImplementation(async (input) => ({ groups: [...(await real(input)).groups, row as never] }))
  const shown = () => useGroupsStore.getState().groups.filter((g) => g.name === name).map((g) => g.groupId)
  await client.relist()
  await settle()
  expect(shown()).toEqual(['by-key'])
  row = { groupId: 'by-space', spaceId: 'e'.repeat(32), name, discovered: true, owned: false, epoch: 0, channels: [] }
  await client.relist()
  await settle()
  expect(shown()).toEqual(['by-space'])
})

// While its server refuses this device for a moment, the client lists a joined Group as discovered, under another id.
it.each([
  ['a full read', true],
  ['a full read of only some of the Groups', true],
  ['a new list', false]
])('keeps one row for each joined Group while access cannot be confirmed, and after it is, with %s', async (how, closes) => {
  const client = profileClient(undefined, [], { watch: true })
  await openDesign()
  await settle()
  await typeMessage('Not sent yet')
  const [list, info] = [api['groups.list'].bind(api), api['groups.info'].bind(api)]
  const found = (groupId: string, space: string, joinedId?: string) =>
    ({ groupId, spaceId: space.repeat(32), name: 'Group from another device', discovered: true, owned: true, epoch: 0, channels: [], ...(joinedId ? { joinedId } : {}) }) as never
  let refused = true
  vi.spyOn(api, 'groups.list').mockImplementation(async (input) => ({
    groups: [
      ...(await list(input)).groups.map((g) => (refused ? found('found-' + g.groupId, g.groupId === 'atlas' ? 'a' : 'b', g.groupId) : g)),
      // Neither is a Group listed here, whatever they are called: one is new, one was joined under an id that is gone.
      found('new', 'c'),
      found('again', 'd', 'gone')
    ],
    ...(refused && how.includes('some') ? { chatUnavailable: true as const } : {})
  }))
  vi.spyOn(api, 'groups.info').mockImplementation(async (input) => {
    if (refused) throw coded('access_denied')
    return info(input)
  })
  const read = async () => {
    if (closes) await act(async () => void (await useGroupsStore.getState().refresh()))
    else await client.relist()
    await settle()
  }
  const ids = () => useGroupsStore.getState().groups.map((g) => g.groupId).sort()
  await read()
  // Nothing of the second one is open, so a full read shows it as the client lists it.
  expect(ids()).toEqual(['again', 'atlas', how === 'a full read' ? 'found-second' : 'second', 'new'].sort())
  expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'design' })
  expect(host.textContent!.includes('Notes for design')).toBe(!closes)
  expect(host.textContent!.includes('Could not confirm access')).toBe(closes)
  // A list that comes while access is still refused adds nothing either.
  await client.relist()
  await settle()
  expect(ids()).toHaveLength(4)
  expect(ids()).toContain('atlas')
  refused = false
  await read()
  expect(ids()).toEqual(['again', 'atlas', 'new', 'second'])
  expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'design' })
  expect(host.textContent).toContain('Notes for design')
  expect(document.body.querySelector('textarea')?.value).toBe('Not sent yet')
})

it('keeps one row for the open Group when it answers after a list that still had it refused', async () => {
  profileClient(undefined, [], { watch: true })
  await openDesign()
  await settle()
  const list = api['groups.list'].bind(api)
  const found = { groupId: 'found', spaceId: 'a'.repeat(32), joinedId: 'atlas', name: 'Group from another device', discovered: true, owned: true, epoch: 0, channels: [] } as never
  vi.spyOn(api, 'groups.list').mockImplementation(async (input) => ({ groups: (await list(input)).groups.map((g) => (g.groupId === 'atlas' ? found : g)) }))
  await act(async () => void (await useGroupsStore.getState().refresh()))
  await settle()
  expect(useGroupsStore.getState().groups.map((g) => g.groupId).sort()).toEqual(['atlas', 'second'])
  expect(host.textContent).toContain('Notes for design')
})

/** One Group is open, with text for the other, which its server then refuses: it is listed as discovered, and clicked. */
async function openRefused(joinedId?: string, client = profileClient(undefined, [], { watch: true })) {
  await openDesign()
  await act(async () => void (await useGroupsStore.getState().open('second', 'general')))
  await settle()
  await typeMessage('For the second one')
  await click('Open #design')
  await settle()
  const [list, info] = [api['groups.list'].bind(api), api['groups.info'].bind(api)]
  const row = (groupId: string, space: string, more: object) =>
    ({ groupId, spaceId: space.repeat(32), name: 'Atlas', discovered: true, owned: true, epoch: 0, channels: [], ...more }) as never
  const server = { lists: 'refused' as 'refused' | 'joined' | 'both', refuses: true, partial: false, down: false }
  vi.spyOn(api, 'groups.list').mockImplementation(async (input) => {
    if (server.down) throw coded('unavailable')
    const found = row('found', 'b', joinedId ? { joinedId } : {})
    return {
      groups: [
        ...(await list(input)).groups.flatMap((g) => {
          if (g.groupId !== 'second') return [g]
          const own = { ...g, spaceId: 'b'.repeat(32) }
          return server.lists === 'refused' ? [found] : server.lists === 'joined' ? [own] : [found, own]
        }),
        // Another Group with that name, which this device never joined.
        row('other', 'c', {})
      ],
      ...(server.partial ? { chatUnavailable: true as const } : {})
    }
  })
  const asked = vi.spyOn(api, 'groups.info').mockImplementation(async (input) => {
    if (server.refuses && ['found', 'second'].includes(input.groupId)) throw coded('access_denied')
    return info({ groupId: input.groupId === 'found' ? 'second' : input.groupId })
  })
  const refresh = async () => {
    await act(async () => void (await useGroupsStore.getState().refresh()))
    await settle()
  }
  const relist = async () => {
    await client.relist()
    await settle()
  }
  const state = () => useGroupsStore.getState()
  const ids = () => state().groups.map((g) => g.groupId).sort()
  await refresh()
  expect(ids()).toEqual(['atlas', 'found', 'other'])
  await act(async () => void (await state().open('found')))
  await settle()
  expect(state().target?.groupId).toBe('found')
  expect(host.textContent).not.toContain('Notes for')
  return { client, server, asked, refresh, relist, state, ids }
}

it.each([
  ['a new list', 'joined', 'second'],
  ['a new list', 'joined', undefined],
  ['a new list', 'both', 'second'],
  ['a full read', 'joined', 'second'],
  ['a full read', 'joined', undefined],
  ['a full read', 'both', undefined],
  ['a full read of only some of the Groups', 'joined', 'second']
] as const)('opens a refused Group under its own row, and shows it once, when %s has it %s again (joined as %s)', async (how, lists, joinedId) => {
  const { server, refresh, relist, state, ids } = await openRefused(joinedId)
  Object.assign(server, { lists, refuses: false, partial: how.includes('some') })
  await (how === 'a new list' ? relist() : refresh())
  expect(ids()).toEqual(['atlas', 'other', 'second'])
  expect(host.querySelectorAll('.groups-tree section')).toHaveLength(3)
  expect(state().target).toEqual({ groupId: 'second', channelId: 'general' })
  expect(state().channelError).toBeNull()
  expect(host.textContent).toContain('Notes for general')
  // A list that was read in part gives no text back; the next one does.
  if (server.partial) {
    server.partial = false
    await refresh()
  }
  expect(document.body.querySelector('textarea')?.value).toBe('For the second one')
  await relist()
  expect(ids()).toEqual(['atlas', 'other', 'second'])
})

it('shows nothing of a refused Group that is listed again until it answers, and keeps it open', async () => {
  const { server, refresh, relist, state, ids } = await openRefused('second')
  // Still refused: a full read tries it again and leaves it open.
  await refresh()
  expect(state().target?.groupId).toBe('found')
  expect(state().channelError).not.toBeNull()
  server.lists = 'joined'
  await relist()
  expect(ids()).toEqual(['atlas', 'other', 'second'])
  expect(state().target).toEqual({ groupId: 'second', channelId: 'general' })
  expect(state().view).toBeNull()
  expect(host.textContent).toContain('Could not confirm access')
  expect(host.textContent).not.toContain('Notes for')
  server.refuses = false
  await click('Retry')
  await settle()
  expect(host.textContent).toContain('Notes for general')
})

it('stays where the person went when a refused Group they had opened is listed again', async () => {
  const { server, relist, state, ids } = await openRefused('second')
  await act(async () => void (await state().open('atlas', 'design')))
  await settle()
  const { view } = state()
  Object.assign(server, { lists: 'joined', refuses: false })
  await relist()
  expect(ids()).toEqual(['atlas', 'other', 'second'])
  expect(state().target).toEqual({ groupId: 'atlas', channelId: 'design' })
  expect(state().view).toBe(view)
})

it('says so when a refused Group answers but the list after it still has it refused, and opens it when tried again', async () => {
  const { server, state } = await openRefused('second')
  server.refuses = false
  await act(async () => void (await state().open('found')))
  await settle()
  expect(state().target?.groupId).toBe('found')
  expect(host.querySelector('[aria-busy="true"]')).toBeNull()
  expect(host.textContent).toContain('Could not confirm access')
  server.lists = 'joined'
  await click('Retry')
  await settle()
  expect(state().target).toEqual({ groupId: 'second', channelId: 'general' })
  expect(host.textContent).toContain('Notes for general')
})

it.each([
  ['opens', undefined],
  ['is not reachable, and the read after it finds only some of the Groups', 'some'],
  ['is not reachable, and the read after it fails', 'fails']
] as const)('keeps a Group first listed together with the refused one that is open, when that one %s', async (_what, after) => {
  const { client, server, asked, relist, state, ids } = await openRefused('second')
  const list = vi.mocked(api['groups.list']).getMockImplementation()!
  const fresh = { ...api.other, groupId: 'fresh', name: 'New here' }
  Object.assign(server, { lists: 'joined', refuses: false })
  let reads = 0
  vi.mocked(api['groups.list']).mockImplementation(async (input) => {
    // The client reads two pages: the accepted list. Anything after it is another read.
    const later = ++reads > 2
    if (later && after === 'fails') throw coded('unavailable')
    const { groups } = await list(input)
    const rows = after ? groups.map((g) => (g.groupId === 'second' ? ({ groupId: 'second', spaceId: g.spaceId, name: g.name, unreachable: 'unavailable', channels: [] } as never) : g)) : groups
    return later ? { groups: rows.filter((g) => g.groupId === 'second'), chatUnavailable: true as const } : { groups: [...rows, fresh] }
  })
  const answer = held<void>()
  const info = asked.getMockImplementation()!
  asked.mockImplementation(async (input) => {
    if (input.groupId === 'second') await answer.promise
    return info(input)
  })
  // At every moment, not only at the end.
  const seen: string[][] = []
  const stop = useGroupsStore.subscribe((now) => void seen.push(now.groups.map((g) => g.groupId)))
  await relist()
  expect(state().target?.groupId).toBe('second')
  expect(host.textContent).not.toContain('Notes for')
  await answer.release()
  await settle()
  stop()
  expect(ids()).toEqual(['atlas', 'fresh', 'other', 'second'])
  expect(seen.filter((rows) => rows.includes('found') && rows.includes('second'))).toEqual([])
  expect(client.request.mock.calls.some(([method, input]) => (method as string) === 'groups.watch' && (input as { groupId: string }).groupId === 'fresh')).toBe(true)
  expect(state().target?.groupId).toBe('second')
  if (after) return expect(host.textContent).not.toContain('Notes for')
  expect(reads).toBe(2)
  expect(host.textContent).toContain('Notes for general')
  expect(document.body.querySelector('textarea')?.value).toBe('For the second one')
})

it('stays where the person goes while a refused Group that is listed again still opens', async () => {
  const { server, asked, relist, state, ids } = await openRefused('second')
  Object.assign(server, { lists: 'joined', refuses: false })
  const answer = held<void>()
  const info = asked.getMockImplementation()!
  asked.mockImplementation(async (input) => {
    if (input.groupId === 'second') await answer.promise
    return info(input)
  })
  await relist()
  await click('Open #design')
  await settle()
  await answer.release()
  await settle()
  expect(state().target).toEqual({ groupId: 'atlas', channelId: 'design' })
  expect(host.textContent).toContain('Notes for design')
  expect(ids()).toEqual(['atlas', 'other', 'second'])
})

it('keeps the text for a Group that a list lacks while it opens a refused one, and sends nothing there', async () => {
  const { client, server, refresh, relist, state } = await openRefused('second')
  await click('Open #design')
  await typeMessage('For the first one')
  // One waits to go out, until a list says that this member still has the channel.
  const { chat, view } = state()
  await act(async () => {
    chat!.outbox.interrupt()
    chat!.outbox.add(chat!.key(view!), { groupId: 'atlas', channelId: 'design', clientMessageId: 'c'.repeat(32), text: 'Waiting', mentions: [] })
  })
  await act(async () => void (await state().open('found')))
  await settle()
  Object.assign(server, { lists: 'joined', refuses: false })
  const list = vi.mocked(api['groups.list']).getMockImplementation()!
  vi.mocked(api['groups.list']).mockImplementation(async (input) => ({ groups: (await list(input)).groups.filter((g) => g.groupId !== 'atlas') }))
  await relist()
  expect(document.body.querySelector('textarea')?.value).toBe('For the second one')
  expect(client.send).not.toHaveBeenCalled()
  vi.mocked(api['groups.list']).mockImplementation(list)
  await refresh()
  await act(async () => void (await state().open('atlas', 'design')))
  await settle()
  expect(document.body.querySelector('textarea')?.value).toBe('For the first one')
})

/** The same, on a service that says whose Groups these are and can be signed in to anew. */
async function signedInAndRefused(owner: string) {
  const account = { owner, scope: 'one' }
  const client = profileClient(undefined, [], {
    watch: true,
    hosted: () => ({ available: true, linked: true, groupsOwner: account.owner, recoveryScope: account.scope, displayName: 'Mina' }) as HostedGroupsState
  })
  const signIn = async (now: string) => {
    Object.assign(account, { owner: now, scope: account.scope + '+' })
    await client.accountChanged()
    await settle()
  }
  return { ...(await openRefused('second', client)), signIn }
}

it('opens a refused Group under its own row when the same account signs in again', async () => {
  const { server, state, ids, signIn } = await signedInAndRefused('mina')
  Object.assign(server, { lists: 'joined', refuses: false })
  await signIn('mina')
  expect(ids()).toEqual(['atlas', 'other', 'second'])
  expect(state().target).toEqual({ groupId: 'second', channelId: 'general' })
  expect(host.textContent).toContain('Notes for general')
  expect(document.body.querySelector('textarea')?.value).toBe('For the second one')
})

it.each(['is still refused', 'cannot be listed'])('keeps a refused Group open when the same account signs in again and it %s, and opens it later', async (what) => {
  const { server, relist, state, ids, signIn } = await signedInAndRefused('mina')
  server.down = what === 'cannot be listed'
  await signIn('mina')
  expect(state().target?.groupId).toBe('found')
  expect(state().channelError).not.toBeNull()
  expect(host.textContent).not.toContain('Notes for')
  Object.assign(server, { lists: 'joined', refuses: false, down: false })
  await relist()
  expect(ids()).toEqual(['atlas', 'other', 'second'])
  expect(state().listError).toBeNull()
  expect(state().target).toEqual({ groupId: 'second', channelId: 'general' })
  expect(host.textContent).toContain('Notes for general')
  expect(document.body.querySelector('textarea')?.value).toBe('For the second one')
})

it.each(['joined', 'only discovered'])('carries no text of a refused Group to another account, for which it is listed as %s, and shows nothing until it answers', async (what) => {
  const { server, asked, refresh, state, signIn } = await signedInAndRefused('mina')
  if (what === 'joined') server.lists = 'joined'
  asked.mockClear()
  // Listed for the new account, but its server has not let it in yet.
  await signIn('ana')
  expect(host.textContent).not.toContain('Notes for')
  // One that is only discovered is not asked to let this account in: nobody opened it there.
  expect(asked.mock.calls.some(([input]) => input.groupId === 'found')).toBe(false)
  Object.assign(server, { lists: 'joined', refuses: false })
  await refresh()
  if (!state().target) await act(async () => void (await state().open('second', 'general')))
  await settle()
  expect(host.textContent).toContain('Notes for general')
  expect(document.body.querySelector('textarea')?.value).toBe('')
  expect([...state().chat!.store.getState().drafts.values()]).toEqual([])
})

it('says that the server of a Group needs an update, and keeps its channels, what was being written and what was not sent', async () => {
  const { send } = profileClient(undefined, [], { watch: true })
  await openDesign()
  await settle()
  const works = send.getMockImplementation()!
  send.mockRejectedValue(coded('invalid_request'))
  await composeMessage('Not sent before')
  await settle()
  await typeMessage('Half a thought')
  send.mockImplementation(works)
  const list = api['groups.list'].bind(api), info = api['groups.info'].bind(api)
  let old = true
  vi.spyOn(api, 'groups.list').mockImplementation(async (input) => {
    const { groups } = await list(input)
    return { groups: groups.map((g) => (old && g.groupId === 'atlas' ? ({ groupId: 'atlas', name: 'Atlas', unreachable: 'server_update_required', channels: [] } as never) : g)) }
  })
  vi.spyOn(api, 'groups.info').mockImplementation(async (input) => {
    if (old && input.groupId === 'atlas') throw coded('server_update_required')
    return info(input)
  })
  await act(async () => useGroupsStore.getState().refresh())
  // Its channels are still there to open, and nothing says that it can't be reached.
  await click('Open #general')
  await settle()
  expect(find('Collapse Atlas, Needs an update')).toBeDefined()
  expect(host.querySelector('.group-workspace')!.textContent).toContain("This Group's server needs an update.")
  old = false
  await click('Open #design')
  await settle()
  expect(host.textContent).not.toContain('eeds an update')
  expect(said()).toEqual(['Not sent before: not sent'])
  expect(document.body.querySelector('textarea')?.value).toBe('Half a thought')
})

it('does not bring back a Group whose access ended while an older list was on its way', async () => {
  const client = profileClient(undefined, [], { watch: true })
  await openDesign()
  await settle()
  const real = api['groups.list'].bind(api)
  const [atlasRow] = (await real({})).groups
  const off = { groupId: 'far', name: 'Far', unreachable: 'unavailable', channels: [] }
  const read = { ...atlasRow, groupId: 'far', name: 'Far', channels: atlasRow.channels.map((c) => ({ ...c, channelId: 'far' + c.channelId })) }
  let row: unknown = off
  let held: Promise<void> | undefined
  vi.spyOn(api, 'groups.list').mockImplementation(async (input) => {
    const { groups } = await real(input)
    const answer = { groups: [...groups, row as never] }
    await held
    return answer
  })
  await client.relist()
  await settle()
  row = read
  let release!: () => void
  held = new Promise((resolve) => (release = resolve))
  await client.relist()
  const refused = { ...off, unreachable: 'access_denied' } as never
  await act(async () => useGroupsStore.setState((s) => ({ groups: s.groups.map((g) => (g.groupId === 'far' ? refused : g)) })))
  await act(async () => release())
  await settle()
  expect(useGroupsStore.getState().groups.find((g) => g.groupId === 'far')).toBe(refused)
})

// MMS says once that the list changed, so the window has to get there by itself.
it.each([
  'is still connecting, with an older list',
  'waits long for an older list',
  'gets no answer',
  'gets only some of the Groups'
])('shows a Group of another device also when it hears of it while it %s', async (when) => {
  const made = { groupId: 'd'.repeat(32), spaceId: 'e'.repeat(32), name: 'Bororo', discovered: true as const, owned: true, epoch: 0, channels: [] }
  // One Group, so the older list is one page: a second page would be read later, and be newer.
  const all = api['groups.list'].bind(api)
  const real = async () => ({ groups: (await all({})).groups.slice(0, 1) })
  const list = vi.spyOn(api, 'groups.list').mockImplementation(real)
  const now = async () => ({ groups: [...(await real()).groups, made as never] })
  vi.useFakeTimers()
  try {
    const slow = Promise.withResolvers<void>()
    const client = profileClient(undefined, [], {
      watch: true,
      hosted: () => (when.startsWith('is still') ? slow.promise : undefined) as never
    })
    if (when.startsWith('is still')) {
      await mount('profile')
      await act(async () => vi.advanceTimersByTimeAsync(20))
      expect(useGroupsStore.getState().connected).toBe(false)
      list.mockImplementation(now)
      await client.relist()
      slow.resolve()
    } else {
      await openDesign()
      await act(async () => vi.advanceTimersByTimeAsync(20))
      if (when.startsWith('waits')) {
        const before = await real()
        list.mockImplementationOnce(async () => (await slow.promise, before))
        await act(async () => void useGroupsStore.getState().refresh())
      } else if (when.startsWith('gets no')) list.mockRejectedValueOnce(coded('unavailable'))
      else list.mockImplementationOnce(async () => ({ groups: [], chatUnavailable: true }) as never)
      if (!when.startsWith('waits')) list.mockImplementation(now)
      await client.relist()
      if (when.startsWith('waits')) {
        await act(async () => vi.advanceTimersByTimeAsync(40_000))
        list.mockImplementation(now)
        slow.resolve()
      }
    }
    await act(async () => vi.advanceTimersByTimeAsync(35_000))
    if (when.startsWith('gets')) {
      // Still owed, and nothing tries again by time: the window that comes back reads it.
      const before = list.mock.calls.length
      await act(async () => vi.advanceTimersByTimeAsync(600_000))
      expect(list.mock.calls.length).toBe(before)
      expect(host.textContent).not.toContain('Bororo')
      await act(async () => void window.dispatchEvent(new Event('focus')))
      await act(async () => vi.advanceTimersByTimeAsync(20))
    }
    expect(host.textContent).toContain('Bororo')
    // Told once, read once: it does not go on.
    const reads = list.mock.calls.length
    await act(async () => vi.advanceTimersByTimeAsync(120_000))
    expect(list.mock.calls.length).toBe(reads)
  } finally {
    vi.useRealTimers()
  }
})

it('keeps a Group of another device when an older list comes back after the one that showed it', async () => {
  const made = { groupId: 'd'.repeat(32), spaceId: 'e'.repeat(32), name: 'Bororo', discovered: true as const, owned: true, epoch: 0, channels: [] }
  const client = profileClient(undefined, [], { watch: true })
  await openDesign()
  await settle()
  const older = { groups: (await api['groups.list']({})).groups.slice(0, 1) }
  const slow = Promise.withResolvers<typeof older>()
  const list = vi.spyOn(api, 'groups.list').mockImplementationOnce(() => slow.promise)
  await client.relist()
  list.mockResolvedValue({ groups: [...older.groups, made as never] })
  await client.relist()
  await settle()
  expect(host.textContent).toContain('Bororo')
  await act(async () => slow.resolve(older))
  await settle()
  expect(host.textContent).toContain('Bororo')
})

// The client refuses for a moment too: while a sign-in is read, or when a new pass is refused twice. A refusal never
// says which it is, so it hides the Group's content and is asked about again; it never opens another screen.
it.each([
  'the message read after the window is shown again',
  'the live updates',
  'the Group itself, still listed',
  'the Group itself, left out of the list',
  'the whole list',
  'the Group, as the helper restarts'
])('keeps the open Group open, and the text being written, when access is refused for a moment to %s', async (where) => {
  let hosted = { available: true, linked: true, recoveryScope: 'mina', displayName: 'Mina' }
  const client = profileClient(undefined, [], { watch: !where.startsWith('the message'), hosted: () => hosted })
  vi.useFakeTimers()
  try {
    await openDesign()
    await act(async () => vi.advanceTimersByTimeAsync(20))
    await typeMessage('Not sent yet')
    const screen = newBotScreen()
    const denied = coded('access_denied')
    const list = vi.spyOn(api, 'groups.list')
    const info = vi.spyOn(api, 'groups.info')
    const refresh = () => act(async () => useGroupsStore.getState().refresh())
    if (where.startsWith('the message')) {
      const reads = client.open.mock.calls.length
      client.open.mockRejectedValueOnce(denied)
      // What a screenshot tool does: it covers the window and takes its focus, then gives both back.
      const shown = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(60_000) })
      shown.mockRestore()
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')) })
      expect(client.open.mock.calls.length).toBeGreaterThan(reads)
    } else if (where === 'the whole list') {
      list.mockRejectedValueOnce(denied)
      await refresh()
    } else {
      info.mockRejectedValueOnce(denied).mockRejectedValueOnce(denied)
      if (where.endsWith('left out of the list')) list.mockResolvedValueOnce({ groups: [api.other] })
      if (where === 'the live updates') await client.push({ groupId: 'atlas', reason: 'ended', error: 'access_denied' })
      else if (where.endsWith('restarts')) {
        const before = hosted
        list.mockResolvedValueOnce({ groups: [] })
        for (const next of [{ ...before, linked: false, recoveryScope: 'signed-out' }, before]) {
          hosted = next
          await client.accountChanged()
        }
      } else await refresh()
      expect(host.textContent).not.toContain('Notes for design')
    }
    expect(openChannel()).toEqual({ groupId: 'atlas', channelId: 'design' })
    // Plus answered, or the sign-in was read: MMS says so. Each word is one try, and nothing is asked in between.
    for (let words = 0; words < 3; words++) {
      await act(async () => vi.advanceTimersByTimeAsync(100))
      const asked = client.request.mock.calls.length
      await act(async () => vi.advanceTimersByTimeAsync(600_000))
      expect(client.request.mock.calls.slice(asked)).toEqual([])
      await client.relist()
    }
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(screen.ever()).toBe(false)
    expect(openChannel()).toEqual({ groupId: 'atlas', channelId: 'design' })
    expect(host.textContent).toContain('Notes for design')
    expect(document.body.querySelector('textarea')?.value).toBe('Not sent yet')
    if (!where.startsWith('the message')) expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
  } finally {
    vi.useRealTimers()
  }
})

it.each(['removed', 'removed and told by the live updates', 'deleted'])('shows nothing of a Group the person was %s from, and says so in its place', async (what) => {
  const client = profileClient(undefined, [], { watch: true })
  await openDesign()
  await settle()
  vi.useFakeTimers()
  try {
    const screen = newBotScreen()
    vi.spyOn(api, 'groups.info').mockRejectedValue(coded(what === 'deleted' ? 'pass_required' : 'access_denied'))
    vi.spyOn(api, 'groups.channels.info').mockRejectedValue(coded('access_denied'))
    client.open.mockRejectedValue(coded('access_denied'))
    vi.spyOn(api, 'groups.list').mockResolvedValue({ groups: [api.other] })
    if (what.includes('told')) await client.push({ groupId: 'atlas', reason: 'ended', error: 'access_denied' })
    else await act(async () => useGroupsStore.getState().refresh())
    expect(host.textContent).not.toContain('Notes for design')
    // Checked a few times, then not again until asked.
    await act(async () => vi.advanceTimersByTimeAsync(120_000))
    const asked = client.request.mock.calls.length
    await act(async () => vi.advanceTimersByTimeAsync(600_000))
    expect(client.request.mock.calls.length).toBe(asked)
    expect(host.textContent).not.toContain('Notes for design')
    expect(useGroupsStore.getState().view).toBeNull()
    expect(find('Send message')?.disabled ?? true).toBe(true)
    expect(find('Retry')).toBeTruthy()
    expect(screen.ever()).toBe(false)
    // Opening something else ends it, and the Group is gone from the list.
    await act(async () => useChatsStore.getState().openGroup('second', 'general'))
    await act(async () => useGroupsStore.getState().refresh())
    expect(useGroupsStore.getState().groups.map((g) => g.groupId)).toEqual(['second'])
  } finally {
    vi.useRealTimers()
  }
})

it('closes the Group when another account is not in it', async () => {
  let account = 'mina'
  const client = profileClient(undefined, [], { hosted: () => ({ available: true, linked: true, recoveryScope: account, groupsOwner: account, displayName: 'Mina' }) })
  await openDesign()
  vi.useFakeTimers()
  try {
    vi.spyOn(api, 'groups.info').mockRejectedValue(coded('access_denied'))
    vi.spyOn(api, 'groups.list').mockResolvedValue({ groups: [api.other] })
    account = 'jo'
    await client.accountChanged()
    expect(host.querySelector('.chat-workspace')?.textContent).not.toMatch(/Notes for design|Atlas|#design/)
    // MMS says that the clear of the earlier account ended.
    await client.relist()
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(openChannel()).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('closes the Group when a bot is opened', async () => {
  profileClient()
  await openDesign()
  await act(async () => useChatsStore.getState().openBot('review-bot'))
  expect(openChannel()).toBeNull()
  expect(useChatsStore.getState().activeBotId).toBe('review-bot')
})

/** What a channel on screen says and holds, whichever screen it is. */
const onScreen = () => (host.querySelector('.chat-workspace')?.textContent ?? '') + [...host.querySelectorAll('textarea')].map((t) => t.value).join()

it.each(['is not in the Group', 'cannot get a pass for the Group', 'is in the Group itself'])('shows and keeps nothing of one account for another that %s', async (who) => {
  let account = 'mina'
  const { accountChanged, send } = profileClient(undefined, [], {
    // The worst case: this computer still answers with what it kept.
    kept: async () => kept(rows(1, 3)),
    hosted: () => ({ available: true, linked: true, recoveryScope: account, groupsOwner: account, displayName: account })
  })
  await openDesign()
  await typeMessage('Private draft')
  vi.useFakeTimers()
  try {
    const { chat } = useGroupsStore.getState()
    const info = vi.spyOn(api, 'groups.info')
    // Refused first, so the draft is held while access is asked about again. Then somebody else signs in.
    info.mockRejectedValueOnce(coded('access_denied'))
    await act(async () => useGroupsStore.getState().refresh())
    expect(onScreen()).not.toMatch(/Private draft|Notes for design/)
    if (who !== 'is in the Group itself') {
      info.mockRejectedValue(coded(who.startsWith('cannot') ? 'pass_required' : 'access_denied'))
      vi.spyOn(api, 'groups.list').mockResolvedValue({ groups: [api.other] })
    } else {
      api.group.members = [{ memberId: 'kim', name: 'Kim', role: 'member' }, { memberId: 'jo', name: 'Jo', role: 'owner' }]
      api.group.bots = []
      Object.assign(api.group, { myMemberId: 'kim', role: 'member', channels: api.group.channels.filter((c) => c.isGeneral) })
    }
    account = 'kim'
    await accountChanged()
    expect(onScreen()).not.toMatch(/Private draft|Notes for design|#design/)
    await act(async () => vi.advanceTimersByTimeAsync(120_000))
    expect(onScreen()).not.toMatch(/Private draft|Notes for design|#design/)
    expect([...chat!.store.getState().drafts.values()]).toEqual([])
    expect(send).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it.each(['its answer was lost', 'it was still on its way', 'its answer was lost and the Group is still listed'])('delivers a message once when access is refused for a moment while %s', async (when) => {
  const { send, disconnect, relist } = profileClient(undefined, [], { watch: true })
  vi.useFakeTimers()
  try {
    await openDesign()
    await act(async () => vi.advanceTimersByTimeAsync(20))
    const answer = Promise.withResolvers<never>()
    if (when.startsWith('its answer was lost')) send.mockRejectedValueOnce(coded('service_timeout'))
    else send.mockImplementationOnce(() => answer.promise)
    await composeMessage('Report')
    vi.spyOn(api, 'groups.info').mockRejectedValueOnce(coded('access_denied')).mockRejectedValueOnce(coded('access_denied'))
    if (!when.endsWith('listed')) vi.spyOn(api, 'groups.list').mockResolvedValueOnce({ groups: [api.other] })
    if (when.endsWith('listed')) await act(async () => useGroupsStore.getState().refresh())
    else await disconnect(useGroupsStore.getState().profile!)
    const before = send.mock.calls.length
    expect(useGroupsStore.getState().view).toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(1100))
    // Nothing goes to a Group that refuses this device.
    expect(send).toHaveBeenCalledTimes(before)
    // Refused at the first word, admitted at the second.
    await relist()
    await relist()
    await act(async () => vi.advanceTimersByTimeAsync(20_000))
    // The server takes one message per ID, so asking again under the same one cannot post it twice.
    expect(new Set(send.mock.calls.map(([input]) => input.clientMessageId)).size).toBe(1)
    expect(bubbles()).toEqual(['Report'])
    const settled = send.mock.calls.length
    await act(async () => vi.advanceTimersByTimeAsync(120_000))
    expect(send).toHaveBeenCalledTimes(settled)
  } finally {
    vi.useRealTimers()
  }
})

it('does not keep asking for a Group whose messages alone are refused', async () => {
  const { open, request, forget, send, relist } = profileClient(undefined, [], { watch: true })
  vi.useFakeTimers()
  try {
    await openDesign()
    await act(async () => vi.advanceTimersByTimeAsync(20))
    await typeMessage('Not sent yet')
    const answers = open.getMockImplementation()!
    open.mockRejectedValue(coded('access_denied'))
    await act(async () => useGroupsStore.getState().chat!.invalidate())
    // MMS also tells the windows to drop what they show after each refusal.
    for (let told = 0, second = 0; second < 600; second++) {
      if (open.mock.calls.length > told) {
        told = open.mock.calls.length
        await forget({ groupId: 'atlas', channelId: 'design' })
      }
      await act(async () => vi.advanceTimersByTimeAsync(1000))
    }
    expect(onScreen()).not.toContain('Notes for design')
    expect(watchCalls(request, 'groups.info').length).toBeLessThan(6)
    // Once by the change, and once after the Group's own details were read.
    expect(open.mock.calls.length).toBeLessThan(6)
    // Nothing can be written to it meanwhile.
    expect(find('Send message')?.disabled ?? true).toBe(true)
    expect(document.body.querySelector('textarea')?.disabled).toBe(true)
    // Not by a message that waits, either: the Group's own details are no answer for its messages.
    await act(async () => {
      const { chat, view } = useGroupsStore.getState()
      chat!.outbox.add(chat!.key(view!), { groupId: 'atlas', channelId: 'design', clientMessageId: 'c'.repeat(32), text: 'Waiting', mentions: [] })
      await useGroupsStore.getState().refresh()
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(send).not.toHaveBeenCalled()
    open.mockImplementation(answers)
    await relist()
    await act(async () => vi.advanceTimersByTimeAsync(40_000))
    expect(onScreen()).toContain('Notes for design')
    expect(document.body.querySelector('textarea')?.value).toBe('Not sent yet')
    expect(document.body.querySelector('textarea')?.disabled).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['its watch comes back', 'away'],
  ['word of it comes', 'word']
])('reads a Group whose people changed with two requests at once and no more, when %s', async (_, how) => {
  const names = (ids: string[]) => ids.map((memberId) => ({ memberId, name: api.group.members.find((m) => m.memberId === memberId)!.name, why: memberId === 'mina' ? 'you' : 'member' }))
  let readers = ['mina', 'jo']
  const { request, push } = profileClient(['groups.list', 'groups.features', 'groups.audience'], [], {
    watch: true,
    revision: () => api.group.revision,
    audience: async () => ({ version: Number(BigInt(api.group.revision) % 1000n), everyone: false, readers: names(readers), bots: [], laterReadEarlier: true })
  })
  // The Groups client takes few requests at a time, and one it refuses has every window read again.
  const SLOTS = new Set(['groups.list', 'groups.info', 'groups.channels.info', 'groups.open', 'groups.history', 'groups.features', 'groups.audience'])
  const answer = request.getMockImplementation()! as (...call: unknown[]) => Promise<unknown>
  let active = 0, most = 0, slow = false
  request.mockImplementation((async (...call: unknown[]) => {
    if (!SLOTS.has(call[0] as string)) return answer(...call)
    most = Math.max(most, ++active)
    try {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 30))
      return await answer(...call)
    } finally {
      active--
    }
  }) as never)
  const asked = () => request.mock.calls.filter(([method]) => SLOTS.has(method as string)).length
  const header = () => document.body.querySelector('.group-audience')!.textContent!
  vi.useFakeTimers()
  try {
    await openDesign()
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    expect(header()).toContain('Jo can read this')
    most = 0
    slow = true
    const before = asked()
    if (how === 'away') await push({ groupId: 'atlas', reason: 'ended', error: 'unavailable' })
    readers = ['mina', 'sam']
    await api['groups.channels.update']({ groupId: 'atlas', channelId: 'design', opId: 'o', expectedRevision: api.group.revision, name: 'design', memberIds: readers, botIds: [] })
    if (how === 'word') await push({ groupId: 'atlas', reason: 'revision', revision: api.group.revision })
    expect(header()).toContain(how === 'away' ? 'Can’t check' : 'Checking…')
    const said = new Set<string>()
    for (let tick = 0; tick < 400; tick++) {
      await act(async () => vi.advanceTimersByTimeAsync(20))
      said.add(header())
    }
    expect([...said].filter((words) => words.includes('Jo'))).toEqual([])
    expect(header()).toContain('Sam can read this')
    expect(most).toBeLessThanOrEqual(2)
    expect(asked() - before).toBeLessThan(10)
    const settled = asked()
    await act(async () => vi.advanceTimersByTimeAsync(5 * 60_000))
    expect(asked()).toBe(settled)
  } finally {
    vi.useRealTimers()
  }
})

it('waits for fresh readers when returning to a Group left with a full watch', async () => {
  const fresh = held<void>()
  let changed = false
  const { push } = profileClient(['groups.list', 'groups.features', 'groups.audience'], [], {
    watch: true,
    audience: async ({ channelId }) => {
      const returning = changed && channelId === 'design'
      if (returning) await fresh.promise
      const reader = returning ? { memberId: 'sam', name: 'Sam' } : { memberId: 'jo', name: 'Jo' }
      return { version: returning ? 2 : 1, everyone: false, readers: [{ ...reader, why: 'member' }], bots: [], laterReadEarlier: true }
    }
  })
  const header = () => document.body.querySelector('.group-audience')?.textContent
  vi.useFakeTimers()
  try {
    await openDesign()
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(header()).toContain('Jo can read this')
    await push({ groupId: 'atlas', reason: 'ended', error: 'limit' })
    expect(header()).toContain('Can’t check')
    changed = true
    await act(async () => useChatsStore.getState().openGroup('second', 'general'))
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(useGroupsStore.getState().target?.groupId).toBe('second')
    await act(async () => useChatsStore.getState().openGroup('atlas', 'design'))
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(header()).toContain('Checking…')
    await fresh.release()
    expect(header()).toContain('Sam can read this')
  } finally {
    vi.useRealTimers()
  }
})

it('waits for a word when the live updates start and are refused again and again', async () => {
  const { request, push } = profileClient(undefined, [], { watch: true })
  vi.useFakeTimers()
  try {
    await openDesign()
    await act(async () => vi.advanceTimersByTimeAsync(20))
    const started = watchCalls(request, 'groups.watch').length
    let seen = started - 1
    for (let second = 0; second < 600; second++) {
      const watches = watchCalls(request, 'groups.watch').length
      if (watches > seen) {
        seen = watches
        // The watch answers first, and is ended right after.
        await act(async () => vi.advanceTimersByTimeAsync(20))
        await push({ groupId: 'atlas', reason: 'ended', error: 'access_denied' })
      }
      await act(async () => vi.advanceTimersByTimeAsync(1000))
    }
    // Once more after the first refusal, when the Group could still be read.
    const tried = watchCalls(request, 'groups.watch').length
    expect(tried - started).toBe(1)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(20)
    })
    expect(watchCalls(request, 'groups.watch')).toHaveLength(tried + 1)
    expect(useGroupsStore.getState().chat?.store.getState().live).toBe('on')
  } finally {
    vi.useRealTimers()
  }
})

it('keeps the messages of a newer read when an older one is refused late', async () => {
  profileClient()
  await openDesign()
  const late = Promise.withResolvers<never>()
  vi.spyOn(api, 'groups.list').mockResolvedValueOnce({ groups: [api.other] })
  vi.spyOn(api, 'groups.info').mockImplementationOnce(() => late.promise)
  await act(async () => { void useGroupsStore.getState().refresh() })
  await act(async () => useGroupsStore.getState().refresh())
  expect(host.textContent).toContain('Notes for design')
  await act(async () => late.reject(coded('access_denied')))
  expect(host.textContent).toContain('Notes for design')
})

it('keeps unsent text for a Group that was missing from the list, and cannot be read when it is back', async () => {
  profileClient()
  await openDesign()
  await typeMessage('Not sent yet')
  const { chat, open, refresh } = useGroupsStore.getState()
  await act(async () => open('second'))
  const list = vi.spyOn(api, 'groups.list').mockResolvedValue({ groups: [api.other] })
  await act(async () => refresh())
  const row = { groupId: 'atlas', name: 'Atlas', unreachable: 'no_capacity', channels: [] } as never
  list.mockResolvedValue({ groups: [row, api.other] })
  await act(async () => refresh())
  expect(useGroupsStore.getState().groups.map((g) => g.unreachable)).toEqual(['no_capacity', undefined])
  list.mockRestore()
  await act(async () => refresh())
  expect([...chat!.store.getState().drafts.values()]).toEqual(['Not sent yet'])
})

/** The hosted state as MMS tells it. `owner`: whose Groups this computer holds, or null while it can't tell. */
const accountIs = (owner: string | null, helper: 'named' | 'reading' | 'away' = 'named'): HostedGroupsState => ({
  available: helper !== 'away', linked: helper === 'named' && owner !== 'local', groupsOwner: owner,
  recoveryScope: helper === 'named' ? String(owner) : 'signed-out', displayName: 'Mina'
})

it.each([
  ['the same account', 'kept', 'mina'],
  ['another account', 'cleared', 'kim'],
  ['nobody', 'cleared', 'local'],
  ['the same account, in the Group as another member', 'cleared', 'mina'],
  ['the same account, without the channel', 'cleared', 'mina']
] as const)('holds unsent text out of reach through a long outage, and when it ends with %s the text is %s', async (who, end, account) => {
  let hosted = accountIs('mina')
  const { accountChanged, send, connection } = profileClient(undefined, [], { hosted: () => hosted })
  vi.useFakeTimers()
  try {
    await openDesign()
    await typeMessage('Not sent yet')
    const { chat } = useGroupsStore.getState()
    const list = vi.spyOn(api, 'groups.list').mockRejectedValue(coded('pass_required'))
    const info = vi.spyOn(api, 'groups.info').mockRejectedValue(coded('pass_required'))
    // An account is being cleared, or MMS can't tell whose Groups these are, and nothing can be read for ten minutes.
    hosted = accountIs(null, 'reading')
    await accountChanged()
    await connection('disconnected')
    await connection('ready')
    await act(async () => vi.advanceTimersByTimeAsync(600_000))
    expect(onScreen()).not.toContain('Not sent yet')
    expect([...chat!.store.getState().drafts.values()]).toEqual([])
    expect(openChannel()).toEqual({ groupId: 'atlas', channelId: 'design' })
    // The Group answers before it is known whose it is: still nothing.
    list.mockRestore()
    info.mockRestore()
    if (who.endsWith('another member')) {
      api.group.members[0].memberId = api.group.myMemberId = 'mina-again'
      api.group.bots = []
      api.group.channels = api.group.channels.filter((c) => c.isGeneral)
    }
    if (who.endsWith('without the channel')) api.group.channels = api.group.channels.filter((c) => c.isGeneral)
    await act(async () => useGroupsStore.getState().refresh())
    expect(onScreen()).not.toContain('Not sent yet')
    hosted = accountIs(account)
    await accountChanged()
    await act(async () => vi.advanceTimersByTimeAsync(5000))
    expect([...chat!.store.getState().drafts.values()]).toEqual(end === 'kept' ? ['Not sent yet'] : [])
    if (end === 'kept') expect(document.body.querySelector('textarea')?.value).toBe('Not sent yet')
    else {
      // Not later either, with everything as it was.
      hosted = accountIs('mina')
      await accountChanged()
      await act(async () => useGroupsStore.getState().refresh())
      expect([...chat!.store.getState().drafts.values()]).toEqual([])
    }
    expect(send).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps the text on screen while the helper alone is away: whose Groups these are is still known', async () => {
  let hosted = accountIs('mina')
  const { accountChanged } = profileClient(undefined, [], { hosted: () => hosted })
  await openDesign()
  await typeMessage('Not sent yet')
  for (const helper of ['away', 'reading', 'named'] as const) {
    hosted = accountIs('mina', helper)
    await accountChanged()
    await act(async () => useGroupsStore.getState().refresh())
    expect(document.body.querySelector('textarea')?.value).toBe('Not sent yet')
  }
})

it('gives text written before the account was known to nobody', async () => {
  let hosted = accountIs(null, 'reading')
  const { accountChanged } = profileClient(undefined, [], { hosted: () => hosted })
  await openDesign()
  await typeMessage('Whose is this')
  hosted = accountIs('kim')
  await accountChanged()
  await act(async () => useGroupsStore.getState().refresh())
  expect(onScreen()).not.toContain('Whose is this')
  expect([...useGroupsStore.getState().chat!.store.getState().drafts.values()]).toEqual([])
})

it('loses no text when more is written while the first is held, through a second reconnect', async () => {
  let hosted = accountIs('mina')
  const { accountChanged, connection } = profileClient(undefined, [], { hosted: () => hosted })
  await openDesign()
  await typeMessage('First')
  hosted = accountIs(null, 'reading')
  for (const more of ['Second', '']) {
    await connection('disconnected')
    await connection('ready')
    if (more) await typeMessage(more)
  }
  expect(onScreen()).not.toMatch(/First|Second/)
  hosted = accountIs('mina')
  await accountChanged()
  await act(async () => undefined)
  expect(document.body.querySelector('textarea')?.value).toBe('First\nSecond')
})

it.each(['answers', 'fails first'])('returns no text on a late answer for the earlier account, when the next one %s', async (next) => {
  const asked: PromiseWithResolvers<HostedGroupsState>[] = []
  let slow = false
  const { accountChanged, connection, relist } = profileClient(undefined, [], {
    hosted: () => {
      if (!slow) return accountIs('mina')
      asked.push(Promise.withResolvers())
      return asked.at(-1)!.promise as never
    }
  })
  vi.useFakeTimers()
  try {
    await openDesign()
    await typeMessage('Private draft')
    slow = true
    await connection('disconnected')
    await connection('ready')
    // Another account signs in while the first question is on its way.
    await accountChanged()
    await act(async () => asked[0]!.resolve(accountIs('mina')))
    expect(onScreen()).not.toContain('Private draft')
    expect(asked).toHaveLength(2)
    if (next === 'fails first') {
      await act(async () => asked[1]!.reject(coded('unavailable')))
      await act(async () => useGroupsStore.getState().refresh())
      expect(onScreen()).not.toContain('Private draft')
      await act(async () => vi.advanceTimersByTimeAsync(600_000))
      expect(asked).toHaveLength(2)
      await relist()
      expect(asked).toHaveLength(3)
    }
    await act(async () => asked.at(-1)!.resolve(accountIs('kim')))
    await act(async () => vi.advanceTimersByTimeAsync(5000))
    expect([...useGroupsStore.getState().chat!.store.getState().drafts.values()]).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

it('leaves what is being written alone while MMS keeps saying it cannot tell whose Groups these are', async () => {
  let asked = 0
  const { relist } = profileClient(undefined, [], { hosted: () => (asked++, accountIs(null, 'reading')) })
  vi.useFakeTimers()
  try {
    await openDesign()
    await typeMessage('Being written')
    await act(async () => vi.advanceTimersByTimeAsync(600_000))
    expect(document.body.querySelector('textarea')?.value).toBe('Being written')
    expect(asked).toBeLessThan(4)
    // Once at each word.
    const before = asked
    await relist()
    expect(asked).toBe(before + 1)
    expect(document.body.querySelector('textarea')?.value).toBe('Being written')
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['named', accountIs('kim')],
  ['still being cleared', accountIs(null, 'away')]
])('takes no late answer for an earlier account while the Groups are first being found, with the next one %s', async (_what, second) => {
  const first = Promise.withResolvers<HostedGroupsState>()
  const answers = [first.promise as never, second]
  const { accountChanged, relist } = profileClient(undefined, [], { hosted: () => answers.shift() ?? accountIs('kim') })
  vi.useFakeTimers()
  try {
    await mount('profile')
    await accountChanged()
    await act(async () => first.resolve(accountIs('mina')))
    // The clear ended.
    await relist()
    await click('Expand Atlas')
    await click('Open #design')
    await typeMessage('Kim writes')
    await accountChanged()
    expect(document.body.querySelector('textarea')?.value).toBe('Kim writes')
  } finally {
    vi.useRealTimers()
  }
})

it('keeps text out of reach through a reconnect when it was never told whose Groups these are, then gives it to nobody', async () => {
  let hosted: () => HostedGroupsState = () => { throw coded('unavailable') }
  const { connection, relist } = profileClient(undefined, [], { hosted: () => hosted() })
  vi.useFakeTimers()
  try {
    await openDesign()
    await typeMessage('Whose is this')
    await connection('disconnected')
    await connection('ready')
    await act(async () => useGroupsStore.getState().refresh())
    expect(onScreen()).not.toContain('Whose is this')
    hosted = () => accountIs('kim')
    await relist()
    expect(document.body.querySelector('textarea')?.value).toBe('')
    // Known now: the next text is Kim's.
    await typeMessage('Kim writes')
    await connection('disconnected')
    await connection('ready')
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(document.body.querySelector('textarea')?.value).toBe('Kim writes')
  } finally {
    vi.useRealTimers()
  }
})

it('brings text back when the Group client restarts while it is asked whose Groups these are', async () => {
  let answer: Promise<HostedGroupsState> | undefined
  const { connection, disconnect } = profileClient(undefined, [], { watch: true, hosted: () => (answer ?? accountIs('mina')) as never })
  await openDesign()
  await typeMessage('Not sent yet')
  const slow = Promise.withResolvers<HostedGroupsState>()
  answer = slow.promise
  await connection('disconnected')
  await connection('ready')
  await disconnect(useGroupsStore.getState().profile!)
  answer = undefined
  await act(async () => slow.resolve(accountIs('mina')))
  await act(async () => useGroupsStore.getState().refresh())
  expect(document.body.querySelector('textarea')?.value).toBe('Not sent yet')
})

// A change to the open Group, made here or on another device, is applied behind the person: what they look at and type
// into stays the same elements. What could go wrong meanwhile: a slow answer, no answer, a refusal, an older answer.
const EDITS = [...GROUP_CHAT_METHODS, 'groups.channels.update', 'groups.permissions', 'groups.channels.posting', 'groups.channels.mute', 'groups.commands.status']
const composer = () => document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message #design"]')
/** #design open and live with its panel shown, and text being written with the caret inside it. */
async function writing() {
  const client = profileClient(EDITS, [], { watch: true })
  await openDesign()
  await settle()
  await act(async () => useGroupsStore.getState().show('channel'))
  await typeMessage('Half a thought')
  const field = composer()!
  field.focus()
  field.setSelectionRange(2, 6)
  const aside = document.body.querySelector('aside')!
  const log = host.querySelector('.group-transcript')!
  const asked = client.request.mock.calls.length
  return {
    ...client,
    field,
    untouched(text = 'Half a thought') {
      expect(composer()).toBe(field)
      expect(field.disabled).toBe(false)
      expect(field.value).toBe(text)
      expect(document.body.querySelector('aside')).toBe(aside)
      expect(host.querySelector('.group-transcript')).toBe(log)
      expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'design' })
      const since = client.request.mock.calls.slice(asked).map(([method]) => method as string)
      expect(since.filter((m) => m === 'groups.watch' || m === 'groups.unwatch')).toEqual([])
    },
    caretKept() {
      expect(document.activeElement).toBe(field)
      expect([field.selectionStart, field.selectionEnd]).toEqual([2, 6])
    }
  }
}
/** The Group's details answer only once let go. */
function holdDetails() {
  const gate = Promise.withResolvers<void>()
  const info = api['groups.info'].bind(api)
  const spy = vi.spyOn(api, 'groups.info').mockImplementation(async (input) => (await gate.promise, info(input)))
  return { release: () => act(async () => (gate.resolve(), spy.mockImplementation(info), undefined)) }
}
/** Sam is let into #design on another device. */
const elsewhere = () =>
  api['groups.channels.update']({ groupId: 'atlas', channelId: 'design', opId: 'elsewhere', expectedRevision: api.group.revision, name: 'design', memberIds: ['mina', 'jo', 'sam'], botIds: ['notes'] })
const revised = () => ({ groupId: 'atlas', reason: 'revision' as const, revision: api.group.revision })

it.each([
  ['channel', 'Mute notifications', () => useGroupsStore.getState().view!.channel.muted],
  ['channel', 'Only admins can post', () => useGroupsStore.getState().view!.channel.adminsOnly]
] as const)('applies a setting of the %s (%s) behind what is being written', async (_panel, label, on) => {
  const { field, untouched, push } = await writing()
  const details = holdDetails()
  // A mouse click on a switch in a browser takes the focus; back in the text, nothing may take it again.
  await click(label)
  field.focus()
  untouched()
  await typeMessage('Half a thought, and more')
  // The change is told to every window of the Group, this one too.
  await push(revised())
  untouched('Half a thought, and more')
  await details.release()
  await settle()
  expect(on()).toBe(true)
  expect(button(label).getAttribute('aria-checked')).toBe('true')
  expect(button(label).disabled).toBe(false)
  untouched('Half a thought, and more')
  expect(document.activeElement).toBe(field)
})

it('finishes saving a setting although Retry is pressed meanwhile', async () => {
  const { untouched, push } = await writing()
  const written = Promise.withResolvers<void>()
  const mute = api['groups.channels.mute'].bind(api)
  vi.spyOn(api, 'groups.channels.mute').mockImplementation(async (input) => (await written.promise, mute(input)))
  await click('Mute notifications')
  vi.spyOn(api, 'groups.info').mockRejectedValueOnce(coded('timeout'))
  await push(revised())
  await settle()
  await click('Retry')
  await settle()
  expect(find('Retry')).toBeUndefined()
  await act(async () => written.resolve())
  await settle()
  expect(useGroupsStore.getState()).toMatchObject({ busy: false, view: { channel: { muted: true } } })
  untouched()
})

it('changes unread marks behind what is being written when a channel is read on another device', async () => {
  api.group.channels.find((c) => c.isGeneral)!.unread = 3
  const { untouched, caretKept, push } = await writing()
  // This person reads it on their phone.
  api.group.channels.find((c) => c.isGeneral)!.unread = 0
  const details = holdDetails()
  await push({ groupId: 'atlas', channelId: 'general', reason: 'read', maxRead: '3' })
  untouched()
  caretKept()
  await details.release()
  await settle()
  expect(useGroupsStore.getState().groups[0].channels.find((c) => c.isGeneral)!.unread).toBe(0)
  untouched()
  caretKept()
})

it('closes Channel info while a setting is still being saved, and saves it', async () => {
  await writing()
  const details = holdDetails()
  await click('Mute notifications')
  await click('Close Channel info')
  expect(document.body.querySelector('aside')).toBeNull()
  await details.release()
  await settle()
  expect(useGroupsStore.getState()).toMatchObject({ busy: false, panel: null, view: { channel: { muted: true } } })
})

it('adds a person to the channel behind what is being written, and closes its editor', async () => {
  const { untouched } = await writing()
  await click('Manage access')
  const details = holdDetails()
  await click('Sam')
  await click('Save changes')
  untouched()
  await details.release()
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(useGroupsStore.getState().view!.channel.memberIds).toContain('sam')
  untouched()
})

it('applies a change made on another device without moving the caret', async () => {
  const { untouched, caretKept, push } = await writing()
  await elsewhere()
  const details = holdDetails()
  await push(revised())
  untouched()
  caretKept()
  await details.release()
  expect(document.body.querySelector('aside')?.textContent).toContain('Sam')
  untouched()
  caretKept()
})

it.each([
  ['the list gets no answer', () => vi.spyOn(api, 'groups.list').mockRejectedValueOnce(coded('unavailable'))],
  ['the details get no answer', () => vi.spyOn(api, 'groups.info').mockRejectedValueOnce(coded('timeout'))]
] as const)('keeps the channel and the text when, after a change, %s, and catches up', async (_, fail) => {
  const { untouched, caretKept, push } = await writing()
  await elsewhere()
  fail()
  await push(revised())
  await settle()
  untouched()
  caretKept()
  // It is owed: the next word that the Group can be reached brings the change.
  await act(async () => void useGroupsStore.getState().resumeOwed('back'))
  await settle()
  expect(useGroupsStore.getState()).toMatchObject({ channelError: null })
  expect(document.body.querySelector('aside')?.textContent).toContain('Sam')
  untouched()
  caretKept()
})

it('keeps the channel and the text when a change is refused because the Group changed first', async () => {
  await writing()
  await openSettings()
  expect(composer()).toBeFalsy()
  await elsewhere()
  await click('Members can invite people')
  await settle()
  expect(host.textContent).toContain('Group changed.')
  expect(useGroupsStore.getState().view!.group).toMatchObject({ revision: api.group.revision, membersCanInvite: false })
  expect(composer()?.value).toBe('Half a thought')
  expect(document.body.querySelector('aside')).toBeNull()
  // Shown again, it saves from the new details.
  await act(async () => useGroupsStore.getState().show('group'))
  await click('Members can invite people')
  await settle()
  expect(api.group.membersCanInvite).toBe(true)
})

it('closes an editor whose choices were made before a change on another device', async () => {
  const { push } = await writing()
  await click('Manage access')
  // The same details again leave it alone.
  await push(revised())
  await settle()
  expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
  await elsewhere()
  await push(revised())
  await settle()
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(host.textContent).toContain('Group changed. Review the latest details')
  expect(composer()?.value).toBe('Half a thought')
})

it('takes the channel off screen as soon as its watch says this person lost it', async () => {
  const { push } = await writing()
  api.group.channels = api.group.channels.filter((c) => c.isGeneral)
  api.group.revision = '9007199254740999'
  const details = holdDetails()
  await push({ ...revised(), channelsRemoved: ['design'] })
  // Before any answer.
  expect(host.textContent).not.toContain('Notes for design')
  expect(useGroupsStore.getState().view).toBeNull()
  await details.release()
  await settle()
  expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'general' })
  expect(document.body.querySelector('textarea')?.value).toBe('')
})

it.each([
  ['the Group is refused', () => vi.spyOn(api, 'groups.info').mockRejectedValue(coded('access_denied'))],
  ['the list is refused', () => vi.spyOn(api, 'groups.list').mockRejectedValue(coded('access_denied'))],
  ['the list leaves the Group out, and it does not answer', () => {
    vi.spyOn(api, 'groups.list').mockResolvedValue({ groups: [api.other] })
    vi.spyOn(api, 'groups.info').mockRejectedValue(coded('unavailable'))
  }]
] as const)('shows nothing of the Group once, after a change, %s', async (_, refuse) => {
  const { push } = await writing()
  refuse()
  await push(revised())
  await settle()
  expect(host.textContent).not.toContain('Notes for design')
  expect(document.body.querySelector('aside')).toBeNull()
  expect(composer()?.disabled ?? true).toBe(true)
})

it('takes the text box away when only admins may post after a change', async () => {
  api.group.myMemberId = 'jo'
  api.group.role = 'member'
  const { push } = await writing()
  const { chat, view } = useGroupsStore.getState()
  await act(async () => chat!.edit(view!, 'Half a reply', undefined, repliesBox('m1')))
  await api['groups.channels.posting']({ groupId: 'atlas', channelId: 'design', opId: 'elsewhere', expectedRevision: api.group.revision, adminsOnly: true })
  await push(revised())
  await settle()
  expect(host.textContent).toContain('Only admins can post')
  expect(document.body.querySelector('textarea')).toBeNull()
  expect(host.textContent).toContain('Notes for design')
  // None of the words waits for the right to come back, nor those under a message.
  expect(useGroupsStore.getState().chat!.store.getState().drafts.size).toBe(0)
})

/** A server on which making or revoking an invitation is a new revision of the Group, told to every window at once. */
async function inviting() {
  const issue = api.enableInvitations()
  const client = profileClient([...EDITS, 'groups.invite'], [], { watch: true })
  const committed = async (request: Parameters<typeof issue>[0]) => {
    const result = await issue(request)
    api.group.revision = String(BigInt(api.group.revision) + 1n)
    client.tell(revised())
    return result
  }
  client.invite.mockImplementation(committed)
  await openDesign()
  await settle()
  await typeMessage('Half a thought')
  const field = composer()!
  const log = host.querySelector('.group-transcript')
  return {
    ...client,
    committed,
    untouched() {
      expect(composer()).toBe(field)
      expect(field.value).toBe('Half a thought')
      expect(host.querySelector('.group-transcript')).toBe(log)
    }
  }
}

it('makes and revokes an invitation over the open channel, though each changes the Group', async () => {
  const { invite, untouched } = await inviting()
  await click('Invite people')
  await settle()
  expect(inviteLink()?.value).toMatch(/^mousse:/)
  untouched()
  await click('Revoke link')
  await settle()
  expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Link revoked.')
  untouched()
  // Each was asked once: new details of the Group are no reason to ask again.
  expect(invite.mock.calls.map(([r]) => r.action)).toEqual(['invite.issue', 'invite.revoke'])
})

it.each(['making', 'revoking'])('keeps the channel when %s an invitation meets a Group that changed first, and can be tried again', async (what) => {
  const { invite, untouched } = await inviting()
  const changedFirst = async () => {
    await elsewhere()
    throw coded('stale_revision')
  }
  if (what === 'making') invite.mockImplementationOnce(changedFirst)
  await click('Invite people')
  await settle()
  if (what === 'revoking') {
    invite.mockImplementationOnce(changedFirst)
    await click('Revoke link')
    await settle()
  }
  untouched()
  expect(useGroupsStore.getState().view!.group.revision).toBe(api.group.revision)
  const again = what === 'making' ? 'Try creating the link again' : 'Try revoking again'
  await click(again)
  await settle()
  const [first, second] = invite.mock.calls.slice(-2)
  expect(second[0]).toEqual(first[0])
  expect(find(again)).toBeUndefined()
  untouched()
})

it('takes the invitation away as soon as this person may not invite any more', async () => {
  api.group.membersCanInvite = true
  api.group.myMemberId = 'jo'
  api.group.role = 'member'
  const { push, untouched } = await inviting()
  await click('Invite people')
  await settle()
  expect(inviteLink()).toBeTruthy()
  api.group.membersCanInvite = false
  api.group.revision = String(BigInt(api.group.revision) + 1n)
  await push(revised())
  await settle()
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(inviteLink()).toBeNull()
  untouched()
})

it('shows nothing of the Group when an invitation is refused', async () => {
  const { invite } = await inviting()
  invite.mockRejectedValueOnce(coded('access_denied'))
  vi.spyOn(api, 'groups.info').mockRejectedValue(coded('access_denied'))
  await click('Invite people')
  await settle()
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(host.textContent).not.toContain('Notes for design')
})

it('makes no invitation in the name of another membership that takes over while the dialog is open', async () => {
  api.group.membersCanInvite = true
  const { invite, push } = await inviting()
  await click('Invite people')
  await settle()
  expect(inviteLink()).toBeTruthy()
  // Jo may invite too, but did not ask for a link.
  api.group.myMemberId = 'jo'
  api.group.role = 'member'
  api.group.revision = String(BigInt(api.group.revision) + 1n)
  await push(revised())
  await settle()
  expect(useGroupsStore.getState().view!.group.myMemberId).toBe('jo')
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(invite).toHaveBeenCalledTimes(1)
})

it('copies the link after the Group changed, and leaves a newer dialog open when a copy from a closed one fails', async () => {
  const { push } = await inviting()
  await click('Invite people')
  await settle()
  await elsewhere()
  await push(revised())
  await settle()
  const before = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const copy = Promise.withResolvers<void>()
  const writeText = vi.fn(() => copy.promise)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  try {
    const link = inviteLink()!.value
    await click('Copy link')
    expect(writeText).toHaveBeenCalledWith(link)
    await click('Done')
    const { profile, connect } = useGroupsStore.getState()
    api['groups.invite'] = api.enableInvitations()
    await act(async () => connect(profile!, api))
    await act(async () => useGroupsStore.getState().open('atlas', 'design', 'invite'))
    await settle()
    expect(inviteLink()).toBeTruthy()
    await act(async () => copy.reject(new Error('denied')))
    await settle()
    expect(inviteLink()).toBeTruthy()
  } finally {
    if (before) Object.defineProperty(navigator, 'clipboard', before)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
})

it('finishes revoking a pending link while the Group changes', async () => {
  const { invite, committed, push, untouched } = await inviting()
  await click('Invite people')
  await settle()
  await click('New invite link')
  await settle()
  const answer = Promise.withResolvers<void>()
  invite.mockImplementationOnce(async (request) => (await answer.promise, committed(request)))
  await click('Revoke')
  await elsewhere()
  await push(revised())
  await settle()
  expect(document.body.textContent).toContain('Revoking…')
  await act(async () => answer.resolve())
  await settle()
  expect(document.body.textContent).not.toContain('Revoking…')
  expect(document.body.textContent).not.toContain('Pending invites')
  expect(inviteLink()).toBeTruthy()
  untouched()
})

it('hears of messages before Chats is opened once this profile had Groups, and a clicked alert opens its channel', async () => {
  const { request } = profileClient(undefined, [], { watch: true })
  let clicked: ((at: { groupId: string; channelId: string }) => void) | undefined
  const viewed = vi.fn(async (_at: unknown) => undefined)
  Object.assign(window.mousse.app, {
    onOpenGroup: (cb: typeof clicked) => {
      clicked = cb
      return () => undefined
    },
    setViewedGroup: viewed
  })
  const id = 'profile-' + ++profile
  function App({ chats }: { chats: boolean }) {
    useProfileGroups(id, chats)
    useViewedGroup(chats)
    return null
  }
  const show = async (chats: boolean) => {
    await act(async () => root.render(createElement(App, { chats, key: String(chats) })))
    await settle()
  }
  await act(async () => {
    useAppStore.setState({ profileId: id, profileReady: true })
    useChatsStore.getState().activate(id)
  })
  await show(false)
  expect(request.mock.calls.filter(([method]) => method === 'groups.list')).toEqual([])
  await show(true)
  expect(watchCalls(request, 'groups.watch')).toHaveLength(1)
  request.mockClear()
  // The next start, on a thread.
  await show(false)
  expect(watchCalls(request, 'groups.watch')).toHaveLength(1)
  expect(viewed).toHaveBeenLastCalledWith(null)
  useAppStore.setState({ usageOpen: true })
  await act(async () => clicked!({ groupId: 'atlas', channelId: 'design' }))
  await settle()
  expect(useAppStore.getState().sidebarMode).toBe('chats')
  expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'design' })
  expect(useAppStore.getState().usageOpen).toBe(false)
  // Selected behind another page is not on screen.
  expect(viewed).toHaveBeenLastCalledWith(null)
})

// The client stopped registering bots; what it still offers takes them out. Inputs: who asks (owner, admin, member),
// whose bot, active, inactive or waiting, hosted, a change made elsewhere before the answer, an answer that was lost.
const REMOVES = [...GROUP_CHAT_METHODS, 'groups.channels.create', 'groups.channels.update', 'groups.bots.remove', 'groups.bots.pending', 'groups.commands.status']
const PIP = { botId: 'pip', name: 'Pip', ownerMemberId: 'jo' }
/** The client without registration: exact fields, one revision per change, and a receipt for each write it committed. */
function botRemovals(role: 'owner' | 'admin' | 'member' = 'owner', capabilities: readonly string[] = REMOVES, hosted: string[] = []) {
  api.group.role = api.group.members[0].role = role
  if (role !== 'owner') api.group.members[2].role = 'owner'
  let waiting = [PIP]
  const receipts = new Map<string, string>()
  const remove = vi.fn(async (input: { groupId: string; opId: string; expectedRevision: string; botId: string }): Promise<unknown> => {
    expect(Object.keys(input).sort()).toEqual(['botId', 'expectedRevision', 'groupId', 'opId'])
    if (input.expectedRevision !== api.group.revision) throw coded('stale_revision')
    const own = api.group.bots.find((b) => b.botId === input.botId)?.ownerMemberId === 'mina'
    if (role === 'member' && !own) throw coded('access_denied')
    if (waiting.some((b) => b.botId === input.botId)) {
      waiting = waiting.filter((b) => b.botId !== input.botId)
      api.group.revision = String(BigInt(api.group.revision) + 1n)
    } else await api['groups.bots']({ ...input, action: 'bot.remove' })
    receipts.set(input.opId, api.group.revision)
    return { revision: api.group.revision }
  })
  const pending = vi.fn(async ({ groupId }: { groupId: string }) => {
    if (role === 'member') throw coded('access_denied')
    return { groupId, bots: groupId === 'atlas' ? waiting : [] }
  })
  Object.assign(api, { 'groups.bots.remove': remove, 'groups.bots.pending': pending })
  const client = profileClient(capabilities, hosted, { watch: true })
  client.status.mockImplementation(async ({ opId }) => {
    if (!receipts.has(opId)) throw coded('unknown_operation')
    return { opId, state: 'committed', result: { revision: receipts.get(opId) } }
  })
  return {
    ...client, remove, pending,
    /** The write commits and its answer is lost, with the first look for its receipt. */
    loseAnswer() {
      const commit = remove.getMockImplementation()!
      remove.mockImplementationOnce(async (input) => {
        await commit(input)
        client.status.mockRejectedValueOnce(coded('unavailable'))
        throw coded('timeout')
      })
    },
    /** Jo approves Pip on another device. */
    approve() {
      waiting = []
      api.group.bots.push({ ...PIP, online: false })
      api.group.revision = String(BigInt(api.group.revision) + 1n)
    }
  }
}
const info = () => document.body.querySelector('aside')?.textContent ?? ''
async function groupInfo() {
  await mount('profile')
  await openSettings()
  await settle()
}

it.each([
  ['owner', ['Build', 'Notes']],
  ['admin', ['Build', 'Notes']],
  ['member', ['Notes']]
] as const)('lets a Group %s remove bots once none can be added', async (role, removable) => {
  api.group.bots.push({ botId: 'gone', name: 'Gone', ownerMemberId: 'mina', online: false, inactive: true })
  const { remove, pending } = botRemovals(role)
  await groupInfo()
  // None of what is retired; what waits is a moderator's to see.
  for (const text of ['Your bots here', 'Approve bot', "Add a member's bot"]) expect(info()).not.toContain(text)
  expect(!!find('Withdraw Pip')).toBe(role !== 'member')
  expect(pending.mock.calls.length > 0).toBe(role !== 'member')
  expect(['Build', 'Notes', 'Gone'].filter((name) => find('Remove ' + name))).toEqual(removable)
  await click('Remove ' + removable[0])
  expect(remove).not.toHaveBeenCalled()
  await click('Remove from Group')
  await settle()
  expect(remove).toHaveBeenCalledOnce()
  expect(info()).not.toContain(removable[0])
})

it.each([
  ['the answer cannot be read back', REMOVES.filter((m) => m !== 'groups.commands.status'), []],
  ['the client offers no removal', REMOVES.filter((m) => m !== 'groups.bots.remove'), []],
  ['a hosted Group\'s client offers no removal', REMOVES.filter((m) => m !== 'groups.bots.remove'), ['atlas']]
])('offers no bot removal when %s', async (_why, capabilities, hosted) => {
  botRemovals('owner', capabilities, hosted)
  await groupInfo()
  expect(info()).toContain('Build')
  expect(find('Remove Build')).toBeUndefined()
  expect(find('Withdraw Pip')).toBeUndefined()
})

it('takes a bot out of a Group on Mousse Plus, and offers no other edit there', async () => {
  const { remove } = botRemovals('owner', [...REMOVES, 'groups.retention', 'groups.permissions'], ['atlas'])
  await groupInfo()
  expect(find('Withdraw Pip')).toBeUndefined()
  expect(document.body.querySelectorAll('aside :is(input, [role="switch"])')).toHaveLength(0)
  expect(find('Remove Jo')).toBeUndefined()
  await click('Remove Build')
  await click('Remove from Group')
  await settle()
  expect(remove).toHaveBeenCalledOnce()
  expect(info()).not.toContain('Build')
})

it('reads a lost removal back instead of sending it again', async () => {
  const { remove, loseAnswer } = botRemovals()
  loseAnswer()
  await groupInfo()
  await click('Remove Build')
  await click('Remove from Group')
  expect(dialog()!.textContent).toContain("Can't confirm yet")
  await click('Remove from Group')
  await settle()
  expect(remove).toHaveBeenCalledOnce()
  expect(dialog()).toBeNull()
  expect(info()).not.toContain('Build')
})

it('withdraws a waiting bot after a confirmation, and reads a lost answer back', async () => {
  const { remove, loseAnswer } = botRemovals('admin')
  loseAnswer()
  await groupInfo()
  await click('Withdraw Pip')
  expect(remove).not.toHaveBeenCalled()
  await click('Withdraw')
  expect(dialog()!.textContent).toContain("Can't confirm yet")
  await click('Withdraw')
  await settle()
  expect(remove).toHaveBeenCalledOnce()
  expect(dialog()).toBeNull()
  expect(info()).not.toContain('Pip')
})

it.each(['before the confirmation', 'while the confirmation is open', 'and this window knows it'])(
  'never removes a waiting bot that was approved %s',
  async (when) => {
    const { remove, approve, push } = botRemovals()
    await groupInfo()
    if (when.startsWith('before')) approve()
    await click('Withdraw Pip')
    if (!when.startsWith('before')) approve()
    if (when.startsWith('and')) {
      await push({ groupId: 'atlas', reason: 'revision', revision: api.group.revision })
      await settle()
    }
    await click('Withdraw')
    await settle()
    expect(dialog()!.textContent).toContain('Group changed')
    expect(find('Withdraw')).toBeUndefined()
    expect(remove.mock.settledResults.filter((r) => r.type === 'fulfilled')).toEqual([])
    expect(api.group.bots.map((b) => b.botId)).toContain('pip')
    // It is a bot of the Group now, with its own removal.
    await click('Close')
    expect(find('Withdraw Pip')).toBeUndefined()
    expect(find('Remove Pip')).toBeTruthy()
  }
)

it('keeps a waiting bot out of reach until its list is read for the newest details', async () => {
  const { pending, push } = botRemovals()
  await groupInfo()
  const list = held<{ groupId: string; bots: (typeof PIP)[] }>()
  pending.mockImplementationOnce(() => list.promise)
  await elsewhere()
  await push(revised())
  await settle()
  expect(button('Withdraw Pip').disabled).toBe(true)
  await list.release({ groupId: 'atlas', bots: [PIP] })
  expect(button('Withdraw Pip').disabled).toBe(false)
})

it('edits people without adding bots, and takes one out only when asked', async () => {
  api.group.bots.push({ botId: 'old', name: 'OldBot', ownerMemberId: 'jo', online: false, inactive: true })
  await api['groups.channels.update']({ groupId: 'atlas', channelId: 'design', opId: 'before', expectedRevision: api.group.revision, name: 'design', memberIds: ['mina', 'jo'], botIds: ['notes', 'old'] })
  botRemovals()
  const update = vi.spyOn(api, 'groups.channels.update')
  const create = vi.spyOn(api, 'groups.channels.create')
  await openDesign()
  await settle()
  const edit = async (...labels: string[]) => {
    await click('Channel info')
    await click('Manage access')
    // Build is in the Group and not in this channel.
    expect(dialog()!.textContent).not.toContain('Build')
    for (const label of labels) await click(label)
    await settle()
  }
  await edit('Sam', 'Save changes')
  expect(update.mock.lastCall![0]).toMatchObject({ memberIds: ['mina', 'jo', 'sam'], botIds: ['notes', 'old'] })
  await edit('Notes', 'Save changes', 'Confirm removal')
  expect(update.mock.lastCall![0]).toMatchObject({ memberIds: ['mina', 'jo', 'sam'], botIds: ['old'] })
  await click('Add channel')
  expect(dialog()!.querySelectorAll('[role="switch"]')).toHaveLength(3)
  await type('Channel name', 'Launch')
  await click('Create channel')
  expect(create.mock.lastCall![0]).toMatchObject({ memberIds: ['mina'], botIds: [] })
})

it('does not give a bot its channel back when it was removed while access was edited', async () => {
  const { remove, push } = botRemovals()
  const update = vi.spyOn(api, 'groups.channels.update')
  await openDesign()
  await settle()
  await click('Channel info')
  await click('Manage access')
  await click('Sam')
  await remove({ groupId: 'atlas', opId: 'elsewhere', expectedRevision: api.group.revision, botId: 'notes' })
  // Refused as changed, and once the window knows it the editor starts again from the newest details.
  await click('Save changes')
  await settle()
  await expect(update.mock.results[0].value).rejects.toMatchObject({ code: 'stale_revision' })
  expect(dialog()).toBeNull()
  await push(revised())
  await settle()
  await click('Channel info')
  await click('Manage access')
  await click('Sam')
  await click('Save changes')
  await settle()
  expect(update.mock.lastCall![0]).toMatchObject({ memberIds: ['mina', 'jo', 'sam'], botIds: [] })
})

const menu = () => [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map((i) => i.firstElementChild!.textContent)
const section = () => document.body.querySelector('.group-settings-section:not([hidden])')?.getAttribute('data-section')
const OFFERED = [...GROUP_CHAT_METHODS, 'groups.invite', 'groups.channels.create']
// Inputs: the role, what members may do, what the client offers, and who hosts the Group.
it.each<[string, 'owner' | 'member', readonly string[], string[], boolean, string[]]>([
  ['the owner', 'owner', OFFERED, [], false, ['Invite people', 'Add channel']],
  ['a member who may do neither', 'member', OFFERED, [], false, []],
  ['a member who may do both', 'member', OFFERED, [], true, ['Invite people', 'Add channel']],
  ['a client that offers neither', 'owner', GROUP_CHAT_METHODS, [], false, []],
  ['a hosted Group', 'owner', OFFERED, ['atlas'], false, ['Invite people']]
])('offers in the Group menu what %s may do', async (_who, role, offered, hosted, open, actions) => {
  api.group.role = api.group.members[0].role = role
  if (role === 'member') api.group.members[2].role = 'owner'
  api.group.membersCanAddChannels = api.group.membersCanInvite = open
  profileClient(offered, hosted)
  await mount('profile')
  await click('Group menu for Atlas')
  expect(menu()).toEqual([...actions, 'People & requests', 'Bots', 'Group settings'])
})

it('opens a part of Group settings from the menu without leaving the channel, and gives the focus back', async () => {
  await mount()
  await click('Expand Atlas')
  await click('Open #design')
  const trigger = button('Group menu for Atlas')
  trigger.focus()
  await click('Group menu for Atlas')
  const bots = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === 'Bots')!
  await act(async () => bots.click())
  expect(section()).toBe('bots')
  expect(useGroupsStore.getState().target).toEqual({ groupId: 'atlas', channelId: 'design' })
  await click('Permissions')
  expect(section()).toBe('permissions')
  // Collapsing is another control, and leaves the settings open.
  await click('Collapse Atlas')
  expect(find('Open #design')).toBeUndefined()
  expect(section()).toBe('permissions')
  const settings = document.body.querySelector('aside')!
  await act(async () => settings.querySelector('h2')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(document.body.querySelector('aside')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  // From a private channel's own header too.
  await click('Group settings')
  expect(section()).toBe('general')
})

it('does not mark messages read while Group settings covers them', async () => {
  const { open, push } = profileClient(undefined, [], { watch: true })
  await openDesign()
  await settle()
  await openSettings()
  const reads = open.mock.calls.length
  await push(message('2'))
  await settle()
  expect(open.mock.calls.length).toBe(reads)
  await click('Close Group settings')
  await settle()
  expect(open.mock.calls.length).toBeGreaterThan(reads)
})

it('asks again before removing somebody when the Group changed meanwhile', async () => {
  const moderate = vi.spyOn(api, 'groups.moderate')
  await mount()
  await openSettings()
  await click('Remove Jo')
  api.group.revision = String(BigInt(api.group.revision) + 1n)
  await act(async () => useGroupsStore.getState().reread())
  expect(dialog()).toBeNull()
  expect(document.body.querySelector('aside')!.textContent).toContain('Group changed. Review')
  expect(moderate).not.toHaveBeenCalled()
})

it('shows a name and retention that changed elsewhere before either is edited again', async () => {
  const rename = vi.spyOn(api, 'groups.rename')
  const retain = vi.spyOn(api, 'groups.policy.set')
  await mount()
  await openSettings()
  await type('Group name', 'Mine')
  await type('Retention days', '1')
  await click('Change retention')
  Object.assign(api.group, { name: 'Theirs', retentionDays: 90, revision: String(BigInt(api.group.revision) + 1n) })
  await act(async () => useGroupsStore.getState().reread())
  const value = (label: string) => document.body.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!.value
  expect([value('Group name'), value('Retention days')]).toEqual(['Theirs', '90'])
  expect(find('Confirm retention')).toBeUndefined()
  expect(document.body.querySelectorAll('[data-section="general"] [role="alert"]')).toHaveLength(2)
  expect(rename).not.toHaveBeenCalled()
  expect(retain).not.toHaveBeenCalled()
  await type('Group name', 'Ours')
  await click('Rename Group')
  expect(rename).toHaveBeenCalledWith(expect.objectContaining({ name: 'Ours' }))
  expect(section()).toBe('general')
})

it('keeps a hosted Group\'s Space on the open Group, also after its details are read again', async () => {
  profileClient(undefined, [], { watch: true })
  const list = api['groups.list'].bind(api)
  const space = 'f'.repeat(32)
  vi.spyOn(api, 'groups.list').mockImplementation(async (input) => ({
    groups: (await list(input)).groups.map((g) => (g.groupId === 'atlas' ? { ...g, hosted: true as const, spaceId: space } : g))
  }))
  await openDesign()
  await settle()
  // `groups.info` carries neither: the sheets that ask other computers read them from the open Group.
  expect(useGroupsStore.getState().view?.group).toMatchObject({ groupId: 'atlas', hosted: true, spaceId: space })
  await act(async () => void (await useGroupsStore.getState().refresh()))
  await settle()
  expect(useGroupsStore.getState().view?.group).toMatchObject({ groupId: 'atlas', hosted: true, spaceId: space })
  expect(useGroupsStore.getState().groups.find((g) => g.groupId === 'atlas')).toMatchObject({ spaceId: space })
})

describe('opens a channel with its messages first', () => {
  const line = () => host.querySelector('.group-new-line')?.textContent
  /** #general was open, so the names of Atlas are known. The details of the next channel wait, and what is asked is noted. */
  async function fromGeneral(options: Parameters<typeof profileClient>[2] = {}) {
    const client = profileClient(undefined, [], options)
    client.open.mockImplementation(async ({ channelId }) => ({ messages: channelId === 'design' ? rows(1, 3) : [] }))
    const of = (api.group.channels as { channelId: string; unread: number }[]).find((c) => c.channelId === 'design')!
    of.unread = 2
    await mount('profile')
    await click('Expand Atlas')
    await click('Open #general')
    await settle()
    const details = held<void>()
    for (const method of ['groups.info', 'groups.channels.info'] as const) {
      const answer = api[method] as (input: never) => Promise<never>
      vi.spyOn(api, method).mockImplementation((async (input: never) => (await details.promise, answer(input))) as never)
    }
    client.request.mockClear()
    client.open.mockClear()
    const asked = () => client.request.mock.calls.map(([method]) => method as string)
    return { ...client, details, asked }
  }

  it('shows them before anything else about the channel was answered, with their writers and the line over the new ones', async () => {
    const { open, read, details, asked, push } = await fromGeneral({ watch: true })
    await click('Open #design')
    expect(asked()[0]).toBe('groups.open')
    expect(shown()).toEqual([1, 2, 3])
    expect(host.querySelector('[role="log"]')!.textContent).toContain('Jo')
    expect(line()).toContain('2 new')
    // What this member may do there is not known yet.
    expect(document.body.querySelector('textarea')?.disabled).toBe(true)
    // The server tells every device that it was read, this one too.
    await push({ groupId: 'atlas', channelId: 'design', reason: 'read', place: 'at-2', maxRead: '3' })
    await details.release()
    await settle()
    expect(shown()).toEqual([1, 2, 3])
    expect(line()).toContain('2 new')
    expect(document.body.querySelector('textarea')?.disabled).toBe(false)
    // Opening it said that it was read, and nothing says so again.
    expect(open).toHaveBeenCalledOnce()
    expect(read).not.toHaveBeenCalled()
    expect(host.querySelector('[aria-label="Open #design"]')?.textContent).not.toContain('2')
  })

  it('waits for the details of the Group when it does not know who wrote one of them', async () => {
    const { open, details } = await fromGeneral()
    api.group.members.push({ memberId: 'kim', name: 'Kim', role: 'member' })
    open.mockImplementation(async () => ({ messages: [...rows(1, 2), { ...row(3), memberId: 'kim' }] }))
    await click('Open #design')
    expect(open).toHaveBeenCalledOnce()
    expect(shown()).toEqual([])
    await details.release()
    await settle()
    expect(shown()).toEqual([1, 2, 3])
    expect(host.querySelector('[role="log"]')!.textContent).toContain('Kim')
    expect(host.textContent).not.toContain('Former member')
    expect(open).toHaveBeenCalledOnce()
  })

  it.each(['before', 'after'])('shows nothing of it once its details are refused %s its messages came', async (when) => {
    const { open, details } = await fromGeneral()
    const page = held<Said>()
    open.mockImplementation(async ({ channelId }) => (channelId === 'design' ? page.promise : { messages: [] }))
    await click('Open #design')
    if (when === 'after') await page.release({ messages: rows(1, 3) })
    expect(shown()).toEqual(when === 'after' ? [1, 2, 3] : [])
    await details.refuse({ code: 'access_denied' })
    if (when === 'before') await page.release({ messages: rows(1, 3) })
    await settle()
    expect(shown()).toEqual([])
    expect(host.textContent).not.toContain('Message 1')
  })

  it('keeps them under the reason when the details cannot be read, and marks nothing twice', async () => {
    const { open, details } = await fromGeneral()
    await click('Open #design')
    await details.refuse({ code: 'timeout' })
    await settle()
    expect(shown()).toEqual([1, 2, 3])
    expect(host.querySelector('.group-history-actions')?.textContent).toContain("Could not reach this Group's server")
    expect(document.body.querySelector('textarea')?.disabled).toBe(true)
    expect(open).toHaveBeenCalledOnce()
  })

  it('says that they could not be read, and asks no second time for that', async () => {
    const { open, details } = await fromGeneral()
    open.mockRejectedValue({ code: 'unavailable' })
    await click('Open #design')
    await details.release()
    await settle()
    expect(open).toHaveBeenCalledOnce()
    expect(find('Try again') ?? find('Retry')).toBeTruthy()
  })

  it('reads them once more when changes were missed before the details came', async () => {
    const { open, details, push } = await fromGeneral({ watch: true })
    await click('Open #design')
    // The live updates start over from another place.
    await push({ groupId: 'atlas', reason: 'coverage', channels: ['general', 'design'].map((channelId) => ({ channelId, head: '4', place: 'later' })) })
    open.mockImplementation(async () => ({ messages: rows(1, 4) }))
    await details.release()
    await settle()
    expect(shown()).toEqual([1, 2, 3, 4])
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('shows nothing of a channel left before its messages came', async () => {
    const { open, details } = await fromGeneral()
    const page = held<Said>()
    open.mockImplementation(async ({ channelId }) => (channelId === 'design' ? page.promise : { messages: [] }))
    await click('Open #design')
    await click('Open #general')
    await page.release({ messages: rows(1, 3) })
    await details.release()
    await settle()
    expect(shown()).toEqual([])
  })

  it('does so too once the connection is back', async () => {
    const { details, asked, connection, request } = await fromGeneral({ watch: true })
    await details.release()
    await click('Open #design')
    await settle()
    connection('reconnecting')
    await settle()
    request.mockClear()
    connection('ready')
    const of = () => request.mock.calls.map(([method, input]) => [method, (input as { groupId?: string }).groupId].filter(Boolean).join(' '))
    await act(() => vi.waitFor(() =>
      expect(of().filter((one) => /list|open|info atlas|watch/.test(one) && !/changes/.test(one))).toEqual([
        // Two pages of the list.
        'groups.list', 'groups.list', 'groups.open atlas', 'groups.info atlas', 'groups.channels.info atlas', 'groups.watch atlas', 'groups.watch second'
      ])
    ))
    expect(shown()).toEqual([1, 2, 3])
  })
})
