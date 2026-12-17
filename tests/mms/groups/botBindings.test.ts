import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { GROUP_BOT_METHODS, GROUP_BOT_WINDOW_METHODS, GROUP_CHAT_METHODS, GROUP_EDIT_METHODS } from '../../../src/shared/groups'
import { BotBindings } from '../../../src/mms/groups/bots/bindings'
import { registerGroupBotBindings, registerGroupCapabilities } from '../../../src/mms/groups/registerMethods'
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

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'bot-bindings-'))
  const bindings = new BotBindings(join(dir, 'bot-bindings.json'))
  const groups = { call: vi.fn(async () => ({ groupId, bots: [{ botId, name: 'Helper' }] })) }
  const localBots = vi.fn((id: string) => id === 'bot-1')
  const domains = new DomainHandlerRegistry()
  registerGroupBotBindings(domains, async () => ({ bindings, groups: groups as never, localBot: localBots }))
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

  it('offers windows registration, removal and the list, but never the bridge-only ops', async () => {
    expect(GROUP_BOT_WINDOW_METHODS).toEqual(['groups.bots.register', 'groups.bots.remove', 'groups.bots.list'])
    for (const method of [...GROUP_BOT_WINDOW_METHODS, 'groups.bots.bindings.list', 'groups.bots.bindings.set', 'groups.bots.bindings.remove'])
      expect(PLATFORM_REQUEST_METHODS.has(method as never), method).toBe(true)
    for (const method of ['groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status', 'groups.bots.pending'])
      expect(PLATFORM_REQUEST_METHODS.has(method as never), method).toBe(false)
    const domains = new DomainHandlerRegistry()
    const groups = new GroupService('one', '', vi.fn(), () => undefined, () => true, () => true)
    vi.spyOn(groups, 'capabilities').mockResolvedValue([...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS, ...GROUP_BOT_METHODS])
    registerGroupCapabilities(domains, async () => groups)
    const offered = (await domains.dispatch(local() as never, 'groups.capabilities', {})) as { capabilities: string[] }
    expect(offered.capabilities).toEqual([...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS, ...GROUP_BOT_WINDOW_METHODS])
  })
})
