/**
 * What `model_list` offers an agent is what the model picker offers a person (`pickerProviders`): entries switched on
 * in the scope, less locked ones (bot turns only), with their models less the hidden ones. An entry that cannot run
 * now is listed with the reason, so the agent can repeat it.
 */
import { describe, expect, it } from 'vitest'
import { botThreadModelChoice } from '../../src/mms/orchestrator/agentModelOptions'
import type { InstanceSnapshot } from '../../src/shared/harness/status'

const snapshot = (instanceId: string, patch: Record<string, unknown> = {}): InstanceSnapshot => ({
  instanceId,
  driver: 'pi',
  displayName: instanceId,
  builtIn: false,
  scope: { kind: 'device' },
  enabled: { device: true, effective: true, setBy: 'device' },
  install: { state: 'installed', canInstall: false },
  runs: { state: 'yes' },
  auth: { state: 'signed_in' },
  compatibility: { state: 'tested' },
  caps: { toolControl: 'exact' },
  checkedAt: '2026-11-13T00:00:00.000Z',
  models: {
    entries: [
      { id: 'shown', label: 'Shown', source: 'catalog', capabilities: { efforts: ['low', 'high'], defaultEffort: 'low' }, hidden: false, favorite: false },
      { id: 'hidden', label: 'Hidden', source: 'catalog', capabilities: { efforts: [] }, hidden: true, favorite: false }
    ]
  },
  ...patch
}) as unknown as InstanceSnapshot

describe('a bot Work pick for a new thread', () => {
  const pick = { instanceId: 'codex:work', model: 'shown', effort: 'high', credential: 'subscription', account: 'home-account' } as const
  const codex = (id: string) => snapshot(id, { driver: 'codex', auth: { state: 'signed_in', account: { id: 'target-account' } } })

  it('keeps a local pick on the account it was saved with', () => {
    expect(botThreadModelChoice([codex(pick.instanceId)], pick)).toBeUndefined()
  })
})
