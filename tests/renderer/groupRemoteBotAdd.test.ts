// @vitest-environment jsdom
/**
 * Remote personal bot rows and adding from another same-account computer in `AddSheet`
 * (docs/plans/groups-add-bot-from-any-computer.md, slice 3).
 *
 * Inputs covered:
 * - Progressive row fill: Bots list rows stay unchoosable until their computer answers; each computer becomes
 *   choosable as its own answer arrives (not waiting for slower or offline computers).
 * - Remote add success: sends `groups.computers.bots.add` with the chosen computer's template and snapshotId and closes.
 * - `not_in_group` (both still joining and not in Group) and `offline` wording.
 * - `unknown` then `Try again`: resends the exact same saved request (same `opId`) once.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GroupComputerAddResult, GroupComputerBotsResult, GroupComputerCalls, RecentComputerAddOutcome } from '../../src/shared/groupsComputerPersonal'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import { atlas } from '../fixtures/groups/atlas'
import { permissions } from '../fixtures/groups/permissions'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupBotSheet, openBotSheet } = await import('../../src/renderer/components/groups/GroupBotSheet')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { linkPermissions } = await import('../../src/renderer/stores/groupPermissions')
const { useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { linkGroupComputerBots, refreshGroupComputers, useGroupComputerBotsStore } = await import('../../src/renderer/stores/groupComputerBots')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NODE_B = 'nod_bbbbbbbbbbbbbbbbbbbbbbbbbb'
const NODE_C = 'nod_cccccccccccccccccccccccccc'
const SPACE_ID = '5'.repeat(32)
const SNAPSHOT_B = 'b'.repeat(64)
const ACCOUNT = '1'.repeat(32)

let host: HTMLElement
let root: Root
let profile = 0

const until = (check: () => void) => act(() => vi.waitFor(check))
const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]')
const find = (name: string) =>
  [...document.body.querySelectorAll<HTMLElement>('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === name) as HTMLButtonElement | undefined
const press = async (name: string) => {
  const found = find(name)
  if (!found || found.disabled) throw new Error('No control: ' + name)
  await act(async () => found.click())
}

const okList = (node: string, computer: string, rolesVersion: number): GroupComputerBotsResult => ({
  node,
  computer,
  groupId: 'atlas',
  state: 'ok',
  account: ACCOUNT,
  snapshotId: SNAPSHOT_B,
  rolesVersion,
  bots: [{ mousseBotId: 'pip', name: 'Pip', about: 'Remote helper', joined: false }],
  template: {
    personal: true,
    about: '',
    skills: [{ id: 'plan', name: 'Plan trips', on: false }],
    abilities: [{ abilityId: 'answer', name: 'Answer questions', about: '', kind: 'answer', version: 1, to: [] }],
    groupOwner: 'sam',
    agreements: [],
    canEdit: true
  }
})

async function openAddSheet(
  makeRemoteRequest: (service: ReturnType<typeof permissions>) => <M extends keyof GroupComputerCalls>(method: M, params: GroupComputerCalls[M][0]) => Promise<GroupComputerCalls[M][1]>,
  bots: BotSummary[] = [],
  /** `null`: a Group without a Space (self-hosted). `undefined` would take the default. */
  spaceId: string | null = SPACE_ID
) {
  const api = atlas()
  const service = permissions(api, 'sam')
  const remoteRequest = makeRemoteRequest(service)
  useBotsStore.setState({ bots })
  await act(async () => {
    const id = 'remote-add-' + ++profile
    useGroupsStore.getState().activate(id)
    await useGroupsStore.getState().connect(id, api)
    await useGroupsStore.getState().open('atlas', 'general')
  })
  await until(() => expect(useGroupsStore.getState().view).toBeTruthy())
  const baseView = useGroupsStore.getState().view!
  // The open Group keeps the Space the list gave it: a self-hosted case must not have one at all.
  const { spaceId: _listed, ...group } = baseView.group
  const view = { ...baseView, group: spaceId ? { ...group, spaceId } : group }
  await act(async () => {
    linkPermissions(service.request as never, service.offered)
    linkGroupComputerBots(remoteRequest)
    openBotSheet({ groupId: 'atlas', add: true })
    root.render(createElement(GroupBotSheet, { view }))
  })
  return service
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
  linkGroupComputerBots(undefined)
  linkPermissions(undefined)
  useBotsStore.setState({ bots: [] })
  host.remove()
})

it('fills remote rows progressively and keeps Bots-list rows unchoosable until their computer answers', async () => {
  const bAnswer = Promise.withResolvers<GroupComputerBotsResult>()
  const cAnswer = Promise.withResolvers<GroupComputerBotsResult>()
  await openAddSheet(
    () => async (method, params) => {
      if (method === 'groups.computers.list') {
        return {
          account: ACCOUNT,
          computers: [
            { node: NODE_B, name: 'AGIbook', offline: false },
            { node: NODE_C, name: 'Studio', offline: false }
          ]
        } as never
      }
      if (method === 'groups.computers.pending.list') return { account: ACCOUNT, pending: [] } as never
      if (method === 'groups.computers.bots.list') {
        return ((params as { node: string }).node === NODE_B ? bAnswer.promise : cAnswer.promise) as never
      }
      throw new Error(method)
    },
    [{ id: `${NODE_B}:pip`, name: 'Pip', look: {}, lives: { node: NODE_B, name: 'AGIbook' } } as unknown as BotSummary]
  )

  await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  const option = (name: string) =>
    [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes(name))
  // Before B answers, Pip from useBotsStore is visible but disabled.
  expect(option('Pip')?.getAttribute('aria-disabled')).toBe('true')

  // B answers while C is still pending -> Pip becomes choosable immediately.
  await act(async () => bAnswer.resolve(okList(NODE_B, 'AGIbook', 30)))
  await until(() => expect(option('Pip')?.getAttribute('aria-disabled')).not.toBe('true'))
  cAnswer.resolve({ node: NODE_C, computer: 'Studio', groupId: 'atlas', state: 'offline', account: ACCOUNT })
})

it('sends a remote add using the remote computer template and closes on added', async () => {
  const calls: Array<{ node: string; request: GroupComputerCalls['groups.computers.bots.add'][0]['request'] }> = []
  await openAddSheet((service) => async (method, params) => {
    if (method === 'groups.computers.list') return { account: ACCOUNT, computers: [{ node: NODE_B, name: 'AGIbook', offline: false }] } as never
    if (method === 'groups.computers.pending.list') return { account: ACCOUNT, pending: [] } as never
    if (method === 'groups.computers.bots.list') return okList(NODE_B, 'AGIbook', service.roles.version) as never
    if (method === 'groups.computers.bots.add') {
      calls.push(params as never)
      return { state: 'added', botId: 'f'.repeat(32), opId: (params as { request: { opId: string } }).request.opId, node: NODE_B, computer: 'AGIbook' } as GroupComputerAddResult as never
    }
    throw new Error(method)
  })

  await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  const pip = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('Pip'))
  await until(() => expect(pip()?.getAttribute('aria-disabled')).not.toBe('true'))
  await act(async () => pip()!.click())
  await until(() => expect(dialog()?.textContent).toContain('Plan trips'))
  await press('Add Pip')
  await until(() => expect(dialog()).toBeNull())
  expect(calls).toHaveLength(1)
  expect(calls[0]!.node).toBe(NODE_B)
  expect(calls[0]!.request).toMatchObject({ groupId: 'atlas', mousseBotId: 'pip', snapshotId: SNAPSHOT_B })
})

it('does not offer remote computer rows when a Group has no spaceId (self-hosted)', async () => {
  const remoteCalls: string[] = []
  await openAddSheet(
    () => async (method) => {
      remoteCalls.push(method)
      return { account: ACCOUNT, computers: [{ node: NODE_B, name: 'AGIbook', offline: false }] } as never
    },
    [{ id: `${NODE_B}:pip`, name: 'Pip', look: {}, lives: { node: NODE_B, name: 'AGIbook' } } as unknown as BotSummary],
    null
  )
  await until(() => expect(dialog()).toBeTruthy())
  expect(remoteCalls).toEqual([])
  expect(dialog()?.textContent).not.toContain('AGIbook')
})

it('shows not_in_group (joining and not-in) and offline wording for remote computers', async () => {
  await openAddSheet(() => async (method, params) => {
    if (method === 'groups.computers.list') {
      return {
        account: ACCOUNT,
        computers: [
          { node: NODE_B, name: 'AGIbook', offline: false },
          { node: NODE_C, name: 'Studio', offline: false },
          { node: 'nod_dddddddddddddddddddddddddd', name: 'Desk', offline: true }
        ]
      } as never
    }
    if (method === 'groups.computers.pending.list') return { account: ACCOUNT, pending: [] } as never
    if (method === 'groups.computers.bots.list') {
      const node = (params as { node: string }).node
      if (node === NODE_B) return { node: NODE_B, computer: 'AGIbook', groupId: 'atlas', state: 'not_in_group', joining: true, account: ACCOUNT } as never
      if (node === NODE_C) return { node: NODE_C, computer: 'Studio', groupId: 'atlas', state: 'not_in_group', joining: false, account: ACCOUNT } as never
      return { node: 'nod_dddddddddddddddddddddddddd', computer: 'Desk', groupId: 'atlas', state: 'offline', account: ACCOUNT } as never
    }
    throw new Error(method)
  })

  await until(() => {
    expect(dialog()?.textContent).toContain('AGIbook is still joining this Group')
    expect(dialog()?.textContent).toContain('Studio isn’t in this Group')
    expect(dialog()?.textContent).toContain('Desk is offline')
  })
})

it('B4: reconciles recovered added and refused outcomes without resubmitting', async () => {
  for (const outcome of ['added', 'refused'] as const) {
    let notifyChange: (() => void) | undefined
    const calls: Array<GroupComputerCalls['groups.computers.bots.add'][0]['request']> = []
    let recovered: RecentComputerAddOutcome[] = []
    const told: string[] = []
    const api = atlas()
    const service = permissions(api, 'sam')
    await act(async () => {
      const id = 'remote-recover-' + ++profile
      useGroupsStore.getState().activate(id)
      await useGroupsStore.getState().connect(id, api)
      await useGroupsStore.getState().open('atlas', 'general')
    })
    await until(() => expect(useGroupsStore.getState().view).toBeTruthy())
    await act(async () => {
      linkPermissions(service.request as never, service.offered)
      linkGroupComputerBots(
        async (method, params) => {
          if (method === 'groups.computers.list') return { account: ACCOUNT, computers: [{ node: NODE_B, name: 'AGIbook', offline: false }] } as never
          if (method === 'groups.computers.pending.list') return { account: ACCOUNT, pending: [], outcomes: recovered } as never
          if (method === 'groups.computers.bots.list') return okList(NODE_B, 'AGIbook', service.roles.version) as never
          if (method === 'groups.computers.bots.add') {
            const req = (params as { request: GroupComputerCalls['groups.computers.bots.add'][0]['request'] }).request
            calls.push(req)
            return { state: 'unknown', opId: req.opId, node: NODE_B, computer: 'AGIbook' } as never
          }
          throw new Error(method)
        },
        (cb) => {
          notifyChange = cb
          return () => {
            notifyChange = undefined
          }
        }
      )
      openBotSheet({ groupId: 'atlas', add: true, added: (botId) => told.push(botId) })
      const baseView = useGroupsStore.getState().view!
      root.render(createElement(GroupBotSheet, { view: { ...baseView, group: { ...baseView.group, spaceId: SPACE_ID } } }))
    })
    await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
    await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
    const pip = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('Pip'))
    await until(() => expect(pip()?.getAttribute('aria-disabled')).not.toBe('true'))
    await act(async () => pip()!.click())
    await press('Add Pip')
    await until(() => expect(dialog()?.textContent).toContain('Can’t confirm yet.'))

    // Automatic recovery completes the op and pushes a change event.
    recovered = [{
      node: NODE_B,
      computer: 'AGIbook',
      groupId: 'atlas',
      spaceId: SPACE_ID,
      opId: calls[0]!.opId,
      mousseBotId: 'pip',
      ...(outcome === 'added' ? { state: 'added' as const, botId: 'f'.repeat(32) } : { state: 'refused' as const, reason: 'stale_revision' })
    }]
    await act(async () => notifyChange?.())
    if (outcome === 'added') {
      await until(() => expect(dialog()).toBeNull())
    } else {
      await until(() => expect(dialog()?.textContent).toContain('Someone else changed this.'))
      expect(find('Try again')).toBeUndefined()
    }
    expect(calls).toHaveLength(1)
    // Whoever asked for it is told its ID, so it is named where they wrote.
    expect(told).toEqual(outcome === 'added' ? ['f'.repeat(32)] : [])
  }
})

it('B5 & B6: keeps cached bots across consecutive offline replies and drops stale out-of-order list answers', async () => {
  let listCall = 0
  const stale = Promise.withResolvers<GroupComputerBotsResult>()
  const fresh = Promise.withResolvers<GroupComputerBotsResult>()
  linkGroupComputerBots(async (method) => {
    if (method === 'groups.computers.list') return { account: ACCOUNT, computers: [{ node: NODE_B, name: 'AGIbook', offline: false }] } as never
    if (method === 'groups.computers.pending.list') return { account: ACCOUNT, pending: [], outcomes: [] } as never
    if (method === 'groups.computers.bots.list') {
      listCall++
      if (listCall === 1) return okList(NODE_B, 'AGIbook', 1) as never
      if (listCall === 2 || listCall === 3) return { node: NODE_B, computer: 'AGIbook', groupId: 'atlas', state: 'offline', account: ACCOUNT } as never
      if (listCall === 4) return stale.promise as never
      return fresh.promise as never
    }
    throw new Error(method)
  })

  // Initial ok answer, followed by two consecutive offline replies: cached bots remain.
  await refreshGroupComputers('atlas', SPACE_ID)
  await vi.waitFor(() => expect(useGroupComputerBotsStore.getState().lists.get(`atlas\n${NODE_B}`)?.bots?.[0]?.mousseBotId).toBe('pip'))
  await refreshGroupComputers('atlas', SPACE_ID)
  await vi.waitFor(() => expect(useGroupComputerBotsStore.getState().lists.get(`atlas\n${NODE_B}`)?.state).toBe('offline'))
  await refreshGroupComputers('atlas', SPACE_ID)
  await vi.waitFor(() => expect(listCall).toBe(3))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(useGroupComputerBotsStore.getState().lists.get(`atlas\n${NODE_B}`)).toMatchObject({
    state: 'offline',
    bots: [{ mousseBotId: 'pip' }]
  })

  // Out-of-order responses: newer request resolves first, older stale request resolves last and is ignored.
  await refreshGroupComputers('atlas', SPACE_ID) // call 4 (stale)
  await refreshGroupComputers('atlas', SPACE_ID) // call 5 (fresh)
  await vi.waitFor(() => expect(listCall).toBe(5))
  fresh.resolve({ ...okList(NODE_B, 'AGIbook', 2), bots: [{ mousseBotId: 'new-bot', name: 'New', about: '', joined: false }] })
  await vi.waitFor(() => expect(useGroupComputerBotsStore.getState().lists.get(`atlas\n${NODE_B}`)?.bots?.[0]?.mousseBotId).toBe('new-bot'))
  stale.resolve({ ...okList(NODE_B, 'AGIbook', 1), bots: [{ mousseBotId: 'old-bot', name: 'Old', about: '', joined: false }] })
  await Promise.resolve()
  expect(useGroupComputerBotsStore.getState().lists.get(`atlas\n${NODE_B}`)?.bots?.[0]?.mousseBotId).toBe('new-bot')
})

it('on unknown, Try again resends the exact same saved request once', async () => {
  const calls: Array<GroupComputerCalls['groups.computers.bots.add'][0]['request']> = []
  let attempt = 0
  await openAddSheet((service) => async (method, params) => {
    if (method === 'groups.computers.list') return { account: ACCOUNT, computers: [{ node: NODE_B, name: 'AGIbook', offline: false }] } as never
    if (method === 'groups.computers.pending.list') return { account: ACCOUNT, pending: [] } as never
    if (method === 'groups.computers.bots.list') return okList(NODE_B, 'AGIbook', service.roles.version) as never
    if (method === 'groups.computers.bots.add') {
      const req = (params as { request: GroupComputerCalls['groups.computers.bots.add'][0]['request'] }).request
      calls.push(req)
      attempt++
      if (attempt === 1) return { state: 'unknown', opId: req.opId, node: NODE_B, computer: 'AGIbook' } as never
      return { state: 'added', botId: 'f'.repeat(32), opId: req.opId, node: NODE_B, computer: 'AGIbook' } as never
    }
    throw new Error(method)
  })

  await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  const pip = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('Pip'))
  await until(() => expect(pip()?.getAttribute('aria-disabled')).not.toBe('true'))
  await act(async () => pip()!.click())
  await press('Add Pip')
  await until(() => expect(dialog()?.textContent).toContain('Can’t confirm yet.'))
  await press('Try again')
  await until(() => expect(dialog()).toBeNull())
  expect(calls).toHaveLength(2)
  expect(calls[1]).toEqual(calls[0])
})

it('warns before Add when a local bot runs a local-only model, and Add still works', async () => {
  const api = atlas()
  const service = permissions(api, 'sam')
  const added: unknown[] = []
  const request = async (method: string, input: unknown) => {
    const result = await service.request(method as never, input as never)
    if (method === 'groups.personal.list') {
      const list = result as { bots: Array<{ mousseBotId: string; answers?: false; answersReason?: 'local_only' | 'unavailable' }> }
      return {
        ...list,
        bots: list.bots.map((b) =>
          b.mousseBotId === 'own' ? { ...b, answers: false as const, answersReason: 'local_only' as const } : b
        )
      }
    }
    if (method === 'groups.personal.add') added.push(input)
    return result
  }
  useBotsStore.setState({ bots: [] })
  await act(async () => {
    const id = 'local-warning-' + ++profile
    useGroupsStore.getState().activate(id)
    await useGroupsStore.getState().connect(id, api)
    await useGroupsStore.getState().open('atlas', 'general')
  })
  await until(() => expect(useGroupsStore.getState().view).toBeTruthy())
  const view = useGroupsStore.getState().view!
  await act(async () => {
    linkPermissions(request as never, service.offered)
    linkGroupComputerBots(async (method) => {
      if (method === 'groups.computers.list') return { account: ACCOUNT, computers: [] } as never
      if (method === 'groups.computers.pending.list') return { account: ACCOUNT, pending: [] } as never
      throw new Error(method)
    })
    openBotSheet({ groupId: 'atlas', add: true })
    root.render(createElement(GroupBotSheet, { view }))
  })

  await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  const option = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('Travel planner'))
  expect(option).toBeTruthy()
  expect(option!.getAttribute('aria-disabled')).not.toBe('true')
  await act(async () => option!.click())
  await until(() =>
    expect(dialog()?.textContent).toContain(
      'Travel planner can’t answer in Groups: its model runs only on this computer. Pick a cloud model for it in its settings to have it answer here.'
    )
  )
  await press('Add Travel planner')
  await until(() => expect(dialog()).toBeNull())
  expect(added).toHaveLength(1)
})

it('warns before Add when a remote bot runs a local-only model, naming that computer, and Add still works', async () => {
  const calls: Array<GroupComputerCalls['groups.computers.bots.add'][0]['request']> = []
  await openAddSheet((service) => async (method, params) => {
    if (method === 'groups.computers.list') return { account: ACCOUNT, computers: [{ node: NODE_B, name: 'AGIbook', offline: false }] } as never
    if (method === 'groups.computers.pending.list') return { account: ACCOUNT, pending: [] } as never
    if (method === 'groups.computers.bots.list') {
      const list = okList(NODE_B, 'AGIbook', service.roles.version)
      return {
        ...list,
        bots: list.bots!.map((b) => ({ ...b, answers: false as const, answersReason: 'local_only' as const }))
      } as never
    }
    if (method === 'groups.computers.bots.add') {
      const req = (params as { request: GroupComputerCalls['groups.computers.bots.add'][0]['request'] }).request
      calls.push(req)
      return { state: 'added', botId: 'f'.repeat(32), opId: req.opId, node: NODE_B, computer: 'AGIbook' } as never
    }
    throw new Error(method)
  })

  await until(() => expect(document.body.querySelector('[aria-label="Your bot"]')).toBeTruthy())
  await act(async () => document.body.querySelector<HTMLElement>('[aria-label="Your bot"]')!.click())
  const pip = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('Pip'))
  await until(() => expect(pip()?.getAttribute('aria-disabled')).not.toBe('true'))
  await act(async () => pip()!.click())
  await until(() =>
    expect(dialog()?.textContent).toContain(
      'Pip can’t answer in Groups: its model runs only on AGIbook. Pick a cloud model for it in its settings to have it answer here.'
    )
  )
  await press('Add Pip')
  await until(() => expect(dialog()).toBeNull())
  expect(calls).toHaveLength(1)
})
