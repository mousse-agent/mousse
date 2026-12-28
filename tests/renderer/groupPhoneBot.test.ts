// @vitest-environment jsdom
/**
 * The yes, on the owner's computer, to a bot that was chosen on their phone. What is lost here is a bot added that nobody
 * at this computer agreed to, one added to more people than were shown, or the word that nothing was added when it was.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PhoneBotRequest } from '../../src/renderer/components/groups/GroupPhoneBot'
import { atlas } from '../fixtures/groups/atlas'
import { permissions } from '../fixtures/groups/permissions'
import { phoneBotRequest } from '../fixtures/groups/phoneBot'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupPhoneBot } = await import('../../src/renderer/components/groups/GroupPhoneBot')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { linkPermissions, permissionsChanged, resetPermissions } = await import('../../src/renderer/stores/groupPermissions')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, service: ReturnType<typeof permissions>, request: PhoneBotRequest
let closed: number, declined: number, declines: () => Promise<void>
let profile = 0

const until = (check: () => void) => act(() => vi.waitFor(check))
const text = () => document.body.querySelector('[role="dialog"]')?.textContent ?? ''
const find = (name: string) => [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === name)
const press = async (name: string) => {
  const found = find(name)
  if (!found || found.disabled) throw new Error('No control: ' + name)
  await act(async () => found.click())
}
const added = () => service.calls.filter((c) => c.method === 'groups.personal.add').map((c) => c.input)

async function start(change: (request: PhoneBotRequest) => void = () => {}, expires = Date.now() + 600_000) {
  const api = atlas()
  service = permissions(api, 'sam')
  await act(async () => {
    const id = 'phone-bot-' + ++profile
    useGroupsStore.getState().activate(id)
    await useGroupsStore.getState().connect(id, api)
    await useGroupsStore.getState().open('atlas', 'general')
  })
  await until(() => expect(useGroupsStore.getState().view).toBeTruthy())
  request = phoneBotRequest(service, expires)
  change(request)
  await act(async () => {
    linkPermissions(service.request as never, service.offered)
    root.render(createElement(GroupPhoneBot, { view: useGroupsStore.getState().view!, request, onDecline: () => (declined++, declines()), onClose: () => void closed++ }))
  })
}
const ready = () => until(() => expect(find('Add Travel planner')?.disabled).toBe(false))

beforeEach(() => {
  closed = declined = 0
  declines = async () => {}
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  linkPermissions(undefined)
  host.remove()
  vi.useRealTimers()
})

it('says all that was chosen and who gets it, offers no change of it, and adds exactly that', async () => {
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
  expect(added()).toEqual([])
  await press('Add Travel planner')
  await until(() => expect(closed).toBe(1))
  expect(added()).toEqual([request.input])
})

it.each<[string, (request: PhoneBotRequest) => void, string]>([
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

it('can’t add it once the Group changed, also when that comes while it is open', async () => {
  await start()
  await ready()
  service.roles.roles[0]!.memberIds.push('kim')
  service.roles.version++
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'roles' }))
  await until(() => expect(text()).toContain('Something changed since this was chosen. Nothing was added. Ask again on Sam’s phone.'))
  expect(find('Add Travel planner')).toBeUndefined()
  // Back as it was: the person was told that it is over, and it is.
  service.roles.version--
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'roles' }))
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)))
  expect(find('Add Travel planner')).toBeUndefined()
  expect(added()).toEqual([])
})

it.each<[string, (request: PhoneBotRequest) => void]>([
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
  await until(() => expect(text()).toContain('Nothing was added. Ask again on Sam’s phone.'))
  expect([...document.body.querySelectorAll('[role="dialog"] .modal-footer button, [role="dialog"] footer button')].map((b) => b.textContent)).toEqual(['Close'])
})

it('ends after its time, also when the computer slept past it', async () => {
  await start()
  await ready()
  const now = vi.spyOn(Date, 'now').mockReturnValue(request.expires)
  await press('Add Travel planner')
  now.mockRestore()
  expect(text()).toContain('This ran out. Nothing was added. Ask again on Sam’s phone.')
  expect(added()).toEqual([])
})

it('sends the same request again after a lost answer, also past its time, and no longer says that nothing was added', async () => {
  await start()
  await ready()
  service.fail.set('groups.personal.add', { code: 'timeout', lost: true })
  await press('Add Travel planner')
  await until(() => expect(find('Try again')?.disabled).toBe(false))
  expect(text()).toContain('Can’t confirm yet. Try again to finish.')
  expect(text()).not.toContain('It isn’t added yet')
  // It may be there already: saying no to it would be no answer.
  expect(find('Decline')).toBeUndefined()
  service.roles.version++
  await act(async () => resetPermissions())
  await until(() => expect(find('Try again')?.disabled).toBe(false))
  const now = vi.spyOn(Date, 'now').mockReturnValue(request.expires + 1)
  await press('Try again')
  await until(() => expect(closed).toBe(1))
  now.mockRestore()
  expect(added()).toEqual([request.input, request.input])
})

it('ends when the system check was not passed, and tells the service, with nothing sent', async () => {
  await start()
  await ready()
  service.fail.set('groups.personal.add', { code: 'not_confirmed' })
  await press('Add Travel planner')
  await until(() => expect(text()).toContain('This was not confirmed. Nothing was added. Ask again on Sam’s phone.'))
  expect(find('Add Travel planner')).toBeUndefined()
  expect(declined).toBe(1)
})

it('does not end what may have been added already when a later system check was not passed', async () => {
  await start()
  await ready()
  service.fail.set('groups.personal.add', { code: 'timeout', lost: true })
  await press('Add Travel planner')
  await until(() => expect(find('Try again')?.disabled).toBe(false))
  service.fail.set('groups.personal.add', { code: 'not_confirmed' })
  await press('Try again')
  await until(() => expect(find('Try again')?.disabled).toBe(false))
  expect(text()).toContain('may be here already')
  expect(text()).not.toContain('Nothing was added')
  expect(declined).toBe(0)
})

it.each([['expired', 'This ran out. Nothing was added.'], ['stale_revision', 'Something changed since this was chosen. Nothing was added.']])('ends when the service ended it: %s', async (code, words) => {
  await start()
  await ready()
  service.fail.set('groups.personal.add', { code })
  await press('Add Travel planner')
  await until(() => expect(text()).toContain(words))
  expect(find('Add Travel planner')).toBeUndefined()
})

it('lets nobody else finish it: another person’s window ends it, and adds nothing', async () => {
  await start()
  await ready()
  const { view } = useGroupsStore.getState()
  const other = { ...view!, group: { ...view!.group, myMemberId: 'leo' } }
  await act(async () => root.render(createElement(GroupPhoneBot, { view: other, request, onDecline: async () => {}, onClose: () => {} })))
  expect(find('Add Travel planner')).toBeUndefined()
  expect(added()).toEqual([])
})

it('asks about what it was opened with, not about a request changed under it', async () => {
  await start()
  await ready()
  const first = structuredClone(request.input)
  request.input.abilities[1]!.to = [{ kind: 'everyone' }]
  await act(async () => root.render(createElement(GroupPhoneBot, { view: useGroupsStore.getState().view!, request: { ...request }, onDecline: async () => {}, onClose: () => void closed++ })))
  expect(text()).toContain('Design, which is now')
  await press('Add Travel planner')
  await until(() => expect(closed).toBe(1))
  expect(added()).toEqual([first])
})

it('says so when a no did not arrive, and closes once it did', async () => {
  await start()
  await ready()
  declines = async () => {
    throw new Error()
  }
  await press('Decline')
  await until(() => expect(text()).toContain('This couldn’t be declined yet. Try again.'))
  declines = async () => {}
  await press('Decline')
  await until(() => expect(closed).toBe(1))
  expect(declined).toBe(2)
  expect(added()).toEqual([])
})

it('shows and adds nothing once this person may not add bots here any more', async () => {
  await start()
  await ready()
  service.offered = service.offered.filter((m) => m !== 'groups.personal.add')
  service.fail.set('groups.personal.list', { code: 'access_denied' })
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  await until(() => expect(text()).toContain('Can’t show this right now.'))
  expect(text()).not.toContain('Design')
  expect(find('Add bot')!.disabled).toBe(true)
})

/**
 * Still to be met before the app may open this sheet (docs/plans/groups-phone-admission.md, #4323, not approved yet). Only
 * the service can say that nothing was added: once its reconciled journal found no add and kept, in the same step, that
 * none may follow. Until then the sheet's own clock, a change it sees and a system check that was not passed prove
 * nothing. The tests above for these three hold the draft's words, "Nothing was added", and change with it.
 */
describe('once the service keeps a lasting end', () => {
  it.todo('takes Add away when its time is over, and says that nothing was added only after the end was kept')
  it.todo('takes Add away when something changed, and says that nothing was added only after the end was kept')
  it.todo('says that nothing was added after a system check that was not passed only after the end was kept')
  it.todo('closes after Decline only when the end was kept')
  it.todo('says that it can’t tell when the end could not be read or kept, and never that nothing was added')
  it.todo('shows the bot as added when the add won over Decline, the end of its time or a change')
  it.todo('closes at once when the watch of the Group is lost, and shows nothing of the request until the service hands it over again')
  it.todo('takes no answer that comes after the watch was lost, and shows neither an end nor an add from it')
  it.todo('closes at once when the phone loses Full access, and stays closed when it gets it back')
  it.todo('adds nothing with “Try again” in a window that outlived a restart of the service, once the end was kept')
})
