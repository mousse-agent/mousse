/**
 * The orchestrator's hops of a bot turn, through the real `runTurnOnSession` and turn sink: `PreparedBotTurn.beforeBind`
 * is read right before the turn binds (a refusal binds and starts nothing; otherwise the policy it compiled then is the
 * one bound), and a bot's steer is attached once its runtime is called, not before (a note is never taken by a turn
 * whose setup then fails) and not only at its first output (a runtime silent until its reply takes notes all along).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { piAdapter } from '../run/phase6Fixture'
import { createOrchestrator } from '../run/testOrchestrator'

describe('a bot turn through the orchestrator', () => {
  let home: string
  let previousHome: string | undefined
  let db: ProfileDatabase
  let engine: RunEngine
  let threads: ThreadDataStore
  let orch: ReturnType<typeof createOrchestrator>

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-bot-turn-orch-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    db = new ProfileDatabase({ profileHome: home })
    threads = new ThreadDataStore(new ProjectManager())
    engine = new RunEngine({ store: new RunStore(db) })
    orch = createOrchestrator(home, threads, [], engine)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await new Promise(resolve => setImmediate(resolve))
    orch.detachRunEngine()
    db.close()
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })

  const policyOf = (digest: string) => ({ approvals: 'grants', approve: 'host', tools: { allow: [] }, authority: { kind: 'bot', digest } })

  /** A bot turn on a Pi runtime (which takes steers) whose `startTurn` is `run`, then the real orchestrator. */
  async function botTurn(run: (sink: { progress(): void }, original: () => Promise<unknown>) => Promise<unknown>, bot: Record<string, unknown> = {}, messages: unknown[] = []) {
    const thread = threads.createThread('Bot turn')
    orch.getOrCreateSession(thread.id).messages.push(...messages as never[])
    const adapter = piAdapter(() => 'Done.')
    const original = adapter.startTurn.bind(adapter)
    const startTurn = vi.fn((input: Parameters<typeof original>[0], sink: Parameters<typeof original>[1], ctl: Parameters<typeof original>[2], host: Parameters<typeof original>[3]) => run(sink, () => original(input, sink, ctl, host)))
    adapter.startTurn = startTurn as unknown as typeof adapter.startTurn
    orch.setHarness(testHarness({ drivers: [adapterDriver(adapter, { botControl: 'exact' })], profileHome: home }))
    const steer = { attached: vi.fn(), peek: () => undefined, take: () => undefined, accepted: vi.fn(), handedBack: vi.fn(), compacted: vi.fn() }
    const prepared = {
      activationId: 'work', dispatchN: 1, prompt: 'Hi', steer,
      selection: { instanceId: 'openai', model: 'gpt-replay' },
      policy: policyOf('prepared'),
      authority: { time: { signal: new AbortController().signal }, appTools: new Set<string>(), check: () => ({ ok: true }), counters: { charge: () => ({ ok: true as const, count: 1 }) } },
      scratch: home, skills: [], history: 'none',
      ...bot
    }
    const bindTurn = vi.spyOn(orch as any, 'bindTurn')
    const sent = await engine.sendWithStart({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: 'turn', source: 'bot' }, runId => ({ kind: 'bot', runId, threadId: thread.id, activationId: 'work', dispatchN: 1 }))
    if (sent.status !== 'accepted') throw new Error('run refused')
    const turn = (orch as any).runTurnOnSession(orch.getOrCreateSession(thread.id), { content: 'Hi', mode: 'agent' }, false, true, {
      bot: prepared, runId: sent.runId, source: 'bot', externalDrainSteer: () => undefined, externalPeekSteer: () => undefined
    }) as Promise<{ error?: unknown }>
    return { turn, steer, startTurn, bindTurn }
  }

  it('a turn whose runtime opens a new conversation is offered the whole pack, with only its own activation\'s messages', async () => {
    const at = (minute: number) => new Date(Date.parse('2026-11-07T09:00:00.000Z') + minute * 60_000).toISOString()
    const messages = [['Older chat.', 0], ['Older reply.', 1], ['Start a thread.', 10], ['I need your threads first.', 11]].map(([content, minute], index) => ({ id: `m${index}`, role: index % 2 ? 'assistant' : 'user', content, timestamp: at(minute as number) }))
    const replaced = vi.fn(() => ({ preamble: 'Whole pack.', historyFrom: at(10) }))
    const { turn, startTurn } = await botTurn((_sink, original) => original(), { history: 'thread', preamble: 'Only what is new.', replaced }, messages)
    await turn
    const [input, , , host] = startTurn.mock.calls[0]!
    expect(host.bridge!.turnPreamble).toContain('Only what is new.')
    expect(input.priorHistory).toContain('Older chat.')
    expect(replaced).not.toHaveBeenCalled()
    const given = host.bridge!.replacement!()
    expect(given.turnPreamble).toContain('Whole pack.')
    expect(given.turnPreamble).not.toContain('Only what is new.')
    expect(given.history).toContain('I need your threads first.')
    expect(given.history).not.toContain('Older')
  })

  it('a bot\'s steer — its turn\'s setup is refused before its runtime is called: never attached, so a note sent meanwhile is refused, not taken and lost', async () => {
    const { turn, steer, startTurn } = await botTurn((_sink, original) => original(), { beforeBind: () => ({ refused: 'Its grant was narrowed.', code: 'bot_grant_revoked' }) })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await turn
    expect(startTurn).not.toHaveBeenCalled()
    expect(steer.attached).not.toHaveBeenCalled()
  })
})
