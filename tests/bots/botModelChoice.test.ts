/**
 * Bot Phase 1 §5.6: the hidden model choice for a bot with no model picked. A standard model first, at its default
 * effort; subscriptions, then newer releases, win within a tier; a usage limit moves to the next candidate; a model the
 * owner named is used only while it is there.
 */
import { describe, expect, it } from 'vitest'
import { botModelCandidates } from '../../src/mms/bots/model/candidates'
import { chooseBotModel, nameMatch, type BotModelCandidate } from '../../src/mms/bots/model/chooseModel'
import type { BotRuntimeHold } from '../../src/mms/bots/seams'
import { bundledModelCatalog } from '../../src/mms/models/modelCatalog'
import { UsageLimitTracker } from '../../src/mms/models/usageLimits'
import { botModelTier, patternModelTier } from '../../src/shared/bots/personal/modelTiers'
import type { RunPolicy } from '../../src/shared/harness/types'
import type { ModelCatalog } from '../../src/shared/modelCatalog'
import { model as listedModel, snapshot } from '../providerSnapshotFixture'

const now = new Date('2026-11-07T10:00:00.000Z')
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

const claude = (model: string, tier: BotModelCandidate['tier'], released: string, names: string[] = []): BotModelCandidate => ({
  instanceId: 'claude:bots', model, efforts: EFFORTS, defaultEffort: 'medium', tier, credential: 'subscription', released, names
})
const pi = (model: string, tier: BotModelCandidate['tier']): BotModelCandidate => ({
  instanceId: 'pi:openai', model, efforts: ['minimal', 'low', 'medium', 'high'], defaultEffort: 'medium', tier, credential: 'api_key'
})

const CLAUDE = [
  claude('claude-opus-5-5', 'frontier', '2026-09-22', ['opus', 'claude opus 5.5', 'opus 5.5']),
  claude('claude-sonnet-5-5', 'standard', '2026-09-28', ['sonnet', 'claude sonnet 5.5', 'sonnet 5.5']),
  claude('claude-sonnet-4-6', 'standard', '2026-02-17', ['sonnet', 'sonnet 4.6']),
  claude('claude-haiku-5-5', 'small', '2026-10-07', ['haiku'])
]
const PI = [pi('gpt-5.1', 'standard'), pi('gpt-5.1-mini', 'small'), pi('gpt-5-pro', 'frontier')]
const BOTH = [...PI, ...CLAUDE]

describe('chooseBotModel', () => {
  it('a Claude subscription and a Pi OpenAI key: the subscription\'s newest standard model at its default effort', () => {
    expect(chooseBotModel({ mode: 'auto' }, BOTH, now)).toEqual({ selection: { instanceId: 'claude:bots', model: 'claude-sonnet-5-5', effort: 'medium' } })
  })

  it('after a usage limit on Claude, Pi is next; with every candidate limited, all_limited with the earliest reset', () => {
    const limited = BOTH.map((candidate) => (candidate.instanceId === 'claude:bots' ? { ...candidate, limitedUntil: '2026-11-07T14:00:00.000Z' } : candidate))
    expect(chooseBotModel({ mode: 'auto' }, limited, now)).toEqual({ selection: { instanceId: 'pi:openai', model: 'gpt-5.1', effort: 'medium' } })
    const all = limited.map((candidate) => (candidate.instanceId === 'pi:openai' ? { ...candidate, limitedUntil: '2026-11-07T12:00:00.000Z' } : candidate))
    expect(chooseBotModel({ mode: 'auto' }, all, now)).toEqual({ problem: 'all_limited', until: '2026-11-07T12:00:00.000Z', instanceId: 'pi:openai' })
    // A reset that passed counts for nothing.
    const passed = BOTH.map((candidate) => ({ ...candidate, limitedUntil: '2026-11-07T09:00:00.000Z' }))
    expect(chooseBotModel({ mode: 'auto' }, passed, now)).toMatchObject({ selection: { model: 'claude-sonnet-5-5' } })
  })

  it('frontier only when no standard model is ready, small after that, unknown last', () => {
    const [frontier, small, unknown] = [pi('anthropic/claude-opus-5', 'frontier'), claude('claude-haiku-5-5', 'small', '2026-10-07'), pi('local-thing', 'unknown')]
    expect(chooseBotModel({ mode: 'auto' }, [frontier, pi('deepseek/flash', 'standard')], now)).toMatchObject({ selection: { model: 'deepseek/flash' } })
    expect(chooseBotModel({ mode: 'auto' }, [unknown, small, frontier], now)).toMatchObject({ selection: { model: 'anthropic/claude-opus-5' } })
    expect(chooseBotModel({ mode: 'auto' }, [unknown, small], now)).toMatchObject({ selection: { model: 'claude-haiku-5-5' } })
    expect(chooseBotModel({ mode: 'auto' }, [unknown], now)).toMatchObject({ selection: { model: 'local-thing' } })
  })

  it('no candidates: no_provider', () => {
    expect(chooseBotModel({ mode: 'auto' }, [], now)).toEqual({ problem: 'no_provider' })
  })

  it('named: an exact name, a family word or an id; a model that is not there is named_unavailable', () => {
    expect(chooseBotModel({ mode: 'named', model: 'opus' }, BOTH, now)).toEqual({ selection: { instanceId: 'claude:bots', model: 'claude-opus-5-5', effort: 'medium' } })
    expect(chooseBotModel({ mode: 'named', model: 'Sonnet 4.6' }, BOTH, now)).toEqual({ selection: { instanceId: 'claude:bots', model: 'claude-sonnet-4-6', effort: 'medium' } })
    // A family word picks the newest of the family.
    expect(chooseBotModel({ mode: 'named', model: 'sonnet' }, BOTH, now)).toMatchObject({ selection: { model: 'claude-sonnet-5-5' } })
    expect(chooseBotModel({ mode: 'named', model: 'gpt-5-pro' }, BOTH, now)).toMatchObject({ selection: { model: 'gpt-5-pro' } })
    expect(chooseBotModel({ mode: 'named', model: 'grok' }, BOTH, now)).toEqual({ problem: 'named_unavailable' })
  })
})

describe('model tiers', () => {
  const catalog: ModelCatalog = {
    format: 1,
    revision: 2,
    models: [{ id: 'acme-ember-2', name: 'Acme Ember 2', short: 'Ember 2', maker: 'acme', tier: 'frontier', released: '2030-01-01', routes: { claude: { id: 'ember-2-route' } } }]
  }

  it('the catalog wins; the pattern table covers models outside it', () => {
    expect(botModelTier('acme-ember-2', catalog)).toBe('frontier')
    expect(botModelTier('ember-2-route', catalog)).toBe('frontier')
    expect(botModelTier('openai/gpt-5.1-mini', catalog)).toBe('small')
    expect(botModelTier('gpt-5.1', catalog)).toBe('standard')
    expect(botModelTier('gpt-5-pro', catalog)).toBe('frontier')
    expect(botModelTier('grok-4.1', catalog)).toBe('standard')
    expect(botModelTier('grok-4-mini', catalog)).toBe('small')
    expect(botModelTier('gemini-3-pro', catalog)).toBe('frontier')
    expect(botModelTier('gemini-3-flash', catalog)).toBe('standard')
    expect(botModelTier('gemini-3-flash-lite', catalog)).toBe('small')
    expect(botModelTier('opus[1m]', catalog)).toBe('frontier')
    expect(botModelTier('sonnet', catalog)).toBe('standard')
    expect(botModelTier('something-local', catalog)).toBe('unknown')
    expect(patternModelTier('haiku')).toBe('small')
  })

  it('Codex and Antigravity families: luna small, terra standard, sol and astra frontier; a Gemini flash stays standard unless the catalog says small', () => {
    expect(patternModelTier('gpt-6-luna')).toBe('small')
    expect(patternModelTier('gpt-6.1-terra')).toBe('standard')
    expect(patternModelTier('gpt-6.2-sol')).toBe('frontier')
    expect(patternModelTier('gpt-6.2-astra')).toBe('frontier')
    expect(patternModelTier('gemini-4-hydrogen')).toBe('standard')
    expect(patternModelTier('gemini-4-neon')).toBe('frontier')
    expect(botModelTier('gemini-3-flash', catalog)).toBe('standard')
    expect(patternModelTier('gemini-3.8-flash')).toBe('standard')
    expect(botModelTier('gemini-3.8-flash', bundledModelCatalog())).toBe('small')
    expect(botModelTier('gpt-6-luna', bundledModelCatalog())).toBe('small')
  })

  it('names match by exact words before family words', () => {
    expect(nameMatch('claude-opus-5-5', { model: 'claude-opus-5-5' })).toBe(2)
    expect(nameMatch('opus', { model: 'claude-opus-5-5' })).toBe(1)
    expect(nameMatch('Opus 5.5', { model: 'claude-opus-5-5', names: ['opus 5.5'] })).toBe(2)
    expect(nameMatch('gpt', { model: 'claude-opus-5-5' })).toBe(0)
  })
})

describe('a usage limit on one model', () => {
  const policy: RunPolicy = { origin: 'bot', approvals: 'grants', tools: { allow: ['read'] }, authority: { kind: 'bot', digest: 'd1' } }
  const hold: BotRuntimeHold = { canHoldBot: () => ({ ok: true }) } as unknown as BotRuntimeHold
  const models = [listedModel('gemini-4-neon', { capabilities: { efforts: [], images: false } }), listedModel('gemini-4-hydrogen', { capabilities: { efforts: [], images: false } })]

  it("skips that model alone: the entry's other models stay candidates, and the limit passes at its reset", () => {
    const limits = new UsageLimitTracker()
    limits.markModelLimited('antigravity', 'gemini-4-hydrogen', '2026-11-07T12:00:00.000Z')
    const candidates = botModelCandidates({
      snapshots: [snapshot({ instanceId: 'antigravity', driver: 'antigravity', auth: { credential: 'subscription' } })],
      models: () => models,
      hold,
      policy,
      catalog: bundledModelCatalog(),
      limitUntil: (instanceId, model) => limits.limitUntil(instanceId, model, now)
    })
    expect(candidates.map((candidate) => [candidate.model, candidate.limitedUntil])).toEqual([
      ['gemini-4-neon', undefined],
      ['gemini-4-hydrogen', '2026-11-07T12:00:00.000Z']
    ])
    expect(chooseBotModel({ mode: 'auto' }, candidates, now)).toMatchObject({ selection: { model: 'gemini-4-neon' } })
    expect(chooseBotModel({ mode: 'auto' }, candidates, new Date('2026-11-07T12:00:01.000Z'))).toMatchObject({ selection: { model: 'gemini-4-hydrogen' } })
  })
})
