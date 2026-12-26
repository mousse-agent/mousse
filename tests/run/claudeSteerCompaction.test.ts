/**
 * What a steer does, and shows, while Claude Code has no answer to give yet:
 *
 * - Claude Code compacts the thread inside a turn: the thread shows it, and a steer waits for it with that reason. Pushed
 *   in, it would abort the compaction, which then starts over (Claude Code 2.1.357 reports `compact_error: aborted`).
 * - Claude Code took the steer (`command_lifecycle` `started`) and its model has written nothing yet: the steer no longer
 *   waits, but it is not read. A compaction that starts then shows as what it waits for, and a Stop hands it back.
 *
 * A real orchestrator, run engine, Claude adapter and provider service; only the Claude Code process is replaced
 * (`FakeClaudeCli`), with the frames a real one writes.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { ClaudeSubscriptionAdapter } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { FakeClaudeCli, SESSION, lifecycle, messageStart, resultFrame, textDelta, toolResult, toolUse, type Frame } from './fakeClaudeCli'
import { CLAUDE, phase6Daemon, waitFor } from './phase6Fixture'

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const status = (fields: Frame): Frame => ({ type: 'system', subtype: 'status', session_id: SESSION, ...fields })
const compacting = (): Frame => status({ status: 'compacting' })
const compacted = (): Frame[] => [
  status({ status: null, compact_result: 'success' }),
  { type: 'system', subtype: 'compact_boundary', session_id: SESSION, compact_metadata: { trigger: 'auto', pre_tokens: 190_000 } }
]

describe('a steer while Claude Code cannot answer yet', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const stops: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /** A thread whose first prompt ran one command, whose result Claude Code just got. */
  async function afterACommand() {
    home = mkdtempSync(join(tmpdir(), 'mousse-steer-compaction-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const binary = join(home, 'claude')
    writeFileSync(binary, 'fixture')
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    const cli = new FakeClaudeCli()
    cli.reply = () => undefined
    const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: binary }),
      query: cli.query,
      probe: () => ({ kind: 'signed_in', account: { subject: 'test-account', credential: 'subscription' } })
    })
    stops.push(async () => service.stop())
    const d = phase6Daemon(home, [new ClaudeSubscriptionAdapter(() => service)])
    stops.push(d.stop)
    const thread = d.store.createThread('Steer')
    d.orch.setThreadModelOverride(thread.id, CLAUDE)
    const first = d.orch.send('first', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-1' })
    await waitFor(() => cli.processes.length === 1 && cli.last.inputs.length === 1, 'the first prompt to be read')
    const claude = cli.last
    const prompt = claude.uuid(0)
    claude.emit(messageStart(prompt), toolUse('call-1', 'Bash', { command: 'true' }), toolResult('call-1'))
    await later(50)
    const turn = () => d.orch.getTurnState(thread.id)
    return {
      d, thread, claude, prompt, first, turn,
      steer: (text: string) => expect(d.orch.steerThreadOrEnqueue(thread.id, text, { starter: 'local', source: 'gui-steer' })).toMatchObject({ steered: true }),
      transcript: () => d.orch.getOrCreateSession(thread.id).messages.filter((message) => !message.hidden && message.kind !== 'tool_call' && message.kind !== 'tool_result')
        .map((message) => (message.kind === 'context_compaction' ? 'compaction' : message.role) + ': ' + String(message.content))
    }
  }

  it('compacting: the thread shows it, the steers wait for it and never cut it, then go in together and are answered', async () => {
    const t = await afterACommand()
    t.claude.emit(compacting())
    await waitFor(() => t.transcript().includes('compaction: Compacting context…'), 'the compaction to show')
    t.steer('STEER ONE')
    t.steer('STEER TWO')
    await waitFor(() => t.turn().steerWait?.messageIds.length === 2, 'both steers to wait')
    expect(t.turn().steerWait?.reason).toEqual({ kind: 'compaction', interruptible: false })
    await later(100)
    // Nothing was pushed: Claude Code would abort the compaction for it and start over.
    expect(t.claude.inputs).toHaveLength(1)

    t.claude.emit(...compacted())
    await waitFor(() => t.claude.inputs.length === 2, 'the steers to go in')
    expect(t.claude.text(1)).toContain('STEER ONE')
    expect(t.claude.text(1)).toContain('STEER TWO')
    const pushed = t.claude.uuid(1)
    t.claude.emit(lifecycle(pushed, 'queued'), lifecycle(pushed, 'started'), messageStart(pushed), textDelta('Both done.', pushed), resultFrame({ uuids: [t.prompt, pushed], text: 'Both done.', queued: 0 }))
    await t.first
    expect(t.transcript()).toEqual(['user: first', 'compaction: Context compacted', 'user: STEER ONE', 'user: STEER TWO', 'assistant: Both done.'])
    expect(t.d.orch.listQueue(t.thread.id)).toEqual([])
  }, 30_000)

  it.each([
    ['failed', 'no answer', 'compaction: Compaction failed · full history kept'],
    ['found too little to compact', 'too_few_groups', 'compaction: Context checked — no older messages to compact']
  ])('a compaction that %s frees the steers, and the thread says how it ended', async (_name, error, row) => {
    const t = await afterACommand()
    t.claude.emit(compacting())
    await waitFor(() => t.transcript().includes('compaction: Compacting context…'), 'the compaction to show')
    t.steer('STEER')
    await waitFor(() => t.turn().steerWait?.reason.kind === 'compaction', 'the steer to wait')
    t.claude.emit(status({ status: null, compact_result: 'failed', compact_error: error }))
    await waitFor(() => t.claude.inputs.length === 2, 'the steer to go in')
    expect(t.transcript()[1]).toBe(row)
  }, 30_000)

  it('Claude Code took it and has not answered: it no longer waits, but it is not read; a compaction that starts is what it waits for', async () => {
    const t = await afterACommand()
    t.steer('STEER')
    await waitFor(() => t.claude.inputs.length === 2, 'the steer to go in')
    const pushed = t.claude.uuid(1)
    const queued = t.d.orch.listQueue(t.thread.id).map((item) => item.id)
    expect(queued).toHaveLength(1)
    expect(t.turn().steersTaken).toBeUndefined()

    t.claude.emit(lifecycle(pushed, 'queued'), lifecycle(pushed, 'started'), status({ status: 'requesting', user_message_uuids: [pushed] }))
    await waitFor(() => t.turn().steersTaken !== undefined, 'the steer to be taken')
    expect(t.turn().steersTaken).toEqual(queued)
    expect(t.turn().steerWait).toBeUndefined()
    // Not read: it is still the queue's, so a crash or a Stop keeps it.
    expect(t.d.orch.listQueue(t.thread.id).map((item) => item.id)).toEqual(queued)
    expect(t.transcript()).toEqual(['user: first'])

    t.claude.emit(compacting())
    await waitFor(() => t.turn().steerWait?.reason.kind === 'compaction', 'the steer to wait for the compaction')
    expect(t.turn().steersTaken).toBeUndefined()
    t.claude.emit(...compacted())
    await waitFor(() => t.turn().steersTaken !== undefined, 'the steer to be taken again')

    t.claude.emit(messageStart(pushed), textDelta('Done.', pushed), resultFrame({ uuids: [t.prompt, pushed], text: 'Done.', queued: 0 }))
    await t.first
    expect(t.transcript()).toEqual(['user: first', 'compaction: Context compacted', 'user: STEER', 'assistant: Done.'])
    expect(t.turn().steersTaken).toBeUndefined()
  }, 30_000)

  it('a Stop after Claude Code took it and before any answer keeps the message', async () => {
    const t = await afterACommand()
    t.steer('STEER')
    await waitFor(() => t.claude.inputs.length === 2, 'the steer to go in')
    t.claude.emit(lifecycle(t.claude.uuid(1), 'queued'), lifecycle(t.claude.uuid(1), 'started'))
    await waitFor(() => t.turn().steersTaken !== undefined, 'the steer to be taken')
    await t.d.orch.abortRun(t.d.engine.getActiveRun(t.thread.id)!.runId, 'stop-1', t.thread.id)
    await t.first.catch(() => undefined)
    await waitFor(() => !t.d.orch.isActiveTurnRunning(t.thread.id), 'the turn to end')
    expect(t.transcript().filter((line) => line === 'user: STEER')).toEqual([])
    expect(t.d.orch.listQueue(t.thread.id).map((item) => item.content)).toEqual(['STEER'])
    expect(t.turn().steersTaken).toBeUndefined()
  }, 30_000)
})
