// @vitest-environment jsdom
/**
 * The yes, on the owner's computer, to a bot that was chosen on their phone. What is lost here is a bot added that nobody
 * at this computer agreed to, one added to more people than were shown, or the word that nothing was added when it was.
 * Inputs: each choice changed or unknown, a lost answer, a system check not passed, the time over, an add that won over a
 * no, a lost watch or access, a read that fails for now, a restarted service, and answers that come too late.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PhoneBotReview, PhoneBotState } from '../../src/shared/groupPermissions'
import { atlas } from '../fixtures/groups/atlas'
import { permissions } from '../fixtures/groups/permissions'
import { phoneBotReview } from '../fixtures/groups/phoneBot'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupPhoneBot } = await import('../../src/renderer/components/groups/GroupPhoneBot')
const { NeedsYourOk } = await import('../../src/renderer/components/groups/NeedsYourOk')
const { openBotSheet, useBotSheet } = await import('../../src/renderer/components/groups/GroupBotSheet')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { linkPermissions, permissionsChanged, permissionsMissed, resetPermissions } = await import('../../src/renderer/stores/groupPermissions')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, service: ReturnType<typeof permissions>, review: PhoneBotReview
let profile = 0

const CONFIRM = 'groups.phone.review.confirm', END = 'groups.phone.review.end', LIST = 'groups.phone.review.list'
const UNKNOWN = 'Mousse can’t tell right now whether your bot was added.'
const until = (check: () => void) => act(() => vi.waitFor(check))
const dialog = () => document.body.querySelector('[role="dialog"]')
const text = () => dialog()?.textContent ?? ''
const find = (name: string) => [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === name)
const footer = () => [...document.body.querySelectorAll('[role="dialog"] .modal-footer button, [role="dialog"] footer button')].map((b) => b.textContent)
const press = async (name: string) => {
  const found = find(name)
  if (!found || found.disabled) throw new Error('No control: ' + name)
  await act(async () => found.click())
}
const calls = (method: string) => service.calls.filter((c) => c.method === method).map((c) => c.input)
const tell = (what: 'phone' | 'rights' | 'roles') => act(async () => permissionsChanged({ groupId: 'atlas', what }))
/** Answers instead of the service, if it gives something. */
let held: (method: string, input: unknown) => Promise<unknown> | undefined
/** The answer to one call is held until this is called with it. */
function hold(method: string) {
  const { promise, resolve } = Promise.withResolvers<PhoneBotState>()
  const asked = vi.fn()
  held = (name, input) => (name === method ? (asked(input), promise) : undefined)
  return { asked, answer: (state: PhoneBotState) => act(async () => resolve(state)) }
}

async function start(change: (review: PhoneBotReview) => void = () => {}, expires = Date.now() + 600_000) {
  const api = atlas()
  service = permissions(api, 'sam')
  await act(async () => {
    const id = 'phone-bot-' + ++profile
    useGroupsStore.getState().activate(id)
    await useGroupsStore.getState().connect(id, api)
    await useGroupsStore.getState().open('atlas', 'general')
  })
  await until(() => expect(useGroupsStore.getState().view).toBeTruthy())
  review = phoneBotReview(service, expires)
  change(review)
  service.reviews.push(review)
  await act(async () => {
    linkPermissions(((method: string, input: unknown) => held(method, input) ?? service.request(method, input)) as never, service.offered)
    openBotSheet({ groupId: 'atlas', reviewId: review.reviewId })
    root.render(createElement(GroupPhoneBot, { view: useGroupsStore.getState().view! }))
  })
}
const ready = () => until(() => expect(find('Add Travel planner')?.disabled).toBe(false))
const closed = () => until(() => expect([dialog(), useBotSheet.getState().at]).toEqual([null, undefined]))

beforeEach(() => {
  held = () => undefined
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => {
    openBotSheet(undefined)
    root.unmount()
  })
  linkPermissions(undefined)
  host.remove()
  vi.restoreAllMocks()
})

it('says all that was chosen and who gets it, offers no change of it, and says yes to exactly that', async () => {
  await start()
  await ready()
  for (const words of [
    'Add Travel planner to #design in Atlas?', 'You chose this on Sam’s phone.', 'Ana reads its answers too, as Group owner.',
    'Finding trips and times that suit me.', 'Plan a meeting version 3', 'Everyone in the Group, now and later',
    'Design, which is now Priya; Sam (you). You are asked about anyone who joins later.',
    'Covers Work, through Calendar (sam@bakery.example) as it is set up now.', 'Only you', 'Asks for a yes every time.', 'Action, version 2', 'Nobody'
  ]) expect(text()).toContain(words)
  expect(text()).not.toContain('Review a design')
  expect(text()).not.toContain('Never promise')
  await press('Read Plan a meeting')
  expect(text()).toContain('Never promise a time before the owner said yes.')
  const controls = [...document.body.querySelectorAll('[role="dialog"] :is(button, input, textarea, select, [role="radio"], [role="checkbox"], [contenteditable])')]
  expect(controls.map((e) => e.getAttribute('aria-label') ?? e.textContent).sort()).toEqual(['Add Travel planner', 'Close', 'Decline', 'Hide Plan a meeting'])
  expect(calls(CONFIRM)).toEqual([])
  await press('Add Travel planner')
  await closed()
  expect(calls(CONFIRM)).toEqual([{ groupId: 'atlas', reviewId: review.reviewId, digest: review.digest }])
  // The window never adds it itself.
  expect(calls('groups.personal.add')).toEqual([])
})

it.each<[string, (request: PhoneBotReview) => void, string]>([
  ['the description', ({ input }) => void (input.about = 'Something else.'), 'Something else.'],
  ['who may ask', ({ input }) => void (input.abilities[0]!.to = [{ kind: 'person', memberId: 'kim' }]), 'Kim'],
  ['an ability left out', ({ input }) => void input.abilities.pop(), 'Left out. Not even you can use it here.'],
  ['an action on its own', ({ input }) => void (input.abilities[2]!.alone = true), 'Runs without a yes when only their own words asked for it.'],
  ['another calendar', ({ input }) => void Object.assign(input.abilities[1]!, { scope: ['cal-family'], tools: [{ id: 'cal-family', digest: 'family-1' }] }), 'Covers Family, through Calendar (sam@home.example)'],
  ['private notes', ({ input }) => void (input.privateAnswers = [{ kind: 'role', roleId: 'finance' }]), 'Finance, which is now Leo; Priya.'],
  ['no skill', (request) => void ((request.skills = []), (request.input.skills = [])), 'Skills it brings alongNone'],
  ['a skill’s version', ({ skills }) => void (skills[0]!.version = '4'), 'Plan a meeting version 4']
])('says it when this differs: %s', async (_, change, words) => {
  await start(change)
  await ready()
  expect(text()).toContain(words)
})

it.each<[string, (request: PhoneBotReview) => void]>([
  ['a person who is not here', ({ input }) => void (input.abilities[0]!.to = [{ kind: 'person', memberId: 'nobody' }])],
  ['a role that is not here', ({ input }) => void (input.abilities[0]!.to = [{ kind: 'role', roleId: 'gone' }])],
  ['an ability there is not', ({ input }) => void (input.abilities[0]!.abilityId = 'files')],
  ['a skill there is not', ({ input }) => void input.skills.push('other')],
  ['another tool than the one here', ({ input }) => void (input.abilities[1]!.tools![0]!.digest = 'other')],
  ['somebody asked for private notes who is not here', ({ input }) => void (input.privateAnswers = [{ kind: 'person', memberId: 'nobody' }])],
  ['a bot that is here already', ({ input }) => void (input.mousseBotId = 'scout')],
  ['a channel that is not here', ({ input }) => void (input.channelId = 'gone')],
  ['a field this computer doesn’t know', ({ input }) => void Object.assign(input, { guests: true })],
  ['a field of an ability it doesn’t know', ({ input }) => void Object.assign(input.abilities[0]!, { until: 1 })],
  ['another version of an ability', ({ input }) => void (input.abilities[0]!.version = 2)],
  ['everyone and somebody', ({ input }) => void input.abilities[0]!.to.push({ kind: 'person', memberId: 'kim' })],
  ['a calendar without a yes to its tool', ({ input }) => void (input.abilities[1]!.tools = [])],
  ['reading that acts on its own', ({ input }) => void (input.abilities[1]!.alone = true)],
  ['a skill whose words are not here', (request) => void (request.skills = [])],
  ['words that hide what they say', ({ skills }) => void (skills[0]!.text = 'Offer \u202etwo times')],
  ['a description that hides what it says', ({ input }) => void (input.about = 'Trips\u{e0041}')]
])('offers no yes to what it can’t show: %s', async (_, change) => {
  await start(change)
  await until(() => expect(text()).toContain('can’t be added like this. Decline it, and ask again on Sam’s phone.'))
  expect(footer()).toEqual(['Decline'])
  expect(text()).not.toContain('Nothing was added')
})

it('stops offering a yes when the Group changed, also when it changes back, and leaves it to the service what became of it', async () => {
  await start()
  await ready()
  service.roles.version++
  await tell('roles')
  await until(() => expect(footer()).toEqual(['Decline']))
  expect(text()).not.toContain('Nothing was added')
  service.roles.version--
  await tell('roles')
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)))
  expect(footer()).toEqual(['Decline'])
  service.reviews[0]!.now = { state: 'refused', code: 'stale_revision' }
  await tell('phone')
  await until(() => expect(text()).toContain('Something changed since this was chosen. Nothing was added. Ask again on Sam’s phone.'))
  expect(calls(CONFIRM)).toEqual([])
})

it('takes Add away when its time is over, also after the computer slept, and says that nothing was added only once that was kept', async () => {
  await start()
  await ready()
  vi.spyOn(Date, 'now').mockReturnValue(review.expires)
  await press('Add Travel planner')
  vi.restoreAllMocks()
  expect(footer()).toEqual(['Check again'])
  expect(text()).toContain('The time for this is over. Mousse is checking what became of it.')
  expect(text()).not.toContain('Nothing was added')
  expect(calls(CONFIRM)).toEqual([])
  service.reviews[0]!.now = { state: 'refused', code: 'expired' }
  await press('Check again')
  await until(() => expect(text()).toContain('This ran out. Nothing was added. Ask again on Sam’s phone.'))
  expect(footer()).toEqual(['Close'])
})

it('takes Add away by itself when the time runs out while it is open', async () => {
  await start(undefined, Date.now() + 1500)
  await ready()
  await act(() => vi.waitFor(() => expect(footer()).toEqual(['Check again']), 4000))
  expect(text()).not.toContain('Nothing was added')
})

it('ends the request when the system check was not passed, and says that nothing was added only once that was kept', async () => {
  await start()
  await ready()
  service.fail.set(CONFIRM, { code: 'not_confirmed' })
  const end = hold(END)
  await press('Add Travel planner')
  await until(() => expect(end.asked).toHaveBeenCalledWith({ groupId: 'atlas', reviewId: review.reviewId }))
  expect(text()).not.toContain('Nothing was added')
  expect(find('Add Travel planner')!.disabled).toBe(true)
  await end.answer({ state: 'refused', code: 'not_confirmed' })
  await until(() => expect(text()).toContain('This was declined or not confirmed. Nothing was added.'))
  expect(footer()).toEqual(['Close'])
})

it('closes after Decline only when the end was kept', async () => {
  await start()
  await ready()
  const end = hold(END)
  await press('Decline')
  await until(() => expect(end.asked).toHaveBeenCalledTimes(1))
  expect(dialog()).toBeTruthy()
  await end.answer({ state: 'refused', code: 'not_confirmed' })
  await closed()
})

it.each<[string, string, { code: string; lost?: true } | undefined, PhoneBotState]>([
  ['a yes whose answer was lost', 'Add Travel planner', { code: 'timeout', lost: true }, { state: 'unknown' }],
  ['a yes the service threw an error for', 'Add Travel planner', { code: 'not_available' }, { state: 'unknown' }],
  ['a yes it can’t tell of', 'Add Travel planner', undefined, { state: 'unknown' }],
  ['a no that could not be kept', 'Decline', { code: 'cannot_check' }, { state: 'unknown' }],
  ['a no it can’t tell of', 'Decline', undefined, { state: 'unknown' }]
])('says that it can’t tell, never that nothing was added, and only asks what became of it: %s', async (_, button, fault, now) => {
  await start()
  await ready()
  const method = button === 'Decline' ? END : CONFIRM
  if (fault) service.fail.set(method, fault)
  service.reviews[0]!.now = now
  await press(button)
  await until(() => expect(text()).toContain(UNKNOWN))
  expect(text()).not.toContain('Nothing was added')
  expect(text()).not.toContain('Design')
  expect(footer()).toEqual(['Check again'])
  const before = [calls(CONFIRM).length, calls(END).length]
  await press('Check again')
  await until(() => expect(footer()).toEqual(['Check again']))
  expect([calls(CONFIRM).length, calls(END).length]).toEqual(before)
  service.reviews[0]!.now = { state: 'added', botId: 'own' }
  await press('Check again')
  await until(() => expect(text()).toContain('Travel planner was added to #design.'))
})

it('shows the bot as added when the add won over Decline', async () => {
  await start()
  await ready()
  service.reviews[0]!.now = { state: 'added', botId: 'own' }
  await press('Decline')
  await until(() => expect(text()).toContain('Travel planner was added to #design.'))
  expect(footer()).toEqual(['Close'])
})

it('shows the bot as added when the add won over the end of its time or a change', async () => {
  await start()
  await ready()
  service.roles.version++
  await tell('roles')
  await until(() => expect(footer()).toEqual(['Decline']))
  service.reviews[0]!.now = { state: 'added', botId: 'own' }
  await tell('phone')
  await until(() => expect(text()).toContain('was added to #design.'))
})

it.each<[string, () => void]>([
  ['the watch is lost', () => permissionsMissed('atlas', true)],
  ['the phone loses Full access', () => permissionsChanged({ groupId: 'atlas', what: 'rights' })],
  ['the account or the connection changes', () => resetPermissions()]
])('closes at once when %s, takes no answer after it, and stays closed until it is opened anew', async (_, lose) => {
  await start()
  await ready()
  const { promise, resolve } = Promise.withResolvers<PhoneBotState>()
  // Nothing is answered any more: it does not wait for a newer word.
  let silent = false
  held = (method) => (method === CONFIRM ? promise : silent ? new Promise(() => {}) : undefined)
  await press('Add Travel planner')
  silent = true
  await act(async () => lose())
  expect(dialog()).toBeNull()
  const reread = vi.spyOn(useGroupsStore.getState(), 'reread')
  await act(async () => resolve({ state: 'added', botId: 'own' }))
  expect(dialog()).toBeNull()
  expect(reread).not.toHaveBeenCalled()
  // The access is back, or the watch: the service hands it over under another ID, or not at all.
  silent = false
  await tell('phone')
  expect([dialog(), useBotSheet.getState().at]).toEqual([null, undefined])
})

it('is not the one that was opened when the service hands it over again', async () => {
  await start()
  await ready()
  service.reviews[0] = { ...review, reviewId: 'e'.repeat(32) }
  await tell('phone')
  await closed()
})

it('closes when what is under its ID is not what was opened', async () => {
  await start()
  await ready()
  service.reviews[0] = { ...review, digest: 'e'.repeat(64) }
  await tell('phone')
  await closed()
  expect(calls(CONFIRM)).toEqual([])
})

it.each([LIST, 'groups.personal.list', 'groups.roles.list'])('hides what was chosen and offers only to look again when a read fails for now: %s', async (method) => {
  await start()
  await ready()
  service.fail.set(method, { code: 'timeout' })
  await tell(method === LIST ? 'phone' : 'roles')
  await until(() => expect(text()).toContain(UNKNOWN))
  for (const words of ['Travel planner', 'Design', 'Sam’s phone', 'Plan a meeting']) expect(text()).not.toContain(words)
  expect(footer()).toEqual(['Check again'])
  await press('Check again')
  await ready()
})

it('closes when the service refuses to show it', async () => {
  await start()
  await ready()
  service.fail.set(LIST, { code: 'access_denied' })
  await tell('phone')
  await closed()
})

it('adds nothing in a window that outlived a restart of the service, once the end was kept', async () => {
  await start()
  await ready()
  service.fail.set(CONFIRM, { code: 'unavailable' })
  service.reviews[0]!.now = { state: 'unknown' }
  await press('Add Travel planner')
  await until(() => expect(footer()).toEqual(['Check again']))
  // The new service knows nothing of the filled in request, and kept that it is over.
  service.reviews.length = 0
  await press('Check again')
  await closed()
  expect(calls(CONFIRM)).toHaveLength(1)
  expect(calls('groups.personal.add')).toEqual([])
})

it('says in the list of chats that a bot waits, opens it there, and names nothing else of it', async () => {
  await start()
  await ready()
  await act(async () => (openBotSheet(undefined), root.render(createElement(NeedsYourOk, { groups: [useGroupsStore.getState().view!.group] }))))
  const row = () => [...host.querySelectorAll('button')].find((b) => b.textContent!.includes('Travel planner'))
  await until(() => expect(row()?.textContent).toBe('Add Travel planner?Atlas'))
  service.reviews[0]!.now = { state: 'refused', code: 'expired' }
  await tell('phone')
  await until(() => expect(row()).toBeUndefined())
})
