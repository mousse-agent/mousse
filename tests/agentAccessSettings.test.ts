import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../src/mms/settings/SettingsStore'
import { asSettingsPartial } from '../src/mms/protocol/validators'
import { normalizeAgentAccessSettings } from '../src/shared/settings'

describe('agent access settings (SPEC §15.1)', () => {
  it('drops the removed keys of an older profile, the approvals switch among them', () => {
    const older = { level: 'lineage', projectIds: ['p1'], projectsUnreadable: true, answerApprovals: true, remoteSubagents: true, computers: ['node-a'], fromOtherDevices: true }
    expect(normalizeAgentAccessSettings(older as never)).toEqual({ computerUse: true })
  })

  it('the settings protocol refuses a malformed agentAccess patch, and lets an older client send the removed keys', () => {
    expect(() => asSettingsPartial({ agentAccess: { level: 'read', projectIds: ['p1'], remoteSubagents: true, computers: ['node-a'], fromOtherDevices: 'yes', answerApprovals: false } })).not.toThrow()
    for (const bad of [{ computerUse: 'yes' }, { extra: 1 }])
      expect(() => asSettingsPartial({ agentAccess: bad }), JSON.stringify(bad)).toThrow(/agentAccess/)
    expect(() => asSettingsPartial({ agentAccess: 'manage' })).toThrow()
  })

  it('persists the switches through a configuration reload', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-agent-access-settings-'))
    try {
      const settings = new SettingsStore(MousseConfigStore.loadProfile(home))
      settings.set({ agentAccess: { computerUse: false } })
      const reloaded = new SettingsStore(MousseConfigStore.loadProfile(home))
      expect(reloaded.get().agentAccess).toEqual({ computerUse: false })
      reloaded.set({ agentAccess: { computerUse: true } })
      expect(new SettingsStore(MousseConfigStore.loadProfile(home)).get().agentAccess).toEqual({ computerUse: true })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
