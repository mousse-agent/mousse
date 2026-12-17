import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { groupProfileProvisioned } from '../../../src/mms/groups/pipe'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { registerGroupMethods } from '../../../src/mms/groups/registerMethods'
import type { HostedGroups } from '../../../src/mms/groups/hosted/HostedGroups'
import { MousseMainService } from '../../../src/mms/MousseMainService'
import { ProviderAuthService } from '../../../src/mms/providers/ProviderAuthService'
import {
  DomainHandlerRegistry,
  type DomainConnectionContext
} from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'

function context(overrides: Partial<DomainConnectionContext> = {}): HandlerContext {
  return {
    connection: {
      id: 'local',
      clientType: 'gui',
      capabilities: new Set([CHAT_CAPABILITY]),
      binding: { profileId: 'one', epoch: 1 },
      ...overrides
    }
  } as HandlerContext
}

describe('Groups local dispatch', () => {
  it('registers only the named calls and checks authority before resolution', async () => {
    const domains = new DomainHandlerRegistry()
    const resolve = vi.fn(async () => new GroupService('other', '', vi.fn(), () => undefined))
    registerGroupMethods(domains, resolve)
    expect([...domains.methods()].sort()).toEqual([
      'groups.bots.list',
      'groups.bots.mentions',
      'groups.bots.pending',
      'groups.bots.register',
      'groups.bots.remove',
      'groups.bots.reply',
      'groups.bots.reply.status',
      'groups.channels.create',
      'groups.channels.info',
      'groups.channels.update',
      'groups.commands.status',
      'groups.history',
      'groups.info',
      'groups.invite',
      'groups.join',
      'groups.join.cancel',
      'groups.join.preview',
      'groups.join.status',
      'groups.list',
      'groups.open',
      'groups.pending.decide',
      'groups.pending.list',
      'groups.permissions',
      'groups.send'
    ])
    expect(domains.capabilities()).toEqual([CHAT_CAPABILITY])
    for (const [ctx, code] of [
      [context({ binding: undefined }), 'profile_binding_required'],
      [context({ capabilities: new Set() }), 'capability_required'],
      [context({ clientType: 'bridge' }), 'access_denied'],
      [context({ clientType: 'unknown' }), 'access_denied'],
      [{ ...context(), routedAgent: true }, 'access_denied'],
      [context({ lifetime: AbortSignal.abort() }), 'unavailable']
    ] as const) {
      await expect(domains.dispatch(ctx, 'groups.list', {})).rejects.toMatchObject({ code })
    }
    for (const params of [
      { profileId: 'one' },
      { path: 'other' },
      { op: 'hello' },
      { endpoint: 'other' },
      { key: 'other' },
      { cursor: null }
    ]) {
      await expect(domains.dispatch(context(), 'groups.list', params)).rejects.toMatchObject({
        code: 'invalid_params'
      })
    }
    expect(resolve).not.toHaveBeenCalled()
    await expect(
      domains.dispatch(context({ clientType: 'cli' }), 'groups.list', {})
    ).rejects.toMatchObject({ code: 'profile_mismatch' })
    expect(resolve).toHaveBeenCalledWith('one')
  })
  it('does not surface internal profile startup diagnostics', async () => {
    const domains = new DomainHandlerRegistry()
    registerGroupMethods(domains, async () => {
      throw Error('internal detail')
    })
    await expect(domains.dispatch(context(), 'groups.list', {})).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Group profile unavailable'
    })
  })
  it('does not start a child after the binding changes during resolution', async () => {
    const domains = new DomainHandlerRegistry()
    const start = vi.fn(() => undefined)
    const controller = new AbortController()
    registerGroupMethods(domains, async () => new GroupService('one', '', vi.fn(), start))
    const pending = domains.dispatch(context({ lifetime: controller.signal }), 'groups.list', {})
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    expect(start).not.toHaveBeenCalled()
  })
  it('resolves and disposes the admitted profile independently in MMS', async () => {
    const root = mkdtempSync(join(tmpdir(), 'groups-mms-'))
    const auth = vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    let main: MousseMainService | undefined
    try {
      main = await MousseMainService.create({
        homeDir: join(root, 'home'),
        repoRoot: root,
        requireOwnership: false,
        headless: true
      })
      const host = main.getInstallationHost()!
      const other = host.manager.create({ displayName: 'Studio', slug: 'studio' })
      const services = await main.getProfileServices(other.id)
      const dispose = vi.spyOn(services.groups, 'close')
      const defaultCall = vi.spyOn(main.groups, 'call')
      const otherCall = vi.spyOn(services.groups, 'call').mockResolvedValueOnce({ groups: [] })
      const ctx = context({ binding: { profileId: other.id, epoch: 1 } })
      await expect(main.domains.dispatch(ctx, 'groups.list', {})).resolves.toEqual({ groups: [] })
      expect(otherCall).toHaveBeenCalledOnce()
      expect(defaultCall).not.toHaveBeenCalled()
      await host.disposeProfile(other.id)
      expect(dispose).toHaveBeenCalledOnce()
      await expect(services.groups.call('groups.list', {})).rejects.toMatchObject({
        code: 'unavailable'
      })
    } finally {
      await main?.stop()
      auth.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  }, 30000)
})

describe('Groups list with Plus Spaces', () => {
  // A helper that serves Spaces and a profile with no hosted Groups yet.
  const hosted = {
    state: async () => ({ available: true, linked: false, recoveryScope: 's', displayName: 'Ana' }),
    list: () => [],
    owns: () => false
  } as unknown as HostedGroups
  const dispatch = (installed: boolean, home = '', provisioned?: (home: string) => boolean) => {
    const domains = new DomainHandlerRegistry()
    const start = vi.fn(() => undefined)
    const check = vi.fn(() => installed)
    const groups = new GroupService('one', home, vi.fn(), start, check, provisioned ?? (() => true))
    registerGroupMethods(domains, async () => groups, async () => hosted)
    return { list: () => domains.dispatch(context(), 'groups.list', {}), start, check }
  }

  it('marks each hosted Group in the merged list so a window gives it only hosted edits', async () => {
    const summary = { groupId: 'h'.repeat(32), name: 'Plus', revision: '1', myMemberId: 'm'.repeat(32), role: 'owner', membersCanAddChannels: false, membersCanInvite: false, channels: [] }
    const listed = { ...hosted, list: () => [summary] } as unknown as HostedGroups
    const domains = new DomainHandlerRegistry()
    registerGroupMethods(domains, async () => new GroupService('one', '', vi.fn(), () => undefined, () => false), async () => listed)
    expect(await domains.dispatch(context(), 'groups.list', {})).toEqual({ groups: [{ ...summary, hosted: true }] })
  })

  it('lists hosted Groups with no alert when this app has no chat Group client', async () => {
    const { list, start } = dispatch(false)
    expect(await list()).toEqual({ groups: [] })
    expect(start).not.toHaveBeenCalled()
  })

  it('lists hosted Groups with no alert and starts nothing when the profile has no chat profile', async () => {
    // Hosted Groups keep their own files in groups/; only groups/profile.json makes a chat profile.
    const home = mkdtempSync(join(tmpdir(), 'groups-home-'))
    try {
      mkdirSync(join(home, 'groups'))
      writeFileSync(join(home, 'groups', 'hosted.json'), '{}')
      const { list, start } = dispatch(true, home, groupProfileProvisioned)
      expect(await list()).toEqual({ groups: [] })
      expect(start).not.toHaveBeenCalled()
      writeFileSync(join(home, 'groups', 'profile.json'), '{}')
      expect(await list()).toEqual({ groups: [], chatUnavailable: true })
      expect(start).toHaveBeenCalled()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('marks the list when the installed chat Group client does not answer', async () => {
    const { list, start, check } = dispatch(true)
    expect(await list()).toEqual({ groups: [], chatUnavailable: true })
    // The alert comes only after the app found its client installed and that client failed.
    expect(check).toHaveBeenCalled()
    expect(start).toHaveBeenCalled()
  })
})
