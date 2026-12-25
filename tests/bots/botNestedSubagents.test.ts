/**
 * A bot's work subagents nest at any depth (docs/plans/tool-api.md §2.8, "Nesting"; issue #1454 slice S5): a subagent
 * starts its own through the same bot port, held within what it holds and the grant now, under the work's chain and
 * counts. Each shows under its parent in the tree, each parent names and hears only its own, a Stop at any level ends
 * everything below it. Real bots.db and run database, through the engine.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { botInstructions } from '../../src/mms/bots/instructions'
import { buildSubagentView } from '../../src/mms/run/delegation/subagentView'
import { Inbox } from '../../src/mms/run/Inbox'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import { botFixture, createBot, flush, start, startSubagent, subagentRuns, type BotFixture } from './botFixture'

const app = (tool: string): NormalisedCall => ({ kind: 'app', tool, args: {} })

describe('a bot\'s subagents nest past one level', () => {
  let f: BotFixture
  let botId: string

  beforeEach(async () => {
    f = botFixture()
    f.host.instructions = (bot) => botInstructions(bot)
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', description: 'Look things up for me.', reply: 'Hello.' })).botId
  })
  afterEach(() => {
    vi.restoreAllMocks()
    f.close()
  })

  /** Work, its subagent "Prices", and Prices' own subagent "Shops", each turn started. */
  async function family() {
    const activation = await f.bots.activate({ botId, input: 'Compare three vacuum cleaners.', clientRequestId: 'w1' })
    const job = { id: activation.id, ...(await start(f, activation.id)) }
    await job.prepared.authority.subagents!.start({ title: 'Prices', brief: 'Find the prices.' })
    const prices = await startSubagent(f, subagentRuns(f, job.id)[0]!)
    expect(await prices.prepared.authority.subagents!.start({ title: 'Shops', brief: 'List the shops.' })).toMatchObject({ started: { subagent: 'Shops', state: 'running' } })
    const shops = await startSubagent(f, subagentRuns(f, job.id)[1]!)
    return { job, prices, shops }
  }

  const tree = (threadId: string) => buildSubagentView({ delegations: f.runs.delegations, inbox: new Inbox(f.runs.store), store: f.runs.store, thread: (id) => ({ name: id }), hasPendingQuestion: () => false }, threadId)
  const named = (answer: { subagents: Array<{ subagent: string }> } | { refused: string }) => 'refused' in answer ? answer : answer.subagents.map((view) => view.subagent)

  it('each subagent\'s thread is made as the subagent of the thread whose turn started it, as the run database records it', async () => {
    const made = vi.spyOn(f.host.threads, 'ensureExecutionThread')
    const { job, prices, shops } = await family()
    const startedBy = made.mock.calls.filter(([key]) => key.includes(':sub:')).map(([, , , ownership]) => ownership?.subagentOf)
    expect(startedBy).toEqual([job.payload.threadId, prices.payload.threadId])
    expect(startedBy).toEqual([prices, shops].map((turn) => f.runs.delegations.getLineage(turn.payload.threadId)?.parentThreadId))
  })

  it('a secret any of its turns asks for is filed under its chat, where its owner answers it', async () => {
    const { job, prices, shops } = await family()
    const chat = f.bots.service.secretHome(botId).threadId
    const turns = [job, prices, shops].map((turn) => turn.payload.threadId)
    expect(turns).not.toContain(chat)
    expect([...turns, chat].map((threadId) => f.bots.homeOf(threadId))).toEqual([chat, chat, chat, chat])
  })

  describe('refusals', () => {
    it('a permission removed mid-run applies at every depth\'s next call, and nobody below asks the owner for it', async () => {
      const { job, prices, shops } = await family()
      for (const turn of [job, prices, shops]) expect(turn.prepared.authority.check(app('web_search'))).toEqual({ ok: true })
      f.bots.narrowGrant(botId, (manifest) => ({ ...manifest, appTools: manifest.appTools.filter((tool) => tool !== 'web_search') }))
      await flush()
      for (const turn of [prices, shops]) {
        expect(turn.prepared.authority.check(app('web_search'))).toMatchObject({ ok: false })
        expect(turn.prepared.authority.check(app('web_fetch'))).toEqual({ ok: true })
      }
      expect(f.store.escalations({ botId })).toEqual([])
      // A child started by Prices now holds what is left: its turn is compiled without it.
      await prices.prepared.authority.subagents!.start({ title: 'After', brief: 'Search again.' })
      const effect = f.outbox.listForRun(subagentRuns(f, job.id).at(-1)!).find((entry) => entry.kind === 'turn.start')!
      await f.bots.refresh(effect.payload as never)
      expect(f.bots.prepare(effect.payload as never)).toMatchObject({ code: 'bot_grant_revoked' })
    })
  })
})
