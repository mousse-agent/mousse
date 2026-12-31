// @vitest-environment jsdom
/**
 * Scrolling up in a Group channel shows every older message its reader may read, and keeps the one being read in place.
 * What goes wrong silently: a cutoff, a hidden gap, a page of another channel or of access that was lost, a message past
 * the retention that comes back, and a view that jumps.
 * Inputs: how many messages there are; what happens while a page is on its way (a new message, another channel, another
 * account, another profile, access lost, the time of some messages over); how it ends (answered, failed, refused, a
 * retention that moved past what is shown); a message of files alone, and a picture that takes its room late. After
 * messages were missed, the channel starts over at the latest ones: from an open window or from kept messages, with a retention that moved, a page that was on its way, or
 * one that fails. A message whose time was over never shows again: after a start-over, in a channel opened again, from a
 * server that still has it or went back to a backup.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GroupMessageFile } from '../../src/shared/groupFiles'
import { emptyCopy, groupList, packCopy, withPage } from '../../src/shared/groupCopy'
import type { GroupCachedPage, GroupForgotten } from '../../src/shared/groups'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat, type SampleMessage } from '../fixtures/groups/chat'
import { fakeBots, installPreload } from './fakeBotsClient'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { GroupConversation } = await import('../../src/renderer/components/groups/GroupConversation')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const PAGE = 12
/** jsdom has no layout, so the list gets one: rows of one height under the line that offers older messages. */
const ROW = 20, LINE = 36, SCREEN = 100
/** How much taller a row is with a name over its words, and with replies under them. */
const extra = { name: 0, replies: 0 }
/** The messages of #design that are taller than one row. */
const heights = new Map<number, number>()
const PICTURE: GroupMessageFile = { index: 0, name: 'crane.png', type: 'image/png', size: '3', sha256: 'x' }
const coded = (code: string) => Object.assign(new Error(), { code })
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

let host: HTMLElement
let root: Root
let profile = 0
let forgotten: ((what: GroupForgotten & { profileId: string }) => void) | undefined
const listeners = new Set<(state: 'reconnecting' | 'ready') => void>()
const connection = (state: 'reconnecting' | 'ready') => act(async () => listeners.forEach((tell) => tell(state)))

const said = (n: number, more: Partial<SampleMessage> = {}): SampleMessage => ({ messageId: `design-${n}`, memberId: 'sam', text: `design ${n}`, ...more })
/** The sample chat with `count` messages in #design and two in #general, 12 to a page. `files`: the messages of files alone. */
function server(count: number, files: Record<number, GroupMessageFile[]> = {}) {
  const sample = atlasChat(atlas(), { page: PAGE, messages: range(1, count).map((n) => said(n, n in files ? { text: '', files: files[n] } : {})) })
  const { world } = sample
  const group = world.group('atlas')
  const design = world.channel('atlas', 'design')
  for (const n of [1, 2]) world.write(group, world.channel('atlas', 'general'), { ...said(n), messageId: `general-${n}`, created: 0, committed: 0, version: '0' })
  return {
    sample,
    design,
    denied: false,
    /** What this computer kept of #design. */
    kept: undefined as GroupCachedPage | undefined,
    /** Another revision of the Group than the one on screen, as a watch says it. */
    revision: undefined as string | undefined,
    /** Nothing that is opened is answered. */
    silent: false,
    /** The `before` of every older page asked for. */
    asked: [] as number[],
    /** What an older page waits for, or fails with. */
    older: undefined as (() => Promise<void>) | undefined,
    /** Sam writes until there are `upTo` messages. */
    say(upTo: number) {
      for (let n = design.head + 1; n <= upTo; n++) world.write(group, design, { ...said(n), created: 0, committed: 0, version: '0' })
    },
    /** The server is one from an earlier time, with fewer messages. */
    restore(count: number) {
      design.messages.length = design.head = design.clock = count
      world.state.era = 'before'
    }
  }
}

function Window({ id }: { id: string }) {
  useProfileGroups(id, true)
  const view = useGroupsStore((state) => state.view)
  const chat = useGroupsStore((state) => state.chat)
  return view && chat ? createElement(GroupConversation, { key: chat.key(view), chat, view }) : null
}
const until = (check: () => void) => act(() => vi.waitFor(check))
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 10)))
const list = () => host.querySelector<HTMLElement>('.group-transcript')!
const rows = () => [...host.querySelectorAll<HTMLElement>('.group-transcript > article')]
const shown = () => rows().map((row) => Number(row.dataset.messageId!.split('-')[1]))
const control = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name)
const scrollTo = (top: number) =>
  act(async () => {
    list().scrollTop = top
    list().dispatchEvent(new Event('scroll', { bubbles: true }))
  })
/** Where a message sits on screen. */
const topOf = (n: number) => host.querySelector(`[data-message-id="design-${n}"]`)!.getBoundingClientRect().top

async function show(id: string) {
  await act(async () => {
    useChatsStore.getState().activate(id)
    root.render(createElement(Window, { key: id, id }))
  })
}
async function open(s: ReturnType<typeof server>) {
  const bots = fakeBots()
  installPreload(bots, {
    platformRequest: {
      request: async (method: string, input: never) => {
        const { channelId, before } = input as { channelId: string; before: string }
        if (method === 'groups.cached') return { page: channelId === 'design' ? (s.kept ?? null) : null }
        if (method === 'groups.files.read') return { offset: '0', size: '3', sha256: 'x', data: 'AAAA', more: false }
        if (method === 'groups.open' && s.silent) return new Promise(() => {})
        const answer = s.denied && ['groups.open', 'groups.history'].includes(method) ? Promise.reject(coded('access_denied')) : s.sample.request(method, input)
        if (method === 'groups.history') {
          if (before) s.asked.push(Number(before))
          answer.catch(() => {})
          await s.older?.()
        }
        return method === 'groups.watch' && s.revision ? { ...((await answer) as object), revision: s.revision } : answer
      }
    },
    chats: { ...s.sample.chats, onGroupsForgotten: (fn: typeof forgotten) => ((forgotten = fn), () => (forgotten = undefined)) },
    app: { onServiceConnectionChanged: (fn: (state: 'reconnecting' | 'ready') => void) => (listeners.add(fn), () => listeners.delete(fn)) }
  })
  setBotsClient(bots.client)
  await show(`earlier-${++profile}`)
  await until(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await until(() => expect(shown()).toEqual(range(s.design.head - PAGE + 1, s.design.head)))
  await until(() => expect(useGroupsStore.getState().chat!.store.getState().live).toBe('on'))
}
/** Holds every older page until the test lets it through. */
function hold(s: ReturnType<typeof server>) {
  const gate = Promise.withResolvers<void>()
  s.older = () => gate.promise
  return async () => {
    s.older = undefined
    await act(async () => gate.resolve())
    await settle()
  }
}
const forget = (what: GroupForgotten) => act(async () => forgotten!({ ...what, profileId: useGroupsStore.getState().profile! }))

beforeEach(() => {
  heights.clear()
  Object.assign(extra, { name: 0, replies: 0 })
  URL.createObjectURL = () => 'blob:crane'
  URL.revokeObjectURL = () => {}
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  const isList = (e: Element) => e.classList.contains('group-transcript')
  const line = () => (host.querySelector('.group-earlier') ? LINE : 0)
  const nameOver = (row: HTMLElement) => (row.querySelector('.group-row-by') ? extra.name : 0)
  const heightOf = (row: HTMLElement) =>
    (heights.get(Number(row.dataset.messageId!.split('-')[1])) ?? ROW) + nameOver(row) + (row.querySelector('.group-replies-line') ? extra.replies : 0)
  const heightOfAll = (some: HTMLElement[]) => some.reduce((sum, row) => sum + heightOf(row), 0)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) { return isList(this) ? SCREEN : 0 })
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) { return isList(this) ? line() + heightOfAll(rows()) : 0 })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    // Words that are not there are not laid out (`.group-message-text:empty` in groups.css).
    if (this.matches('.group-message-text:empty')) return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 } as DOMRect
    const row = this.closest<HTMLElement>('.group-transcript > article')
    const over = row && this.matches('.group-message-text') ? nameOver(row) : 0
    const top = row ? line() + heightOfAll(rows().slice(0, rows().indexOf(row))) + over - list().scrollTop : 0
    const height = row ? heightOf(row) : SCREEN
    return { top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top } as DOMRect
  })
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  useGroupsStore.getState().activate(null)
  setBotsClient(null)
})

it('shows all 300 messages as the reader scrolls up, page by page, and each page leaves the message being read in place', async () => {
  const s = server(300)
  await open(s)
  const chat = useGroupsStore.getState().chat!
  // Opening a channel asks for no older page.
  expect(s.asked).toEqual([])
  for (let first = 289; first > 1; first -= PAGE) {
    await scrollTo(50)
    const reading = Number(chat.place()!.messageId.split('-')[1])
    // The first row the line above leaves in sight.
    expect(reading).toBe(first)
    await until(() => expect(shown()[0]).toBe(first - PAGE))
    // Where it was at 50 down: under the line that offers older messages.
    expect(topOf(reading)).toBe(LINE - 50)
  }
  expect(shown()).toEqual(range(1, 300))
  expect(s.asked).toHaveLength(24)
  await scrollTo(200)
  await scrollTo(0)
  await settle()
  expect(s.asked).toHaveLength(24)
  expect(control('Earlier messages')).toBeUndefined()

  const id = chat.key(useGroupsStore.getState().view!)
  // Off screen the channel gives back what was read of it, but for the newest messages.
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  await until(() => expect(shown()).toEqual([1, 2]))
  expect(groupList(chat.history.store.getState().channels.get(id)!.copy).map((m) => Number(m.sequence))).toEqual(range(61, 300))
}, 60_000)

it('asks once while a page is on its way, and joins a message that arrives meanwhile', async () => {
  const s = server(40)
  await open(s)
  const release = hold(s)
  await scrollTo(50)
  await scrollTo(40)
  await scrollTo(30)
  const before = topOf(29)
  await act(async () => s.say(41))
  await until(() => expect(shown()).toEqual(range(29, 41)))
  expect(topOf(29)).toBe(before)
  await release()
  expect(shown()).toEqual(range(17, 41))
  expect(topOf(29)).toBe(before)
  expect(s.asked).toEqual([29])
})

it('keeps what is shown when a page fails, asks again only with Retry, and goes on from there', async () => {
  const s = server(40)
  await open(s)
  s.older = async () => { throw coded('unavailable') }
  await scrollTo(50)
  await until(() => expect(host.querySelector('.group-earlier [role="alert"]')).not.toBeNull())
  expect(shown()).toEqual(range(29, 40))
  await scrollTo(60)
  await scrollTo(10)
  await settle()
  expect(s.asked).toEqual([29])
  s.older = undefined
  await act(async () => control('Retry')!.click())
  await until(() => expect(shown()).toEqual(range(17, 40)))
  expect(host.querySelector('.group-earlier [role="alert"]')).toBeNull()
  await scrollTo(50)
  await until(() => expect(shown()).toEqual(range(5, 40)))
  expect(s.asked).toEqual([29, 29, 17])
})

it('leaves the reader at the top when a busy window hears of the wheel before the scroll', async () => {
  const s = server(40)
  await open(s)
  const release = hold(s)
  await act(async () => {
    list().scrollTop = 0
    list().dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }))
  })
  await until(() => expect(control('Loading earlier messages…')).toBeDefined())
  const before = topOf(29)
  expect(before).toBe(LINE)
  await release()
  expect(shown()).toEqual(range(17, 40))
  expect(topOf(29)).toBe(before)
  expect(s.asked).toEqual([29])
})

it('reads older messages of a channel too short to scroll, with the wheel or the button', async () => {
  const s = server(40)
  await open(s)
  await act(async () => {
    list().scrollTop = 0
    list().dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }))
  })
  await until(() => expect(shown()).toEqual(range(17, 40)))
  await act(async () => control('Earlier messages')!.click())
  await until(() => expect(shown()).toEqual(range(5, 40)))
})

it.each<[string, (s: ReturnType<typeof server>) => unknown]>([
  ['another channel was opened', () => act(() => useGroupsStore.getState().open('atlas', 'general'))],
  ['another Group was opened', () => act(() => useGroupsStore.getState().open('second', 'general'))],
  ['another account signed in', () => act(async () => useGroupsStore.getState().chat!.forgetAllHistory())],
  ['another profile was opened', () => show(`earlier-${++profile}`)],
  ['access to the channel was lost', () => forget({ groupId: 'atlas', channelId: 'design' })],
  ['access to the Group was lost', () => forget({ groupId: 'atlas' })]
])('drops a page that is answered after %s', async (_when, change) => {
  const s = server(40)
  await open(s)
  const release = hold(s)
  await scrollTo(50)
  expect(s.asked).toEqual([29])
  // Whatever is opened now is not answered, so only the late page could show something of the channel.
  s.silent = true
  await change(s)
  await release()
  expect(host.querySelectorAll('[data-message-id^="design-"]')).toHaveLength(0)
  expect(host.querySelector('.group-earlier')).toBeNull()
  const { chat } = useGroupsStore.getState()
  const sequences = [...(chat?.history.store.getState().channels ?? [])].flatMap(([id, { copy }]) => (id.includes('"design"') ? groupList(copy).map((m) => m.sequence) : []))
  // A channel left for another one keeps what was shown of it, never the late page.
  expect(sequences).not.toContain('28')
})

it('takes the channel off screen when the older page itself is refused', async () => {
  const s = server(40)
  await open(s)
  const chat = useGroupsStore.getState().chat!
  s.denied = true
  await scrollTo(50)
  await until(() => expect(shown()).toEqual([]))
  await forget({ groupId: 'atlas', channelId: 'design' })
  expect(chat.history.store.getState().channels.size).toBe(0)
})

it('drops what the server removed when an older page says so, and asks for nothing before it', async () => {
  const s = server(40)
  await open(s)
  s.design.floor = 34
  await scrollTo(50)
  await until(() => expect(shown()).toEqual(range(35, 40)))
  expect(host.textContent).toContain('Older messages were removed.')
  await scrollTo(60)
  await scrollTo(0)
  await settle()
  expect(s.asked).toEqual([29])
})

it('never asks again for messages whose time is over, also when the server still has them', async () => {
  const s = server(40)
  await open(s)
  const release = hold(s)
  await scrollTo(50)
  await forget({ groupId: 'atlas', channelId: 'design', before: '32' })
  await release()
  expect(shown()).toEqual(range(32, 40))
  await scrollTo(60)
  await scrollTo(0)
  await settle()
  expect(s.asked).toEqual([29])
  expect(control('Earlier messages')).toBeUndefined()
})

it('keeps the place of a reader at a message of files alone', async () => {
  const s = server(40, { 29: [{ ...PICTURE, name: 'plan.pdf', type: 'application/pdf' }] })
  await open(s)
  await scrollTo(50)
  await until(() => expect(shown()).toEqual(range(17, 40)))
  expect(topOf(29)).toBe(LINE - 50)
})

it('lets go of the pictures it read when an older page is refused', async () => {
  const s = server(40, { 40: [PICTURE] })
  await open(s)
  const { files } = useGroupsStore.getState().chat!
  const picture = { groupId: 'atlas', channelId: 'design', messageId: 'design-40', file: PICTURE }
  await until(() => expect(files.shown(picture)).toBe('blob:crane'))
  // The channel's own read is not answered, so only the refused page can have done it.
  s.silent = s.denied = true
  await scrollTo(50)
  await until(() => expect(shown()).toEqual([]))
  expect(files.shown(picture)).toBeUndefined()
})

it('keeps the message being read in place when a picture above it takes its room', async () => {
  const s = server(12, { 1: [PICTURE] })
  await open(s)
  await until(() => expect(host.querySelector('.group-picture > img')).not.toBeNull())
  await scrollTo(30)
  expect(useGroupsStore.getState().chat!.place()).toMatchObject({ messageId: 'design-2' })
  const before = topOf(2)
  heights.set(1, 160)
  await act(async () => void host.querySelector('.group-picture > img')!.dispatchEvent(new Event('load')))
  expect(topOf(2)).toBe(before)
})

it('keeps the words being read in place when the first reply to the message before gives them a name', async () => {
  const s = server(12)
  Object.assign(extra, { name: 24, replies: 30 })
  await open(s)
  await scrollTo(95)
  expect(useGroupsStore.getState().chat!.place()).toMatchObject({ messageId: 'design-4' })
  const named = () => rows().filter((row) => row.querySelector('.group-row-by')).map((row) => row.dataset.messageId)
  const words = () => host.querySelector('[data-message-id="design-4"] .group-message-text')!.getBoundingClientRect().top
  expect(named()).toEqual(['design-1'])
  const before = words()
  await act(async () => void s.sample.say('lee', 'a reply', { parentId: 'design-3' }))
  await until(() => expect(host.querySelector('[data-message-id="design-3"] .group-replies-line')).not.toBeNull())
  expect(named()).toEqual(['design-1', 'design-4'])
  expect(words()).toBe(before)
})

it('asks for nothing when the browser moves the view because something above it shrank', async () => {
  const s = server(40)
  heights.set(29, 100)
  await open(s)
  await scrollTo(140)
  const before = topOf(30)
  heights.set(29, ROW)
  await scrollTo(60)
  expect(topOf(30)).toBe(before)
  expect(s.asked).toEqual([])
  // The reader's own scroll still does.
  await scrollTo(40)
  await until(() => expect(shown()).toEqual(range(17, 40)))
  expect(s.asked).toEqual([29])
})

/** Scrolls up page by page, to the first message there is unless `pages` says how far. */
async function readBack(pages = 60) {
  // Offered once what is shown was read to its end.
  await until(() => expect(control('Earlier messages')).toBeDefined())
  for (; pages && control('Earlier messages'); pages--) {
    const first = shown()[0]
    await scrollTo(200)
    await scrollTo(50)
    await until(() => expect(shown()[0]).toBeLessThan(first))
  }
}
/** The live updates end, `missed` happens while nobody tells, and they come back by themselves. */
async function reconnect(s: ReturnType<typeof server>, missed: () => unknown) {
  const live = () => useGroupsStore.getState().chat!.store.getState().live
  vi.useFakeTimers()
  try {
    await act(async () => s.sample.interrupt('atlas'))
    expect(live()).toBe('reconnecting')
    await missed()
    await act(async () => void (await vi.advanceTimersByTimeAsync(2100)))
  } finally {
    vi.useRealTimers()
  }
  await until(() => expect(live()).toBe('on'))
}
/** Who reads the latest messages has those up to `head`, and nothing of what showed before. */
const startedOver = async (head: number, before: number) => {
  await until(() => expect([shown().at(-1), shown()[0] > before]).toEqual([head, true]))
  await settle()
}
/** Where the reader is: the message at the top of what they see, and how far from it. */
const reading = () => {
  const { messageId, offset } = useGroupsStore.getState().chat!.place()!
  return { n: Number(messageId.split('-')[1]), offset }
}
/** The channel shows every message from there up to `head`, and the reader is where they were. */
const caughtUp = async (head: number, { n, offset }: ReturnType<typeof reading>) => {
  await until(() => expect(shown()).toEqual(range(Math.min(shown()[0], n), head)))
  await settle()
  expect(reading()).toEqual({ n, offset })
  expect(topOf(n)).toBe(offset)
}
/** `from` to `to` of #design, as an earlier run of Mousse kept them. */
const keptRun = (from: number, to: number): GroupCachedPage => {
  const { world } = server(to).sample
  world.most = to - from + 1
  const page = world.ask('jo', 'groups.open', { groupId: 'atlas', channelId: 'design' })
  return { groupId: 'atlas', channelId: 'design', myMemberId: 'jo', members: [], bots: [], ...packCopy(withPage(emptyCopy({ place: 'before', clock: page.clock }), page)!) }
}

it.each<[string, string | undefined]>([
  ['the Group itself is as it was', undefined],
  ['the Group changed too', '9007199254740999']
])('reaches every message after live updates were away for 130 of them and came back: %s', async (_name, revision) => {
  const s = server(200)
  s.revision = revision
  await open(s)
  await readBack(6)
  expect(shown()).toEqual(range(117, 200))
  const before = reading()
  await reconnect(s, () => s.say(330))
  await caughtUp(330, before)
  await readBack()
  expect(shown()).toEqual(range(1, 330))
}, 60_000)

it('keeps the reader in place when the connection was lost and more came meanwhile than one page has', async () => {
  const s = server(200)
  await open(s)
  await readBack(2)
  const before = reading()
  await connection('reconnecting')
  expect(shown()).toEqual([])
  s.say(300)
  // Only its newest ones are kept on this computer, all after the one that is being read.
  s.kept = keptRun(280, 300)
  await connection('ready')
  await caughtUp(300, before)
}, 60_000)

it('shows what is left when the message being read was removed for its age while the connection was lost', async () => {
  const s = server(200)
  await open(s)
  await readBack(2)
  await connection('reconnecting')
  s.say(300)
  s.design.floor = 294
  await connection('ready')
  await until(() => expect(shown()).toEqual(range(295, 300)))
  await settle()
  expect(host.textContent).toContain('Older messages were removed.')
  expect(host.querySelector('.group-history-actions [role="alert"]')).toBeNull()
}, 60_000)

it('reaches every message from kept ones that are 100 behind', async () => {
  const s = server(240)
  s.kept = keptRun(101, 140)
  await open(s)
  await readBack()
  expect(shown()).toEqual(range(1, 240))
}, 60_000)

it.each<[string, number]>([
  ['into the kept messages', 120],
  ['past all of them', 150]
])('ends at the retention when that moved %s, and asks for nothing below it', async (_name, floor) => {
  const s = server(300)
  s.kept = keptRun(101, 140)
  s.design.floor = floor
  await open(s)
  await readBack()
  expect(shown()).toEqual(range(floor + 1, 300))
  expect(host.textContent).toContain('Older messages were removed.')
  const asked = s.asked.length
  await scrollTo(200)
  await scrollTo(0)
  await settle()
  expect(s.asked).toHaveLength(asked)
  // A page asked for before the first message there is would be the one below the retention.
  expect(Math.min(...s.asked)).toBeGreaterThan(floor + 1)
}, 60_000)

it('ends at the retention that moved while live updates were away from an open window', async () => {
  const s = server(200)
  await open(s)
  await readBack(6)
  // Those before the retention moved: they read back to 117, which was still there.
  expect(s.asked).toEqual([189, 177, 165, 153, 141, 129])
  await reconnect(s, async () => {
    s.asked.length = 0
    s.say(330)
    s.design.floor = 150
    // MMS says so to every window as soon as one of them has read it.
    await forget({ groupId: 'atlas', channelId: 'design', before: '151' })
  })
  await until(() => expect(shown()).toEqual(range(151, 330)))
  expect(host.textContent).toContain('Older messages were removed.')
  // The window knew it by then: nothing here is below it.
  expect(s.asked).toEqual([])
}, 60_000)

it('goes on without a gap when an older page fails after the channel started over', async () => {
  const s = server(200)
  await open(s)
  await reconnect(s, () => s.say(330))
  await startedOver(330, 200)
  await readBack(2)
  const before = shown()
  s.older = async () => { throw coded('unavailable') }
  await scrollTo(200)
  await scrollTo(50)
  await until(() => expect(control('Retry')).toBeDefined())
  expect(shown()).toEqual(before)
  s.older = undefined
  await act(async () => control('Retry')!.click())
  await until(() => expect(shown()[0]).toBe(before[0] - PAGE))
  await readBack()
  expect(shown()).toEqual(range(1, 330))
}, 60_000)

it('drops an older page of what was shown before the channel started over', async () => {
  const s = server(200)
  await open(s)
  const gate = Promise.withResolvers<void>()
  // Only this page waits: the ones that try to close the gap are answered.
  s.older = () => ((s.older = undefined), gate.promise)
  await scrollTo(50)
  expect(s.asked).toEqual([189])
  const at = reading()
  await reconnect(s, () => s.say(330))
  await caughtUp(330, at)
  const before = shown()
  await act(async () => gate.resolve())
  await settle()
  expect(shown()).toEqual(before)
  await readBack()
  expect(shown()).toEqual(range(1, 330))
}, 60_000)

it.each<[string, () => unknown]>([
  ['the channel started over', () => undefined],
  ['another channel was open meanwhile', async () => {
    await act(() => useGroupsStore.getState().open('atlas', 'general'))
    await until(() => expect(shown()).toEqual([1, 2]))
    await act(() => useGroupsStore.getState().open('atlas', 'design'))
  }]
])('never shows a message again whose time was over, also when the server still has it and %s', async (_name, meanwhile) => {
  const s = server(200)
  await open(s)
  await forget({ groupId: 'atlas', channelId: 'design', before: '195' })
  expect(shown()).toEqual(range(195, 200))
  expect(control('Earlier messages')).toBeUndefined()
  await meanwhile()
  await reconnect(s, () => s.say(330))
  await startedOver(330, 200)
  await readBack()
  expect(shown()).toEqual(range(195, 330))
  expect(host.textContent).toContain('Older messages were removed.')
  expect(Math.min(...s.asked)).toBeGreaterThan(195)
}, 60_000)

it('leaves out what a page brings of messages whose time was over, and shows what comes after them', async () => {
  const s = server(20)
  await open(s)
  await forget({ groupId: 'atlas', channelId: 'design', before: '21' })
  await until(() => expect(host.textContent).toContain('Older messages were removed.'))
  expect(shown()).toEqual([])
  await act(async () => s.say(21))
  await until(() => expect(shown()).toEqual([21]))
  expect(s.asked).toEqual([])
})

/** What MMS says when the time of every message of the channel it kept is over, the last one of them `head`. */
const allOver = (head: number) => {
  const what = { groupId: 'atlas', channelId: 'design', profileId: useGroupsStore.getState().profile! }
  forgotten!({ ...what, before: String(head + 1) })
  forgotten!(what)
}

it('keeps nothing of a channel whose time is over, also from after the last message MMS had', async () => {
  const s = server(40)
  await open(s)
  await readBack(1)
  const { chat, view } = useGroupsStore.getState()
  // Its server is not reached, so nothing else can take them away.
  s.silent = true
  await act(async () => allOver(35))
  expect(shown()).toEqual([])
  expect(chat!.history.store.getState().channels.has(chat!.key(view!))).toBe(false)
})

it('shows a message that arrives as the time of all before it ends', async () => {
  const s = server(20)
  await open(s)
  await act(async () => {
    s.say(21)
    allOver(20)
  })
  await until(() => expect(shown()).toEqual([21]))
  await settle()
  expect(shown()).toEqual([21])
  expect(s.asked).toEqual([])
})

it('never shows again what was over or removed, when the server went back to a backup that has it', async () => {
  const s = server(40)
  await open(s)
  await forget({ groupId: 'atlas', channelId: 'design', before: '35' })
  await reconnect(s, () => s.restore(37))
  await until(() => expect(shown()).toEqual([35, 36, 37]))
  s.design.floor = 35
  await act(async () => useGroupsStore.getState().chat!.invalidate())
  await until(() => expect(shown()).toEqual([36, 37]))
  s.design.floor = 0
  await reconnect(s, () => s.restore(36))
  await until(() => expect(shown()).toEqual([36]))
  expect(control('Earlier messages')).toBeUndefined()
})

it('reads the channel again from its server when only the kept copy had no room for it', async () => {
  const s = server(40)
  await open(s)
  await readBack()
  // Without `before`: nothing is said about their time.
  await forget({ groupId: 'atlas', channelId: 'design' })
  await until(() => expect(shown()).toEqual(range(1, 40)))
})
