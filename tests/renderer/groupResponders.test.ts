// @vitest-environment jsdom
/**
 * Setting up a Group bot from Channel info, as a person does it. Inputs: who may add one (role, channel, posting rule,
 * an older service), two people of one name, an answer that was lost, a Group that changed, another account signing in,
 * a bot that is connecting, ready or paused, and bots that are not this computer's to change. Who can ask it: nobody
 * added, people found by name and with the keyboard, the most it takes, and everyone, there and back.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { atlas } from '../fixtures/groups/atlas'
import { responders } from '../fixtures/groups/responders'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupWorkspace } = await import('../../src/renderer/components/groups/GroupWorkspace')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { linkPermissions } = await import('../../src/renderer/stores/groupPermissions')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, api: ReturnType<typeof atlas>, service: ReturnType<typeof responders>
let profile = 0, account = 0
const before = (window as { mousse?: unknown }).mousse

const named = (label: string) => (el: Element) => (el.getAttribute('aria-label') ?? el.textContent?.trim()) === label
const find = (label: string) => [...document.body.querySelectorAll('button')].find(named(label))
const click = async (label: string) => {
  const target = find(label)
  if (!target) throw new Error('Missing control ' + label)
  await act(async () => target.click())
  await settle()
}
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
const field = (label: string) =>
  document.body.querySelector<HTMLInputElement | HTMLTextAreaElement>(`:is(input, textarea)[aria-label="${label}"]`)
const type = async (label: string, value: string) => {
  const input = field(label)!
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const pick = async (label: string, of = 'Model') => {
  await act(async () => document.body.querySelector<HTMLElement>(`[aria-label="${of}"]`)!.click())
  const option = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === label)!
  await act(async () => option.click())
}
const dialog = () => document.body.querySelector('[role="dialog"]')
const popup = () => document.body.querySelectorAll('[role="dialog"]')[1]
const offered = () => [...popup().querySelectorAll('[role="option"]')].map((o) => o.getAttribute('aria-label'))
const tick = async (label: string) => {
  const option = [...popup().querySelectorAll<HTMLElement>('[role="option"]')].find(named(label))!
  await act(async () => option.click())
}
/** Whom the list on the form names, by what each remove button says. */
const added = () => [...dialog()!.querySelectorAll('button')].flatMap((b) => b.getAttribute('aria-label')?.match(/^Remove (.*)/)?.[1] ?? [])
const audience = (label: string) =>
  act(async () => [...dialog()!.querySelectorAll<HTMLElement>('[role="radio"]')].find(named(label))!.click())
const press = async (key: string) => {
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))
}
const submit = async (label = 'Add bot') => {
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === label)!.click())
  await settle()
}
const info = () => document.body.querySelector('aside')!.textContent ?? ''
async function open(channelId = 'general') {
  await act(async () => {
    const id = 'profile-' + ++profile
    useGroupsStore.getState().activate(id)
    await useGroupsStore.getState().connect(id, api)
    await useGroupsStore.getState().open('atlas', channelId, 'channel')
    root.render(createElement(GroupWorkspace))
  })
  await settle()
}

beforeEach(() => {
  api = atlas()
  service = responders(api)
  // A save that was never answered waits for its account, also in the next test.
  service.state.account = 'account-' + ++account
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: service.request } }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  ;(window as { mousse?: unknown }).mousse = before
})

it('adds a bot to the channel for its owner and the one Sam that was chosen', async () => {
  api.group.members.push({ memberId: 'sam-two', name: 'sam', role: 'member' }, { memberId: 'sam-one', name: 'Sam', role: 'member' })
  await open()
  await click('Add bot')
  expect(added()).toEqual([])
  expect(dialog()!.textContent).toContain('You always have access')
  const revision = api.group.revision
  await type('Bot name', '  Helper ')
  await pick('GPT mini')
  expect(dialog()!.textContent).toContain('go to GPT mini')
  await type('Instructions', 'Be brief.')
  await click('Add people')
  await tick('sam, ID sam-tw')
  await click('Done')
  expect(added()).toEqual(['sam, ID sam-tw'])
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Add bot')!.click())
  await settle()
  expect(service.state.saves).toEqual([
    {
      groupId: 'atlas', channelId: 'general', memberId: 'mina', account: service.state.account,
      opId: expect.stringMatching(/^[0-9a-f]{32}$/), expectedRevision: revision,
      name: 'Helper', instanceId: 'openai', model: 'mini', instructions: 'Be brief.', allowed: ['mina', 'sam-two']
    }
  ])
  expect(dialog()).toBeNull()
  expect(info()).toContain('Connecting…')
  service.state.bots.get('general')![0].state = 'ready'
  api.group.revision = String(BigInt(api.group.revision) + 1n)
  await act(async () => useGroupsStore.getState().reread())
  await settle()
  expect(info()).toContain('Ready')
})

it('finishes a save whose answer was lost with the same request, also after the dialog was closed', async () => {
  await open()
  await click('Add bot')
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  service.state.loseAnswer = true
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Add bot')!.click())
  await settle()
  expect(dialog()!.textContent).toContain('Can’t confirm yet')
  await click('Close')
  await click('Add bot')
  expect(field('Bot name')!.value).toBe('Helper')
  expect(field('Bot name')!.disabled).toBe(true)
  await click('Try again')
  expect(dialog()).toBeNull()
  expect(service.state.saves).toHaveLength(2)
  expect(service.state.saves[1]).toEqual(service.state.saves[0])
  expect(service.state.bots.get('general')).toHaveLength(1)
  // That one is finished: the next is a new bot.
  await click('Add bot')
  expect(field('Bot name')!.value).toBe('')
})

it('keeps what was written when the Group changed, and saves it for the new revision', async () => {
  await open()
  await click('Add bot')
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  api.group.revision = String(BigInt(api.group.revision) + 1n)
  const submit = () => act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Add bot')!.click())
  await submit()
  await settle()
  expect(dialog()!.querySelector('[role="alert"]')!.textContent).toContain('This Group changed')
  await submit()
  await settle()
  expect(dialog()).toBeNull()
  const [first, second] = service.state.saves
  expect(second.expectedRevision).not.toBe(first.expectedRevision)
  expect(second.opId).not.toBe(first.opId)
})

it('drops what was written once somebody else is signed in', async () => {
  await open()
  await click('Add bot')
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  service.state.account = 'account-jo'
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Add bot')!.click())
  await settle()
  expect(dialog()).toBeNull()
  expect(service.state.bots.size).toBe(0)
  expect(info()).toContain('someone else now, so nothing was saved')
  await click('Add bot')
  expect(field('Bot name')!.value).toBe('')
})

it('closes at once when somebody else signed in while a save went unanswered', async () => {
  await open()
  await click('Add bot')
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  const { request } = service
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: async (method: string, input: never) => {
    if (method !== 'groups.responders.save') return request(method, input)
    service.state.account = 'account-jo'
    throw Object.assign(new Error(), { code: 'unavailable' })
  } } }
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Add bot')!.click())
  await settle()
  expect(dialog()).toBeNull()
  await click('Add bot')
  expect(field('Bot name')!.value).toBe('')
  expect(field('Bot name')!.disabled).toBe(false)
})

it.each(['not_found', 'unsupported', 'limit', 'access_denied'])('lets a save that was refused (%s) be changed', async (code) => {
  await open()
  await click('Add bot')
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  const { request } = service
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: async (method: string, input: never) => {
    if (method === 'groups.responders.save') throw Object.assign(new Error(), { code })
    return request(method, input)
  } } }
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Add bot')!.click())
  await settle()
  expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBeTruthy()
  expect(field('Bot name')!.value).toBe('Helper')
  expect(field('Bot name')!.disabled).toBe(false)
})

it.each(['unprotected', 'storage_unavailable'])('explains a secure storage failure (%s) and retries the same setup', async (code) => {
  await open()
  await click('Add bot')
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  const { request } = service
  const attempts: unknown[] = []
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: async (method: string, input: never) => {
    if (method === 'groups.responders.save') {
      attempts.push(input)
      if (attempts.length === 1) throw Object.assign(new Error(), { code })
    }
    return request(method, input)
  } } }
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Add bot')!.click())
  await settle()
  expect(dialog()!.querySelector('[role="alert"]')!.textContent).toContain('secure storage')
  await click('Try again')
  expect(attempts).toHaveLength(2)
  expect(attempts[1]).toEqual(attempts[0])
  expect(dialog()).toBeNull()
})

it('changes, pauses and resumes its own bot, never its name', async () => {
  service.state.bots.set('general', [
    { botId: 'notes', name: 'Notes', instanceId: 'claude', model: 'sonnet', instructions: 'Old', allowed: ['mina', 'jo'], state: 'ready' }
  ])
  await open()
  // Build is Jo's, and stays without controls.
  expect(find('Edit Build')).toBeUndefined()
  await click('Edit Notes')
  expect(field('Bot name')).toBeNull()
  await type('Instructions', 'New')
  await click('Remove Jo')
  await click('Save changes')
  expect(service.state.saves[0]).toMatchObject({ botId: 'notes', name: 'Notes', instructions: 'New', allowed: ['mina'] })
  await click('Pause Notes')
  expect(info()).toContain('Paused')
  await click('Resume Notes')
  expect(service.state.saves[1]).toMatchObject({ botId: 'notes', instructions: 'New', allowed: ['mina'] })
  expect(info()).not.toContain('Paused')
})

it('saves a new bot for its owner only when nobody was added', async () => {
  await open()
  await click('Add bot')
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  await submit()
  expect(service.state.saves[0].allowed).toEqual(['mina'])
  expect(service.state.saves[0]).not.toHaveProperty('everyone')
})

it('finds and adds people with the keyboard, and Escape closes only the popup', async () => {
  // jsdom lays nothing out, and a dialog focuses only what can be seen.
  const seen = vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
  try {
    api.group.members.push({ memberId: 'joan', name: 'Joan', role: 'member' }, { memberId: 'zed', name: 'Zed', role: 'member' })
    await open()
    await click('Add bot')
    find('Add people')!.focus()
    await click('Add people')
    expect(document.activeElement).toBe(field('Search People'))
    await type('Search People', 'jo')
    expect(offered()).toEqual(['Jo', 'Joan'])
    await press('ArrowDown')
    await press('Enter')
    await press('ArrowUp')
    await press('Enter')
    await press('Enter')
    await type('Search People', 'zed')
    await press('Enter')
    await press('Escape')
    expect(popup()).toBeUndefined()
    expect(added()).toEqual(['Joan', 'Zed'])
    expect(document.activeElement).toBe(find('Add people'))
    // The keyboard goes on from the next person, then from the button.
    find('Remove Joan')!.focus()
    await click('Remove Joan')
    expect(document.activeElement).toBe(find('Remove Zed'))
    await click('Remove Zed')
    expect(document.activeElement).toBe(find('Add people'))
  } finally {
    seen.mockRestore()
  }
})

it('offers only the other people in the channel, once each and no bots', async () => {
  api.group.members.push({ memberId: 'zed', name: 'Zed', role: 'member' })
  await open('design')
  const { memberIds } = useGroupsStore.getState().view!.channel
  expect(memberIds).not.toContain('zed')
  await click('Add bot')
  await click('Add people')
  const names = api.group.members.filter((m) => m.memberId !== 'mina' && memberIds.includes(m.memberId)).map((m) => m.name)
  expect(offered().sort()).toEqual(names.sort())
})

it('takes 100 people with its owner, and then only lets some go', async () => {
  for (let i = 0; i < 120; i++) api.group.members.push({ memberId: 'p' + i, name: 'Person ' + i, role: 'member' })
  service.state.bots.set('general', [
    { botId: 'notes', name: 'Notes', instanceId: 'claude', model: 'sonnet', instructions: '', state: 'ready', allowed: ['mina', ...Array.from({ length: 98 }, (_, i) => 'p' + i)] }
  ])
  await open()
  await click('Edit Notes')
  await click('Add people')
  await tick('Person 110')
  await tick('Person 111')
  expect(added()).toHaveLength(99)
  expect(added()).not.toContain('Person 111')
  await tick('Person 5')
  await tick('Person 111')
  await click('Done')
  await submit('Save changes')
  const { allowed } = service.state.saves[0]
  expect(allowed).toHaveLength(100)
  expect(allowed).toEqual(expect.arrayContaining(['mina', 'p110', 'p111']))
  expect(allowed).not.toContain('p5')
})

it('lets everyone in only when that is chosen, keeps it when resumed, and can go back to a list', async () => {
  await open()
  await click('Add bot')
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  await click('Add people')
  await tick('Jo')
  await click('Done')
  await audience('Everyone')
  expect(find('Add people')).toBeUndefined()
  expect(dialog()!.textContent).toMatch(/Everyone in Atlas.* can use your model.*joins later/)
  // Changing one's mind does not lose the list.
  await audience('People you add')
  expect(added()).toEqual(['Jo'])
  await audience('Everyone')
  await submit()
  expect(service.state.saves[0]).toMatchObject({ everyone: true, allowed: ['mina'] })
  await click('Pause Helper')
  await click('Resume Helper')
  expect(service.state.saves[1]).toMatchObject({ everyone: true, allowed: ['mina'] })
  await click('Edit Helper')
  await audience('People you add')
  expect(added()).toEqual([])
  await submit('Save changes')
  expect(service.state.saves[2].allowed).toEqual(['mina'])
  expect(service.state.saves[2]).not.toHaveProperty('everyone')
})

it('repeats an unanswered save for everyone as it was, with the choice locked', async () => {
  await open()
  await click('Add bot')
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  await audience('Everyone')
  service.state.loseAnswer = true
  await submit()
  await click('Close')
  await click('Add bot')
  const choices = [...dialog()!.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
  expect(choices.map((c) => [c.textContent, c.getAttribute('aria-checked'), c.disabled])).toEqual([['People you add', 'false', true], ['Everyone', 'true', true]])
  await click('Try again')
  expect(service.state.saves[1]).toEqual(service.state.saves[0])
  expect(service.state.saves[1].everyone).toBe(true)
})

it('gives no controls for an own bot that the service does not run here', async () => {
  await open()
  expect(info()).toContain('Notes')
  expect(find('Edit Notes')).toBeUndefined()
  expect(find('Pause Notes')).toBeUndefined()
})

const asMember = () => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[2].role = 'owner'
}
it.each<[string, string, boolean, (() => void | Promise<unknown>)?]>([
  ['a member in #general', 'general', true, asMember],
  ['the owner in a private channel', 'design', true],
  ['a member in a private channel', 'design', false, asMember],
  ['the owner where only admins post', 'general', false, () =>
    api['groups.channels.posting']({ groupId: 'atlas', channelId: 'general', opId: 'x', expectedRevision: api.group.revision, adminsOnly: true })],
  ['a service from before Group bots', 'general', false, () => {
    service.request = async () => { throw Object.assign(new Error(), { code: 'method_not_available' }) }
    ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: service.request } }
  }]
])('offers Add bot by who may: %s', async (_who, channelId, offered, prepare) => {
  await prepare?.()
  await open(channelId)
  expect(!!find('Add bot')).toBe(offered)
  expect(info()).not.toContain('Couldn’t check')
})

it('offers a follow-up bot only among the other bots of its owner here, tells two of one name apart, and says who gets what', async () => {
  const bot = { instanceId: 'claude', model: 'sonnet', instructions: '', allowed: ['mina'], state: 'ready' as const }
  await open()
  await click('Add bot')
  expect(document.body.querySelector('[aria-label="Follow-up bot"]')).toBeNull()
  await click('Close')
  // Build is Jo's.
  api.group.bots.push(...['notes-one', 'notes-two'].map((botId) => ({ botId, name: 'Notes', ownerMemberId: 'mina', online: true })))
  service.state.bots.set('general', [
    { ...bot, botId: 'notes-one', name: 'Notes' },
    { ...bot, botId: 'notes-two', name: 'Notes', model: 'mini', instanceId: 'openai', state: 'paused' }
  ])
  await open()
  await click('Add bot')
  const select = () => document.body.querySelector<HTMLElement>('[aria-label="Follow-up bot"]')!
  expect(select().textContent).toBe('None')
  await act(async () => select().click())
  const options = [...document.body.querySelectorAll('[role="option"]')].map((o) => o.textContent)
  expect(options).toEqual(['None', expect.stringMatching(/^Notes · ID notes-o/), expect.stringMatching(/^Notes · ID notes-t.* · Paused$/)])
  await act(async () => select().click())
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  await submit()
  expect(service.state.saves[0]).not.toHaveProperty('followUp')
  await click('Edit Helper')
  await pick(options[2]!, 'Follow-up bot')
  expect(dialog()!.textContent).toMatch(/Notes gets that answer on GPT mini .*extra model call/)
  await submit('Save changes')
  expect(service.state.saves[1].followUp).toBe('notes-two')
  // The other one says what it is given, and a pause and resume keep the choice.
  await click('Edit Notes, ID ' + options[2]!.split(' ')[3])
  expect(dialog()!.textContent).toContain('and answers from Helper')
  await click('Close')
  await click('Pause Helper')
  await click('Resume Helper')
  expect(service.state.saves[2].followUp).toBe('notes-two')
  await click('Edit Helper')
  await pick('None', 'Follow-up bot')
  await submit('Save changes')
  expect(service.state.saves[3]).not.toHaveProperty('followUp')
})

it.each<[string, boolean | undefined | 'failed', RegExp | null]>([
  ['nobody chose on its sheet yet', false, null],
  ['somebody chose on its sheet', undefined, /Who can ask it is chosen in the Group’s bot list/],
  ['that can’t be read', 'failed', /Can’t check who can ask it right now/]
])('shows its own list of people only where that decides: %s', async (_, set, instead) => {
  await open()
  await click('Add bot')
  await type('Bot name', 'Helper')
  await pick('GPT mini')
  await submit()
  await act(async () => linkPermissions((async (method: string) => {
    if (method === 'groups.features') return { methods: ['groups.rights.read', 'groups.rights.save'] }
    if (set === 'failed') throw Object.assign(new Error(), { code: 'cannot_check' })
    return { about: '', skills: [], agreements: [], personal: false, version: 1, canEdit: true, abilities: [], ...(set === undefined ? {} : { set }) }
  }) as never, ['groups.features', 'groups.rights.read', 'groups.rights.save']))
  try {
    await settle()
    await click('Edit Helper')
    await settle()
    const people = [...dialog()!.querySelectorAll('button')].some(named('Add people'))
    expect(people).toBe(!instead)
    if (instead) expect(dialog()!.textContent).toMatch(instead)
  } finally {
    await act(async () => linkPermissions(undefined))
  }
})
