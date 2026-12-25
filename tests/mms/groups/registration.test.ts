import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { groupProfileProvisioned } from '../../../src/mms/groups/pipe'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { registerGroupMethods } from '../../../src/mms/groups/registerMethods'
import type { HostedGroups } from '../../../src/mms/groups/hosted/HostedGroups'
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
      'groups.bots.approve',
      'groups.bots.list',
      'groups.bots.look',
      'groups.bots.mentions',
      'groups.bots.pending',
      'groups.bots.prepare',
      'groups.bots.register',
      'groups.bots.remove',
      'groups.bots.reply',
      'groups.bots.reply.status',
      'groups.channels.create',
      'groups.channels.info',
      'groups.channels.mute',
      'groups.channels.posting',
      'groups.channels.update',
      'groups.commands.status',
      'groups.confirm',
      'groups.connect',
      'groups.create',
      'groups.delete',
      'groups.devices',
      'groups.history',
      'groups.info',
      'groups.invite',
      'groups.join',
      'groups.join.cancel',
      'groups.join.preview',
      'groups.join.status',
      'groups.leave',
      'groups.list',
      'groups.open',
      'groups.pending.decide',
      'groups.pending.list',
      'groups.permissions',
      'groups.protect',
      'groups.reply.part',
      'groups.retention',
      'groups.send',
      'groups.status',
      'groups.transfer.accept',
      'groups.transfer.offer',
      'groups.transfer.pending',
      'groups.transfer.status'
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
})
