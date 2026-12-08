/**
 * What `model_list` offers an agent is what the model picker offers a person (`pickerProviders`): entries switched on
 * in the scope, less locked ones (bot turns only), with their models less the hidden ones. An entry that cannot run
 * now is listed with the reason, so the agent can repeat it.
 */
import { describe, expect, it } from 'vitest'
import { agentModelEntries, botThreadModelChoice } from '../../src/mms/orchestrator/agentModelOptions'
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

describe('agentModelEntries', () => {
  it.each([
    ['an entry that can run', snapshot('ok'), { instanceId: 'ok', ready: true, subagents: true }],
    ['a signed-out entry, with why', snapshot('out', { auth: { state: 'signed_out' } }), { instanceId: 'out', ready: false, status: 'Not signed in' }],
    ['an expired sign-in', snapshot('old', { auth: { state: 'expired' } }), { instanceId: 'old', ready: false, status: 'Sign-in expired' }],
    ['an agent that approves tools itself: no subagents', snapshot('self', { caps: { toolControl: 'uncontrolled' } }), { instanceId: 'self', ready: true, subagents: false }]
  ])('lists %s', (_name, input, expected) => {
    const [entry] = agentModelEntries([input])
    expect(entry).toMatchObject(expected)
    // Hidden models are left out; levels come with each model.
    expect(entry!.models).toEqual([{ id: 'shown', name: 'Shown', efforts: ['low', 'high'], defaultEffort: 'low' }])
  })

  it.each([
    ['switched off in the scope', snapshot('off', { enabled: { device: false, effective: false, setBy: 'device' } })],
    ['locked to bot turns', snapshot('locked', { config: { profile: 'locked' } })]
  ])('leaves out an entry %s, as the picker does', (_name, input) => {
    expect(agentModelEntries([input])).toEqual([])
  })
})

describe('a bot Work pick for a new thread', () => {
  const pick = { instanceId: 'codex:work', model: 'shown', effort: 'high', credential: 'subscription', account: 'home-account' } as const
  const codex = (id: string) => snapshot(id, { driver: 'codex', auth: { state: 'signed_in', account: { id: 'target-account' } } })

  it('keeps a local pick on the account it was saved with', () => {
    expect(botThreadModelChoice([codex(pick.instanceId)], pick)).toBeUndefined()
  })

  it('prefers the same instance on a paired computer, then a single equivalent instance', () => {
    const other = codex('codex:other')
    const exact = codex(pick.instanceId)
    const remote = { driver: 'codex' } as const
    expect(botThreadModelChoice([other, exact], pick, remote)?.instanceId).toBe(exact.instanceId)
    expect(botThreadModelChoice([other], pick, remote)).toMatchObject({ instanceId: other.instanceId, model: 'shown', effort: 'high' })
    expect(botThreadModelChoice([other, codex('codex:third')], pick, remote)).toBeUndefined()
  })

  it('does not match a different provider listing the same model', () => {
    const remote = { driver: 'pi' } as const
    expect(botThreadModelChoice([snapshot('pi:anthropic')], { instanceId: 'pi:openai', model: 'shown' }, remote)).toBeUndefined()
  })
})
