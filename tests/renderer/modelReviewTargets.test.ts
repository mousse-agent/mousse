import { beforeEach, describe, expect, it } from 'vitest'
import {
  collectReviewModels,
  defaultReviewAccount,
  findReviewModel,
  markReviewLimited,
  matchReviewModels,
  resetReviewTargetsForTest,
  reviewLimitAt,
  reviewPickOf,
  type ReviewAccount,
  type ReviewInstanceInput
} from '../../src/renderer/lib/modelReviewTargets'

/**
 * Who a thread can be reviewed by (issue #3456). Inputs that change the outcome:
 * - favorites: none at all, one model, one account of a model
 * - use: a thread or review on a model and account, and when
 * - accounts per model: one, several of one agent, the same model id on another agent
 * - account state: ready, at a usage limit, signed out
 * - query: full name, short name, agent name, prefix, `model:account`, account alone, a word that names nothing
 */

const NEON = { id: 'gemini-neon', label: 'Gemini Neon' }
const FLASH = { id: 'gemini-flash', label: 'Gemini Flash' }
const OPUS = { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' }
const SONNET = { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' }
const SOL = { id: 'gpt-6.2-sol', label: 'GPT 6.2 Sol' }

function instances(overrides: Partial<Record<string, Partial<ReviewInstanceInput>>> = {}): ReviewInstanceInput[] {
  const base: ReviewInstanceInput[] = [
    { instanceId: 'claude', driver: 'claude', label: 'Claude Code', status: 'ready', models: [OPUS, SONNET] },
    { instanceId: 'codex', driver: 'codex', label: 'Codex', status: 'ready', models: [SOL] },
    { instanceId: 'antigravity', driver: 'antigravity', label: 'agy1', status: 'ready', models: [NEON, FLASH] },
    { instanceId: 'antigravity-2', driver: 'antigravity', label: 'agy2', status: 'ready', models: [NEON, FLASH] },
    { instanceId: 'antigravity-3', driver: 'antigravity', label: 'agy3', status: 'ready', models: [NEON] }
  ]
  return base.map((instance) => ({ ...instance, ...overrides[instance.instanceId] }))
}

const labels = (models: ReturnType<typeof collectReviewModels>) => models.map((model) => model.label)

beforeEach(() => resetReviewTargetsForTest())

describe('ranking', () => {
  it('lists every offered model with no favorites and no use, in the providers’ order', () => {
    const models = collectReviewModels({ instances: instances() })
    expect(labels(models)).toEqual(['Claude Opus 5.5', 'Claude Sonnet 5.5', 'GPT 6.2 Sol', 'Gemini Neon', 'Gemini Flash'])
    expect(models.every((model) => model.rank === 'catalog')).toBe(true)
  })

  it('puts favorites first, then models used in threads newest first, then the rest', () => {
    const models = collectReviewModels({
      instances: instances({ codex: { models: [{ ...SOL, favorite: true }] } }),
      uses: [
        { instanceId: 'claude', model: SONNET.id, at: 100 },
        { instanceId: 'antigravity-2', model: NEON.id, at: 200 }
      ]
    })
    expect(labels(models)).toEqual(['GPT 6.2 Sol', 'Gemini Neon', 'Claude Sonnet 5.5', 'Claude Opus 5.5', 'Gemini Flash'])
    expect(models.map((model) => model.rank)).toEqual(['favorite', 'recent', 'recent', 'catalog', 'catalog'])
  })

  it('leaves out an older model the agent no longer lists unless it was used', () => {
    const old = { id: 'claude-opus-4', label: 'Claude Opus 4', older: true }
    const withOld = instances({ claude: { models: [OPUS, old] } })
    expect(labels(collectReviewModels({ instances: withOld }))).not.toContain('Claude Opus 4')
    expect(labels(collectReviewModels({ instances: withOld, uses: [{ instanceId: 'claude', model: old.id, at: 1 }] }))).toContain('Claude Opus 4')
  })
})

describe('one row per model', () => {
  it('groups one model offered by several accounts of an agent into one row with each account', () => {
    const neon = collectReviewModels({ instances: instances() }).find((model) => model.model === NEON.id)!
    expect(neon.accounts.map((account) => account.label)).toEqual(['agy1', 'agy2', 'agy3'])
    expect(collectReviewModels({ instances: instances() }).filter((model) => model.model === NEON.id)).toHaveLength(1)
  })

  it('keeps the same model id on another agent as a row of its own', () => {
    const cursor: ReviewInstanceInput = { instanceId: 'cursor', driver: 'cursor', label: 'Cursor', status: 'ready', models: [OPUS] }
    const opus = collectReviewModels({ instances: [...instances(), cursor] }).filter((model) => model.model === OPUS.id)
    expect(opus.map((model) => model.accounts.map((account) => account.instanceId))).toEqual([['claude'], ['cursor']])
  })

  it('shows a usage limit on the account it applies to, until it resets', () => {
    markReviewLimited('antigravity', NEON.id, 5_000, 'Limit reached')
    const before = collectReviewModels({ instances: instances(), limit: reviewLimitAt(1_000) }).find((model) => model.model === NEON.id)!
    expect(before.accounts.map((account) => account.status)).toEqual(['limited', 'ready', 'ready'])
    const after = collectReviewModels({ instances: instances(), limit: reviewLimitAt(6_000) }).find((model) => model.model === NEON.id)!
    expect(after.accounts.map((account) => account.status)).toEqual(['ready', 'ready', 'ready'])
  })
})

describe('the account a model runs on', () => {
  const account = (label: string, status: ReviewAccount['status'], extra: Partial<ReviewAccount> = {}): ReviewAccount =>
    ({ instanceId: label, label, status, statusText: '', favorite: false, ...extra })

  const rows: Array<{ name: string; accounts: ReviewAccount[]; expected: string }> = [
    { name: 'the favorite account', accounts: [account('a', 'ready'), account('b', 'ready', { favorite: true })], expected: 'b' },
    {
      name: 'the most recently used ready account over a favorite at its limit',
      accounts: [account('a', 'limited', { favorite: true, lastUsedAt: 9 }), account('b', 'ready', { lastUsedAt: 1 }), account('c', 'ready', { lastUsedAt: 5 })],
      expected: 'c'
    },
    { name: 'the first ready account when none was used', accounts: [account('a', 'limited'), account('b', 'ready'), account('c', 'ready')], expected: 'b' },
    { name: 'never a signed-out account while one is ready', accounts: [account('a', 'signed_out', { lastUsedAt: 9 }), account('b', 'ready')], expected: 'b' },
    { name: 'the favorite among accounts none of which is ready', accounts: [account('a', 'limited'), account('b', 'signed_out', { favorite: true })], expected: 'b' }
  ]
  for (const row of rows) {
    it(`picks ${row.name}`, () => {
      expect(defaultReviewAccount(row.accounts).instanceId).toBe(row.expected)
    })
  }

  it('skips the limited account when a pick names the model alone', () => {
    markReviewLimited('antigravity', NEON.id, 10_000, 'Limit reached')
    const models = collectReviewModels({ instances: instances(), uses: [{ instanceId: 'antigravity', model: NEON.id, at: 50 }], limit: reviewLimitAt(1_000) })
    const pick = reviewPickOf({ model: models.find((model) => model.model === NEON.id)! })
    expect(pick).toEqual({ instanceId: 'antigravity-2', model: NEON.id, modelLabel: 'Gemini Neon', accountLabel: 'agy2' })
  })

  it('names no account beside a model only one account offers', () => {
    const models = collectReviewModels({ instances: instances() })
    expect(reviewPickOf({ model: models.find((model) => model.model === SOL.id)! }).accountLabel).toBeUndefined()
  })
})

describe('matching what is typed', () => {
  const models = collectReviewModels({ instances: instances() })
  const found = (query: string) => matchReviewModels(models, query).map((match) => `${match.model.label}${match.account ? `:${match.account.label}` : ''}`)

  const rows: Array<{ query: string; first: string }> = [
    { query: 'neon', first: 'Gemini Neon' },
    { query: 'Gemini Neon', first: 'Gemini Neon' },
    { query: 'opus', first: 'Claude Opus 5.5' },
    { query: 'sol', first: 'GPT 6.2 Sol' },
    { query: 'codex', first: 'GPT 6.2 Sol' },
    { query: 'sonnet', first: 'Claude Sonnet 5.5' },
    { query: 'son', first: 'Claude Sonnet 5.5' },
    { query: 'neon:agy3', first: 'Gemini Neon:agy3' },
    { query: 'neon:antigravity-2', first: 'Gemini Neon:agy2' },
    { query: 'agy2', first: 'Gemini Neon:agy2' }
  ]
  for (const row of rows) {
    it(`"${row.query}" finds ${row.first} first`, () => {
      expect(found(row.query)[0]).toBe(row.first)
    })
  }

  it('lists only the models an account offers when the query names the account', () => {
    expect(found('agy3')).toEqual(['Gemini Neon:agy3'])
  })

  it('finds nothing for a word that names no model or account', () => {
    expect(found('zebra')).toEqual([])
    expect(found('neon:agy9')).toEqual([])
  })

  it('takes only a whole short name or name for "ask <model>"', () => {
    expect(findReviewModel(models, 'neon')?.model.label).toBe('Gemini Neon')
    expect(findReviewModel(models, 'NEON:agy3')?.account?.instanceId).toBe('antigravity-3')
    expect(findReviewModel(models, 'ne')).toBeNull()
    expect(findReviewModel(models, 'him')).toBeNull()
    expect(findReviewModel(models, 'neon:agy9')).toBeNull()
  })
})
