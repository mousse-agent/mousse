// @vitest-environment jsdom
/**
 * The sheet for a bot chosen on the phone together with the service that hands it over (`PhoneReviews`), instead of a
 * stand-in for it. What is lost here is a request nobody at this computer ever sees, a yes that reaches another request,
 * or two sides that are each right and don't fit.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PhoneReviews } from '../../src/mms/groups/runtime/phoneReviews'
import { phoneAuthority, phoneJournal } from '../../src/mms/groups/runtime/phoneAuthority'
import type { PhoneBotState } from '../../src/shared/groupPermissions'
import { newId, type NodeId } from '../../src/shared/net'
import { atlas } from '../fixtures/groups/atlas'
import { permissions } from '../fixtures/groups/permissions'
import { phoneBotReview } from '../fixtures/groups/phoneBot'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupPhoneBot } = await import('../../src/renderer/components/groups/GroupPhoneBot')
const { NeedsYourOk } = await import('../../src/renderer/components/groups/NeedsYourOk')
const { openBotSheet, useBotSheet } = await import('../../src/renderer/components/groups/GroupBotSheet')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { linkPermissions, permissionsChanged } = await import('../../src/renderer/stores/groupPermissions')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const BOT = 'f'.repeat(32)
/** The sample's people and places have names for IDs, and the service takes only real ones: each has one here. */
const IDS: Record<string, string> = Object.fromEntries(['atlas', 'design', 'sam', 'own', 'cal-work', 'work-1'].map((name, i) => [name, String(i + 1).repeat(name === 'work-1' || name === 'cal-work' ? 64 : 32)]))
const swap = <T,>(value: T, from: (pair: [string, string]) => [string, string]): T =>
  JSON.parse(Object.entries(IDS).map(from).reduce((text, [a, b]) => text.replaceAll(JSON.stringify(a), JSON.stringify(b)), JSON.stringify(value)))
const real = <T,>(value: T) => swap(value, (pair) => pair)
const sample = <T,>(value: T) => swap(value, ([name, id]) => [id, name])
let host: HTMLElement, root: Root, service: ReturnType<typeof permissions>, reviews: PhoneReviews, stop: () => void
let profile = 0

const until = (check: () => void) => act(() => vi.waitFor(check, 4000))
const text = () => document.body.querySelector('[role="dialog"]')?.textContent ?? ''
const buttons = () => [...document.body.querySelectorAll<HTMLButtonElement>('button')]
const find = (name: string) => buttons().find((b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === name)
const press = async (name: string) => {
  const found = find(name)
  if (!found || found.disabled) throw new Error('No control: ' + name)
  await act(async () => found.click())
}
const rows = () => [...host.querySelectorAll('.group-needs-ok button')].filter((b) => b.textContent!.startsWith('Add '))

const OP: Record<string, string> = { one: 'a'.repeat(32), two: 'b'.repeat(32) }
/** One phone of this person's, with what the computer's journal keeps for it. */
function phone(name: string) {
  const node = newId('node') as NodeId
  const kept = new Map<string, Record<string, unknown>>()
  const its = { period: 'a'.repeat(32), failing: false, expires: Date.now() + 590_000 }
  const auth = phoneAuthority({ node, starter: node, user: 'sam', fullControl: true }, () => ({
    node, user: 'sam', kind: 'phone', computer: 'computer', profileId: 'profile', device: name, pairing: 'pair',
    period: its.period, login: 'login', memberId: IDS.sam!, stay: 'stay', signer: 'key', groupId: IDS.atlas!
  }), false)
  const journal = phoneJournal(auth, async (method, { opId, reason }) => {
    if (its.failing) throw new Error('not written')
    if (method.endsWith('.reserve')) kept.set(opId!, { state: 'confirm_on_computer', expires: its.expires })
    if (method.endsWith('.end') && kept.get(opId!)?.state === 'confirm_on_computer') kept.set(opId!, { state: 'refused', reason })
    return kept.get(opId!) ?? { state: 'absent' }
  })
  const watch = new AbortController()
  const confirm = vi.fn(async (_sheet: unknown, opId: string): Promise<PhoneBotState> => {
    kept.set(opId, { state: 'added', botId: BOT })
    return { state: 'added', botId: BOT }
  })
  const ask = (op = 'one') => {
    const { input, skills, botName } = real(phoneBotReview(service, 0))
    const opId = OP[op]!
    return act(async () => void (await reviews.offer({ auth, journal, lifetime: watch.signal, confirm }, opId, { phone: name, botName, input, skills })))
  }
  return { its, kept, watch, confirm, ask }
}

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  const api = atlas()
  service = permissions(api, 'sam')
  reviews = new PhoneReviews()
  stop = reviews.subscribe((event) => permissionsChanged(sample(event)))
  await act(async () => {
    const id = 'phone-service-' + ++profile
    useGroupsStore.getState().activate(id)
    await useGroupsStore.getState().connect(id, api)
    await useGroupsStore.getState().open('atlas', 'general')
  })
  await until(() => expect(useGroupsStore.getState().view).toBeTruthy())
  const { view } = useGroupsStore.getState()
  await act(async () => {
    // As the service: it has nothing from a phone yet, so it offers none of these when the window connects.
    linkPermissions((async (method: string, input: never) => {
      const handle = reviews.handlers[method as keyof typeof reviews.handlers] as ((input: never) => Promise<unknown>) | undefined
      return handle ? sample(await handle(real(input) as never)) : service.request(method, input)
    }) as never, service.offered.filter((m) => !m.startsWith('groups.phone.')))
    root.render([createElement(NeedsYourOk, { key: 'list', groups: [view!.group] }), createElement(GroupPhoneBot, { key: 'sheet', view: view! })])
  })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  stop()
  await act(async () => {
    openBotSheet(undefined)
    root.unmount()
  })
  reviews.clear()
  linkPermissions(undefined)
  host.remove()
})
const open = async (at = 0) => {
  await until(() => expect(rows()[at]).toBeTruthy())
  const { requests } = sample(await reviews.handlers['groups.phone.review.list']({}))
  await act(async () => openBotSheet({ groupId: 'atlas', reviewId: requests[at]!.reviewId }))
  await until(() => expect(find('Add Travel planner')?.disabled).toBe(false))
  return requests[at]!
}

it('shows a request that comes long after the window connected, and adds the bot once with the yes', async () => {
  const mine = phone('Sam’s phone')
  expect(rows()).toHaveLength(0)
  await mine.ask()
  const { input, skills, botName, phone: name } = await open()
  expect(text()).toContain('You chose this on Sam’s phone.')
  await press('Add Travel planner')
  await until(() => expect(text()).toBe(''))
  expect(mine.confirm).toHaveBeenCalledTimes(1)
  expect(mine.confirm.mock.calls[0]![0]).toEqual(real({ phone: name, botName, input, skills }))
  await until(() => expect(rows()).toHaveLength(0))
})

it('gives a yes to the one that is open, also when two phones asked under the same ID', async () => {
  const first = phone('First phone'), second = phone('Second phone')
  await first.ask()
  await second.ask()
  await open(1)
  expect(text()).toContain('You chose this on Second phone.')
  await press('Add Travel planner')
  await until(() => expect(second.confirm).toHaveBeenCalledTimes(1))
  expect(first.confirm).not.toHaveBeenCalled()
})

it('says that a request ran out only once the journal kept it, and offers no yes before', async () => {
  const mine = phone('Sam’s phone')
  // A timer can go off a moment before its time by the clock, when the service still says that the request is open.
  const wait = globalThis.setTimeout
  vi.stubGlobal('setTimeout', (then: () => void, ms = 0) => wait(then, ms > 1000 ? ms - 5 : ms))
  mine.its.expires = Date.now() + 1500
  await mine.ask()
  await open()
  mine.its.failing = true
  await until(() => expect(text()).toContain('can’t tell right now'))
  expect(find('Add Travel planner')).toBeUndefined()
  expect(text()).not.toContain('Nothing was added')
  mine.its.failing = false
  mine.kept.set(OP.one!, { state: 'refused', reason: 'expired' })
  await press('Check again')
  await until(() => expect(text()).toContain('This ran out. Nothing was added.'))
  expect(mine.confirm).not.toHaveBeenCalled()
})

it('declines for good, and says that it can’t tell while that could not be kept', async () => {
  const mine = phone('Sam’s phone')
  await mine.ask()
  await open()
  mine.its.failing = true
  await press('Decline')
  await until(() => expect(text()).toContain('can’t tell right now'))
  mine.its.failing = false
  mine.kept.set(OP.one!, { state: 'refused', reason: 'declined' })
  await press('Check again')
  await until(() => expect(text()).toContain('This was declined or not confirmed. Nothing was added.'))
})

it('closes at once when the watch ends, and a request after it is shown as a new one', async () => {
  const mine = phone('Sam’s phone')
  await mine.ask()
  const before = await open()
  await act(async () => mine.watch.abort())
  expect([text(), useBotSheet.getState().at]).toEqual(['', undefined])
  await phone('Sam’s phone').ask('two')
  expect((await open()).reviewId).not.toBe(before.reviewId)
  expect(mine.confirm).not.toHaveBeenCalled()
})

it('adds nothing for a phone whose access was taken away and given back while the sheet was open', async () => {
  const mine = phone('Sam’s phone')
  await mine.ask()
  await open()
  mine.its.period = 'b'.repeat(32)
  await press('Add Travel planner')
  await until(() => expect(text()).toBe(''))
  expect(mine.confirm).not.toHaveBeenCalled()
  await until(() => expect(rows()).toHaveLength(0))
})
