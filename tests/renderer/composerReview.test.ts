import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  composerReviewTargetFor,
  DEFAULT_REVIEW_PROMPT,
  hasFinishedReply,
  parseAskDraft,
  pickComposerReviewTarget,
  resetComposerReviewTargetsForTest,
  reviewEligible,
  sendComposerReview,
  setComposerReviewTarget,
  type ComposerReviewTarget
} from '../../src/renderer/lib/composerReview'
import { REVIEW_CHIP_HEAD, plainReviewChips, stripReviewChips } from '../../src/renderer/lib/composerReviewChips'
import { collectReviewModels, resetReviewTargetsForTest, reviewLimitAt, reviewPickOf, startedReviews, type ReviewInstanceInput } from '../../src/renderer/lib/modelReviewTargets'
import type { SubagentForkRequest, SubagentForkResult } from '../../src/shared/subagents'

/**
 * "ask <model> …" drafts and starting a direct review (issue #3456). Inputs that change the outcome:
 * - draft: opens with ask/have + exact model name, + `model:account`, + `@`, a prefix of a name, a non-model word,
 *   the verb later in the sentence, a level after the name (offered, not offered), `model:level`
 * - the review chip in the prompt: alone, at the start, between words, at the end, twice
 * - fork answer: started, refused (usage limit, no folder for read-only), no answer at all
 * - target: anchored at a reply, with an excerpt, empty prompt, read-only turned off, on an agent that cannot be held
 *   read-only (isolated)
 */

const NEON = { id: 'gemini-neon', label: 'Gemini Neon' }
const OPUS = { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'], defaultEffort: 'high' }
const INSTANCES: ReviewInstanceInput[] = [
  { instanceId: 'claude', driver: 'claude', label: 'Claude Code', status: 'ready', models: [OPUS] },
  { instanceId: 'antigravity', driver: 'antigravity', label: 'agy1', status: 'ready', models: [NEON] },
  { instanceId: 'antigravity-2', driver: 'antigravity', label: 'agy2', status: 'ready', models: [NEON] }
]
const models = () => collectReviewModels({ instances: INSTANCES })

beforeEach(() => resetReviewTargetsForTest())

describe('"ask <model> …" drafts', () => {
  it('offers nothing for a model whose only account cannot run it, nor for a named account that cannot', () => {
    const unready = collectReviewModels({
      instances: [
        { instanceId: 'claude', driver: 'claude', label: 'Claude Code', status: 'signed_out', models: [OPUS] },
        { instanceId: 'antigravity', driver: 'antigravity', label: 'agy1', status: 'ready', models: [NEON] },
        { instanceId: 'antigravity-2', driver: 'antigravity', label: 'agy2', status: 'limited', models: [NEON] }
      ]
    })
    expect(parseAskDraft('ask opus to check this', unready)).toBeNull()
    expect(parseAskDraft('ask neon:agy2 to check this', unready)).toBeNull()
    expect(parseAskDraft('ask neon to check this', unready)?.pick.instanceId).toBe('antigravity')
  })

  const rows: Array<{ draft: string; pick: string | null; rest?: string; effort?: string }> = [
    { draft: 'ask neon to review this plan', pick: 'antigravity/gemini-neon', rest: 'review this plan' },
    { draft: 'Have @opus check the migration', pick: 'claude/claude-opus-5-5', rest: 'check the migration', effort: 'high' },
    { draft: 'ask neon:agy2 whether this is safe', pick: 'antigravity-2/gemini-neon', rest: 'whether this is safe' },
    { draft: 'ask neon', pick: 'antigravity/gemini-neon', rest: '' },
    { draft: 'ask him to review this', pick: null },
    { draft: 'ask ne to review this', pick: null },
    { draft: 'please ask neon to review this', pick: null },
    { draft: 'ask neon:agy9 to look', pick: null },
    { draft: 'ask opus xhigh to review this', pick: 'claude/claude-opus-5-5', rest: 'review this', effort: 'xhigh' },
    { draft: 'ask opus:max look at this', pick: 'claude/claude-opus-5-5', rest: 'look at this', effort: 'max' },
    { draft: 'ask opus to check the high score', pick: 'claude/claude-opus-5-5', rest: 'check the high score', effort: 'high' },
    { draft: 'ask neon xhigh to look', pick: 'antigravity/gemini-neon', rest: 'xhigh to look' },
    { draft: 'ask opus:turbo to look', pick: null }
  ]
  for (const row of rows) {
    it(`${JSON.stringify(row.draft)} → ${row.pick ?? 'no offer'}${row.effort ? ` at ${row.effort}` : ''}`, () => {
      const parsed = parseAskDraft(row.draft, models())
      expect(parsed ? `${parsed.pick.instanceId}/${parsed.pick.model}` : null).toBe(row.pick)
      if (row.rest !== undefined) expect(parsed?.rest).toBe(row.rest)
      if (parsed) expect(parsed.pick.effort).toBe(row.effort)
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
    expect(outcome.target).toMatchObject({ instanceId: 'antigravity-2', model: NEON.id, refusal: { code: 'usage_limited', remedy: null } })
    expect(outcome.target.refusal?.message).toContain('usage limit')
    expect(requests[0]!.instanceId).toBe('antigravity-2')
    const neon = collectReviewModels({ instances: INSTANCES, limit: reviewLimitAt(1_000) }).find((model) => model.model === NEON.id)!
    expect(neon.accounts.find((account) => account.instanceId === 'antigravity-2')?.status).toBe('limited')
    expect(reviewPickOf({ model: neon }).instanceId).toBe('antigravity')
  })

  it('an agent that cannot be held read-only reviews isolated, never refused for read-only', async () => {
    const { fork, requests } = forkAnswering(STARTED)
    await sendComposerReview({ threadId: 'thread-1', prompt: 'look', target: target({ isolated: true }), fork })
    expect(requests[0]!.readOnly).toBe(false)
  })

  it('an agent this computer cannot hold read-only after all offers running without read-only', async () => {
    const { fork } = forkAnswering({ started: false, code: 'shared_unsupported_for_provider', message: 'Codex cannot run a read-only subagent here.' })
    const outcome = await sendComposerReview({ threadId: 'thread-1', prompt: 'look', target: target(), fork })
    if (outcome.started) throw new Error('should not start')
    expect(outcome.target.refusal?.remedy).toBe('without_read_only')
  })

  it('running without read-only, once chosen, stays chosen when another model or account is picked', () => {
    resetComposerReviewTargetsForTest()
    setComposerReviewTarget('thread-1', target({ readOnly: false }))
    pickComposerReviewTarget('thread-1', { instanceId: 'claude', model: OPUS.id, modelLabel: OPUS.label })
    expect(composerReviewTargetFor('thread-1')).toMatchObject({ instanceId: 'claude', readOnly: false })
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

  it('a try that got no answer and then changed is a new request: an edited prompt, account, anchor or read-only gets a new id', async () => {
    const lostOnce = async () => {
      const { fork } = forkAnswering(new Error('The service did not answer.'))
      const lost = await sendComposerReview({ threadId: 'thread-1', prompt: 'look', target: target({ anchor: { messageId: 'm1', text: 'reply' } }), fork, newRequestId: () => 'req-1' })
      if (lost.started) throw new Error('should not start')
      return lost.target
    }
    const retries: Array<[string, (lost: ComposerReviewTarget) => { prompt: string; target: ComposerReviewTarget }, string]> = [
      ['unchanged', (lost) => ({ prompt: 'look', target: lost }), 'req-1'],
      ['prompt edited', (lost) => ({ prompt: 'look closer', target: lost }), 'req-2'],
      ['account switched', (lost) => ({ prompt: 'look', target: { ...lost, instanceId: 'antigravity', accountLabel: 'agy1' } }), 'req-2'],
      ['anchor moved', (lost) => ({ prompt: 'look', target: { ...lost, anchor: { messageId: 'm2', text: 'other' } } }), 'req-2'],
      ['read-only turned off', (lost) => ({ prompt: 'look', target: { ...lost, readOnly: false } }), 'req-2'],
      ['level changed', (lost) => ({ prompt: 'look', target: { ...lost, effort: 'high' } }), 'req-2']
    ]
    for (const [name, retry, id] of retries) {
      const { prompt, target: next } = retry(await lostOnce())
      const { fork, requests } = forkAnswering(STARTED)
      await sendComposerReview({ threadId: 'thread-1', prompt, target: next, fork, newRequestId: () => 'req-2' })
      expect(requests[0]!.clientRequestId, name).toBe(id)
    }
  })
})

describe('the review chip in what is sent', () => {
  // A chip token as the composer writes it: its marks, then the words it shows.
  const chip = (words: string) => `${REVIEW_CHIP_HEAD}${words.replace(/ /g, '\u00a0')}\u2069`
  const OPUS_CHIP = chip('@Claude Opus 5.5')
  const rows: Array<[string, string, string]> = [
    ['alone', `${OPUS_CHIP} `, ''],
    ['at the start', `${OPUS_CHIP} is the cache key right?`, 'is the cache key right?'],
    ['between words', `hey ${OPUS_CHIP} check this`, 'hey check this'],
    ['at the end', `check this ${OPUS_CHIP}`, 'check this'],
    ['right against a word', `see${OPUS_CHIP}this`, 'seethis'],
    ['twice, with a code block kept as written', `${OPUS_CHIP} run\n    two  spaces ${chip('@Gemini Neon · agy2')}`, 'run\n    two  spaces']
  ]
  for (const [name, draft, prompt] of rows) {
    it(`leaves it out of a review's prompt: ${name}`, () => {
      expect(stripReviewChips(draft).trim()).toBe(prompt)
    })
  }

  it('gives its words, without its marks, to anything else that reads the text', () => {
    expect(plainReviewChips(`hey ${chip('@Gemini Neon · agy2')} look`)).toBe('hey @Gemini Neon · agy2 look')
  })

  it('asks for a review when the chip was all there was', async () => {
    const { fork, requests } = forkAnswering(STARTED)
    await sendComposerReview({ threadId: 'thread-1', prompt: stripReviewChips(`${OPUS_CHIP} `), target: target(), fork })
    expect(requests[0]!.prompt).toBe(DEFAULT_REVIEW_PROMPT)
  })
})

describe('who may start one', () => {
  const user = (turnId?: string) => ({ role: 'user', ...(turnId ? { turnId } : {}) })
  const reply = (turnId: string) => ({ role: 'assistant', turnId })
  const rows: Array<[string, Array<{ role: string; turnId?: string }>, { busy: boolean; turnId?: string }, boolean]> = [
    ['no turn yet', [], { busy: false }, false],
    ['the first prompt on its way', [user()], { busy: true }, false],
    ['the first turn running', [user('t1'), reply('t1')], { busy: true, turnId: 't1' }, false],
    ['the first turn running, its id not known yet', [user('t1'), reply('t1')], { busy: true }, false],
    ['a finished turn', [user('t1'), reply('t1')], { busy: false }, true],
    ['a finished turn, the next prompt on its way', [user('t1'), reply('t1'), user()], { busy: true }, true],
    ['a finished turn, the next one running', [user('t1'), reply('t1'), user('t2'), reply('t2')], { busy: true, turnId: 't2' }, true],
    ['a finished turn, a wake turn running before its prompt row lands', [user('t1'), reply('t1')], { busy: true, turnId: 't2' }, true],
    ['only a wake turn running, its reply streaming', [user('t1'), reply('t2')], { busy: true, turnId: 't2' }, false]
  ]
  for (const [name, messages, running, expected] of rows) {
    it(`${name} → ${expected ? 'offered' : 'not offered'}`, () => {
      expect(hasFinishedReply(messages, running)).toBe(expected)
    })
  }

  it('offers reviews only on a local agent thread this person can send to', () => {
    const base = { threadId: 't', newChat: false, remote: false, watchOnly: false, hasFinishedTurn: true }
    expect(reviewEligible(base)).toBe(true)
    for (const blocked of [{ threadId: null }, { newChat: true }, { remote: true }, { watchOnly: true }, { incognito: true }, { botOwned: true }, { hasFinishedTurn: false }]) {
      expect(reviewEligible({ ...base, ...blocked }), JSON.stringify(blocked)).toBe(false)
    }
  })
})
