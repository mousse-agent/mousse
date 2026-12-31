// @vitest-environment jsdom
/** The owner takes the reporting lines away only after a second press, only those shown, and never those of another Group. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GroupReporting } from '../../src/renderer/components/groups/GroupReporting'
import type { GroupReportingCalls, ReportingLines } from '../../src/shared/groupReporting'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const [GROUP, OTHER, CEO, DESIGN] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(32)) as [string, string, string, string]
const bots = [{ botId: CEO, name: 'Nova', ownerMemberId: 'me', online: true }, { botId: DESIGN, name: 'Iris', ownerMemberId: 'me', online: true }]
const lines = (version: number): ReportingLines => ({
  groupId: GROUP, memberId: 'me', version,
  seats: [
    { botId: DESIGN, channelId: 'x', kind: 'department', reportsTo: CEO, powers: ['tools'] },
    { botId: CEO, channelId: 'y', kind: 'ceo', powers: ['delegate'] }
  ]
})

type Shown = GroupReportingCalls['groups.reporting.read'][1]
let host: HTMLElement, root: Root
let kept: Record<string, Shown>
let request: ReturnType<typeof vi.fn>
const before = (window as { mousse?: unknown }).mousse
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  kept = { [GROUP]: { account: 'mine', lines: lines(1) } }
  request = vi.fn(async (method: string, input: { groupId: string; version?: number }): Promise<unknown> => {
    const now = kept[input.groupId] ?? { account: 'mine' }
    if (method === 'groups.reporting.read') return now
    if (now.lines?.version !== input.version) throw Object.assign(new Error('refused'), { code: 'stale_revision' })
    kept[input.groupId] = { account: 'mine' }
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
const mount = (groupId = GROUP) => act(async () => root.render(createElement(GroupReporting, { groupId, bots })))
const removals = () => request.mock.calls.filter(([method]) => method === 'groups.reporting.remove').map(([, input]) => input)

it('shows only what each bot really may do, and removes it after a second press', async () => {
  await mount()
  expect(host.textContent!.indexOf('Nova')).toBeLessThan(host.textContent!.indexOf('Iris'))
  // Iris lists tools, which Nova does not have.
  expect(host.textContent).toContain('gives tasks')
  expect(host.textContent).not.toContain('tools')
  await click('Remove who reports to whom')
  await click('Keep')
  expect(removals()).toEqual([])
  await click('Remove who reports to whom')
  await click('Remove for all')
  expect(removals()).toEqual([{ groupId: GROUP, account: 'mine', version: 1 }])
  expect(host.textContent).toBe('')
})

it('removes nothing that changed since it was shown, and shows what is there now', async () => {
  await mount()
  await click('Remove who reports to whom')
  kept[GROUP] = { account: 'mine', lines: lines(2) }
  await click('Remove for all')
  expect(host.querySelector('[role="alert"]')).not.toBeNull()
  expect(kept[GROUP]!.lines).toBeDefined()
  await click('Remove who reports to whom')
  await click('Remove for all')
  expect(removals().at(-1)).toMatchObject({ version: 2 })
  expect(host.textContent).toBe('')
})

it.each(['waiting', 'older'] as const)('says when the server does not hold them too: %s', async (server) => {
  await mount()
  const before = host.textContent!.length
  kept[GROUP] = { account: 'mine', lines: lines(1), server }
  await mount(OTHER)
  await mount()
  expect(host.textContent!.length).toBeGreaterThan(before)
})

it('says which bots are held back once their place is gone, with nothing left to remove', async () => {
  kept[GROUP] = { account: 'mine', held: [DESIGN] }
  await mount()
  expect(host.textContent).toContain('Iris')
  expect(host.querySelectorAll('button')).toHaveLength(0)
})

it('can remove lines that can’t be opened', async () => {
  kept[GROUP] = { account: 'mine', unreadable: true }
  await mount()
  await click('Remove who reports to whom')
  await click('Remove for all')
  expect(removals()).toEqual([{ groupId: GROUP, account: 'mine' }])
})

it('never shows a late answer of the Group before', async () => {
  let answer!: (shown: Shown) => void
  request.mockImplementationOnce(() => new Promise<Shown>((resolve) => (answer = resolve)))
  await mount()
  await mount(OTHER)
  await act(async () => answer({ account: 'mine', lines: lines(1) }))
  expect(host.textContent).toBe('')
})
