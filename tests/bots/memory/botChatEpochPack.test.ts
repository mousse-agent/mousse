import { afterEach, describe, expect, it } from 'vitest'
import { estimateTokens } from '../../../src/shared/bots/personal/memory'
import { createBotMemoryAdmin } from '../../../src/mms/bots/memory/admin'
import { createBotJournal } from '../../../src/mms/bots/memory/capture'
import { BOT_EPOCH_PROTOCOL_LINE, BOT_MEMORY_PROTOCOL, CHAT_EPOCH_KEY, createBotContextProvider, SITUATION_UPDATE_HEADING, type BotSituation } from '../../../src/mms/bots/memory/contextPack'
import { BOT_CHAT_EPOCH_MARKS, chatEpochEnd, contextBudget, type BotChatDigestState, type BotChatEpoch, type BotChatEpochEnd, type BotChatEpochVerdict } from '../../../src/mms/bots/memory/contextBudget'
import type { BotTurnUsageRow } from '../../../src/mms/bots/store/BotStore'
import { BOT_CHANGELOG_LATEST } from '../../../src/mms/bots/changelog'
import { disposeFixtures, HOUR, later, memoryFixture, type MemoryFixture } from './memoryFixture'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BOT_REPORT_MAX_CHARS, LEDGER_CHANGES_HEADING, LEDGER_HEADING, type BotJob } from '../../../src/shared/bots/personal/jobs'

/**
 * Chat epochs (docs/plans/bot-context.md §14), at the pack: a new epoch's base folds the window to its tail in one step,
 * a running epoch's turn gets only what its conversation does not hold yet, and whatever could leave the runtime's
 * conversation out of step with the journal (a failed or stopped turn, /clear, a forget) ends the epoch. The engine
 * side (no clear, the thread's history, the same system text and tools) is in tests/bots/botChatEpochs.test.ts.
 */

afterEach(disposeFixtures)

const SEL = { instanceId: 'claude', model: 'claude-opus' }

function setup(jobs?: BotJob[], more: Partial<Parameters<typeof createBotContextProvider>[0]> = {}) {
  const fx = memoryFixture()
  fx.store.write(() => fx.store.setState('ada', 'changelog_seen', BOT_CHANGELOG_LATEST))
  const journal = createBotJournal({ store: fx.store, readThread: () => ({ messages: [] }), listThreads: () => [] })
  const ledger = jobs ? { jobs: (_botId: string, limit: number, since?: string) => jobs.filter((job) => !since || job.updatedAt > since).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit) } : {}
  const packs = createBotContextProvider({ store: fx.store, journal, ...ledger, ...more })
  const turn = (activationId: string, keep: BotChatEpochEnd | undefined = undefined, start = true) =>
    packs.chatContext({ botId: 'ada', activationId, start, selection: SEL, keep: () => keep })
  const settle = (activationId: string, endedBy: 'settled' | 'failed' | 'stopped' | 'wall' = 'settled') =>
    packs.afterDispatch({ botId: 'ada', activationId, dispatchId: `${activationId}:1`, lane: 'chat', memoryLane: 'chat', threadId: 'home', endedBy })
  const epoch = () => fx.store.getState<BotChatEpoch>('ada', CHAT_EPOCH_KEY)
  return { fx, packs, turn, settle, epoch }
}

/** One exchange of the chat: the owner's message and the bot's reply, both of `activationId`. */
function exchange(fx: MemoryFixture, n: number, activationId = `a${n}`, size = 40) {
  fx.message({ botId: 'ada', id: `o${n}`, author: 'owner', text: `Owner message ${n}. ${'q'.repeat(size * 4)}`, activationId })
  fx.message({ botId: 'ada', id: `b${n}`, author: 'bot', text: `Bot reply ${n}. ${'a'.repeat(size * 4)}`, activationId })
}

describe('the ledger in the chat (docs/plans/bot-context.md §16)', () => {
  const job: BotJob = { id: 'j1', botId: 'ada', activationId: 'a0', threadId: 't1', title: 'Fix the login page', project: 'Web', request: 'Fix the login page in project Web', askedBy: 'owner', state: 'running', createdAt: '2026-01-01T09:00:00.000Z', updatedAt: '2026-01-01T09:00:00.000Z' }

  it('a new epoch base lists the jobs with their links; a running epoch turn gets only the jobs that changed', async () => {
    const jobs = [{ ...job }]
    const { turn, settle } = setup(jobs)
    const first = await turn('a1')
    expect(first.text).toContain(LEDGER_HEADING)
    expect(first.text).toMatch(/- "Fix the login page" mousse:\/\/thread\/t1 · working · your owner asked .*: Fix the login page in project Web/)
    await settle('a1')
    // Nothing changed: the conversation holds it already.
    const second = await turn('a2')
    expect(second.text).not.toContain('Threads you handed work to')
    await settle('a2')
    // Three days on, the thread finished: the next turn is told, with the result.
    jobs[0] = { ...job, state: 'done', line: 'Fixed the login redirect.', updatedAt: '2026-01-04T09:00:00.000Z', endedAt: '2026-01-04T09:00:00.000Z' }
    const third = await turn('a3')
    expect(third.text).toContain(LEDGER_CHANGES_HEADING)
    expect(third.text).toContain('mousse://thread/t1 · done')
    expect(third.text).toContain('→ Fixed the login redirect.')
    await settle('a3')
    expect((await turn('a4')).text).not.toContain('Threads you handed work to')
  })

  it('a long work report is held to the report cap, with where to read it all', async () => {
    const { fx, turn, settle } = setup()
    await turn('a1')
    await settle('a1')
    fx.message({ botId: 'ada', id: 'r1', author: 'bot', kind: 'run_report', text: `Work report. ${'z'.repeat(5_000)}`, activationId: 'w1' })
    const second = await turn('a2')
    expect(second.text).toMatch(new RegExp(`cut at ${BOT_REPORT_MAX_CHARS.toLocaleString('en-US')} characters: memory_read j\\d+ shows it all`))
    expect(second.text).not.toContain('z'.repeat(BOT_REPORT_MAX_CHARS))
  })
})

describe('the situation in a running epoch', () => {
  /** The facts a later turn compares, each changed on its own: what changed is sent, what did not is not, what went says so. */
  function situationSetup() {
    const folder = mkdtempSync(join(tmpdir(), 'bot-files-'))
    writeFileSync(join(folder, 'notes.md'), 'x')
    const facts: BotSituation = {
      schedules: [{ label: 'every day · 04:00', nextAt: '2026-11-08T04:00:00.000Z' }],
      reminders: [{ dueAt: '2026-11-07T18:00:00.000Z', text: 'Call the plumber' }],
      work: [{ workId: 'w1', title: 'Book the flat', status: 'running', startedAt: '2026-11-07T09:58:00.000Z' }]
    }
    const s = setup(undefined, { situation: () => facts, filesFolder: () => folder })
    return { ...s, facts, folder, cleanup: () => rmSync(folder, { recursive: true, force: true }) }
  }

  it('a later turn reads only the facts that changed, always with the time; a fact that is gone says so', async () => {
    const { fx, turn, settle, facts, folder, cleanup } = situationSetup()
    try {
      const first = await turn('a1')
      for (const fact of ['Schedules: every day', 'Reminders: ', 'Your work now: Book the flat', 'Files: ', '"notes.md"']) expect(first.text).toContain(fact)
      await settle('a1')
      // Three minutes on, nothing changed but the clock: the work's "started … ago" moved, which is no change.
      later(fx, 3 * 60_000)
      const second = await turn('a2')
      expect(second.text).toContain(SITUATION_UPDATE_HEADING)
      expect(second.text).toContain('Now: ')
      for (const held of ['Schedules:', 'Reminders:', 'Your work now:', 'Files:', 'notes.md']) expect(second.text).not.toContain(held)
      await settle('a2')
      // The work ended, the reminder went, the schedule moved and a file was written.
      facts.work = []
      facts.reminders = []
      facts.schedules = [{ label: 'every day · 04:00', nextAt: '2026-11-09T04:00:00.000Z' }]
      writeFileSync(join(folder, 'flat.pdf'), 'y')
      const third = await turn('a3')
      for (const fact of ['Your work now: nothing running.', 'Reminders: none now.', 'Schedules: every day · 04:00 (next', '"flat.pdf"']) expect(third.text).toContain(fact)
      await settle('a3')
      // A fold: the new epoch's base reads the whole situation again.
      const fold = await turn('a4', 'full')
      expect(fold.fresh).toBe(true)
      for (const fact of ['Situation:\n', 'Schedules: every day', 'Your work now: nothing running.', 'Files: ']) expect(fold.text).toContain(fact)
      expect(fold.text).not.toContain(SITUATION_UPDATE_HEADING)
    } finally { cleanup() }
  })

  it('an epoch kept before its situation was tracked reads the whole situation once', async () => {
    const { fx, turn, settle, epoch, cleanup } = situationSetup()
    try {
      await turn('a1')
      await settle('a1')
      const { situation: _situation, ...older } = epoch()!
      fx.store.write(() => fx.store.setState('ada', CHAT_EPOCH_KEY, older))
      expect((await turn('a2')).text).toContain('Schedules: every day')
      await settle('a2')
      expect((await turn('a3')).text).not.toContain('Schedules:')
    } finally { cleanup() }
  })
})

describe('the list of Mousse tools in a running epoch', () => {
  it('the conversation holds the list the epoch recorded; a different list, or a new epoch, holds none', async () => {
    const { packs, turn, settle, epoch } = setup()
    const first = await turn('a1')
    const tools = packs.epochTools('ada', first.epochId)!
    expect(tools.held).toBeUndefined()
    tools.hold('list-1')
    await settle('a1')
    const second = await turn('a2')
    expect(packs.epochTools('ada', second.epochId)?.held).toBe('list-1')
    await settle('a2')
    const fold = await turn('a3', 'full')
    expect(packs.epochTools('ada', fold.epochId)?.held).toBeUndefined()
    // The epoch it was asked for ended: nothing is recorded on the new one.
    tools.hold('list-2')
    expect(epoch()?.tools).toBeUndefined()
    expect(packs.epochTools('ada', first.epochId)).toBeUndefined()
  })
})

describe('a running epoch', () => {
  it('sends only what its conversation does not hold: work\'s report, not the chat\'s own rows nor the owner\'s new message', async () => {
    const { fx, turn, settle } = setup()
    fx.message({ botId: 'ada', id: 'o1', author: 'owner', text: 'Owner message 1.', activationId: 'a1' })
    const first = await turn('a1')
    expect(first).toMatchObject({ fresh: true, reason: 'none' })
    expect(first.text).toContain(BOT_EPOCH_PROTOCOL_LINE)
    fx.message({ botId: 'ada', id: 'b1', author: 'bot', text: 'Bot reply 1.', activationId: 'a1' })
    await settle('a1')
    fx.message({ botId: 'ada', id: 'r1', author: 'bot', kind: 'run_report', text: 'Work report: the flat is booked.', activationId: 'w1' })
    fx.message({ botId: 'ada', id: 'o2', author: 'owner', text: 'Owner message 2.', activationId: 'a2' })
    const second = await turn('a2')
    expect(second).toMatchObject({ fresh: false, epochId: first.epochId })
    expect(second.text).toContain('Work report: the flat is booked.')
    for (const held of ['Owner message 1.', 'Bot reply 1.', 'Owner message 2.', BOT_MEMORY_PROTOCOL]) expect(second.text).not.toContain(held)
    await settle('a2')
    // Nothing new: no chat block at all, only the present.
    fx.message({ botId: 'ada', id: 'o3', author: 'owner', text: 'Owner message 3.', activationId: 'a3' })
    const third = await turn('a3')
    expect(third.text).not.toContain('New in the chat')
    expect(third.text).not.toContain('Work report')
    expect(third.text).toContain(SITUATION_UPDATE_HEADING)
  })

  it('carries the memory again only when it changed outside the conversation', async () => {
    const { fx, turn, settle } = setup()
    await turn('a1')
    // A save the chat's own turn made is in the conversation as its tool result.
    fx.store.save('ada', { lane: 'chat', kind: 'owner', text: 'The owner likes short replies.', activationId: 'a1' })
    await settle('a1')
    const second = await turn('a2')
    expect(second.text).not.toContain('Your memory changed')
    await settle('a2')
    // The owner's edit in the Memory dialog is not: the next turn carries the memory as it is now.
    fx.store.save('ada', { lane: 'owner_ui', kind: 'owner', text: 'The owner lives in Leeds.' })
    const third = await turn('a3')
    expect(third.text).toContain('Your memory changed outside this conversation')
    expect(third.text).toContain('The owner lives in Leeds.')
    expect(third.text).toContain('The owner likes short replies.')
    await settle('a3')
    expect((await turn('a4')).text).not.toContain('Your memory changed')
  })

  it('freezes each turn\'s pack: the same activation reads the same text again', async () => {
    const { turn, settle } = setup()
    await turn('a1')
    await settle('a1')
    const second = await turn('a2')
    expect(await turn('a2')).toEqual(second)
    // Its continuation (a wall, an answered ask) reads the same text too, on the same epoch.
    expect(await turn('a2', undefined, false)).toEqual(second)
  })
})

describe('a new epoch', () => {
  it('folds the window to its tail in one step: the newest rows verbatim, the older ones in the summary', async () => {
    const { fx, turn } = setup()
    for (let n = 1; n <= 40; n++) exchange(fx, n, `old${n}`, 120)
    fx.message({ botId: 'ada', id: 'o41', author: 'owner', text: 'Owner message 41.', activationId: 'a41' })
    const base = await turn('a41', 'full')
    expect(base.fresh).toBe(true)
    expect(base.text).toContain('Bot reply 40.')
    expect(base.text).not.toContain('Owner message 1.')
    const recent = base.text.slice(base.text.indexOf('Recent chat'), base.text.indexOf('\n\nSituation:'))
    expect(estimateTokens(recent)).toBeLessThanOrEqual(BOT_CHAT_EPOCH_MARKS.tail + 200)
    expect(fx.store.getState<{ text: string }>('ada', 'chat_summary')?.text).toBeTruthy()
  })

  it.each([
    ['a failed turn', 'failed'],
    ['a stopped turn', 'stopped']
  ] as const)('%s ends the epoch: the next turn starts a new one', async (_name, endedBy) => {
    const { turn, settle, epoch } = setup()
    const first = await turn('a1')
    await settle('a1', endedBy)
    expect(epoch()?.ended).toBe(endedBy)
    // The engine reads `ended` back through `chatEpochEnd` and starts the next turn afresh.
    const next = await turn('a2', epoch()!.ended)
    expect(next).toMatchObject({ fresh: true, reason: endedBy })
    expect(next.epochId).not.toBe(first.epochId)
  })

  it('a turn stopped at a wall keeps the epoch: its continuation goes on in the same conversation', async () => {
    const { turn, settle, epoch } = setup()
    await turn('a1')
    await settle('a1', 'wall')
    expect(epoch()?.ended).toBeUndefined()
  })

  it('/clear ends the epoch; a forget removes it at once', async () => {
    const { fx, packs, turn, settle, epoch } = setup()
    await turn('a1')
    await settle('a1')
    packs.endChatEpoch('ada', 'cleared')
    expect(epoch()?.ended).toBe('cleared')
    await turn('a2', 'cleared')
    fx.store.save('ada', { lane: 'chat', kind: 'owner', text: 'My PIN hint is the dog.', activationId: 'a2' })
    expect(epoch()).toBeDefined()
    createBotMemoryAdmin({ store: fx.store }).forget('ada', 'm1')
    expect(epoch()).toBeUndefined()
  })

  it('a continuation never starts an epoch: with none running it reads the whole pack, as before epochs', async () => {
    const { turn, epoch } = setup()
    const continued = await turn('a1', 'none', false)
    expect(continued.fresh).toBe(false)
    expect(continued.text).toContain(BOT_MEMORY_PROTOCOL)
    expect(epoch()).toBeUndefined()
  })
})

describe('when the epoch ends (chatEpochEnd)', () => {
  const T = Date.parse('2026-11-16T12:00:00.000Z')
  const epoch: BotChatEpoch = { id: 'e:1', startedAt: '', instanceId: SEL.instanceId, model: SEL.model, deliveredSeq: 0, ran: [], outsideMemory: '', addedTokens: 0 }
  const usage = (lastPrompt: number | null, at = T, compactions = 0) => ({ lastPrompt, lastRequestAt: at, compactions, contextWindow: 200_000, cacheTtlMs: HOUR }) as unknown as BotTurnUsageRow
  const budget = () => contextBudget({ contextWindow: 200_000, cacheTtlMs: HOUR })
  const M = BOT_CHAT_EPOCH_MARKS
  // Each input: the epoch, the turns it ran (first one 20k: system text, tools, base and first message), and when.
  const rows: Array<[string, { epoch?: BotChatEpoch; selection?: typeof SEL; turns?: BotTurnUsageRow[]; now?: number; digest?: BotChatDigestState }, BotChatEpochVerdict]> = [
    ['no epoch yet', { epoch: undefined }, 'none'],
    ['an ended one', { epoch: { ...epoch, ended: 'failed' } }, 'failed'],
    ['another model', { selection: { ...SEL, model: 'claude-sonnet' } }, 'model'],
    ['another entry', { selection: { ...SEL, instanceId: 'codex' } }, 'model'],
    ['a runtime compaction', { turns: [usage(20_000), usage(30_000, T, 1)] }, 'compacted'],
    ['small and warm', { turns: [usage(20_000), usage(20_000 + M.prepare - 1)], now: T + 60_000, digest: 'coming' }, undefined],
    ['at the high mark', { turns: [usage(20_000), usage(20_000 + M.high)] }, 'full'],
    ['past 40% of the window', { turns: [usage(79_000), usage(81_000)] }, 'full'],
    ['past the mid mark, cache expired', { turns: [usage(20_000), usage(20_000 + M.mid)], now: T + HOUR + 1 }, 'cold'],
    ['past the mid mark, cache warm', { turns: [usage(20_000), usage(20_000 + M.mid)], now: T + HOUR - 1 }, undefined],
    ['below the mid mark, cache expired', { turns: [usage(20_000), usage(20_000 + M.mid - 1)], now: T + 3 * HOUR }, undefined],
    ['no sizes reported: the pack\'s estimate', { epoch: { ...epoch, addedTokens: M.high }, turns: [usage(null)] }, 'full'],
    // From the prepare mark (or that far below the cap) the digest of the coming fold is asked for, so it is ready by the high mark.
    ['at the prepare mark, digest coming', { turns: [usage(20_000), usage(20_000 + M.prepare)], digest: 'coming' }, 'prepare'],
    ['at the prepare mark, digest ready', { turns: [usage(20_000), usage(20_000 + M.prepare)], digest: 'ready' }, undefined],
    ['at the prepare mark, no digest', { turns: [usage(20_000), usage(20_000 + M.prepare)], digest: 'none' }, undefined],
    ['near the cap, digest coming', { turns: [usage(80_000 - (M.high - M.prepare) - 1_000), usage(80_000 - (M.high - M.prepare))], digest: 'coming' }, 'prepare'],
    // Past the high mark the epoch waits for its digest, but never past the hard mark or the cap.
    ['past the high mark, digest coming', { turns: [usage(20_000), usage(20_000 + M.high + 1_000)], digest: 'coming' }, 'due'],
    ['past the high mark, digest ready', { turns: [usage(20_000), usage(20_000 + M.high + 1_000)], digest: 'ready' }, 'full'],
    ['past the high mark, no digest', { turns: [usage(20_000), usage(20_000 + M.high + 1_000)], digest: 'none' }, 'full'],
    ['at the hard mark, digest coming', { turns: [usage(10_000), usage(10_000 + M.hard)], digest: 'coming' }, 'full'],
    ['past 40% of the window, digest coming', { turns: [usage(79_000), usage(81_000)], digest: 'coming' }, 'full']
  ]
  it.each(rows)('%s', (_name, input, expected) => {
    expect(chatEpochEnd({
      epoch: 'epoch' in input ? input.epoch : epoch,
      selection: input.selection ?? SEL,
      turns: input.turns ?? [],
      now: input.now ?? T,
      budget,
      ...(input.digest ? { digest: input.digest } : {})
    })).toBe(expected)
  })

  it('the budget: 40% of the window, under the owner\'s compaction point, and the short cache when none was reported', () => {
    expect(contextBudget({ contextWindow: 200_000 })).toMatchObject({ cap: 80_000, cacheTtlMs: 5 * 60_000 })
    expect(contextBudget({ contextWindow: 200_000, compactAt: 60_000 }).cap).toBe(54_000)
    expect(contextBudget({}).cap).toBe(Infinity)
  })
})
