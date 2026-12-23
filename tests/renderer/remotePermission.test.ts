import { afterEach, describe, expect, it } from 'vitest'
import { permissionChoice } from '../../src/renderer/components/ComposerPermissionPicker'
import { readComputerModels } from '../../src/renderer/lib/computerModels'
import { pickerProviders } from '../../src/renderer/lib/providerSnapshots'
import { remotePermissionCeiling, remotePermissionView } from '../../src/renderer/lib/remoteComputers'
import { CLAUDE_CODE_CAPS } from '../../src/mms/harness/drivers/claudeCode'
import { CODEX_CAPS, CODEX_PERMISSION_LIMITS } from '../../src/mms/harness/drivers/codex'
import { CURSOR_CAPS } from '../../src/mms/harness/drivers/cursor'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { CLAUDE_AUTO_MODE_DISABLED } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import type { ProviderAdapter } from '../../src/mms/harness/adapter'
import type { Harness } from '../../src/mms/harness/gateway'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import type { HarnessCaps } from '../../src/shared/harness/types'
import type { PermissionLimits, PermissionMode } from '../../src/shared/permissionMode'

describe('the permission mode a thread of another computer runs in', () => {
  it('is the thread\'s own mode, or that computer\'s default, never this computer\'s', () => {
    expect(remotePermissionView({ threadMode: 'accept_edits', permission: { defaultMode: 'full' } }).mode).toBe('accept_edits')
    expect(remotePermissionView({ permission: { defaultMode: 'full' } }).mode).toBe('full')
    expect(remotePermissionView({ permission: { defaultMode: 'ask' } }).mode).toBe('ask')
  })

  it('is capped by what that computer lets this device have, whichever way the other two point', () => {
    expect(remotePermissionView({ permission: { defaultMode: 'full', limit: 'accept_edits' } })).toEqual({ mode: 'accept_edits', limit: 'accept_edits' })
    expect(remotePermissionView({ threadMode: 'full', permission: { defaultMode: 'ask', limit: 'accept_edits' } }).mode).toBe('accept_edits')
    expect(remotePermissionView({ threadMode: 'ask', permission: { defaultMode: 'full', limit: 'full' } }).mode).toBe('ask')
  })

  it('shows the strictest mode until that computer\'s rules are known, never a looser one than will run', () => {
    expect(remotePermissionView({})).toEqual({ mode: 'ask' })
    expect(remotePermissionView({ threadMode: 'full' }).mode).toBe('full')
  })
})

describe('what the picker offers for a thread of another computer', () => {
  it('stops at the device limit and says whose limit it is', () => {
    const { ceiling, reason } = remotePermissionCeiling(undefined, 'accept_edits', 'Studio')
    expect(ceiling).toBe('accept_edits')
    expect(reason).toBe('Studio lets this device use Auto-accept edits at most. Raise the limit for this device on Studio, in Settings, Devices.')
  })

  it('keeps a subagent\'s stricter lineage ceiling, and offers everything when there is nothing to hold it down', () => {
    expect(remotePermissionCeiling('ask', 'accept_edits', 'Studio')).toEqual({ ceiling: 'ask' })
    expect(remotePermissionCeiling('full', 'accept_edits', 'Studio').ceiling).toBe('accept_edits')
    expect(remotePermissionCeiling(undefined, undefined, 'Studio')).toEqual({})
    expect(remotePermissionCeiling('ask', undefined, 'Studio')).toEqual({ ceiling: 'ask' })
  })
})

describe('reading another computer\'s composer options', () => {
  afterEach(() => { delete (globalThis as { window?: unknown }).window })
  const answer = (value: unknown) => {
    ;(globalThis as { window?: unknown }).window = { mousse: { platformRequest: { request: async () => value } } }
  }

  it('carries the default mode and the device limit', async () => {
    answer({ providers: [], defaultModel: null, permission: { defaultMode: 'full', limit: 'accept_edits' } })
    expect((await readComputerModels('nod_a' as never)).permission).toEqual({ defaultMode: 'full', limit: 'accept_edits' })
  })

  it('has none from a computer that predates them, or says something that is not a mode', async () => {
    answer({ providers: [], defaultModel: null })
    expect((await readComputerModels('nod_a' as never)).permission).toBeUndefined()
    answer({ providers: [], defaultModel: null, permission: { defaultMode: 'root', limit: 'ask' } })
    expect((await readComputerModels('nod_a' as never)).permission).toBeUndefined()
    answer({ providers: [], defaultModel: null, permission: { defaultMode: 'ask', limit: 'root' } })
    expect((await readComputerModels('nod_a' as never)).permission).toEqual({ defaultMode: 'ask' })
  })
})

describe('the modes the picker offers for an agent of another computer', () => {
  const running: Harness[] = []
  afterEach(() => {
    for (const harness of running.splice(0)) harness.stop()
    delete (globalThis as { window?: unknown }).window
  })

  /** What that computer's harness lists for one agent, read here as its composer options, then the menu for a thread in `mode`. */
  async function menu(driver: 'claude' | 'codex' | 'cursor', caps: HarnessCaps, limits?: PermissionLimits, mode: PermissionMode = 'accept_edits') {
    const { contextUsage: _derived, ...own } = caps
    const harness = testHarness({
      drivers: [adapterDriver({ driver, capabilities: caps } as unknown as ProviderAdapter, {
        ...own,
        runtime: {
          llmProvider: () => ({ id: driver, label: driver, models: [{ id: 'm', label: 'M' }] }),
          ...(limits ? { permissionLimits: () => limits } : {})
        }
      })],
      instances: new ProviderInstanceService({ store: { read: () => ({ instances: { [driver]: { driver, enabled: true } }, seedVersion: 1 }), write: () => {} } })
    })
    running.push(harness)
    const sent = JSON.parse(JSON.stringify({ providers: await harness.llmProviders({ kind: 'device' }), defaultModel: null }))
    ;(globalThis as { window?: unknown }).window = { mousse: { platformRequest: { request: async () => sent } } }
    const [listing] = pickerProviders(undefined, (await readComputerModels(`nod_${driver}_${running.length}` as never)).providers)
    return { sent, choice: permissionChoice({ mode, agent: listing!.label, caps: listing!.caps, limits: listing!.permissionLimits }) }
  }

  it('offers Auto on an agent there with an auto mode, and shows a thread there set to Auto as Auto', async () => {
    const { choice } = await menu('claude', { ...CLAUDE_CODE_CAPS, autoPermissionMode: true }, undefined, 'auto')
    expect(choice.offered).toEqual(['ask', 'accept_edits', 'auto', 'full'])
    expect(choice).toMatchObject({ selected: 'auto', shown: 'auto' })
  })

  it('leaves Auto out on an agent there without one, or whose settings there turn it off', async () => {
    expect((await menu('claude', CLAUDE_CODE_CAPS)).choice.offered).toEqual(['ask', 'accept_edits', 'full'])
    const off = { unavailable: { auto: CLAUDE_AUTO_MODE_DISABLED } }
    expect((await menu('claude', { ...CLAUDE_CODE_CAPS, autoPermissionMode: true }, off)).choice.offered).toEqual(['ask', 'accept_edits', 'full'])
  })

  it('says how an agent there runs a mode it cannot hold, as it does for an agent here', async () => {
    expect((await menu('codex', CODEX_CAPS, CODEX_PERMISSION_LIMITS)).choice)
      .toMatchObject({ offered: ['ask', 'accept_edits', 'full'], shown: 'ask', reason: CODEX_PERMISSION_LIMITS.unavailable!.accept_edits })
    expect((await menu('cursor', CURSOR_CAPS)).choice).toMatchObject({ offered: ['full'], approvesItself: true })
  })

  it('sends only what the menu needs of what the agent can do', async () => {
    const { sent } = await menu('claude', { ...CLAUDE_CODE_CAPS, autoPermissionMode: true })
    expect(sent.providers[0].caps).toEqual({ toolControl: 'approval_only', autoPermissionMode: true })
    expect(sent.providers[0]).not.toHaveProperty('permissionLimits')
  })

  it('offers no Auto for a computer that does not say, as an older one does not', () => {
    const [listing] = pickerProviders(undefined, [{ id: 'claude-subscription', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'm', label: 'M' }] }])
    expect(permissionChoice({ mode: 'accept_edits', agent: 'Claude Code', caps: listing!.caps, limits: listing!.permissionLimits }).offered).toEqual(['ask', 'accept_edits', 'full'])
  })
})
