// @vitest-environment jsdom
/**
 * The owner's page of a bot's tools in a channel. What is lost here is a tool given that the owner did not mean, or one they
 * took away that stays. Inputs: a check by the system that was refused, an answer that was lost, tools or readers that
 * changed since the page was read, no connection, and an answer that comes after the page is for another channel.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GroupView } from '../../src/renderer/stores/groupsStore'
import { channelTools } from '../fixtures/groups/channelTools'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupBotTools } = await import('../../src/renderer/components/groups/GroupBotTools')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const before = (window as { mousse?: unknown }).mousse
let host: HTMLElement, root: Root, service: ReturnType<typeof channelTools>
let revision: number

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
const bot = { botId: 'scout', name: 'Scout', ownerMemberId: 'sam', online: true }
const view = (channelId = 'design') => ({
  group: { groupId: 'atlas', myMemberId: 'sam', revision: String(revision), members: [{ memberId: 'sam', name: 'Sam', role: 'owner' }, { memberId: 'ana', name: 'Ana', role: 'member' }], bots: [bot] },
  channel: { channelId, name: channelId }
}) as unknown as GroupView
const show = async (channelId?: string) => {
  await act(async () => root.render(createElement(GroupBotTools, { view: view(channelId), bot, onBack: () => {} })))
  await settle()
}
const text = () => host.textContent ?? ''
const alert = () => host.querySelector('[role="alert"]')?.textContent
const button = (name: string) => [...host.querySelectorAll('button')].find((one) => (one.getAttribute('aria-label') ?? one.textContent) === name)
const press = async (name: string) => {
  const found = button(name)
  if (!found || found.disabled) throw new Error('No control: ' + name)
  await act(async () => found.click())
  await settle()
}
const add = async (label: string) => {
  await act(async () => button('Add a tool')!.click())
  const option = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((one) => one.textContent === label)
  if (!option) throw new Error('No tool: ' + label)
  await act(async () => option.click())
  await settle()
}

beforeEach(() => {
  revision = 1
  service = channelTools('sam')
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: service.request } }
  useGroupsStore.setState({ online: true })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  ;(window as { mousse?: unknown }).mousse = before
})

it('gives the one tool that was picked, for what was shown, once the system confirmed it', async () => {
  await show()
  expect(text()).toContain('None yet.')
  await add('Mail · search_mail')
  expect(service.state.saves).toMatchObject([{
    groupId: 'atlas', channelId: 'design', memberId: 'sam', botId: 'scout', account: 'account-1', expectedVersion: null, readers: 'sam',
    tools: [{ serverId: 'mail', tool: 'search_mail', digest: 'mail-search_mail-1' }]
  }])
  expect(service.state.saves[0]!.opId).toMatch(/^[a-f0-9]{32}$/)
  expect(service.state.checks).toBe(1)
  expect(button('Remove search_mail of Mail')).toBeDefined()
  expect(alert()).toBeUndefined()
})

it('says that another bot’s question gets none of these yet, and still lists them so they can be taken away', async () => {
  await show()
  const yet = 'This doesn’t work yet: when another of your bots asks, Scout gets none of these tools.'
  expect(text()).toContain(yet)
  expect(text()).not.toContain('can use these')
  await add('Mail · search_mail')
  expect(text()).toContain(yet)
  await press('Remove search_mail of Mail')
  expect(text()).toContain('None yet.')
})

it('gives nothing when the check is refused or cancelled, says so, and can be tried again', async () => {
  service.state.confirms = false
  await show()
  await add('Mail · send_mail')
  expect(alert()).toContain('not confirmed')
  expect(text()).toContain('None yet.')
  expect(service.state.given).toEqual([])
  service.state.confirms = true
  await add('Mail · send_mail')
  expect(alert()).toBeUndefined()
  expect(service.state.given).toHaveLength(1)
})

it('takes one tool away at once, without the check, also with no connection', async () => {
  service.give('search_mail', 'read_sheet')
  await show()
  await act(async () => useGroupsStore.setState({ online: false }))
  await settle()
  expect(button('Add a tool')!.disabled).toBe(true)
  await press('Remove search_mail of Mail')
  expect(service.state.saves).toMatchObject([{ removing: true, tools: [{ tool: 'read_sheet' }] }])
  expect(service.state.checks).toBe(0)
  expect(button('Remove search_mail of Mail')).toBeUndefined()
})

it('changes nothing when another window did first, and shows what there is now', async () => {
  service.give('search_mail')
  await show()
  service.give('read_sheet')
  await add('Mail · send_mail')
  expect(alert()).toContain('Something changed meanwhile')
  expect(service.state.given).toMatchObject([{ tool: 'read_sheet' }])
  expect(button('Remove read_sheet of Sheets')).toBeDefined()
  expect(button('Remove search_mail of Mail')).toBeUndefined()
})

it('gives nothing to readers it did not show', async () => {
  await show()
  service.state.readerIds = ['ana', 'sam']
  await add('Mail · search_mail')
  expect(service.state.given).toEqual([])
  expect(alert()).toContain('Something changed meanwhile')
  expect(text()).toContain('read by Ana too')
})

it('turns tools on again for new readers only when asked to, with the check, and not one that changed', async () => {
  service.give('search_mail', 'send_mail')
  service.state.readerIds = ['ana', 'sam']
  service.state.available[1]!.digest = 'mail-send_mail-2'
  await show()
  expect(alert()).toContain('Other people read this channel now')
  expect(button('Add a tool')).toBeUndefined()
  expect(service.state.saves).toEqual([])
  service.state.confirms = false
  await press('Turn on again')
  expect(service.state.givenFor).toBe('sam')
  service.state.confirms = true
  await press('Turn on again')
  expect(service.state.givenFor).toBe('ana,sam')
  expect(service.state.given).toMatchObject([{ tool: 'search_mail' }])
  expect(service.state.checks).toBe(2)
})

it('can take everything away for new readers without the check', async () => {
  service.give('search_mail')
  service.state.readerIds = ['ana', 'sam']
  await show()
  await press('Remove all')
  expect(service.state.saves).toMatchObject([{ removing: true, tools: [] }])
  expect(service.state.checks).toBe(0)
  expect(text()).toContain('None yet.')
})

it('shows a changed or missing tool as off, and gives the changed one only when it is picked again', async () => {
  service.give('search_mail', 'read_sheet')
  service.state.available = service.state.available.filter(({ tool }) => tool !== 'read_sheet')
  service.state.available[0]!.digest = 'mail-search_mail-2'
  await show()
  expect(text()).toContain('Changed, add it again')
  expect(text()).toContain('Not available')
  await add('Mail · search_mail')
  expect(service.state.saves[0]!.tools).toContainEqual({ serverId: 'mail', tool: 'search_mail', digest: 'mail-search_mail-2' })
  expect(service.state.saves[0]!.tools).toHaveLength(2)
})

it('shows what became of a change whose answer was lost', async () => {
  service.state.next = 'lost'
  await show()
  await add('Mail · search_mail')
  expect(button('Remove search_mail of Mail')).toBeDefined()
  expect(service.state.saves).toHaveLength(1)
})

it('shows no tool and no control while nothing can be read, and reads again when the Group changed', async () => {
  service.give('search_mail')
  service.state.unreadable = true
  await show()
  expect(alert()).toContain('Can’t check this Group')
  expect(button('Add a tool')).toBeUndefined()
  service.state.unreadable = false
  revision++
  await show()
  expect(button('Remove search_mail of Mail')).toBeDefined()
  expect(alert()).toBeUndefined()
})

it('drops an answer that comes after another channel was opened', async () => {
  service.give('search_mail')
  const { request } = service
  let late = () => {}
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: async (method: string, input: never) => {
    const answer = await request(method, input)
    if ((input as { channelId: string }).channelId === 'design') await new Promise<void>((resolve) => { late = resolve })
    else (answer as { bot: { tools: unknown[] } }).bot.tools = []
    return answer
  } } }
  await show('design')
  await show('general')
  await act(async () => late())
  await settle()
  expect(text()).toContain('None yet.')
  expect(button('Remove search_mail of Mail')).toBeUndefined()
})
