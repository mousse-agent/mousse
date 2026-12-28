import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runDaemonForeground } from '../../../src/cli/commands/service'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { calendarSettings } from '../../../src/mms/groups/runtime/calendarSettings'
import type { CalendarInstallations } from '../../../src/mms/groups/runtime/calendarHost'
import { mcpConfigRevision } from '../../../src/mms/integrations/mcp/connectionKey'
import { runningService } from '../../../src/mms/ownership/MmsOwnerLease'
import * as codecs from '../../../src/mms/providers/secretCodec'
import type { McpServerConfig } from '../../../src/shared/integrations'

// Exercise the real daemon lease, protocol server, profile creation and disposal.
// No login is attempted. The synthetic vault fails the test if any credential is touched.
it('binds an approved Group installation only in the running owner profile and revokes it on daemon stop', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mousse-calendar-'))
  const exitCode = process.exitCode
  const stop = new AbortController()
  const approval = new AbortController()
  const bind = vi.spyOn(GroupService.prototype, 'setPersonalProfile')
  const provider: McpServerConfig = {
    id: 'managed', installationId: 'managed', name: 'Approved calendar', source: 'mousse',
    managed: true, profileId: 'isolated', scope: 'global', status: 'configured', transport: 'http',
    url: 'https://calendar.example.invalid/mcp', authMode: 'oauth'
  }
  provider.configRevision = mcpConfigRevision(provider)
  const groupId = '1'.repeat(32)
  const owner = '2'.repeat(64)
  const read = vi.fn<CalendarInstallations>()
  vi.stubEnv('MOUSSE_HOME', home)
  const running = runDaemonForeground({ homeDir: home, skipSignals: true, stopSignal: stop.signal,
    calendarInstallations: read, onLog: () => {} })
  try {
    await vi.waitFor(() => expect(runningService(home)?.endpoint).toBeTruthy(), { timeout: 60_000, interval: 50 })
    expect(read).not.toHaveBeenCalled()
    const groups = bind.mock.contexts[0] as GroupService
    const { calendarOwner } = bind.mock.calls[0][0]
    expect(calendarOwner).toBeTypeOf('function')
    const identity = { profileId: groups.profileId, groupId, owner, epoch: '3'.repeat(64),
      nativeProfile: '4'.repeat(32), memberId: '5'.repeat(32), stay: '6'.repeat(32) }
    const installed: NonNullable<ReturnType<CalendarInstallations>> = {
      profileId: identity.profileId, groupId, ownerId: owner, isolatedProfileId: 'isolated',
      lifetime: approval.signal, active: () => !approval.signal.aborted, servers: [provider],
      catalogue: [{ installationId: 'managed', issuer: 'https://issuer.example.invalid',
        calendars: [{ providerCalendarId: 'private-id', name: 'Owner only' }],
        tools: [{ kind: 'free_busy', toolName: 'availability' }] }]
    }
    expect(calendarOwner!({ ...identity, profileId: 'other' })).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
    expect(calendarOwner!(identity)).toBeUndefined()
    read.mockReturnValue(installed)
    const forbidden = vi.fn(() => { throw new Error('Unexpected credential access') })
    vi.spyOn(codecs, 'createSecretCodec').mockReturnValueOnce({
      canEncrypt: () => true, osProtected: () => true, encrypt: forbidden, decrypt: forbidden
    })
    const scope = calendarOwner!(identity)!
    expect(scope.isolatedProfileId).toBe('isolated')
    expect(scope.settings.get().integrations.mcp.enabledServers).toEqual(['managed'])
    const settings = calendarSettings(scope)!
    const list = () => settings.handlers['groups.tools.list']({ groupId })
    expect(await list()).toEqual({ providers: [{
      toolId: expect.stringMatching(/^[a-f0-9]{64}$/), name: 'Approved calendar', state: 'needs_sign_in'
    }] })
    expect(forbidden).not.toHaveBeenCalled()
    stop.abort()
    await running
    expect(scope.lifetime.aborted).toBe(true)
    await expect(list()).rejects.toThrow()
    expect(calendarOwner!(identity)).toBeUndefined()
  } finally {
    stop.abort()
    try { await running } finally {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      process.exitCode = exitCode
      rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    }
  }
}, 90_000)
