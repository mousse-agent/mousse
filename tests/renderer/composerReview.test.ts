import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REVIEW_PROMPT, parseAskDraft, sendComposerReview, type ComposerReviewTarget } from '../../src/renderer/lib/composerReview'
import { collectReviewModels, resetReviewTargetsForTest, reviewLimitAt, reviewPickOf, startedReviews, type ReviewInstanceInput } from '../../src/renderer/lib/modelReviewTargets'
import type { SubagentForkRequest, SubagentForkResult } from '../../src/shared/subagents'

/**
 * "ask <model> …" drafts and starting a direct review (issue #3456). Inputs that change the outcome:
 * - draft: opens with ask/have + exact model name, + `model:account`, + `@`, a prefix of a name, a non-model word,
 *   the verb later in the sentence
 * - fork answer: started, refused (usage limit, no folder for read-only), no answer at all
 * - target: anchored at a reply, with an excerpt, empty prompt, read-only turned off
 */

const NEON = { id: 'gemini-neon', label: 'Gemini Neon' }
const OPUS = { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' }
const INSTANCES: ReviewInstanceInput[] = [
  { instanceId: 'claude', driver: 'claude', label: 'Claude Code', status: 'ready', models: [OPUS] },
  { instanceId: 'antigravity', driver: 'antigravity', label: 'agy1', status: 'ready', models: [NEON] },
  { instanceId: 'antigravity-2', driver: 'antigravity', label: 'agy2', status: 'ready', models: [NEON] }
]
const models = () => collectReviewModels({ instances: INSTANCES })

beforeEach(() => resetReviewTargetsForTest())

describe('"ask <model> …" drafts', () => {
  const rows: Array<{ draft: string; pick: string | null; rest?: string }> = [
    { draft: 'ask neon to review this plan', pick: 'antigravity/gemini-neon', rest: 'review this plan' },
    { draft: 'Have @opus check the migration', pick: 'claude/claude-opus-5-5', rest: 'check the migration' },
    { draft: 'ask neon:agy2 whether this is safe', pick: 'antigravity-2/gemini-neon', rest: 'whether this is safe' },
    { draft: 'ask neon', pick: 'antigravity/gemini-neon', rest: '' },
    { draft: 'ask him to review this', pick: null },
    { draft: 'ask ne to review this', pick: null },
    { draft: 'please ask neon to review this', pick: null },
    { draft: 'ask neon:agy9 to look', pick: null }
  ]
  for (const row of rows) {
    it(`${JSON.stringify(row.draft)} → ${row.pick ?? 'no offer'}`, () => {
      const parsed = parseAskDraft(row.draft, models())
      expect(parsed ? `${parsed.pick.instanceId}/${parsed.pick.model}` : null).toBe(row.pick)
      if (row.rest !== undefined) expect(parsed?.rest).toBe(row.rest)
    })
  }
})

function target(extra: Partial<ComposerReviewTarget> = {}): ComposerReviewTarget {
  return { instanceId: 'antigravity-2', model: NEON.id, modelLabel: 'Gemini Neon', accountLabel: 'agy2', ...extra }
}

function forkAnswering(...answers: Array<SubagentForkResult | Error>) {
  const requests: SubagentForkRequest[] = []
  const fork = vi.fn(async (request: SubagentForkRequest) => {
    requests.push(request)
    const answer = answers.shift()
    if (!answer) throw new Error('unexpected fork call')
    if (answer instanceof Error) throw answer
    return answer
  })
  return { fork, requests }
}

const STARTED: SubagentForkResult = {
  started: true,
  delegationId: 'direct-fork:1',
  childThreadId: 'child-1',
  childRunId: 'run-1',
  title: 'Gemini Neon review',
  forkedFrom: { origin: 'direct', sourceThreadId: 'thread-1', sourceRunOrdinal: 2, headEntryId: 'm-9', instanceId: 'antigravity-2', model: NEON.id, readOnly: true, forkedAt: '2026-12-19T00:00:00Z' }
}

describe('starting a review', () => {
  it('forks on exactly the chosen account and model, anchored at the reply with the excerpt, read-only', async () => {
    const { fork, requests } = forkAnswering(STARTED)
    const outcome = await sendComposerReview({
      threadId: 'thread-1',
      prompt: '  is the cache key right?  ',
      target: target({ anchor: { messageId: 'm-9', text: 'Done.' }, excerpt: { text: 'cacheKey = user.id', messageId: 'm-9' } }),
      fork,
      newRequestId: () => 'req-1'
    })
    expect(outcome).toEqual({ started: true, childThreadId: 'child-1' })
    expect(requests).toEqual([{
      threadId: 'thread-1',
      prompt: 'is the cache key right?',
      instanceId: 'antigravity-2',
      model: NEON.id,
      headEntryId: 'm-9',
      excerpt: { text: 'cacheKey = user.id', messageId: 'm-9' },
      readOnly: true,
      clientRequestId: 'req-1'
    }])
  })

  it('asks for a review when nothing was typed', async () => {
    const { fork, requests } = forkAnswering(STARTED)
    await sendComposerReview({ threadId: 'thread-1', prompt: ' ', target: target(), fork })
    expect(requests[0]!.prompt).toBe(DEFAULT_REVIEW_PROMPT)
  })

  it('a review started ranks its model with the recent ones', async () => {
    const { fork } = forkAnswering(STARTED)
    await sendComposerReview({ threadId: 'thread-1', prompt: 'look', target: target(), fork, now: () => 1_000 })
    const ranked = collectReviewModels({ instances: INSTANCES, uses: startedReviews() })
    expect(ranked[0]).toMatchObject({ model: NEON.id, rank: 'recent' })
    expect(reviewPickOf({ model: ranked[0]! }).instanceId).toBe('antigravity-2')
  })

  it('a usage limit refusal stays on the target: no other account is tried, and the account reads limited from then on', async () => {
    const { fork, requests } = forkAnswering({ started: false, code: 'usage_limited', message: 'antigravity-2 is at its usage limit for gemini-neon until 2099-01-01T10:00:00Z. Nothing was started; choose another model or account, or wait.' })
    const outcome = await sendComposerReview({ threadId: 'thread-1', prompt: 'look', target: target(), fork, now: () => 1_000 })
    expect(fork).toHaveBeenCalledTimes(1)
    expect(outcome.started).toBe(false)
    if (outcome.started) return
    expect(outcome.target).toMatchObject({ instanceId: 'antigravity-2', model: NEON.id, refusal: { code: 'usage_limited', remedy: 'switch_account' } })
    expect(outcome.target.refusal?.message).toContain('usage limit')
    expect(requests[0]!.instanceId).toBe('antigravity-2')
    const neon = collectReviewModels({ instances: INSTANCES, limit: reviewLimitAt(1_000) }).find((model) => model.model === NEON.id)!
    expect(neon.accounts.find((account) => account.instanceId === 'antigravity-2')?.status).toBe('limited')
    expect(reviewPickOf({ model: neon }).instanceId).toBe('antigravity')
  })

  it('a thread with no folder offers running without read-only, which the next try sends', async () => {
    const { fork, requests } = forkAnswering(
      { started: false, code: 'read_only_needs_folder', message: 'This thread has no folder, so a read-only review could not be held read-only here.' },
      STARTED
    )
    const first = await sendComposerReview({ threadId: 'thread-1', prompt: 'look', target: target(), fork })
    expect(first.started).toBe(false)
    if (first.started) return
    expect(first.target.refusal?.remedy).toBe('without_read_only')
    const { refusal: _refusal, ...rest } = first.target
    await sendComposerReview({ threadId: 'thread-1', prompt: 'look', target: { ...rest, readOnly: false }, fork })
    expect(requests.map((request) => request.readOnly)).toEqual([true, false])
  })

  it('a try that got no answer is retried with the same request id; one refused for certain is not', async () => {
    const ids = ['req-1', 'req-2', 'req-3']
    const newRequestId = () => ids.shift()!
    const { fork, requests } = forkAnswering(
      new Error('The service did not answer.'),
      { started: false, code: 'model_not_offered', message: 'Not offered.' },
      STARTED
    )
    const lost = await sendComposerReview({ threadId: 'thread-1', prompt: 'look', target: target(), fork, newRequestId })
    if (lost.started) throw new Error('should not start')
    expect(lost.target.refusal?.code).toBe('not_sent')
    const refused = await sendComposerReview({ threadId: 'thread-1', prompt: 'look', target: lost.target, fork, newRequestId })
    if (refused.started) throw new Error('should not start')
    await sendComposerReview({ threadId: 'thread-1', prompt: 'look', target: refused.target, fork, newRequestId })
    expect(requests.map((request) => request.clientRequestId)).toEqual(['req-1', 'req-1', 'req-2'])
  })
})
