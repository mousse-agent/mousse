// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GroupBots } from '../../src/renderer/components/groups/GroupBots'
import { useGroupsStore } from '../../src/renderer/stores/groupsStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const groupId = 'a'.repeat(32)
const otherGroupId = '1'.repeat(32)
const me = 'e'.repeat(32)
const jo = 'f'.repeat(32)
const botId = 'b'.repeat(32)
const fresh = (id = groupId) => ({
  group: {
    groupId: id,
    name: 'Atlas',
    revision: '4',
    myMemberId: me,
    role: 'member',
    members: [
      { memberId: me, name: 'Mina', role: 'member' },
      { memberId: jo, name: 'Jo', role: 'member' }
    ],
    bots: [] as { botId: string; name: string; ownerMemberId: string; online: boolean }[],
    channels: []
  },
  channel: { channelId: 'c'.repeat(32) }
})
let view = fresh()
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
  useGroupsStore.getState().activate(null)
  view = fresh()
})

function server() {
  const runs = {
    push: (bot: { botId: string; name: string }) =>
      view.group.bots.push({ ...bot, ownerMemberId: me, online: false }),
    splice: (_from: number) => void (view.group.bots = [])
  }
  const bindings: { groupId: string; botId: string; mousseBotId: string; allowed: string[] }[] = []
  let registerFails: string | undefined
  let bindingFails: string | undefined
  let committed = false
  const request = vi.fn(async (method: string, input: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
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
        if (bindingFails) {
          const code = bindingFails
          bindingFails = undefined
          throw Object.assign(new Error('refused'), { code })
        }
        bindings.splice(0, bindings.length, input as never)
        return { binding: input }
      case 'groups.bots.own.remove':
        runs.splice(0)
        return { revision: '6' }
      case 'groups.bots.bindings.remove':
        bindings.splice(0)
        return {}
      default:
        throw new Error('unexpected ' + method)
    }
  })
  return {
    request,
    runs,
    bindings,
    failRegister: (code: string) => (registerFails = code),
    failBinding: (code: string) => (bindingFails = code)
  }
}

const button = (name: string) =>
  [...document.body.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name
  )!
const toggle = (name: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('button[role="switch"]')].find(
    (b) => b.getAttribute('aria-label') === name
  )!
const click = (name: string) => act(async () => button(name).click())
const clickSwitch = (name: string) => act(async () => toggle(name).click())
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))

async function mount(
  request: ReturnType<typeof server>['request'],
  onChanged = vi.fn(),
  options?: { localBots?: readonly { id: string; name: string }[]; online?: boolean }
) {
  // Group info reads the Group again after a change: the panel gets the new view.
  const render = () =>
    root.render(
      createElement(GroupBots, {
        view: { ...view } as never,
        request,
        localBots: options?.localBots ?? localBots,
        online: options?.online,
        onChanged: () => (onChanged(), render())
      })
    )
  await act(async () => render())
  await flush()
}

it('adds one of your own bots: registers it under one opId, then binds who may mention it', async () => {
  const s = server()
  await mount(s.request)
  expect(host.textContent).toContain('No bots of yours here')
  await click('Add your bot')
  const combo = document.body.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="Your bot"]')!
  expect(combo.textContent).toContain('Helper')
  // Everyone listed may be chosen; you are chosen to start with.
  expect([toggle('Mina (you)').getAttribute('aria-checked'), toggle('Jo').getAttribute('aria-checked')]).toEqual([
    'true',
    'false'
  ])
  await clickSwitch('Jo')
  await click('Add')
  await flush()
  const register = s.request.mock.calls.find(([m]) => m === 'groups.bots.register')![1]
  expect(register).toMatchObject({ groupId, expectedRevision: '4', name: 'Helper' })
  expect(s.bindings).toEqual([{ groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me, jo] }])
  expect(host.textContent).toContain('Answers as Helper')
  expect(host.textContent).toContain('Everyone can mention it')
})

it("says it can't confirm a lost registration yet, and checks again under the same opId", async () => {
  const s = server()
  await mount(s.request)
  await click('Add your bot')
  s.failRegister('uncertain')
  await click('Add')
  await flush()
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Can't confirm yet")
  const opId = (s.request.mock.calls.find(([m]) => m === 'groups.bots.register')![1] as { opId: string }).opId
  await click('Check again')
  await flush()
  expect(s.request).toHaveBeenCalledWith('groups.commands.status', { groupId, opId })
  expect(s.request.mock.calls.filter(([m]) => m === 'groups.bots.register')).toHaveLength(1)
  expect(s.bindings).toHaveLength(1)
  expect(host.textContent).toContain('Answers as Helper')
})

it('changes who may mention it, and confirms before removing it', async () => {
  const s = server()
  s.runs.push({ botId, name: 'Helper' })
  s.bindings.push({ groupId, botId, mousseBotId: 'mousse-bot-1', allowed: [me] })
  const changed = vi.fn()
  await mount(s.request, changed)
  expect(host.textContent).toContain('Only you can mention it')
  await click('Who can mention Helper')
  await clickSwitch('Jo')
  await click('Save')
  await flush()
  expect(s.bindings[0].allowed).toEqual([me, jo])
  expect(host.textContent).toContain('Everyone can mention it')
  // Canceling removal sends nothing.
  await click('Remove Helper')
  await click('Cancel')
  await flush()
  expect(s.request.mock.calls.filter(([m]) => m === 'groups.bots.own.remove')).toHaveLength(0)
  // Confirming removes it.
  await click('Remove Helper')
  await click('Confirm removing Helper')
  await flush()
  expect(s.request.mock.calls.find(([m]) => m === 'groups.bots.own.remove')![1]).toMatchObject({
    groupId,
    botId,
    expectedRevision: '4'
  })
  expect(s.bindings).toEqual([])
  expect(host.textContent).toContain('No bots of yours here')
  expect(changed).toHaveBeenCalled()
})

it('clears the frozen add op when registration committed but saving who can mention failed', async () => {
  const s = server()
  s.failBinding('access_denied')
  const changed = vi.fn()
  await mount(s.request, changed)
  await click('Add your bot')
  await click('Add')
  await flush()
  expect(useGroupsStore.getState().botWrites.get(groupId)).toBeUndefined()
  expect(changed).toHaveBeenCalled()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Set up')
  expect(button('Set up Helper')).toBeTruthy()
})

it('offers nothing to add without a bot of this computer, and disables actions offline', async () => {
  const s = server()
  await mount(s.request, vi.fn(), { localBots: [] })
  expect(button('Add your bot').disabled).toBe(true)
  expect(host.textContent).toContain('Create a bot on this computer')
  await mount(s.request, vi.fn(), { online: false })
  expect(button('Add your bot').disabled).toBe(true)
})

it("keeps a lost registration across closing Group info, and a denied lookup keeps it too with feedback", async () => {
  const s = server()
  await mount(s.request)
  await click('Add your bot')
  s.failRegister('uncertain')
  await click('Add')
  await flush()
  const opId = (s.request.mock.calls.find(([m]) => m === 'groups.bots.register')![1] as { opId: string }).opId
  // Close the panel, then open it again.
  act(() => root.unmount())
  root = createRoot(host)
  await mount(s.request)
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Can't confirm yet")
  expect(button('Add your bot').disabled).toBe(true)
  // A denied status read is not proof either way: it stays frozen and says so.
  s.request.mockImplementationOnce(async () => {
    throw Object.assign(new Error('denied'), { code: 'access_denied' })
  })
  await click('Check again')
  await flush()
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Can't confirm yet")
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Still couldn’t confirm')
  await click('Check again')
  await flush()
  expect(s.request).toHaveBeenLastCalledWith('groups.bots.bindings.list', {})
  expect(s.request.mock.calls.filter(([m]) => m === 'groups.commands.status').map(([, i]) => i)).toEqual([
    { groupId, opId },
    { groupId, opId }
  ])
  expect(s.request.mock.calls.filter(([m]) => m === 'groups.bots.register')).toHaveLength(1)
  expect(s.bindings).toHaveLength(1)
})

it('resets open dialogs when switching Groups', async () => {
  const s = server()
  await mount(s.request)
  await click('Add your bot')
  expect(document.body.querySelector('[role="dialog"]')).toBeTruthy()
  view = fresh(otherGroupId)
  await mount(s.request)
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
})
