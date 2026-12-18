// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GroupBots } from '../../src/renderer/components/groups/GroupBots'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const groupId = 'a'.repeat(32)
const me = 'e'.repeat(32)
const jo = 'f'.repeat(32)
const botId = 'b'.repeat(32)
const view = {
  group: {
    groupId,
    name: 'Atlas',
    revision: '4',
    myMemberId: me,
    role: 'member',
    members: [
      { memberId: me, name: 'Mina', role: 'member' },
      { memberId: jo, name: 'Jo', role: 'member' }
    ],
    bots: [],
    channels: []
  },
  channel: { channelId: 'c'.repeat(32) }
} as never
const localBots = [{ id: 'mousse-bot-1', name: 'Helper' }]

let host: HTMLElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function server() {
  const runs: { botId: string; name: string }[] = []
  const bindings: { groupId: string; botId: string; mousseBotId: string; allowed: string[] }[] = []
  let registerFails: string | undefined
  let committed = false
  const request = vi.fn(async (method: string, input: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case 'groups.bots.list':
        return { groupId, bots: runs }
      case 'groups.bots.bindings.list':
        return { bindings }
      case 'groups.bots.register':
        if (registerFails) {
          committed = true
          runs.push({ botId, name: String(input.name) })
          const code = registerFails
          registerFails = undefined
          throw Object.assign(new Error('lost'), { code })
        }
        runs.push({ botId, name: String(input.name) })
        return { revision: '5', botId }
      case 'groups.commands.status':
        if (!committed) throw Object.assign(new Error('none'), { code: 'unknown_operation' })
        return { opId: input.opId, state: 'committed', result: { revision: '5', botId } }
      case 'groups.bots.bindings.set':
        bindings.splice(0, bindings.length, input as never)
        return { binding: input }
      case 'groups.bots.remove':
        runs.splice(0)
        return { revision: '6' }
      case 'groups.bots.bindings.remove':
        bindings.splice(0)
        return {}
      default:
        throw new Error('unexpected ' + method)
    }
  })
  return { request, runs, bindings, failRegister: (code: string) => (registerFails = code) }
}

const button = (name: string) =>
  [...host.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name)!
const click = (name: string) => act(async () => button(name).click())
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))

async function mount(request: ReturnType<typeof server>['request'], onChanged = vi.fn()) {
  await act(async () => root.render(createElement(GroupBots, { view, request, localBots, onChanged })))
  await flush()
}

it('adds one of your own bots: registers it under one opId, then binds who may mention it', async () => {
  const s = server()
  await mount(s.request)
  expect(host.textContent).toContain('No bots of yours here')
  await click('Add your bot')
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Your bot"]')!
  expect([...select.options].map((o) => o.textContent)).toEqual(['Helper'])
  // Everyone listed may be chosen; you are chosen to start with.
  const boxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
  expect(boxes.map((b) => [b.getAttribute('aria-label'), b.checked])).toEqual([
    ['Mina (you)', true],
    ['Jo', false]
  ])
  await act(async () => boxes[1].click())
  await click('Add')
  await flush()
  const register = s.request.mock.calls.find(([m]) => m === 'groups.bots.register')![1]
  expect(register).toMatchObject({ groupId, expectedRevision: '4', name: 'Helper' })
  expect(s.bindings).toEqual([{ groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me, jo] }])
  expect(host.textContent).toContain('Answers as Helper')
  expect(host.textContent).toContain('2 people can mention it')
})

it("says it can't confirm a lost registration yet, and checks again under the same opId", async () => {
  const s = server()
  await mount(s.request)
  await click('Add your bot')
  s.failRegister('uncertain')
  await click('Add')
  await flush()
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Can't confirm yet")
  const opId = (s.request.mock.calls.find(([m]) => m === 'groups.bots.register')![1] as { opId: string }).opId
  await click('Check again')
  await flush()
  expect(s.request).toHaveBeenCalledWith('groups.commands.status', { groupId, opId })
  expect(s.request.mock.calls.filter(([m]) => m === 'groups.bots.register')).toHaveLength(1)
  expect(s.bindings).toHaveLength(1)
  expect(host.textContent).toContain('Answers as Helper')
})

it('changes who may mention it, and removes it', async () => {
  const s = server()
  s.runs.push({ botId, name: 'Helper' })
  s.bindings.push({ groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me] })
  const changed = vi.fn()
  await mount(s.request, changed)
  await click('Who can mention Helper')
  const jose = host.querySelector<HTMLInputElement>('input[aria-label="Jo"]')!
  await act(async () => jose.click())
  await click('Save')
  await flush()
  expect(s.bindings[0].allowed).toEqual([me, jo])
  await click('Remove Helper')
  await flush()
  expect(s.request.mock.calls.find(([m]) => m === 'groups.bots.remove')![1]).toMatchObject({ groupId, botId, expectedRevision: '4' })
  expect(s.bindings).toEqual([])
  expect(host.textContent).toContain('No bots of yours here')
  expect(changed).toHaveBeenCalled()
})

it('offers nothing to add without a bot of this computer', async () => {
  const s = server()
  await act(async () => root.render(createElement(GroupBots, { view, request: s.request, localBots: [], onChanged: vi.fn() })))
  await flush()
  expect(button('Add your bot').disabled).toBe(true)
})
