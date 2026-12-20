// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GroupsAdapter } from '../../src/shared/groups'
import { atlas } from '../fixtures/groups/atlas'
import { useGroupsStore } from '../../src/renderer/stores/groupsStore'
import { GroupWorkspace } from '../../src/renderer/components/groups/GroupWorkspace'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PUBKEY = '04' + 'a'.repeat(128)
const BOT_ID = 'b'.repeat(32)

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
})

const typeInput = async (label: string, value: string) => {
  const input = document.body.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
  if (!input) throw new Error(`Missing input ${label}`)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const clickButton = async (label: string) => {
  const btn = [...document.body.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label
  )
  if (!btn) throw new Error(`Missing button ${label}`)
  await act(async () => btn.click())
}

describe('GroupMemberBotApproval UI', () => {
  it('hides cross-member bot controls when capabilities are absent', async () => {
    const api = atlas()
    useGroupsStore.getState().activate('p1')
    await act(async () => {
      await useGroupsStore.getState().connect('p1', api)
      await useGroupsStore.getState().open('atlas', undefined, 'group')
      root.render(createElement(GroupWorkspace))
    })
    expect(document.body.textContent).not.toContain("Add a member's bot")
    expect(document.body.textContent).not.toContain('Approve bot')
  })

  it('lets a moderator register a member bot and an owner prepare and approve it', async () => {
    const base = atlas()
    const prepare = vi.fn(
      async ({ groupId, name }: { groupId: string; opId: string; name: string }) => ({
        groupId,
        name,
        publicKey: PUBKEY
      })
    )
    const register = vi.fn(async () => ({ revision: '4', botId: BOT_ID }))
    const approve = vi.fn(async () => ({ revision: '5' }))
    const pending = vi.fn(async ({ groupId }: { groupId: string }) => ({
      groupId,
      bots: [{ botId: BOT_ID, name: 'AdaBot', ownerMemberId: 'jo' }]
    }))
    const status = vi.fn(async () => {
      throw Object.assign(new Error(), { code: 'unknown_operation' })
    })
    const port: GroupsAdapter = {
      ...base,
      'groups.commands.status': status,
      'groups.bots.prepare': prepare,
      'groups.bots.register': register,
      'groups.bots.approve': approve,
      'groups.bots.pending': pending
    }

    useGroupsStore.getState().activate('p2')
    await act(async () => {
      await useGroupsStore.getState().connect('p2', port)
      await useGroupsStore.getState().open('atlas', undefined, 'group')
      root.render(createElement(GroupWorkspace))
    })

    expect(document.body.textContent).toContain("Add a member's bot")
    expect(document.body.textContent).toContain('Approve bot')
    expect(pending).toHaveBeenCalledWith({ groupId: 'atlas' })

    // Moderator registers a bot for another member.
    await typeInput('Member bot name', 'AdaBot')
    await typeInput('Member bot public key', PUBKEY)
    await clickButton("Register member's bot")
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0][0]).toMatchObject({
      groupId: 'atlas',
      name: 'AdaBot',
      publicKey: PUBKEY
    })
    expect(register.mock.calls[0][0].ownerMemberId).not.toBe('ada')
    expect(register.mock.calls[0][0].opId).toMatch(/^[a-f0-9]{32}$/)
    expect(document.body.textContent).toContain(BOT_ID)

    // Owner generates a bot key and approves the pending bot.
    await typeInput('Offer bot name', 'AdaBot')
    await clickButton('Generate bot key')
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(prepare.mock.calls[0][0]).toMatchObject({ groupId: 'atlas', name: 'AdaBot' })
    expect(document.body.textContent).toContain(PUBKEY)

    await typeInput('Approve bot ID', BOT_ID)
    await clickButton('Approve bot')
    expect(approve).toHaveBeenCalledTimes(1)
    expect(approve.mock.calls[0][0]).toMatchObject({
      groupId: 'atlas',
      botId: BOT_ID,
      publicKey: PUBKEY
    })
    expect(document.body.textContent).toContain('Bot approved. This device is now its runner.')
  })

  it("offers Add a member's bot only to a client that advertises the cross-member ops", async () => {
    const base = atlas()
    const port: GroupsAdapter = {
      ...base,
      'groups.commands.status': vi.fn(async () => ({
        opId: 'x',
        state: 'committed',
        result: { revision: '1' }
      })) as never,
      'groups.bots.register': vi.fn(async () => ({ revision: '4', botId: BOT_ID }))
    }
    useGroupsStore.getState().activate('p2')
    await act(async () => {
      await useGroupsStore.getState().connect('p2', port)
      await useGroupsStore.getState().open('atlas', undefined, 'group')
      root.render(createElement(GroupWorkspace))
    })
    expect(useGroupsStore.getState().memberBots?.canRegisterFor ?? false).toBe(false)
    expect(document.body.textContent).not.toContain("Add a member's bot")
  })

  it('retries an unresolved write under the same opId', async () => {
    const base = atlas()
    const lost = () => Object.assign(new Error(), { code: 'unavailable' })
    const register = vi
      .fn()
      .mockRejectedValueOnce(lost())
      .mockResolvedValue({ revision: '4', botId: BOT_ID })
    const approve = vi.fn().mockRejectedValueOnce(lost()).mockResolvedValue({ revision: '5' })
    const prepare = vi
      .fn()
      .mockRejectedValueOnce(lost())
      .mockResolvedValue({ groupId: 'atlas', name: 'AdaBot', publicKey: PUBKEY })
    const unknown = () => Object.assign(new Error(), { code: 'unknown_operation' })
    // The first receipt lookup is unclear, so the write stays frozen; later ones say the child never saw it.
    const status = vi
      .fn()
      .mockRejectedValueOnce(lost())
      .mockRejectedValueOnce(lost())
      .mockRejectedValue(unknown())
    const port: GroupsAdapter = {
      ...base,
      'groups.commands.status': status,
      'groups.bots.prepare': prepare,
      'groups.bots.register': register,
      'groups.bots.approve': approve
    }
    useGroupsStore.getState().activate('p2')
    await act(async () => {
      await useGroupsStore.getState().connect('p2', port)
      await useGroupsStore.getState().open('atlas', undefined, 'group')
    })
    const bots = useGroupsStore.getState().memberBots!
    const view = useGroupsStore.getState().view!
    await expect(bots.prepare('atlas', 'AdaBot')).rejects.toBeTruthy()
    await bots.prepare('atlas', 'AdaBot')
    expect(prepare.mock.calls[1][0].opId).toBe(prepare.mock.calls[0][0].opId)
    await expect(bots.registerFor(view, 'jo', 'AdaBot', PUBKEY)).rejects.toBeTruthy()
    // A reconnect and a newer revision never change the unresolved request; its receipt is read before resending.
    await act(async () => {
      await useGroupsStore.getState().connect('p2', port)
      await useGroupsStore.getState().open('atlas', undefined, 'group')
    })
    await expect(
      useGroupsStore.getState().memberBots!.registerFor(view, 'jo', 'AdaBot', PUBKEY)
    ).rejects.toBeTruthy()
    expect(register).toHaveBeenCalledTimes(1)
    const statusCalls = status.mock.calls.length
    await useGroupsStore
      .getState()
      .memberBots!.registerFor(
        { ...view, group: { ...view.group, revision: '99' } },
        'jo',
        'AdaBot',
        PUBKEY
      )
    expect(status.mock.calls.length).toBeGreaterThan(statusCalls)
    expect(register.mock.calls[1][0]).toEqual(register.mock.calls[0][0])
    const again = useGroupsStore.getState().memberBots!
    await expect(again.approveBot(view, BOT_ID, PUBKEY)).rejects.toBeTruthy()
    await again.approveBot(view, BOT_ID, PUBKEY)
    expect(approve.mock.calls[1][0]).toEqual(approve.mock.calls[0][0])
  })
})
