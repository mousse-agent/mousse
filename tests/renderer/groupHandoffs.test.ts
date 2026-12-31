// @vitest-environment jsdom
/** The owner reads the exact work before they send it, answers what they were shown, and removes one route after a second press. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GroupHandoffs } from '../../src/renderer/components/groups/GroupHandoffs'
import type { GroupHandoffCalls } from '../../src/shared/groupHandoffs'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const [GROUP, OTHER, LEAD, DESIGN, ROUTE, WORK, DIGEST] = ['a', 'b', 'c', 'd', 'e', 'f', '1'].map((c) => c.repeat(32)) as [string, string, string, string, string, string, string]
const bots = [{ botId: LEAD, name: 'Nova', ownerMemberId: 'me', online: true }, { botId: DESIGN, name: 'Iris', ownerMemberId: 'me', online: true }]
const between = { from: { botId: LEAD, channelId: 'x' }, to: { botId: DESIGN, channelId: 'y' } }
type Shown = GroupHandoffCalls['groups.handoffs.read'][1]
const full = (): Shown => ({ account: 'mine', routes: [{ id: ROUTE, ...between }], requests: [{ id: WORK, digest: DIGEST, ...between, text: 'Draw the logo', askedAt: 1 }] })

let host: HTMLElement, root: Root, kept: Record<string, Shown>, refused: string | undefined
let request: ReturnType<typeof vi.fn>
const before = (window as { mousse?: unknown }).mousse
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  kept = { [GROUP]: full() }
  refused = undefined
  request = vi.fn(async (method: string, input: { groupId: string }): Promise<unknown> => {
    if (method === 'groups.handoffs.read') return kept[input.groupId] ?? { account: 'mine', routes: [], requests: [] }
    if (refused) throw Object.assign(new Error('refused'), { code: refused })
    kept[input.groupId] = { account: 'mine', routes: [], requests: [] }
    return {}
  })
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request } }
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  ;(window as { mousse?: unknown }).mousse = before
})
const click = (label: string) =>
  act(async () => [...host.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label)!.click())
const mount = (groupId = GROUP) => act(async () => root.render(createElement(GroupHandoffs, { groupId, bots })))
const changes = () => request.mock.calls.filter(([method]) => method !== 'groups.handoffs.read')

it('sends exactly the work that was shown', async () => {
  await mount()
  expect(host.textContent).toContain('Draw the logo')
  await click('Send once: Nova to Iris')
  expect(changes()).toEqual([['groups.handoffs.answer', { groupId: GROUP, account: 'mine', id: WORK, digest: DIGEST, allow: true }]])
  expect(host.textContent).toBe('')
})

it('removes one route after a second press, and says so when it was another by then', async () => {
  await mount()
  await click('Remove Nova to Iris')
  await click('Keep')
  expect(changes()).toEqual([])
  await click('Remove Nova to Iris')
  refused = 'stale_revision'
  await click('Remove')
  expect(changes()).toEqual([['groups.handoffs.remove', { groupId: GROUP, account: 'mine', id: ROUTE }]])
  expect(host.querySelector('[role="alert"]')).not.toBeNull()
})

it('can remove what can’t be read, and never shows a late answer of the Group before', async () => {
  kept[GROUP] = { account: 'mine', routes: [], requests: [], unreadable: true }
  await mount()
  await click('Remove all work between channels')
  await click('Remove')
  expect(changes()).toEqual([['groups.handoffs.remove', { groupId: GROUP, account: 'mine' }]])
  let late!: (shown: Shown) => void
  request.mockImplementationOnce(() => new Promise<Shown>((resolve) => (late = resolve)))
  await mount(OTHER)
  kept[GROUP] = { account: 'mine', routes: [], requests: [] }
  await mount()
  await act(async () => late(full()))
  expect(host.textContent).toBe('')
})
