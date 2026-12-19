import { beforeEach, describe, expect, it } from 'vitest'
import {
  collectReviewModels,
  defaultReviewAccount,
  findReviewModel,
  markReviewLimited,
  noteReviewEffort,
  matchReviewModels,
  nextReviewLimitEnd,
  noteUsageReading,
  resetReviewTargetsForTest,
  reviewInstancesFromSnapshots,
  reviewLimitAt,
  reviewPickOf,
  threadReviewUses,
  type ReviewAccount,
  type ReviewInstanceInput
} from '../../src/renderer/lib/modelReviewTargets'
import { model as snapshotModel, snapshot } from '../providerSnapshotFixture'

/**
 * Who a thread can be reviewed by (issue #3456). Inputs that change the outcome:
 * - favorites: none at all, one model, one account of a model
 * - use: a thread or review on a model and account, and when
 * - accounts per model: one, several of one agent, the same model id on another agent
 * - account state: ready, at a usage limit, signed out
 * - query: full name, short name, agent name, prefix, `model:account`, account alone, a word that names nothing
 * - provider entry: signed in, signed out, sign-in expired, not installed, broken, controlling no tools
 * - usage reading: account-wide 5-hour/weekly windows, Antigravity pool windows, none used up, empty, reset passed
 * - reasoning level: levels with a default, levels without one, none; a level picked before (still offered, not, on
 *   another account); a level typed (`opus:xh`, `neon:agy2:high`, a word that names no level)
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
  const models = collectReviewModels({
    instances: instances({
      claude: { models: [{ ...OPUS, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }, SONNET] },
      'antigravity-2': { models: [{ ...NEON, efforts: ['low', 'medium', 'high'] }, FLASH] }
    })
  })
  const found = (query: string) => matchReviewModels(models, query).map((match) => `${match.model.label}${match.account ? `:${match.account.label}` : ''}${match.effort ? `@${match.effort}` : ''}`)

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
    { query: 'agy2', first: 'Gemini Neon:agy2' },
    { query: 'opus:xh', first: 'Claude Opus 5.5@xhigh' },
    { query: 'opus:max', first: 'Claude Opus 5.5@max' },
    { query: 'neon:agy2:hi', first: 'Gemini Neon:agy2@high' }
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
    expect(found('sol:xh')).toEqual([])
    expect(found('neon:agy2:turbo')).toEqual([])
  })

  it('takes only a whole short name or name for "ask <model>"', () => {
    expect(findReviewModel(models, 'neon')?.model.label).toBe('Gemini Neon')
    expect(findReviewModel(models, 'NEON:agy3')?.account?.instanceId).toBe('antigravity-3')
    expect(findReviewModel(models, 'ne')).toBeNull()
    expect(findReviewModel(models, 'him')).toBeNull()
    expect(findReviewModel(models, 'neon:agy9')).toBeNull()
    expect(findReviewModel(models, 'opus:xhigh')?.effort).toBe('xhigh')
    expect(findReviewModel(models, 'opus:xh')).toBeNull()
  })
})

describe('the level a review runs at', () => {
  const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode']
  const withLevels = (defaultEffort?: string): ReviewInstanceInput[] => [
    { instanceId: 'claude', driver: 'claude', label: 'Claude Code', status: 'ready', models: [{ ...OPUS, efforts: LEVELS, ...(defaultEffort ? { defaultEffort } : {}) }] },
    { instanceId: 'claude-2', driver: 'claude', label: 'Claude work', status: 'ready', models: [{ ...OPUS, efforts: ['low', 'medium', 'high'] }] },
    { instanceId: 'codex', driver: 'codex', label: 'Codex', status: 'ready', models: [SOL] }
  ]
  const pickOn = (instanceId: string, defaultEffort?: string, typed?: string) => {
    const model = collectReviewModels({ instances: withLevels(defaultEffort) }).find((entry) => entry.accounts.some((account) => account.instanceId === instanceId))!
    const account = model.accounts.find((entry) => entry.instanceId === instanceId)!
    return reviewPickOf({ model, account, ...(typed ? { effort: typed } : {}) }).effort
  }
  const rows: Array<{ name: string; picked?: [string, string]; on?: string; defaultEffort?: string; typed?: string; effort: string | undefined }> = [
    { name: 'its default, with nothing picked before', defaultEffort: 'high', effort: 'high' },
    { name: 'none, with no default and nothing picked before (the agent runs its own)', effort: undefined },
    { name: 'the level picked before for this model and account', picked: ['claude', 'max'], defaultEffort: 'high', effort: 'max' },
    { name: 'its default, when the level picked before is one this account does not offer', picked: ['claude-2', 'max'], on: 'claude-2', effort: undefined },
    { name: 'its default, when the level was picked on another account', picked: ['claude-2', 'low'], defaultEffort: 'high', effort: 'high' },
    { name: 'a level typed, over one picked before', picked: ['claude', 'max'], typed: 'xhigh', effort: 'xhigh' },
    { name: 'none, on a model with no levels', on: 'codex', typed: 'high', effort: undefined }
  ]
  for (const row of rows) {
    it(`is ${row.name}`, () => {
      if (row.picked) noteReviewEffort(row.picked[0], OPUS.id, row.picked[1])
      expect(pickOn(row.on ?? 'claude', row.defaultEffort, row.typed)).toBe(row.effort)
    })
  }

  it('comes from what each entry reports for the model: its levels in order and its default', () => {
    const [instance] = reviewInstancesFromSnapshots([snapshot({ instanceId: 'claude', models: { entries: [snapshotModel(OPUS.id, { label: OPUS.label, capabilities: { efforts: LEVELS, defaultEffort: 'high', images: true } })], source: 'live' } })])
    const [model] = collectReviewModels({ instances: [instance!] })
    expect(model!.defaultAccount.efforts).toEqual(LEVELS)
    expect(model!.defaultAccount.defaultEffort).toBe('high')
    expect(reviewPickOf({ model: model! }).effort).toBe('high')
  })
})

describe('provider entries as accounts', () => {
  const statusOf = (overrides: Parameters<typeof snapshot>[0]) => {
    const [instance] = reviewInstancesFromSnapshots([snapshot({ ...overrides, models: { entries: [snapshotModel(OPUS.id)], source: 'live' } })])
    return instance ? `${instance.status}${instance.statusText ? ` · ${instance.statusText}` : ''}` : 'not listed'
  }
  const rows: Array<[string, Parameters<typeof snapshot>[0], string]> = [
    ['signed in', {}, 'ready'],
    ['signed out', { auth: { state: 'signed_out' } }, 'signed_out · Signed out'],
    ['sign-in expired', { auth: { state: 'expired' } }, 'signed_out · Sign-in expired'],
    ['not installed', { install: { state: 'not_installed', canInstall: false } }, 'unavailable · Not found'],
    ['broken install', { install: { state: 'broken', canInstall: false } }, 'unavailable · Install is broken'],
    ['controlling no tools', { caps: { toolControl: 'uncontrolled' } }, 'unavailable · Cannot hold its tools to read-only'],
    ['turned off', { enabled: { effective: false } }, 'not listed']
  ]
  for (const [name, overrides, expected] of rows) {
    it(`${name} → ${expected}`, () => {
      expect(statusOf(overrides)).toBe(expected)
    })
  }

  it('reviews on an entry that cannot hold a subagent read-only run isolated; on one that can, read-only', () => {
    const entries = { entries: [snapshotModel(OPUS.id, { label: OPUS.label })], source: 'live' as const }
    const pickOn = (childPolicy: 'enforced' | 'isolated_only') => {
      const [model] = collectReviewModels({ instances: reviewInstancesFromSnapshots([snapshot({ caps: { childPolicy }, models: entries })]) })
      return reviewPickOf({ model: model! }).isolated ?? false
    }
    expect(pickOn('isolated_only')).toBe(true)
    expect(pickOn('enforced')).toBe(false)
  })

  it('never picks an expired or not-installed account while a ready one offers the model', () => {
    const entries = { entries: [snapshotModel(NEON.id, { label: NEON.label })], source: 'live' as const }
    const models = collectReviewModels({
      instances: reviewInstancesFromSnapshots([
        snapshot({ instanceId: 'agy1', driver: 'antigravity', displayName: 'agy1', auth: { state: 'expired' }, models: entries }),
        snapshot({ instanceId: 'agy2', driver: 'antigravity', displayName: 'agy2', install: { state: 'not_installed', canInstall: false }, models: entries }),
        snapshot({ instanceId: 'agy3', driver: 'antigravity', displayName: 'agy3', models: entries })
      ])
    })
    expect(models[0]!.defaultAccount.instanceId).toBe('agy3')
  })
})

describe('usage readings', () => {
  const NOW = Date.parse('2026-12-19T10:00:00Z')
  const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString()
  const statuses = (now = NOW, list = instances()) => Object.fromEntries(
    collectReviewModels({ instances: list, limit: reviewLimitAt(now) }).flatMap((model) =>
      model.accounts.map((account) => [`${model.model}@${account.instanceId}`, account.status]))
  )

  it('an account-wide 5-hour or weekly window used up limits every model of the account until the longest resets', () => {
    noteUsageReading({ id: 'claude', instanceId: 'claude', windows: [
      { id: 'five_hour', label: '5-hour limit', remainingPercent: 0, resetsAt: at(60) },
      { id: 'seven_day', label: 'Weekly limit', remainingPercent: 0, resetsAt: at(600) }
    ] }, NOW)
    expect(statuses()[`${OPUS.id}@claude`]).toBe('limited')
    expect(statuses()[`${SONNET.id}@claude`]).toBe('limited')
    expect(statuses(NOW + 61 * 60_000)[`${OPUS.id}@claude`]).toBe('limited')
    expect(statuses(NOW + 601 * 60_000)[`${OPUS.id}@claude`]).toBe('ready')
  })

  it('an Antigravity pool used up limits only the models in that pool', () => {
    const ARGON = { id: 'gemini-4-argon', label: 'Gemini 4 Argon' }
    const HYDROGEN = { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' }
    const list = instances({ antigravity: { models: [NEON, HYDROGEN, ARGON, OPUS] } })
    const pool = (name: string, slug: string, remainingPercent: number) => ({ id: `${slug}:5h`, label: `${name} · 5-hour limit`, remainingPercent, resetsAt: at(60) })
    noteUsageReading({ id: 'antigravity', instanceId: 'antigravity', windows: [
      pool('Gemini Models', 'gemini-models', 0),
      pool('Claude and GPT models', 'claude-and-gpt-models', 50),
      pool('Gemini 4 Argon', 'gemini-4-argon', 40)
    ] }, NOW)
    const found = statuses(NOW, list)
    expect(found[`${NEON.id}@antigravity`]).toBe('limited')
    expect(found[`${HYDROGEN.id}@antigravity`]).toBe('limited')
    expect(found[`${ARGON.id}@antigravity`]).toBe('ready')
    expect(found[`${OPUS.id}@antigravity`]).toBe('ready')
    expect(found[`${NEON.id}@antigravity-2`]).toBe('ready')

    // A dedicated model pool running out (e.g. Gemini 4 Argon weekly) must not mark other Gemini models limited.
    noteUsageReading({ id: 'antigravity', instanceId: 'antigravity', windows: [
      pool('Gemini Models', 'gemini-models', 80),
      pool('Claude and GPT models', 'claude-and-gpt-models', 50),
      { id: 'gemini-4-argon:weekly', label: 'Gemini 4 Argon · Weekly limit', remainingPercent: 0, resetsAt: at(600) }
    ] }, NOW)
    const afterArgon = statuses(NOW, list)
    expect(afterArgon[`${ARGON.id}@antigravity`]).toBe('limited')
    expect(afterArgon[`${NEON.id}@antigravity`]).toBe('ready')
    expect(afterArgon[`${HYDROGEN.id}@antigravity`]).toBe('ready')
    expect(afterArgon[`${OPUS.id}@antigravity`]).toBe('ready')
  })

  it('a later reading with nothing used up clears what readings set, but not a refused review\'s limit; an empty one clears nothing', () => {
    noteUsageReading({ id: 'claude', instanceId: 'claude', windows: [{ id: 'five_hour', label: '5-hour limit', remainingPercent: 0, resetsAt: at(60) }] }, NOW)
    markReviewLimited('codex', SOL.id, NOW + 60 * 60_000, 'At its usage limit')
    noteUsageReading({ id: 'claude', instanceId: 'claude', windows: [] }, NOW)
    expect(statuses()[`${OPUS.id}@claude`]).toBe('limited')
    noteUsageReading({ id: 'claude', instanceId: 'claude', windows: [{ id: 'five_hour', label: '5-hour limit', remainingPercent: 30, resetsAt: at(60) }] }, NOW)
    noteUsageReading({ id: 'codex', instanceId: 'codex', windows: [{ id: 'five_hour', label: '5-hour limit', remainingPercent: 30, resetsAt: at(60) }] }, NOW)
    expect(statuses()[`${OPUS.id}@claude`]).toBe('ready')
    expect(statuses()[`${SOL.id}@codex`]).toBe('limited')
  })

  it('says when the next limit ends, so the list is worked out again then', () => {
    expect(nextReviewLimitEnd(NOW)).toBeUndefined()
    noteUsageReading({ id: 'claude', instanceId: 'claude', windows: [{ id: 'seven_day', label: 'Weekly limit', remainingPercent: 0, resetsAt: at(600) }] }, NOW)
    markReviewLimited('codex', SOL.id, NOW + 30 * 60_000, 'At its usage limit')
    expect(nextReviewLimitEnd(NOW)).toBe(NOW + 30 * 60_000)
    expect(nextReviewLimitEnd(NOW + 30 * 60_000)).toBe(NOW + 600 * 60_000)
    expect(nextReviewLimitEnd(NOW + 600 * 60_000)).toBeUndefined()
  })
})

describe('recent models from threads', () => {
  const thread = (model: string, updatedAt: string, instanceId = 'claude') => ({ modelOverride: { instanceId, model }, updatedAt })

  it('changes its key when a thread\'s model or last update changes, and only then', () => {
    const base = threadReviewUses([thread(OPUS.id, '2026-12-19T10:00:00Z'), thread(SOL.id, '2026-12-19T09:00:00Z', 'codex')]).key
    expect(threadReviewUses([thread(OPUS.id, '2026-12-19T10:00:00Z'), thread(SOL.id, '2026-12-19T09:00:00Z', 'codex')]).key).toBe(base)
    expect(threadReviewUses([thread(SONNET.id, '2026-12-19T10:00:00Z'), thread(SOL.id, '2026-12-19T09:00:00Z', 'codex')]).key).not.toBe(base)
    expect(threadReviewUses([thread(OPUS.id, '2026-12-19T11:00:00Z'), thread(SOL.id, '2026-12-19T09:00:00Z', 'codex')]).key).not.toBe(base)
  })
})
