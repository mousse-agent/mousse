import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { GROUP_BOT_BINDING_METHODS, GROUP_BOT_METHODS, GROUP_BOT_RUNNER_METHODS, GROUP_CHAT_METHODS, GROUP_EDIT_METHODS, type GroupBotPresence } from '../../../src/shared/groups'
import { BotBindings } from '../../../src/mms/groups/bots/bindings'
import { registerGroupBotBindings, registerGroupCapabilities, registerGroupMethods } from '../../../src/mms/groups/registerMethods'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'
import { PLATFORM_REQUEST_METHODS } from '../../../src/main/ipc/registerGuiIpc'

const groupId = 'a'.repeat(32)
const botId = 'b'.repeat(32)
const memberId = 'e'.repeat(32)
const binding = { groupId, botId, mousseBotId: 'bot-1', allowed: [memberId] }
const local = (clientType = 'gui') => ({
  connection: { id: 'w', clientType, capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'one', epoch: 1 } }
})

function setup(note?: () => Promise<void>, presence?: () => GroupBotPresence[]) {
  const dir = mkdtempSync(join(tmpdir(), 'bot-bindings-'))
  const bindings = new BotBindings(join(dir, 'bot-bindings.json'))
  const groups = { call: vi.fn(async () => ({ groupId, bots: [{ botId, name: 'Helper' }] })) }
  const localBots = vi.fn((id: string) => id === 'bot-1')
  const domains = new DomainHandlerRegistry()
  registerGroupBotBindings(domains, async () => ({ bindings, groups: groups as never, localBot: localBots, ...(note ? { note } : {}), presence }))
  return { dir, bindings, groups, domains, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('Group bot bindings', () => {
  it('binds a Group bot this profile runs to one of its own bots, and keeps it across restarts', async () => {
    const t = setup()
    try {
      const changed = vi.fn()
      t.bindings.onChange(changed)
      await expect(t.domains.dispatch(local() as never, 'groups.bots.bindings.set', binding)).resolves.toEqual({ binding })
      expect(changed).toHaveBeenCalledTimes(1)
      expect(new BotBindings(join(t.dir, 'bot-bindings.json')).list()).toEqual([binding])
      await expect(t.domains.dispatch(local() as never, 'groups.bots.bindings.list', {})).resolves.toEqual({ bindings: [binding] })
      await t.domains.dispatch(local() as never, 'groups.bots.bindings.remove', { groupId, botId })
      expect(t.bindings.list()).toEqual([])
      expect(JSON.parse(readFileSync(join(t.dir, 'bot-bindings.json'), 'utf8'))).toEqual({ v: 1, bindings: [] })
    } finally {
      t.cleanup()
    }
  })

  it('says which bound bots can be reached, to a local window only', async () => {
    const presence = [{ groupId, botId, online: true }]
    const t = setup(undefined, () => presence)
    try {
      await expect(t.domains.dispatch(local() as never, 'groups.bots.bindings.list', {})).resolves.toEqual({ bindings: [], presence })
      await expect(t.domains.dispatch(local('bridge') as never, 'groups.bots.bindings.list', {})).rejects.toMatchObject({ code: 'access_denied' })
    } finally {
      t.cleanup()
    }
  })

  it('binds a new bot only once its channels are noted, and changes who may mention it without waiting for that', async () => {
    let readable = false
    const t = setup(async () => {
      if (!readable) throw Object.assign(new Error('full'), { code: 'busy' })
    })
    try {
      const set = (allowed: string[]) => t.domains.dispatch(local() as never, 'groups.bots.bindings.set', { ...binding, allowed })
      // The window offers Check again for this code; nothing is bound meanwhile.
      await expect(set([memberId])).rejects.toMatchObject({ code: 'unavailable' })
      expect(t.bindings.list()).toEqual([])
      readable = true
      await set([memberId])
      readable = false
      const everyone = Array.from({ length: 300 }, (_, n) => n.toString(16).padStart(32, '0'))
      await set(everyone)
      expect(t.bindings.list()).toEqual([{ ...binding, allowed: everyone }])
      await set([])
      expect(t.bindings.list()).toEqual([{ ...binding, allowed: [] }])
    } finally {
      t.cleanup()
    }
  })

  it('refuses a Group bot this profile does not run, a bot of another computer, and anything but a local window', async () => {
    const t = setup()
    try {
      await expect(
        t.domains.dispatch(local() as never, 'groups.bots.bindings.set', { ...binding, botId: 'f'.repeat(32) })
      ).rejects.toMatchObject({ code: 'access_denied' })
      await expect(
        t.domains.dispatch(local() as never, 'groups.bots.bindings.set', { ...binding, mousseBotId: 'elsewhere' })
      ).rejects.toMatchObject({ code: 'access_denied' })
      await expect(
        t.domains.dispatch(local() as never, 'groups.bots.bindings.set', { ...binding, allowed: ['nope'] })
      ).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(t.domains.dispatch(local('bridge') as never, 'groups.bots.bindings.list', {})).rejects.toMatchObject({
        code: 'access_denied'
      })
      expect(t.bindings.list()).toEqual([])
    } finally {
      t.cleanup()
    }
  })

  it('unbinds the bots of a Group its owner deleted or left, and of no other or one that only refused', async () => {
    const t = setup()
    try {
      const other = { ...binding, groupId: 'd'.repeat(32) }
      const groups = new GroupService('one', '', vi.fn(), () => undefined)
      const call = vi.spyOn(groups, 'call')
      registerGroupMethods(t.domains, async () => groups, undefined, (_profile, id) => t.bindings.leave(id))
      const edit = { groupId, opId: 'op-1', expectedRevision: '3' }
      for (const method of ['groups.delete', 'groups.leave'] as const) {
        t.bindings.set(binding)
        t.bindings.set(other)
        call.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'access_denied' }))
        await expect(t.domains.dispatch(local() as never, method, edit)).rejects.toMatchObject({ code: 'access_denied' })
        expect(t.bindings.list()).toEqual([binding, other])
        call.mockResolvedValueOnce({ revision: '4' })
        await expect(t.domains.dispatch(local() as never, method, edit)).resolves.toEqual({ revision: '4' })
        expect(t.bindings.list()).toEqual([other])
      }
    } finally {
      t.cleanup()
    }
  })

  it('offers windows the binding methods, and never the runner-only bot ops', async () => {
    for (const method of GROUP_BOT_BINDING_METHODS) expect(PLATFORM_REQUEST_METHODS.has(method as never), method).toBe(true)
    for (const method of GROUP_BOT_RUNNER_METHODS) expect(PLATFORM_REQUEST_METHODS.has(method as never), method).toBe(false)
    const domains = new DomainHandlerRegistry()
    const groups = new GroupService('one', '', vi.fn(), () => undefined, () => true, () => true)
    vi.spyOn(groups, 'capabilities').mockResolvedValue([...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS, ...GROUP_BOT_METHODS])
    registerGroupCapabilities(domains, async () => groups)
    const offered = (await domains.dispatch(local() as never, 'groups.capabilities', {})) as { capabilities: string[] }
    for (const method of GROUP_BOT_RUNNER_METHODS) expect(offered.capabilities).not.toContain(method)
    expect(offered.capabilities).toContain('groups.bots.register')
    expect(offered.capabilities).toContain('groups.bots.remove')
  })
})

describe('removing your own bot', () => {
  it('forwards only for a bot this profile runs, then forgets its binding', async () => {
    const t = setup()
    try {
      await t.domains.dispatch(local() as never, 'groups.bots.bindings.set', binding)
      const removal = { groupId, opId: 'rm-1', expectedRevision: '4', botId }
      t.groups.call.mockImplementation((async (method: string) =>
        method === 'groups.bots.list' ? { groupId, bots: [{ botId, name: 'Helper' }] } : { revision: '5' }) as never)
      await expect(t.domains.dispatch(local() as never, 'groups.bots.own.remove', removal)).resolves.toEqual({ revision: '5' })
      expect(t.groups.call).toHaveBeenCalledWith('groups.bots.remove', removal)
      expect(t.bindings.list()).toEqual([])
      // Someone else's bot: never forwarded from this path (moderators use their own flow).
      t.groups.call.mockClear()
      await expect(
        t.domains.dispatch(local() as never, 'groups.bots.own.remove', { ...removal, botId: 'f'.repeat(32) })
      ).rejects.toMatchObject({ code: 'access_denied' })
      expect(t.groups.call).not.toHaveBeenCalledWith('groups.bots.remove', expect.anything())
      expect(PLATFORM_REQUEST_METHODS.has('groups.bots.own.remove' as never)).toBe(true)
    } finally {
      t.cleanup()
    }
  })
})
