// @vitest-environment jsdom
/**
 * Giving a bot's abilities to people, in the window. What is lost here is access given to somebody by mistake.
 * Inputs: a sheet changed by somebody else while it is open, an answer that was lost, a tool that changed, one ability
 * changed among several, a role that grew, somebody chosen who left before it was saved, a service that offers only some
 * of the changes, and a person who may not change anything.
 */
import { createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AbilityResource } from '../../src/shared/groupPermissions'
import type { GroupView } from '../../src/renderer/stores/groupsStore'
import { atlas } from '../fixtures/groups/atlas'
import { permissions, type Person } from '../fixtures/groups/permissions'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupBotSheet, openBotSheet } = await import('../../src/renderer/components/groups/GroupBotSheet')
const { GroupBotSettings } = await import('../../src/renderer/components/groups/GroupBotSettings')
const { GroupRoles } = await import('../../src/renderer/components/groups/GroupRoles')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { goesFirst, linkPermissions, permissionsChanged, resetPermissions, useGroupPermissions } = await import('../../src/renderer/stores/groupPermissions')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, service: ReturnType<typeof permissions>
let profile = 0

const until = (check: () => void) => act(() => vi.waitFor(check))
/** Where a bot is added, and the Can use page of one that is here: the workspace shows both. */
const BotPlaces = ({ view }: { view: GroupView }) => createElement(Fragment, null, createElement(GroupBotSheet, { view }), createElement(GroupBotSettings, { view }))
/** The dialog or the Can use page: saving leaves either. */
const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"], .bot-about-page')
const find = (name: string, within: ParentNode = document.body) =>
  [...within.querySelectorAll<HTMLElement>('button, [role="radio"], [role="checkbox"]')].find((b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === name) as HTMLButtonElement | undefined
const press = async (name: string, within?: ParentNode) => {
  const found = find(name, within)
  if (!found || found.disabled) throw new Error('No control: ' + name)
  await act(async () => found.click())
}
const ability = (name: string) => dialog()!.querySelector<HTMLElement>(`[role="radiogroup"][aria-label="${name}"]`)!
const saves = () => service.calls.filter((c) => c.method === 'groups.rights.save').map((c) => c.input as { opId: string; expectedVersion: number; abilities: { abilityId: string; to: unknown[] }[] })
const given = (id: string) => service.rights.get('scout')!.abilities.find((a) => a.abilityId === id)!.to

async function start(as: Person, sheet?: string, without: readonly string[] = []) {
  const api = atlas()
  service = permissions(api, as)
  service.offered = service.offered.filter((m) => !without.includes(m))
  await act(async () => {
    const id = 'rights-' + ++profile
    useGroupsStore.getState().activate(id)
    await useGroupsStore.getState().connect(id, api)
    await useGroupsStore.getState().open('atlas', 'general')
  })
  await until(() => expect(useGroupsStore.getState().view).toBeTruthy())
  await act(async () => {
    linkPermissions(service.request as never, service.offered)
    if (sheet) openBotSheet({ groupId: 'atlas', botId: sheet, page: 'use' })
    root.render(createElement(sheet ? BotPlaces : GroupRoles, { view: useGroupsStore.getState().view! }))
  })
}
beforeEach(() => {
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
})

const reopen = async (botId: string) => {
  await act(async () => {
    openBotSheet({ groupId: 'atlas', botId, page: 'use' })
    root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))
  })
}

it('saves the one ability that was changed and leaves the others as they are', async () => {
  await start('sam', 'scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Choose', ability('Create events'))
  // Choosing opens the list and gives it to nobody yet.
  await press('Add a role or a person: Create events')
  await press('Leo')
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(given('create_event')).toEqual([{ kind: 'person', memberId: 'leo' }]))
  expect([given('answer'), given('free_busy')]).toEqual([[{ kind: 'everyone' }], [{ kind: 'role', roleId: 'design' }]])
})

it('allows an explicit private grant to the owner without changing the ordinary holders', async () => {
  await start('sam', 'scout')
  await until(() => expect(ability('Answers from my private notes')).toBeTruthy())
  expect(dialog()!.textContent).toContain('only you and the bot')
  await press('Add a role or a person: Answers from my private notes')
  await press('Sam (you)')
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(service.rights.get('scout')!.privateAnswers).toEqual([
    { kind: 'person', memberId: 'priya' }, { kind: 'person', memberId: 'sam' }
  ]))
  expect(given('answer')).toEqual([{ kind: 'everyone' }])
})

it('keeps the list in place until a press outside it is finished, so the press is not lost', async () => {
  await start('sam', 'scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Choose', ability('Create events'))
  await press('Add a role or a person: Create events')
  await press('Leo')
  // The list has a place of its own in the sheet: closed on the way down, it takes Save away from under the pointer.
  await act(async () => void find('Save')!.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  expect(find('Leo')).toBeTruthy()
  await act(async () => dialog()!.click())
  expect(find('Leo')).toBeUndefined()
})

it('never writes over what somebody else changed while the sheet was open', async () => {
  await start('sam', 'scout')
  await until(() => expect(ability('See when I’m free')).toBeTruthy())
  await press('Everyone', ability('See when I’m free'))
  // On another of this person's computers it was just taken away from Design.
  const now = service.rights.get('scout')!
  service.rights.set('scout', { ...now, version: now.version + 1, abilities: now.abilities.map((a) => (a.abilityId === 'free_busy' ? { ...a, to: [] } : a)) })
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(useGroupPermissions.getState().pendingRights.get(JSON.stringify(['atlas', 'scout']))?.status).toBe('conflict'))
  await reopen('scout')
  await until(() => expect(dialog()!.textContent).toContain('Someone else changed this. Nothing was saved.'))
  // Pending choice stays visible until the person decides.
  expect(find('Everyone', ability('See when I’m free'))!.getAttribute('aria-checked')).toBe('true')
  expect(given('free_busy')).toEqual([])
  expect(find('Save')!.disabled).toBe(true)
  await press('See the new version')
  await until(() => expect(find('Only me', ability('See when I’m free'))!.getAttribute('aria-checked')).toBe('true'))
})

it('finishes a change whose answer was lost as the same change', async () => {
  await start('sam', 'scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  service.fail.set('groups.rights.save', { code: 'timeout', lost: true })
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(useGroupPermissions.getState().pendingRights.get(JSON.stringify(['atlas', 'scout']))?.status).toBe('unknown'))
  await reopen('scout')
  await until(() => expect(dialog()!.textContent).toContain('Can’t confirm yet.'))
  // It went through, and the window hears of the newer version before it is told so.
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  await press('Try again')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(service.rights.get('scout')!.version).toBe(8))
  expect(new Set(saves().map((s) => s.opId)).size).toBe(1)
})

it('asks the owner about somebody who joined a role, and changes nothing else with the answer', async () => {
  await start('sam', 'scout')
  await until(() => expect(dialog()!.textContent).toContain('Kim joined Design. Let them use what Design can use with Scout?'))
  await press('No')
  await until(() => expect(dialog()!.textContent).not.toContain('Kim joined Design'))
  expect(service.calls.filter((c) => c.method === 'groups.rights.agree').map((c) => (c.input as { yes: boolean }).yes)).toEqual([false])
  expect(saves()).toEqual([])
})

it('shows somebody who may not change it what they can use, and not who else can', async () => {
  await start('kim', 'scout')
  await until(() => expect(dialog()!.textContent).toContain('Answer questions'))
  expect(dialog()!.textContent).toContain('This is Sam’s bot')
  expect(dialog()!.textContent).not.toMatch(/Design|Priya|See when I’m free|Create events|private notes/)
  expect([find('Save'), find('Record'), dialog()!.querySelector('[role="radiogroup"]')]).toEqual([undefined, undefined, null])
  expect(service.calls.some((c) => c.method === 'groups.receipts.list')).toBe(false)
})

it('does not save a role over a newer one, and offers no change to a member', async () => {
  await start('ana')
  await until(() => expect(find('Edit Finance')).toBeTruthy())
  await press('Edit Finance')
  service.roles.version++
  service.roles.roles = service.roles.roles.map((r) => (r.roleId === 'finance' ? { ...r, memberIds: ['leo'] } : r))
  await press('Save')
  await until(() => expect(dialog()!.textContent).toContain('Someone else changed'))
  expect(service.roles.roles.find((r) => r.roleId === 'finance')!.memberIds).toEqual(['leo'])
  service.roles.canEdit = false
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'roles' }))
  await until(() => expect([find('Add role'), find('Edit Design'), find('Delete Design')]).toEqual([undefined, undefined, undefined]))
})

it('auto-reconciles and saves when only an unrelated Group revision changed', async () => {
  await start('sam', 'scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  // Somebody joined: every version is newer, and this sheet says the same.
  service.rights.set('scout', { ...service.rights.get('scout')!, version: 20 })
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(given('create_event')).toEqual([{ kind: 'everyone' }]))
  expect(saves().map((s) => s.expectedVersion)).toEqual([7, 20])
  expect(new Set(saves().map((s) => s.opId)).size).toBe(2)
})

it('shows a Group bot without any grant as one that nobody can use, and grants only what is chosen', async () => {
  const unset = () => service.rights.set('ledger', { ...service.rights.get('ledger')!, set: false, about: ' Prices. ', abilities: [{ ...service.rights.get('ledger')!.abilities[0]!, to: [] }] })
  await start('ana')
  unset()
  await act(async () => (openBotSheet({ groupId: 'atlas', botId: 'ledger', page: 'use' }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
  await until(() => expect(ability('Answer questions')).toBeTruthy())
  expect(ability('Answer questions').querySelector('[aria-checked="true"]')!.textContent).toBe('Nobody')
  expect(dialog()!.querySelector('textarea')).toBeNull()
  expect(find('Save')!.disabled).toBe(true)
  await press('Everyone', ability('Answer questions'))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(saves()).toMatchObject([{ about: ' Prices. ', skills: [], abilities: [{ abilityId: 'answer', to: [{ kind: 'everyone' }] }] }]))
})

it('gives somebody who may not change it nothing to use before it was granted', async () => {
  await start('kim')
  service.rights.set('ledger', { ...service.rights.get('ledger')!, set: false })
  await act(async () => (openBotSheet({ groupId: 'atlas', botId: 'ledger', page: 'use' }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
  await until(() => expect(dialog()!.textContent).toContain('Nothing yet.'))
  expect(dialog()!.textContent).not.toContain('Answer questions')
})

it('makes a role once when the answer was lost and the Group changed before the next try', async () => {
  await start('ana')
  await until(() => expect(find('Add role')).toBeTruthy())
  await press('Add role')
  const field = dialog()!.querySelector<HTMLInputElement>('[aria-label="Role name"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Release')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  service.fail.set('groups.roles.save', { code: 'timeout', lost: true })
  await press('Add role', dialog()!)
  await until(() => expect(dialog()!.textContent).toContain('Can’t confirm yet.'))
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'roles' }))
  expect(field.disabled).toBe(true)
  await press('Try again')
  await until(() => expect(dialog()).toBeNull())
  expect(service.roles.roles.filter((r) => r.name === 'Release')).toHaveLength(1)
  const sent = service.calls.filter((c) => c.method === 'groups.roles.save').map((c) => c.input)
  expect(sent).toHaveLength(2)
  expect(sent[1]).toEqual(sent[0])
})

it('saves a role that nobody else changed, though the Group did', async () => {
  await start('ana')
  await until(() => expect(find('Edit Finance')).toBeTruthy())
  await press('Edit Finance')
  service.roles.version = 30
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'roles' }))
  await until(() => expect(find('Save')!.disabled).toBe(false))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  expect(service.calls.findLast((c) => c.method === 'groups.roles.save')!.input).toMatchObject({ expectedVersion: 30 })
})

it('adds one of the person’s own bots once, with only what was given, also when the answer was lost', async () => {
  await start('sam')
  await act(async () => (openBotSheet({ groupId: 'atlas', add: true }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
  await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  expect(find('Add bot')!.disabled).toBe(true)
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  const options = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
  // Scout is here already.
  expect(options().map((o) => o.textContent)).toEqual(['Travel planner', 'Study notes'])
  await act(async () => options()[0]!.click())
  // Nothing is given until it is chosen, and nobody may ask for private notes.
  for (const name of ['Answer questions', 'See when I’m free', 'Create events'])
    expect(ability(name).querySelector('[aria-checked="true"]')!.textContent, name).toBe('Only me')
  expect(ability('Answers from my private notes').querySelector('[aria-checked="true"]')!.textContent).toBe('Nobody')
  await press('Everyone', ability('Answer questions'))
  service.fail.set('groups.personal.add', { code: 'timeout', lost: true })
  await press('Add Travel planner')
  await until(() => expect(dialog()!.textContent).toContain('Can’t confirm yet.'))
  expect(find('Only me', ability('Answer questions'))!.closest('[aria-disabled="true"]')).toBeTruthy()
  await press('Try again')
  await until(() => expect(dialog()).toBeNull())
  const added = service.calls.filter((c) => c.method === 'groups.personal.add').map((c) => c.input)
  expect(added).toHaveLength(2)
  expect(added[1]).toEqual(added[0])
  expect(added[0]).toMatchObject({
    snapshotId: service.roles.version.toString(16).padStart(64, '0'), mousseBotId: 'own', about: 'Finding trips and times that suit me.', privateAnswers: [],
    abilities: [{ abilityId: 'answer', to: [{ kind: 'everyone' }] }, { abilityId: 'free_busy', to: [] }, { abilityId: 'create_event', to: [] }]
  })
})

it('finishes an add whose answer was lost though the list of bots can’t be read just then, and adds it once', async () => {
  await start('sam')
  await act(async () => (openBotSheet({ groupId: 'atlas', add: true }), root.render(createElement(GroupBotSheet, { view: useGroupsStore.getState().view! }))))
  await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  await act(async () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')][0]!.click())
  await until(() => expect(find('Add Travel planner')!.disabled).toBe(false))
  service.fail.set('groups.personal.add', { code: 'timeout', lost: true })
  await press('Add Travel planner')
  await until(() => expect(dialog()!.textContent).toContain('Can’t confirm yet.'))
  // Its rights changed meanwhile, and reading the list again fails: what was sent is still there to finish.
  service.fail.set('groups.personal.list', { code: 'timeout' })
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  await until(() => expect(dialog()!.textContent).toContain('Can’t show your bots right now.'))
  // A read that can pass says it is tried again, and Retry asks for the list now.
  expect(dialog()!.textContent).toContain('Retrying…')
  const lists = () => service.calls.filter((c) => c.method === 'groups.personal.list').length
  const asked = lists()
  await press('Retry')
  await until(() => expect(lists()).toBeGreaterThan(asked))
  expect(find('Try again')!.disabled).toBe(false)
  await press('Try again')
  await until(() => expect(dialog()).toBeNull())
  const added = service.calls.filter((c) => c.method === 'groups.personal.add').map((c) => c.input)
  expect(added).toHaveLength(2)
  expect(added[1]).toEqual(added[0])
})

it('gives nothing to somebody who left before it was saved, and keeps what the service itself names', async () => {
  await start('sam', 'scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Choose', ability('Create events'))
  await press('Add a role or a person: Create events')
  await press('Leo')
  // Leo leaves, and the list of roles that is here does not have Design yet, which this bot's rights name.
  service.roles.roles = service.roles.roles.filter((r) => r.roleId !== 'design')
  const view = useGroupsStore.getState().view!
  await act(async () => {
    permissionsChanged({ groupId: 'atlas', what: 'roles' })
    root.render(createElement(BotPlaces, { view: { ...view, group: { ...view.group, members: view.group.members.filter((m) => m.memberId !== 'leo') } } }))
  })
  await until(() => expect(service.calls.filter((c) => c.method === 'groups.roles.list').length).toBeGreaterThan(1))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(saves()).toHaveLength(1))
  await until(() => expect([given('create_event'), given('free_busy')]).toEqual([[], [{ kind: 'role', roleId: 'design' }]]))
})

it('makes a role without somebody who left while it was written', async () => {
  await start('ana')
  await until(() => expect(find('Edit Finance')).toBeTruthy())
  await press('Edit Finance')
  await act(async () => dialog()!.querySelector<HTMLElement>('[aria-label="Kim"]')!.click())
  const view = useGroupsStore.getState().view!
  await act(async () => root.render(createElement(GroupRoles, { view: { ...view, group: { ...view.group, members: view.group.members.filter((m) => m.memberId !== 'kim') } } })))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  expect(service.calls.findLast((c) => c.method === 'groups.roles.save')!.input).toMatchObject({ memberIds: ['leo', 'priya'] })
})

it('shows only the changes to a role that the service offers', async () => {
  await start('ana', undefined, ['groups.roles.save'])
  await until(() => expect(find('Delete Design')).toBeTruthy())
  expect([find('Add role'), find('Edit Design')]).toEqual([undefined, undefined])
})

it('asks nothing about a role that its owner could not answer here', async () => {
  await start('sam', 'scout', ['groups.rights.agree'])
  await until(() => expect(find('Save')).toBeTruthy())
  expect(dialog()!.textContent).not.toContain('Kim joined Design')
})

it('shows the whole record a page at a time, with each ability in words', async () => {
  await start('sam', 'scout')
  const line = (id: string, ability: string) => ({ id, at: Date.now(), askerId: 'priya', botIds: ['scout'], ability, result: 'read' })
  const asked: unknown[] = []
  await act(async () =>
    linkPermissions((async (method: string, input: { cursor?: string }) => {
      if (method !== 'groups.receipts.list') return service.request(method, input)
      asked.push(input.cursor)
      return input.cursor ? { receipts: [line('2', 'create_event')] } : { receipts: [line('1', 'free_busy')], next: 'later' }
    }) as never, service.offered)
  )
  await until(() => expect(find('Record')).toBeTruthy())
  await press('Record')
  const lines = () => [...dialog()!.querySelectorAll('.group-record span')].map((l) => l.textContent)
  await until(() => expect(lines()).toEqual(['Priya · See when I’m free']))
  await press('Show more')
  await until(() => expect(lines()).toEqual(['Priya · See when I’m free', 'Priya · Create an event']))
  expect(find('Show more')).toBeUndefined()
  expect(asked).toEqual([undefined, 'later'])
})

it('requires a fresh choice after a role change during admission', async () => {
  await start('sam')
  await act(async () => (openBotSheet({ groupId: 'atlas', add: true }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
  await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  await act(async () => document.body.querySelector<HTMLElement>('[role="option"]')!.click())
  await press('Everyone', ability('Answer questions'))
  service.roles.version++
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'roles' }))
  await until(() => expect(find('Go on')).toBeTruthy())
  expect(find('Add Travel planner')!.disabled).toBe(true)
  expect(service.calls.some(c => c.method === 'groups.personal.add')).toBe(false)
  // What was chosen is still there to be checked, and goes out for the Group as it was checked.
  await press('Go on')
  await press('Add Travel planner')
  const added = service.calls.filter((c) => c.method === 'groups.personal.add').map((c) => c.input)
  expect(added).toHaveLength(1)
  expect(added[0]).toMatchObject({ snapshotId: service.roles.version.toString(16).padStart(64, '0'), abilities: [{ abilityId: 'answer', to: [{ kind: 'everyone' }] }, {}, {}] })
})

it('finishes adding a bot as it was sent when the sheet was closed and the connection was lost in between', async () => {
  const add = async () => {
    await act(async () => (openBotSheet({ groupId: 'atlas', add: true }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
    await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  }
  const added = () => service.calls.filter((c) => c.method === 'groups.personal.add').map((c) => c.input as { opId: string; snapshotId: string })
  await start('sam')
  await add()
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  await act(async () => document.body.querySelector<HTMLElement>('[role="option"]')!.click())
  await press('Choose', ability('Answer questions'))
  await press('Add a role or a person: Answer questions')
  await press('Design')
  service.fail.set('groups.personal.add', { code: 'timeout', lost: true })
  await press('Add Travel planner')
  await until(() => expect(find('Try again')).toBeTruthy())
  await press('Close')
  // Kim joins Design meanwhile. What was agreed to is finished, and nothing is agreed to for Kim.
  service.roles.roles[0]!.memberIds.push('kim')
  service.roles.version++
  await act(async () => resetPermissions())
  await add()
  await until(() => expect(find('Try again')).toBeTruthy())
  expect(dialog()!.textContent).toContain('Can’t confirm yet')
  await press('Try again')
  await until(() => expect(dialog()).toBeNull())
  expect(added()).toHaveLength(2)
  expect(added()[1]).toEqual(added()[0])
})

it('says who is in a role that is given something of a personal bot, and asks again when the roles changed', async () => {
  await start('sam', 'scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Choose', ability('Answer questions'))
  await press('Add a role or a person: Answer questions')
  await press('Finance')
  expect(dialog()!.textContent).toContain('Finance now: Leo, Priya.')
  const before = service.roles.version
  service.roles.roles[1]!.memberIds.push('kim')
  service.roles.version++
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'roles' }))
  await until(() => expect(dialog()!.textContent).toContain('Finance now: Leo, Priya, Kim.'))
  expect(find('Save')!.disabled).toBe(true)
  await press('Go on')
  service.fail.set('groups.rights.save', { code: 'timeout', lost: true })
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(useGroupPermissions.getState().pendingRights.get(JSON.stringify(['atlas', 'scout']))?.status).toBe('unknown'))
  // Once more meanwhile: the retry is the same change, for the roles that were seen.
  service.roles.version++
  await act(async () => (resetPermissions(), permissionsChanged({ groupId: 'atlas', what: 'roles' })))
  await reopen('scout')
  await until(() => expect(find('Try again')?.disabled).toBe(false))
  await press('Try again')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(saves()).toHaveLength(2))
  const sent = saves() as unknown as { opId: string; rolesVersion?: number }[]
  expect(sent[1]).toEqual(sent[0])
  expect(sent[0]!.rolesVersion).toBe(before + 1)
})

it('sends no version of the roles for a bot of the Group', async () => {
  await start('ana', 'ledger')
  await until(() => expect(ability('Answer questions')).toBeTruthy())
  await press('Nobody', ability('Answer questions'))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(saves()).toHaveLength(1))
  expect(saves()[0]).not.toHaveProperty('rolesVersion')
})

it('shows nobody who can use a bot to somebody who is no admin any more, also when a save is answered late', async () => {
  await start('ana', 'ledger')
  await until(() => expect(ability('Answer questions')).toBeTruthy())
  await press('Choose', ability('Answer questions'))
  await press('Add a role or a person: Answer questions')
  await press('Kim')
  expect(find('Remove Kim')).toBeTruthy()
  const { request } = service
  let answer: (() => void) | undefined
  const held = new Promise<void>((resolve) => (answer = resolve))
  linkPermissions((async (method: string, input: unknown) => {
    const done = await request(method, input)
    if (method === 'groups.rights.save') await held
    return done
  }) as never, service.offered)
  await until(() => expect(find('Save')?.disabled).toBe(false))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(saves()).toHaveLength(1))
  // Another owner now, and an ordinary member here.
  service.rights.set('ledger', { ...service.rights.get('ledger')!, canEdit: false })
  const { view } = useGroupsStore.getState()
  const group = { ...view!.group, role: 'member' as const }
  const reads = () => service.calls.filter((c) => c.method === 'groups.rights.read').length
  const asked = reads()
  await act(async () => {
    useGroupsStore.setState({ view: { ...view!, group } })
    openBotSheet({ groupId: 'atlas', botId: 'ledger', page: 'use' })
    root.render(createElement(BotPlaces, { view: { ...view!, group } }))
  })
  await until(() => expect(reads()).toBeGreaterThan(asked))
  expect(find('Remove Kim')).toBeUndefined()
  expect(useGroupPermissions.getState().pendingRights.size).toBe(0)
  await act(async () => answer!())
  const kept = JSON.stringify([...useGroupPermissions.getState().entries.values()].filter((e) => e.method === 'groups.rights.read'))
  expect(kept).not.toContain('kim')
  expect(kept).not.toContain('finance')
  expect(document.body.textContent).not.toContain('Finance')
})

it.each(['confirmed', 'lost', 'replaced', 'signed out'])('keeps one add pending while the Group refreshes its offer (%s)', async outcome => {
  await start('sam')
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  let adds = 0
  await act(async () =>
    linkPermissions((async (method: string, input: unknown) => {
      if (method === 'groups.personal.add') {
        adds++
        await pending
        if (outcome === 'lost') throw Object.assign(new Error(), { code: 'timeout' })
      }
      return service.request(method, input)
    }) as never, service.offered)
  )
  await act(async () => (openBotSheet({ groupId: 'atlas', add: true }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
  await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  await act(async () => document.body.querySelector<HTMLElement>('[role="option"]')!.click())
  await press('Add Travel planner')
  const offered = useGroupPermissions.getState().offered
  await act(async () => useGroupPermissions.setState({ offered: new Set([...offered].filter(m => m !== 'groups.personal.add')) }))
  expect(dialog()?.textContent).toContain('Adding your bot')
  expect(dialog()?.textContent).not.toContain('Travel planner')
  await act(async () => useGroupPermissions.setState({ offered }))
  expect(dialog()?.textContent).toContain('Adding your bot')
  expect(find('Try again')).toBeUndefined()
  if (outcome === 'replaced') await act(async () => openBotSheet({ groupId: 'atlas', botId: 'scout', page: 'use' }))
  if (outcome === 'signed out') {
    await act(async () => linkPermissions(undefined))
    expect(dialog()).toBeNull()
  }
  await act(async () => finish())
  if (outcome === 'confirmed' || outcome === 'signed out') await until(() => expect(dialog()).toBeNull())
  if (outcome === 'lost') await until(() => expect(find('Try again')).toBeTruthy())
  if (outcome === 'replaced') await until(() => expect(dialog()).not.toBeNull())
  expect(adds).toBe(1)
})

it('adds nothing more once the bot that was refused is here already', async () => {
  await start('sam')
  let joined = false
  await act(async () =>
    linkPermissions((async (method: string, input: unknown) => {
      if (method === 'groups.personal.add') {
        joined = true
        throw Object.assign(new Error(), { code: 'not_available' })
      }
      const answer = (await service.request(method, input)) as { bots: { mousseBotId: string; joined: boolean }[] }
      if (method === 'groups.personal.list') for (const b of answer.bots) b.joined ||= joined && b.mousseBotId === 'own'
      return answer
    }) as never, service.offered)
  )
  await act(async () => (openBotSheet({ groupId: 'atlas', add: true }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
  await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  await act(async () => document.body.querySelector<HTMLElement>('[role="option"]')!.click())
  await press('Add Travel planner')
  await until(() => expect(find('Add bot')?.disabled).toBe(true))
})

it.each([
  ['pending', (channel: string) => `Travel planner was added, but it isn’t in #${channel} yet.`],
  ['refused', (channel: string) => `Travel planner was added, but it couldn’t be put in #${channel}. You can add it there from the channel.`]
] as const)('says the bot was added when channel placement is %s and offers only Close', async (placement, words) => {
  await start('sam')
  const view = useGroupsStore.getState().view!
  const where = view.channel.name
  await act(async () =>
    linkPermissions((async (method: string, input: unknown) => {
      const answer = await service.request(method, input)
      if (method === 'groups.personal.add') return { ...(answer as object), placed: false, placement }
      return answer
    }) as never, service.offered)
  )
  await act(async () => (openBotSheet({ groupId: 'atlas', add: true }), root.render(createElement(BotPlaces, { view }))))
  await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  await act(async () => document.body.querySelector<HTMLElement>('[role="option"]')!.click())
  await press('Add Travel planner')
  await until(() => expect(dialog()?.textContent).toContain(words(where)))
  expect(dialog()!.textContent).not.toMatch(/failed|couldn’t add/i)
  expect(find('Add Travel planner')).toBeUndefined()
  expect(find('Try again')).toBeUndefined()
  await press('Close')
  await until(() => expect(dialog()).toBeNull())
})

const calendar = (id: string, change: Partial<AbilityResource>) => {
  const now = service.rights.get('scout')!
  service.rights.set('scout', { ...now, abilities: now.abilities.map((a) => (a.scope ? { ...a, scope: a.scope.map((s) => (s.id === id ? { ...s, ...change } : s)) } : a)) })
}
const covers = () => [...dialog()!.querySelectorAll<HTMLLabelElement>('[aria-label="What See when I’m free covers"] label')]
const box = (name: string) => covers().find((l) => l.textContent!.startsWith(name))!.querySelector('input')!
const tick = (name: string) => act(async () => box(name).click())
const tools = () => service.calls.filter((c) => c.method === 'groups.rights.save').map((c) => (c.input as { abilities: { abilityId: string; scope?: string[]; tools?: unknown }[] }).abilities)

it('names the tool behind each calendar, sends one digest for each that is ticked, and gives nothing to anybody by it', async () => {
  await start('sam', 'scout')
  await until(() => expect(covers()).toHaveLength(2))
  expect(covers().map((l) => l.textContent)).toEqual(['WorkCalendar (sam@bakery.example)', 'FamilyCalendar (sam@home.example)'])
  expect(dialog()!.textContent).toContain('Gets calendar, start, end. Gives back start, end, free or busy.')
  await tick('Family')
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(tools()).toHaveLength(1))
  const [answer, free, event] = tools()[0]!
  expect(free).toMatchObject({ scope: ['cal-work', 'cal-family'], tools: [{ id: 'cal-work', digest: 'work-1' }, { id: 'cal-family', digest: 'family-1' }] })
  // Only what works through a calendar names one.
  expect([answer, event].map((a) => 'tools' in a!)).toEqual([false, false])
  expect(given('free_busy')).toEqual([{ kind: 'role', roleId: 'design' }])
})

it('allows a changed tool again only when asked to, and keeps it off when something else is saved', async () => {
  const sheet = () => act(async () => (openBotSheet({ groupId: 'atlas', botId: 'scout', page: 'use' }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
  await start('sam')
  calendar('cal-work', { tool: { name: 'Calendar', account: 'sam@bakery.example', digest: 'work-2', changed: true } })
  await sheet()
  await until(() => expect(dialog()!.textContent).toContain('changed since you allowed it'))
  expect(find('Save')!.disabled).toBe(true)
  await press('Everyone', ability('Create events'))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(tools()).toHaveLength(1))
  // Still chosen, and no yes was sent for it.
  expect(tools()[0]![1]).toMatchObject({ scope: ['cal-work'], tools: [] })
  await sheet()
  await until(() => expect(find('Allow Work again for See when I’m free')).toBeTruthy())
  await press('Allow Work again for See when I’m free')
  expect(dialog()!.textContent).not.toContain('changed since you allowed it')
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(tools()).toHaveLength(2))
  expect(tools()[1]![1]).toMatchObject({ scope: ['cal-work'], tools: [{ id: 'cal-work', digest: 'work-2' }] })
})

it('takes rights away while a chosen calendar can’t be used, and neither allows nor loses that calendar', async () => {
  await start('sam')
  calendar('cal-work', { tool: undefined })
  await act(async () => (openBotSheet({ groupId: 'atlas', botId: 'scout', page: 'use' }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
  await until(() => expect(covers()[0]?.textContent).toBe('WorkNot available now, so it is off'))
  expect(box('Work').checked).toBe(true)
  await press('Only me', ability('Answer questions'))
  await press('Only me', ability('See when I’m free'))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(tools()).toHaveLength(1))
  expect([given('answer'), given('free_busy')]).toEqual([[], []])
  expect(tools()[0]![1]).toMatchObject({ to: [], scope: ['cal-work'], tools: [] })
  expect(service.rights.get('scout')!.abilities[1]!.scope![0]).toMatchObject({ id: 'cal-work', on: true })
})

it('takes a calendar off that can’t be used, though others still have the ability, and gives nobody new what covers nothing', async () => {
  await start('sam')
  calendar('cal-work', { tool: undefined })
  await act(async () => (openBotSheet({ groupId: 'atlas', botId: 'scout', page: 'use' }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
  await until(() => expect(covers()).toHaveLength(2))
  await tick('Work')
  expect(box('Work').disabled).toBe(true)
  expect(find('Save')!.disabled).toBe(false)
  await press('Everyone', ability('See when I’m free'))
  expect(dialog()!.textContent).toContain('Choose what “See when I’m free” covers.')
  expect(find('Save')!.disabled).toBe(true)
  await tick('Family')
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(tools()).toHaveLength(1))
  expect(tools()[0]![1]).toMatchObject({ scope: ['cal-family'], tools: [{ id: 'cal-family', digest: 'family-1' }] })
})

it('saves nothing when the tool changed after it was shown', async () => {
  await start('sam', 'scout')
  await until(() => expect(covers()).toHaveLength(2))
  await press('Everyone', ability('Create events'))
  calendar('cal-work', { tool: { name: 'Calendar', account: 'sam@bakery.example', digest: 'work-2', changed: true } })
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(useGroupPermissions.getState().pendingRights.get(JSON.stringify(['atlas', 'scout']))?.status).toBe('conflict'))
  await reopen('scout')
  await until(() => expect(dialog()!.textContent).toContain('changed since you allowed it'))
  expect(dialog()!.textContent).toContain('The Group just changed. Nothing was saved yet. Save again.')
  expect(given('create_event')).toEqual([])
  // What was being changed is kept, and saving it is no yes to the new tool.
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(given('create_event')).toEqual([{ kind: 'everyone' }]))
  expect(tools()[1]![1]).toMatchObject({ scope: ['cal-work'], tools: [] })
})

const calls = (method: string) => service.calls.filter((c) => c.method === method).map((c) => c.input as Record<string, unknown>)
const withCalendars = async () => {
  await start('sam')
  service.providers.push({ toolId: 'bakery', name: 'Bakery Calendar', state: 'needs_sign_in' })
  await act(async () => (openBotSheet({ groupId: 'atlas', botId: 'scout', page: 'use' }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
  await until(() => expect(find('Sign in to Bakery Calendar')).toBeTruthy())
}

it('shows the calendars there are after signing in, ticks none, and keeps what was being changed', async () => {
  await withCalendars()
  await press('Everyone', ability('Create events'))
  await press('Sign in to Bakery Calendar')
  await until(() => expect(covers().map((l) => l.textContent)).toContain('DeliveriesBakery Calendar (sam@bakery.example)'))
  expect(box('Deliveries').checked).toBe(false)
  expect(ability('Create events').querySelector('[aria-checked="true"]')!.textContent).toBe('Everyone')
  expect(dialog()!.textContent).not.toContain('Someone else changed this')
  expect(saves()).toEqual([])
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(tools()).toHaveLength(1))
  expect(tools()[0]![1]).toMatchObject({ scope: ['cal-work'], tools: [{ id: 'cal-work', digest: 'work-1' }] })
})

it('ends a sign-in that is cancelled or left, and takes no late answer of it', async () => {
  await withCalendars()
  let finish = () => {}
  service.signing = () => new Promise<void>((resolve) => (finish = resolve))
  await press('Sign in to Bakery Calendar')
  expect(dialog()!.textContent).toContain('Finish signing in in your browser.')
  await press('Cancel')
  const [{ attemptId }] = calls('groups.tools.signIn')
  expect(calls('groups.tools.cancel')).toEqual([{ groupId: 'atlas', attemptId }])
  service.fail.set('groups.tools.signIn', { code: 'timeout', lost: true })
  await act(async () => finish())
  expect(dialog()!.querySelector('[role="alert"]')).toBeNull()
  service.providers[0]!.state = 'needs_sign_in'
  service.fail.clear()
  await until(() => expect(find('Sign in to Bakery Calendar')?.disabled).toBe(false))
  await press('Sign in to Bakery Calendar')
  await act(async () => openBotSheet(undefined))
  expect(calls('groups.tools.cancel').map((input) => input.attemptId)).toEqual(calls('groups.tools.signIn').map((input) => input.attemptId))
  await act(async () => finish())
})

it.each([
  ['not_confirmed', 'This was not confirmed, so it was not sent.'],
  ['not_available', 'This sign-in didn’t work. Nothing was connected.'],
  ['timeout', 'Can’t tell whether this sign-in worked.']
])('says what became of a sign-in that failed (%s), and asks what is connected', async (code, words) => {
  await withCalendars()
  const before = calls('groups.tools.list').length
  service.fail.set('groups.tools.signIn', { code })
  await press('Sign in to Bakery Calendar')
  await until(() => expect(dialog()!.textContent).toContain(words))
  await until(() => expect(calls('groups.tools.list').length).toBeGreaterThan(before))
})

it('disconnects only after saying what that does and does not end', async () => {
  await withCalendars()
  Object.assign(service.providers[0]!, { state: 'ready', account: 'sam@bakery.example' })
  await act(async () => (openBotSheet(undefined), permissionsChanged({ groupId: 'atlas', what: 'rights' })))
  await act(async () => openBotSheet({ groupId: 'atlas', botId: 'scout', page: 'use' }))
  await until(() => expect(find('Disconnect Bakery Calendar')).toBeTruthy())
  await press('Disconnect Bakery Calendar')
  expect(dialog()!.textContent).toContain('This computer forgets the sign-in')
  expect(calls('groups.tools.remove')).toEqual([])
  await press('Disconnect Bakery Calendar now')
  await until(() => expect(find('Sign in to Bakery Calendar')).toBeTruthy())
  expect(calls('groups.tools.remove')).toMatchObject([{ groupId: 'atlas', toolId: 'bakery' }])
})

it.each<[string, () => void]>([
  ['no calendar Mousse knows is set up', () => {}],
  ['the service can’t sign in', () => {
    service.providers.push({ toolId: 'bakery', name: 'Bakery Calendar', state: 'needs_sign_in' })
    service.offered = service.offered.filter((method) => method !== 'groups.tools.signIn')
  }]
])('shows no place to sign in where %s', async (_name, prepare) => {
  await start('sam')
  prepare()
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  await act(async () => (openBotSheet({ groupId: 'atlas', botId: 'scout', page: 'use' }), root.render(createElement(BotPlaces, { view: useGroupsStore.getState().view! }))))
  await until(() => expect(covers().length).toBeGreaterThan(0))
  expect(dialog()!.textContent).not.toContain('Calendars for Group work')
})

it('closes at once, shows pending holders on reopen, and settles to confirmed server state', async () => {
  await start('sam', 'scout')
  const { request } = service
  let finish!: () => void
  const held = new Promise<void>((resolve) => { finish = resolve })
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.save') await held
    return request(method, input)
  }) as never, service.offered))
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  await press('Save')
  // Closed immediately, before the server answered.
  expect(dialog()).toBeNull()
  expect(given('create_event')).toEqual([])
  await reopen('scout')
  await until(() => expect(dialog()!.textContent).toContain('Saving…'))
  expect(dialog()!.textContent).not.toContain('Can’t confirm yet.')
  expect(find('Everyone', ability('Create events'))!.getAttribute('aria-checked')).toBe('true')
  await act(async () => finish())
  await until(() => expect(given('create_event')).toEqual([{ kind: 'everyone' }]))
  await until(() => expect(useGroupPermissions.getState().pendingRights.size).toBe(0))
  await until(() => expect(dialog()!.textContent).not.toContain('Saving…'))
  expect(find('Everyone', ability('Create events'))!.getAttribute('aria-checked')).toBe('true')
})

it('keeps the pending choice after a background failure and recovers on retry', async () => {
  await start('sam', 'scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  service.fail.set('groups.rights.save', { code: 'invalid_params' })
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(useGroupPermissions.getState().pendingRights.get(JSON.stringify(['atlas', 'scout']))?.status).toBe('failed'))
  await reopen('scout')
  await until(() => expect(find('Try again')).toBeTruthy())
  expect(find('Everyone', ability('Create events'))!.getAttribute('aria-checked')).toBe('true')
  await press('Try again')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(given('create_event')).toEqual([{ kind: 'everyone' }]))
  expect(useGroupPermissions.getState().pendingRights.size).toBe(0)
})

it('auto-reconciles on revision_conflict when only an unrelated Group revision changed', async () => {
  await start('sam', 'scout')
  const { request } = service
  const sentVersions: number[] = []
  let first = true
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.save') {
      sentVersions.push((input as { expectedVersion: number }).expectedVersion)
      if (first) {
        first = false
        const now = service.rights.get('scout')!
        service.rights.set('scout', { ...now, version: now.version + 3 })
        throw Object.assign(new Error(), { code: 'revision_conflict' })
      }
    }
    return request(method, input)
  }) as never, service.offered))
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(given('create_event')).toEqual([{ kind: 'everyone' }]))
  expect(sentVersions).toEqual([7, 10])
  expect(saves().map((s) => s.expectedVersion)).toEqual([10])
})

it('supersedes an older pending edit during rapid edits and ignores its late answer', async () => {
  await start('sam', 'scout')
  const { request } = service
  const releases: (() => void)[] = []
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.save') {
      await new Promise<void>((resolve) => releases.push(resolve))
    }
    return request(method, input)
  }) as never, service.offered))
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  await press('Save')
  expect(dialog()).toBeNull()
  await until(() => expect(releases).toHaveLength(1))
  await reopen('scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Only me', ability('Create events'))
  await press('Save')
  expect(dialog()).toBeNull()
  // Second edit is sent immediately and shown while first is still in flight.
  await until(() => expect(releases).toHaveLength(2))
  await reopen('scout')
  await until(() => expect(find('Only me', ability('Create events'))!.getAttribute('aria-checked')).toBe('true'))
  // Release first save (Everyone). It must not overwrite the newer pending choice (Only me).
  await act(async () => releases.shift()!())
  expect(find('Only me', ability('Create events'))!.getAttribute('aria-checked')).toBe('true')
  // Release second save (Only me), which reconciles against our own superseded revision 8 and settles to Only me.
  await act(async () => releases.shift()!())
  await until(() => expect(releases).toHaveLength(1))
  await act(async () => releases.shift()!())
  await until(() => expect(useGroupPermissions.getState().pendingRights.size).toBe(0))
  expect(given('create_event')).toEqual([])
  expect(saves().map((s) => s.expectedVersion)).toEqual([7, 7, 8])
})

it('sends a new edit even when the previous save never resolves, and ignores the stuck answer', async () => {
  await start('sam', 'scout')
  const { request } = service
  let releaseStuck!: () => void
  let callIndex = 0
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.save') {
      callIndex++
      if (callIndex === 1) {
        // First save hangs without committing until long after the second edit settles.
        await new Promise<void>((resolve) => { releaseStuck = resolve })
        return { ...service.rights.get('scout')!, version: 99, abilities: service.rights.get('scout')!.abilities.map((a) => (a.abilityId === 'create_event' ? { ...a, to: [{ kind: 'person', memberId: 'leo' }] } : a)) }
      }
    }
    return request(method, input)
  }) as never, service.offered))
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  await press('Save')
  expect(dialog()).toBeNull()
  await until(() => expect(typeof releaseStuck).toBe('function'))
  // Make a new edit while the first save is stuck.
  await reopen('scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Only me', ability('Create events'))
  await press('Save')
  expect(dialog()).toBeNull()
  await until(() => expect(useGroupPermissions.getState().pendingRights.size).toBe(0))
  expect(callIndex).toBe(2)
  expect(saves()).toHaveLength(1)
  expect(given('create_event')).toEqual([])
  // Eventually releasing the stuck save must not overwrite pendingRights or cached server state.
  await act(async () => releaseStuck())
  expect(useGroupPermissions.getState().pendingRights.size).toBe(0)
  const cached = [...useGroupPermissions.getState().entries.values()].find((e) => e.method === 'groups.rights.read')?.value as { version: number } | undefined
  expect(cached?.version).not.toBe(99)
})

it('discards an in-flight save on account reset so nothing leaks into the new session', async () => {
  await start('sam', 'scout')
  const { request } = service
  let releaseOld!: () => void
  const oldCalls: string[] = []
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.save') {
      oldCalls.push(method)
      await new Promise<void>((resolve) => { releaseOld = resolve })
      return { ...service.rights.get('scout')!, version: 77, canEdit: true }
    }
    return request(method, input)
  }) as never, service.offered))
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  await press('Save')
  expect(dialog()).toBeNull()
  await until(() => expect(typeof releaseOld).toBe('function'))
  // Switch to a fresh account session while the old save is still in flight.
  await act(async () => openBotSheet(undefined))
  const nextService = permissions(atlas(), 'sam')
  await act(async () => {
    linkPermissions(undefined)
    linkPermissions(nextService.request as never, nextService.offered)
  })
  expect(useGroupPermissions.getState().pendingRights.size).toBe(0)
  expect([...useGroupPermissions.getState().entries.values()].filter((e) => e.method === 'groups.rights.read')).toEqual([])
  // Resolving the old save must not touch the new session's pendingRights, entries or server calls.
  await act(async () => releaseOld())
  expect(useGroupPermissions.getState().pendingRights.size).toBe(0)
  expect([...useGroupPermissions.getState().entries.values()].filter((e) => e.method === 'groups.rights.read')).toEqual([])
  expect(nextService.calls.filter((c) => c.method === 'groups.rights.save')).toEqual([])
  // A save in the new session works normally.
  service = nextService
  await reopen('scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  expect(find('Only me', ability('Create events'))!.getAttribute('aria-checked')).toBe('true')
  await press('Everyone', ability('Create events'))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(nextService.rights.get('scout')!.abilities.find((a) => a.abilityId === 'create_event')!.to).toEqual([{ kind: 'everyone' }]))
  expect(oldCalls).toHaveLength(1)
})

it.each(['access_denied', 'forbidden'] as const)('rolls back pending choice and shows server state on %s', async (code) => {
  await start('sam', 'scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  service.fail.set('groups.rights.save', { code })
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(useGroupPermissions.getState().pendingRights.get(JSON.stringify(['atlas', 'scout']))?.status).toBe('refused'))
  await reopen('scout')
  await until(() => expect(dialog()!.textContent).toContain('You can’t change this any more.'))
  // Server state (Only me) is restored; pending optimistic choice (Everyone) was dropped.
  expect(find('Only me', ability('Create events'))!.getAttribute('aria-checked')).toBe('true')
  expect(given('create_event')).toEqual([])
})

it('treats already-matching server state after stale_revision as success without resending', async () => {
  await start('sam', 'scout')
  const { request } = service
  let attempts = 0
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.save') {
      attempts++
      if (attempts === 1) {
        const now = service.rights.get('scout')!
        service.rights.set('scout', {
          ...now,
          version: now.version + 1,
          abilities: now.abilities.map((a) => (a.abilityId === 'create_event' ? { ...a, to: [{ kind: 'everyone' }] } : a))
        })
        throw Object.assign(new Error(), { code: 'stale_revision' })
      }
    }
    return request(method, input)
  }) as never, service.offered))
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(useGroupPermissions.getState().pendingRights.size).toBe(0))
  expect(attempts).toBe(1)
  expect(saves()).toHaveLength(0)
  expect(given('create_event')).toEqual([{ kind: 'everyone' }])
})

it('does not offer a stale rev after a queued change event, then reconciles to the saved state on reopen', async () => {
  await start('sam', 'scout')
  const { request } = service
  let releaseSave!: () => void
  let queueGate!: () => void
  let holdQueue: Promise<void> | undefined
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.save') {
      await new Promise<void>((resolve) => { releaseSave = resolve })
    }
    return request(method, input)
  }) as never, service.offered))
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  await press('Save')
  expect(dialog()).toBeNull()
  await until(() => expect(typeof releaseSave).toBe('function'))
  // Reopen briefly so the rights event marks the cached rev behind while another read holds the queue.
  await reopen('scout')
  holdQueue = new Promise<void>((resolve) => { queueGate = resolve })
  void goesFirst(holdQueue)
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  const entry = [...useGroupPermissions.getState().entries.values()].find((e) => e.method === 'groups.rights.read')
  expect(entry === undefined || entry.behind === true).toBe(true)
  expect(find('Save')?.disabled ?? true).toBe(true)
  await act(async () => openBotSheet(undefined))
  await act(async () => queueGate())
  await act(async () => releaseSave())
  await until(() => expect(given('create_event')).toEqual([{ kind: 'everyone' }]))
  await until(() => expect(useGroupPermissions.getState().pendingRights.size).toBe(0))
  await reopen('scout')
  await until(() => expect(find('Everyone', ability('Create events'))!.getAttribute('aria-checked')).toBe('true'))
})

it('reconciles when Save is clicked while a reopen re-read is still pending', async () => {
  await start('sam')
  const { request } = service
  let releaseRead!: () => void
  let holdNextRead = false
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.read' && holdNextRead) {
      holdNextRead = false
      await new Promise<void>((resolve) => { releaseRead = resolve })
    }
    return request(method, input)
  }) as never, service.offered))
  await reopen('scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  // Close, move the Group revision on the server, and hold the reopen re-read.
  await act(async () => openBotSheet(undefined))
  const now = service.rights.get('scout')!
  service.rights.set('scout', { ...now, version: now.version + 2 })
  holdNextRead = true
  await reopen('scout')
  await press('Everyone', ability('Create events'))
  await press('Save')
  expect(dialog()).toBeNull()
  await act(async () => releaseRead())
  await until(() => expect(given('create_event')).toEqual([{ kind: 'everyone' }]))
  await until(() => expect(useGroupPermissions.getState().pendingRights.size).toBe(0))
})

it('reconciles from the save answer and fresh read on reopen even when no change event arrives', async () => {
  await start('sam', 'scout')
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(given('create_event')).toEqual([{ kind: 'everyone' }]))
  await reopen('scout')
  await until(() => expect(find('Everyone', ability('Create events'))!.getAttribute('aria-checked')).toBe('true'))
})

it.each(['cannot_check', 'busy'])('takes a confirmed save for saved when its own event came first and the read after it fails with %s', async (code) => {
  await start('sam', 'scout')
  const { request } = service
  let failRead = false
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.read' && failRead) {
      failRead = false
      throw Object.assign(new Error(), { code })
    }
    const answer = await request(method, input)
    if (method === 'groups.rights.save') {
      permissionsChanged({ groupId: 'atlas', what: 'rights' })
      failRead = true
    }
    return answer
  }) as never, service.offered))
  await until(() => expect(ability('Create events')).toBeTruthy())
  const told = new Set<string>()
  const stop = useGroupPermissions.subscribe(({ pendingRights }) => pendingRights.forEach(({ status }) => told.add(status)))
  await press('Everyone', ability('Create events'))
  await press('Save')
  await until(() => expect(saves()).toHaveLength(1))
  await until(() => expect(useGroupPermissions.getState().pendingRights.size).toBe(0))
  stop()
  expect(failRead).toBe(false)
  expect([...told]).toEqual(['saving'])
  expect(given('create_event')).toEqual([{ kind: 'everyone' }])
  await reopen('scout')
  await until(() => expect(find('Everyone', ability('Create events'))!.getAttribute('aria-checked')).toBe('true'))
  expect(saves()).toHaveLength(1)
})

it.each(['access_denied', 'forbidden'])('shows nobody as given when access is lost right after a confirmed save (%s)', async (code) => {
  await start('sam', 'scout')
  const { request } = service
  let lost = false
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.read' && lost) throw Object.assign(new Error(), { code })
    const answer = await request(method, input)
    if (method === 'groups.rights.save') {
      permissionsChanged({ groupId: 'atlas', what: 'rights' })
      lost = true
    }
    return answer
  }) as never, service.offered))
  await until(() => expect(ability('Create events')).toBeTruthy())
  await press('Everyone', ability('Create events'))
  await press('Save')
  const pending = () => useGroupPermissions.getState().pendingRights.get(JSON.stringify(['atlas', 'scout']))
  await until(() => expect(saves()).toHaveLength(1))
  await until(() => expect(pending()?.status).not.toBe('saving'))
  // At most a notice is left, which a place that reads the rights itself takes away: neither what was chosen nor what was
  // read before, and nothing that could be sent again.
  expect([undefined, 'refused']).toContain(pending()?.status)
  expect([pending()?.optimistic, pending()?.change, pending()?.sent]).toEqual([undefined, undefined, undefined])
  expect([...useGroupPermissions.getState().entries.values()].filter((e) => e.method === 'groups.rights.read' && e.value)).toEqual([])
})

it('keeps pending choice when stale_revision re-read fails and recovers on retry', async () => {
  await start('sam', 'scout')
  const { request } = service
  let failRead = true
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.read' && failRead && saves().length > 0) {
      failRead = false
      throw Object.assign(new Error(), { code: 'timeout' })
    }
    return request(method, input)
  }) as never, service.offered))
  await until(() => expect(ability('Create events')).toBeTruthy())
  const now = service.rights.get('scout')!
  service.rights.set('scout', { ...now, version: now.version + 1 })
  await press('Everyone', ability('Create events'))
  await press('Save')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(useGroupPermissions.getState().pendingRights.get(JSON.stringify(['atlas', 'scout']))?.status).toBe('failed'))
  await reopen('scout')
  await until(() => expect(find('Try again')).toBeTruthy())
  expect(find('Everyone', ability('Create events'))!.getAttribute('aria-checked')).toBe('true')
  await press('Try again')
  await until(() => expect(dialog()).toBeNull())
  await until(() => expect(given('create_event')).toEqual([{ kind: 'everyone' }]))
})

it('never brings back old holders on reopen after access is lost between save and reopen', async () => {
  await start('sam', 'scout')
  const { request } = service
  let releaseSave!: () => void
  let revoked = false
  await act(async () => linkPermissions((async (method: string, input: unknown) => {
    if (method === 'groups.rights.save') {
      await new Promise<void>((resolve) => { releaseSave = resolve })
      if (revoked) throw Object.assign(new Error(), { code: 'access_denied' })
    }
    return request(method, input)
  }) as never, service.offered))
  await until(() => expect(ability('See when I’m free')).toBeTruthy())
  await press('Everyone', ability('See when I’m free'))
  await press('Save')
  expect(dialog()).toBeNull()
  await until(() => expect(typeof releaseSave).toBe('function'))
  // Access revoked before the save finishes.
  revoked = true
  const now = service.rights.get('scout')!
  service.rights.set('scout', { ...now, canEdit: false, abilities: now.abilities.map((a) => ({ ...a, to: [] })) })
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  await act(async () => releaseSave())
  await reopen('scout')
  await until(() => expect(dialog()!.textContent).toContain('Nothing yet.'))
  expect(dialog()!.textContent).not.toContain('Design')
  expect(dialog()!.querySelector('[role="radiogroup"]')).toBeNull()
})
