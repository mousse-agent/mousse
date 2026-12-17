/**
 * Bot Phase 1 §5.6: the candidates a bot's model is chosen from, and the daemon's resolver. Only
 * ready instances whose runtime can hold the bot count: the owner's own entries (Claude Code, Codex,
 * Pi), never one added for bots. A usage limit is remembered until its reset.
 */
import { describe, expect, it } from 'vitest'
import { createBotModelResolver } from '../../src/mms/bots/model/BotModelResolver'
import { botModelCandidates } from '../../src/mms/bots/model/candidates'
import type { BotRuntimeHold } from '../../src/mms/bots/seams'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { InstanceModel, RunPolicy } from '../../src/shared/harness/types'
import type { ModelCatalog } from '../../src/shared/modelCatalog'

const policy: RunPolicy = { origin: 'bot', approvals: 'grants', tools: { allow: ['read', 'web_search'] }, authority: { kind: 'bot', digest: 'd1' } }

const catalog: ModelCatalog = {
  format: 1,
  revision: 2,
  models: [
    { id: 'acme-big-2', name: 'Acme Big 2', short: 'Big 2', maker: 'acme', family: 'big', tier: 'frontier', released: '2030-03-01', routes: { claude: { id: 'acme-big-2' } } },
    { id: 'acme-mid-2', name: 'Acme Mid 2', short: 'Mid 2', maker: 'acme', family: 'mid', tier: 'standard', released: '2030-02-01', routes: { claude: { id: 'acme-mid-2' } } }
  ]
}

function snapshot(instanceId: string, patch: { driver?: InstanceSnapshot['driver']; auth?: Partial<InstanceSnapshot['auth']>; enabled?: boolean; runs?: InstanceSnapshot['runs']['state'] } = {}): InstanceSnapshot {
  return {
    instanceId,
    driver: patch.driver ?? 'pi',
    displayName: instanceId,
    builtIn: false,
    scope: { kind: 'device' },
    enabled: { device: patch.enabled ?? true, effective: patch.enabled ?? true, setBy: 'device' },
    runs: { state: patch.runs ?? 'yes' },
    auth: { state: 'signed_in', ...patch.auth }
  } as unknown as InstanceSnapshot
}

const model = (id: string, patch: Partial<InstanceModel> = {}): InstanceModel => ({
  id, label: id, source: 'catalog', capabilities: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', images: false }, hidden: false, favorite: false, ...patch
})

const MODELS: Record<string, InstanceModel[]> = {
  'claude': [model('acme-big-2'), model('acme-mid-2'), model('acme-hidden', { hidden: true })],
  'pi:openai': [model('gpt-5.1'), model('gpt-5.1-mini')],
  codex: [model('default'), model('gpt-5.1-codex'), model('gpt-5.1-codex-mini')],
  'pi:off': [model('gpt-5.1')],
  'pi:out': [model('gpt-5.1')],
  'pi:refused': [model('gpt-5.1')]
}

const SNAPSHOTS = [
  snapshot('claude', { driver: 'claude', auth: { credential: 'subscription' } }),
  snapshot('pi:openai', { auth: { credential: 'api_key' } }),
  snapshot('codex', { driver: 'codex', auth: { credential: undefined } }),
  snapshot('pi:off', { enabled: false }),
  snapshot('pi:out', { auth: { state: 'signed_out' } }),
  snapshot('pi:refused')
]

const hold: BotRuntimeHold = {
  canHoldBot: (instanceId) => (instanceId === 'pi:refused'
    ? { ok: false, error: { code: 'policy_unenforceable', message: 'no gate', missing: ['toolControl'] } }
    : { ok: true })
}

describe('botModelCandidates', () => {
  it('a runtime that cannot hold the bot is never a candidate', () => {
    const candidates = botModelCandidates({ snapshots: SNAPSHOTS, models: (id) => MODELS[id] ?? [], hold, policy, catalog })
    expect(candidates.some((candidate) => candidate.instanceId === 'pi:refused')).toBe(false)
    const any = botModelCandidates({ snapshots: SNAPSHOTS, models: (id) => MODELS[id] ?? [], hold: { canHoldBot: () => ({ ok: true }) }, policy, catalog })
    expect(any.some((candidate) => candidate.instanceId === 'pi:refused')).toBe(true)
  })
})

describe('BotModelResolver', () => {
  let clock = new Date('2030-06-01T10:00:00.000Z')
  const resolver = (snapshots = SNAPSHOTS) => createBotModelResolver({ snapshots: async () => snapshots, models: (id) => MODELS[id] ?? [], hold, catalog: () => catalog, now: () => clock })

  it('reads the enabled instances\' policy facts again before the hold checks', async () => {
    // A locked entry holds the bot only on a fresh reading, as `canHoldBot` does with a stale one.
    const fresh = new Set<string>()
    const freshHold: BotRuntimeHold = { canHoldBot: (instanceId) => (fresh.has(instanceId) ? { ok: true } : { ok: false, error: { code: 'policy_unenforceable', message: 'stale', missing: ['toolControl'] } }) }
    const refreshed: string[] = []
    const chooser = createBotModelResolver({
      snapshots: async () => [snapshot('claude', { driver: 'claude', auth: { credential: 'subscription' } }), snapshot('pi:off', { enabled: false })],
      models: (id) => MODELS[id] ?? [],
      hold: freshHold,
      refresh: async (instanceId) => { refreshed.push(instanceId); fresh.add(instanceId) },
      catalog: () => catalog,
      now: () => clock
    })
    expect(await chooser.resolve({ botId: 'b1', pick: null, depth: 'normal', policy })).toMatchObject({ selection: { instanceId: 'claude' } })
    expect(refreshed).toEqual(['claude'])
  })
})
