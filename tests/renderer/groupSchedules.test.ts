// @vitest-environment jsdom
/**
 * Schedules in Channel info. What must not go wrong unseen: one made twice after a lost answer, a refusal that looks like
 * a save, someone else's bot on offer, and one person's words left open for who signs in next.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { atlas } from '../fixtures/groups/atlas'
import { responders } from '../fixtures/groups/responders'
import { schedules } from '../fixtures/groups/schedules'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupWorkspace } = await import('../../src/renderer/components/groups/GroupWorkspace')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, api: ReturnType<typeof atlas>, service: ReturnType<typeof schedules>
let profile = 0
const changed = new Set<() => void>()
const before = (window as { mousse?: unknown }).mousse

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
const find = (label: string) =>
  [...document.body.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') ?? el.textContent?.trim()) === label)
const click = async (label: string) => {
  const target = find(label)
  if (!target) throw new Error('Missing control ' + label)
  await act(async () => target.click())
  await settle()
}
const dialog = () => document.body.querySelector('[role="dialog"]')
const submit = async (label: string) => {
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === label)!.click())
  await settle()
}
const message = () => dialog()!.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!
const write = async (value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(message(), value)
    message().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function open() {
  await act(async () => {
    const id = 'schedules-' + ++profile
    useGroupsStore.getState().activate(id)
    await useGroupsStore.getState().connect(id, api)
    await useGroupsStore.getState().open('atlas', 'general', 'channel')
    root.render(createElement(GroupWorkspace))
  })
  await settle()
}

beforeEach(() => {
  api = atlas()
  service = schedules()
  ;(window as { mousse?: unknown }).mousse = {
    platformRequest: { request: service.request },
    chats: { onGroupsChanged: (tell: () => void) => (changed.add(tell), () => changed.delete(tell)) }
  }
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

it('finishes a save whose answer was lost with the very same request', async () => {
  await open()
  await click('Add schedule')
  await write('What is on for today?')
  service.state.loseAnswer = true
  await submit('Add schedule')
  expect(message().disabled).toBe(true)
  await submit('Try again')
  expect(dialog()).toBeNull()
  expect(service.state.saves).toHaveLength(2)
  expect(service.state.saves[1]).toEqual(service.state.saves[0])
  expect(service.state.saves[0]).toMatchObject({ groupId: 'atlas', channelId: 'general', memberId: 'mina', botId: 'notes', account: 'account-mina' })
  expect(service.state.byChannel.get('general')).toHaveLength(1)
  expect(find('Pause schedule: What is on for today?')).toBeDefined()
})

it('says why the Group refuses one, and keeps what was written', async () => {
  await open()
  await click('Add schedule')
  await write('What is on for today?')
  service.state.refuse = 'Nobody may ask this bot yet.'
  await submit('Add schedule')
  expect(dialog()!.textContent).toContain('Nobody may ask this bot yet.')
  expect(message().value).toBe('What is on for today?')
  expect(message().disabled).toBe(false)
})

it('offers nothing to someone with no bot of their own here', async () => {
  api.group.bots = api.group.bots.filter((bot) => bot.ownerMemberId !== 'mina')
  await open()
  expect(find('Add schedule')).toBeUndefined()
})

it('closes what one person wrote when another one is signed in', async () => {
  await open()
  await click('Add schedule')
  await write('Something private')
  service.state.account = 'account-jo'
  await act(async () => changed.forEach((tell) => tell()))
  await settle()
  expect(dialog()).toBeNull()
})

it('makes one scheduled summary after a lost answer, apart from the questions', async () => {
  const bots = responders(api)
  bots.state.models.splice(1)
  const { request } = service
  service.request = async (method, input) => (method.startsWith('groups.responders.') ? bots.request(method, input) : request(method, input))
  ;(window as unknown as { mousse: { platformRequest: object } }).mousse.platformRequest = { request: service.request }
  await open()
  await click('Post rollups on a schedule')
  service.state.loseAnswer = true
  await submit('Add schedule')
  expect(dialog()).not.toBeNull()
  await submit('Try again')
  expect(dialog()).toBeNull()
  expect(service.state.rollupSaves).toHaveLength(2)
  expect(service.state.rollupSaves[1]).toEqual(service.state.rollupSaves[0])
  expect(service.state.rollups.get('general')).toHaveLength(1)
  expect(service.state.byChannel.get('general') ?? []).toEqual([])
  await click('Delete schedule: Scheduled summary')
  await click('Delete')
  expect(service.state.rollups.get('general')).toEqual([])
})

it('sums up other channels only while that can be posted, and keeps one that is there, with its reason, Pause and Delete', async () => {
  const bots = responders(api)
  bots.state.models.splice(1)
  const { request } = service
  const both = async (method: string, input: never) => (method.startsWith('groups.responders.') ? bots.request(method, input) : request(method, input))
  ;(window as unknown as { mousse: { platformRequest: object } }).mousse.platformRequest = { request: both }
  service.state.rollups.set('general', [{
    id: 'up', revision: '1', instanceId: 'claude', model: 'sonnet', from: ['design'], paused: false, nextAt: new Date(Date.now() + 864e5).toISOString(),
    when: { days: [1], time: '09:00', timeZone: 'UTC' }
  }])
  await open()
  expect(host.textContent).toContain('Summary of #design')
  expect(host.textContent).toContain('Doesn’t post now')
  await click('Post rollups on a schedule')
  expect(dialog()!.textContent).not.toContain('Channels to sum up')
  await click('Close')
  // Edited, it promises nothing, and only one of this channel alone can be saved.
  await click('Edit schedule: Summary of #design')
  const save = () => [...dialog()!.querySelectorAll('button')].find((button) => button.textContent === 'Save changes')!
  expect(dialog()!.textContent).toContain('posts nothing now')
  expect(dialog()!.textContent).not.toContain('At each time Mousse posts')
  expect(save().disabled).toBe(true)
  await click('Remove #design')
  expect(dialog()!.textContent).toContain('At each time Mousse posts')
  expect(save().disabled).toBe(false)
  await click('Close')
  expect(service.state.rollupSaves).toEqual([])
  await click('Pause schedule: Summary of #design')
  expect(service.state.rollups.get('general')![0]!.paused).toBe(true)
  expect(host.textContent).not.toContain('Doesn’t post now')
  await click('Delete schedule: Summary of #design')
  await click('Delete')
  expect(service.state.rollups.get('general')).toEqual([])
  service.state.others = true
  act(() => root.unmount())
  root = createRoot(host)
  await open()
  await click('Post rollups on a schedule')
  expect(dialog()!.textContent).toContain('Channels to sum up')
})
