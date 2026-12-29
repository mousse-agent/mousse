// @vitest-environment jsdom
/**
 * Setting up a Group bot from Channel info, as a person does it. Inputs: who may add one (role, channel, posting rule,
 * an older service), an answer that was lost, a Group that changed, another account signing in,
 * a bot that is connecting, ready or paused, and bots that are not this computer's to change.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { atlas } from '../fixtures/groups/atlas'
import { responders } from '../fixtures/groups/responders'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupWorkspace } = await import('../../src/renderer/components/groups/GroupWorkspace')
const { openBotSheet } = await import('../../src/renderer/components/groups/GroupBotSheet')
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
/** From the plus beside the Bots heading. */
const addBot = async () => {
  await click('Add a bot')
  await click('Create group bot')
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
  act(() => {
    openBotSheet(undefined)
    root.unmount()
  })
  linkPermissions(undefined)
  host.remove()
  useGroupsStore.getState().activate(null)
  ;(window as { mousse?: unknown }).mousse = before
})

it('adds a bot to the channel that nobody can ask yet, and says who can change that', async () => {
  await open()
  await addBot()
  expect(dialog()!.textContent).toMatch(/Nobody can ask it at first\. Who can is chosen by the Group owner or an admin/)
  expect(find('Add people')).toBeUndefined()
  const revision = api.group.revision
  await type('Bot name', '  Helper ')
  await pick('GPT mini')
  expect(dialog()!.textContent).toContain('go to GPT mini')
  await type('Instructions', 'Be brief.')
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Add bot')!.click())
  await settle()
  expect(service.state.saves).toEqual([
    {
      groupId: 'atlas', channelId: 'general', memberId: 'mina', account: service.state.account,
      opId: expect.stringMatching(/^[0-9a-f]{32}$/), expectedRevision: revision,
      name: 'Helper', instanceId: 'openai', model: 'mini', instructions: 'Be brief.', allowed: ['mina']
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
  await addBot()
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  service.state.loseAnswer = true
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Add bot')!.click())
  await settle()
  expect(dialog()!.textContent).toContain('Can’t confirm yet')
  await click('Close')
  await addBot()
  expect(field('Bot name')!.value).toBe('Helper')
  expect(field('Bot name')!.disabled).toBe(true)
  await click('Try again')
  expect(dialog()).toBeNull()
  expect(service.state.saves).toHaveLength(2)
  expect(service.state.saves[1]).toEqual(service.state.saves[0])
  expect(service.state.bots.get('general')).toHaveLength(1)
  // That one is finished: the next is a new bot.
  await addBot()
  expect(field('Bot name')!.value).toBe('')
})

it('keeps what was written when the Group changed, and saves it for the new revision', async () => {
  await open()
  await addBot()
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
  await addBot()
  await type('Bot name', 'Helper')
  await pick('Claude Sonnet')
  service.state.account = 'account-jo'
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Add bot')!.click())
  await settle()
  expect(dialog()).toBeNull()
  expect(service.state.bots.size).toBe(0)
  expect(info()).toContain('someone else now, so nothing was saved')
  await addBot()
  expect(field('Bot name')!.value).toBe('')
})

it('closes at once when somebody else signed in while a save went unanswered', async () => {
  await open()
  await addBot()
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
  await addBot()
  expect(field('Bot name')!.value).toBe('')
  expect(field('Bot name')!.disabled).toBe(false)
})

it.each(['not_found', 'unsupported', 'limit', 'access_denied'])('lets a save that was refused (%s) be changed', async (code) => {
  await open()
  await addBot()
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
  await addBot()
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
  // Whom it once let in grants nothing now. It is neither shown nor lost.
  expect(dialog()!.textContent).toContain('Who can ask it is chosen by the Group owner or an admin')
  expect(dialog()!.textContent).not.toContain('Jo')
  await type('Instructions', 'New')
  await click('Save changes')
  expect(service.state.saves[0]).toMatchObject({ botId: 'notes', name: 'Notes', instructions: 'New', allowed: ['mina', 'jo'] })
  await click('Pause Notes')
  expect(info()).toContain('Paused')
  await click('Resume Notes')
  expect(service.state.saves[1]).toMatchObject({ botId: 'notes', instructions: 'New', allowed: ['mina', 'jo'] })
  expect(info()).not.toContain('Paused')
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
  expect(!!find('Add a bot')).toBe(offered)
  expect(info()).not.toContain('Couldn’t check')
})

it('starts nothing from an open menu once the connection is gone, and takes the menu away with the right to add', async () => {
  await open()
  const personal = ['groups.features', 'groups.personal.add', 'groups.personal.list']
  await act(async () => linkPermissions((async (method: string) => (method === 'groups.features' ? { methods: personal } : { bots: [] })) as never, personal))
  await settle()
  await click('Add a bot')
  await act(async () => useGroupsStore.setState({ online: false }))
  await click('Create group bot')
  await click('Add my bot')
  expect(dialog()).toBeNull()
  await act(async () => useGroupsStore.setState({ online: true }))
  await settle()
  await click('Add my bot')
  expect(dialog()!.textContent).toContain('Add your bot to #general')
  await click('Close')
  await click('Add a bot')
  const view = useGroupsStore.getState().view!
  await act(async () => useGroupsStore.setState({ view: { ...view, channel: { ...view.channel, adminsOnly: true } } }))
  expect(find('Create group bot')).toBeUndefined()
  expect(find('Add a bot')).toBeUndefined()
})

it('offers no follow-up, and keeps the one a bot had when something else is changed', async () => {
  const bot = { instanceId: 'claude', model: 'sonnet', instructions: '', allowed: ['mina'], state: 'ready' as const }
  api.group.bots.push({ botId: 'helper', name: 'Helper', ownerMemberId: 'mina', online: true })
  service.state.bots.set('general', [
    { ...bot, botId: 'notes', name: 'Notes', followUp: 'helper' },
    { ...bot, botId: 'helper', name: 'Helper' }
  ])
  await open()
  await click('Edit Notes')
  expect(dialog()!.textContent).not.toMatch(/follow/i)
  await type('Instructions', 'New')
  await submit('Save changes')
  expect(service.state.saves[0]).toMatchObject({ instructions: 'New', followUp: 'helper' })
})

it('shows Set up for a bot not set up on this computer and saves with its existing botId', async () => {
  service.state.bots.set('general', [
    { botId: 'notes', name: 'Notes', instanceId: '', model: '', instructions: '', allowed: ['mina'], state: 'not_set_up' }
  ])
  await open()
  expect(info()).toContain('Not set up on this computer')
  expect(find('Edit Notes')).toBeUndefined()
  expect(find('Pause Notes')).toBeUndefined()
  await click('Set up Notes')
  expect(dialog()!.textContent).toContain('Set up Notes')
  expect(dialog()!.textContent).not.toContain('The model it used can’t answer here now')
  expect(field('Bot name')).toBeNull()
  await pick('Claude Sonnet')
  await type('Instructions', 'Ready here')
  await submit('Set up bot')
  expect(dialog()).toBeNull()
  expect(service.state.saves[0]).toMatchObject({
    botId: 'notes', name: 'Notes', instanceId: 'claude', model: 'sonnet', instructions: 'Ready here', allowed: ['mina']
  })
  expect(api.group.bots.filter((b) => b.name === 'Notes')).toHaveLength(1)
  expect(info()).not.toContain('Not set up on this computer')
})

it('shows a rollup only in the channel it was asked for, also when it arrives late', async () => {
  let answer!: (made: { text: string; through: string; messages: number }) => void
  const asked: string[] = []
  service.state.rollup = (input) => {
    asked.push(input.channelId)
    return new Promise((resolve) => (answer = resolve))
  }
  const made = { text: 'Design ships on Friday', through: '3', messages: 3 }
  await open('design')
  await pick('GPT mini', 'Rollup model')
  await click('Summarize')
  await act(async () => useGroupsStore.getState().open('atlas', 'general', 'channel'))
  await settle()
  await act(async () => answer(made))
  await settle()
  expect(info()).not.toContain(made.text)
  await click('Summarize')
  await act(async () => answer({ ...made, text: 'General is quiet' }))
  await settle()
  expect(info()).toContain('General is quiet')
  expect(asked).toEqual(['design', 'general'])
})
