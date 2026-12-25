import { afterEach, describe, expect, it } from 'vitest'
import { modeOnModel, offeredModes } from '../../src/renderer/components/ComposerPermissionPicker'
import { readComputerModels } from '../../src/renderer/lib/computerModels'
import { pickerProviders } from '../../src/renderer/lib/providerSnapshots'
import { remotePermissionMode } from '../../src/renderer/lib/remoteComputers'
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
    expect(remotePermissionMode('accept_edits', { defaultMode: 'full' })).toBe('accept_edits')
    expect(remotePermissionMode(undefined, { defaultMode: 'full' })).toBe('full')
    expect(remotePermissionMode(undefined, { defaultMode: 'ask' })).toBe('ask')
  })

  it('shows the strictest mode until that computer\'s rules are known, never a looser one than will run', () => {
    expect(remotePermissionMode(undefined, undefined)).toBe('ask')
    expect(remotePermissionMode('full', undefined)).toBe('full')
  })
})

describe('reading another computer\'s composer options', () => {
  afterEach(() => { delete (globalThis as { window?: unknown }).window })
  const answer = (value: unknown) => {
    ;(globalThis as { window?: unknown }).window = { mousse: { platformRequest: { request: async () => value } } }
  }

  it('carries the default mode, and nothing of a device\'s limit', async () => {
    answer({ providers: [], defaultModel: null, permission: { defaultMode: 'full', limit: 'accept_edits' } })
    expect((await readComputerModels('nod_a' as never)).permission).toEqual({ defaultMode: 'full' })
  })

  it('has none from a computer that predates them, or says something that is not a mode', async () => {
    answer({ providers: [], defaultModel: null })
    expect((await readComputerModels('nod_a' as never)).permission).toBeUndefined()
    answer({ providers: [], defaultModel: null, permission: { defaultMode: 'root' } })
    expect((await readComputerModels('nod_a' as never)).permission).toBeUndefined()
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
      instances: new ProviderInstanceService({ store: { read: () => ({ instances: { [driver]: { driver, enabled: true } } }), write: () => {} } })
    })
    running.push(harness)
    const sent = JSON.parse(JSON.stringify({ providers: await harness.llmProviders({ kind: 'device' }), defaultModel: null }))
    ;(globalThis as { window?: unknown }).window = { mousse: { platformRequest: { request: async () => sent } } }
    const [listing] = pickerProviders(undefined, (await readComputerModels(`nod_${driver}_${running.length}` as never)).providers)
    const agent = { caps: listing!.caps, limits: listing!.permissionLimits }
    return { sent, starts: modeOnModel(mode, listing), offered: offeredModes({ mode, settled: false, ...agent }), forks: offeredModes({ mode, settled: true, ...agent }) }
  }

  it('offers Auto on an agent there with an auto mode, and a chat there set to Auto starts in it', async () => {
    expect(await menu('claude', { ...CLAUDE_CODE_CAPS, autoPermissionMode: true }, undefined, 'auto'))
      .toMatchObject({ offered: ['ask', 'accept_edits', 'auto', 'full'], starts: 'auto' })
  })

  it('leaves Auto out on an agent there without one, or whose settings there turn it off', async () => {
    expect((await menu('claude', CLAUDE_CODE_CAPS)).offered).toEqual(['ask', 'accept_edits', 'full'])
    const off = { unavailable: { auto: CLAUDE_AUTO_MODE_DISABLED } }
    expect((await menu('claude', { ...CLAUDE_CODE_CAPS, autoPermissionMode: true }, off)).offered).toEqual(['ask', 'accept_edits', 'full'])
  })

  it('offers only what the agent has, and a chat set to a mode it lacks starts in the nearest stricter one, never a looser one', async () => {
    expect(await menu('codex', CODEX_CAPS, CODEX_PERMISSION_LIMITS)).toMatchObject({ offered: ['ask', 'full'], starts: 'ask' })
    expect(await menu('cursor', CURSOR_CAPS)).toMatchObject({ offered: ['full'], starts: 'accept_edits' })
  })

  it('offers a started thread the other modes to fork into', async () => {
    expect(await menu('claude', { ...CLAUDE_CODE_CAPS, autoPermissionMode: true }, undefined, 'ask'))
      .toMatchObject({ forks: ['accept_edits', 'auto', 'full'] })
  })

  it('sends only what the menu needs of what the agent can do', async () => {
    const { sent } = await menu('claude', { ...CLAUDE_CODE_CAPS, autoPermissionMode: true })
    expect(sent.providers[0].caps).toEqual({ toolControl: 'approval_only', autoPermissionMode: true })
    expect(sent.providers[0]).not.toHaveProperty('permissionLimits')
  })

  it('offers no Auto for a computer that does not say, as an older one does not', () => {
    const [listing] = pickerProviders(undefined, [{ id: 'claude-subscription', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'm', label: 'M' }] }])
    expect(offeredModes({ mode: 'accept_edits', settled: false, caps: listing!.caps, limits: listing!.permissionLimits })).toEqual(['ask', 'accept_edits', 'full'])
  })
})
