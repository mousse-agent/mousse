/**
 * A reply that ends early, by a restart of Mousse too, leaves its thread in the same provider conversation: the next
 * turn resumes the session that holds it.
 *
 * Inputs (test-the-claim §4):
 * - how the run ended: finished (with and without text), stopped, failed, paused at a usage limit, cut off by a stop of
 *   the service, cut off by a crash;
 * - how far the provider was: its model had answered something, or nothing yet;
 * - what the boot had left to write: this run, an older one too, a message whose turn never started.
 * Rule: after every ending the provider was told exactly the head the thread's next turn starts from, or `null` when its
 * session does not hold that history; once that history is on disk and before the run ends, so a crash in between leaves
 * it to the next boot.
 */
import { chmodSync, cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import type { HarnessDriver } from '../../src/mms/harness/driver'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { usageLimitError } from '../../src/mms/orchestrator/providerErrors'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { adapterDriver } from '../../src/mms/run/testkit/harness'
import { FakeClaudeCli, SESSION, textDelta } from './fakeClaudeCli'
import { CLAUDE, claudeDriverOver, PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

type Ending = 'finished' | 'finished without text' | 'stopped' | 'failed' | 'paused' | 'service stopped' | 'crashed'

let home: string
let previousHome: string | undefined
let daemons: Phase6Daemon[]
const services: ClaudeSubscriptionProviderService[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-conversation-restart-'))
  previousHome = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  daemons = []
})

afterEach(async () => {
  for (const daemon of daemons) await daemon.stop().catch(() => undefined)
  for (const service of services.splice(0)) await service.stop()
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

const boot = (drivers: HarnessDriver[]): Phase6Daemon => {
  const daemon = phase6Daemon(home, [], { drivers, pid: daemons.length + 1, orchestratorBoot: true, runs: { resumeAfterRestart: false, resumeAfterUsageLimit: true } })
  daemons.push(daemon)
  // Saved as the profile saves it, until the next daemon has the thread.
  daemon.orch.setPersistCallback((threadId) => {
    if (threadId && daemon === daemons.at(-1)) daemon.store.mutateThreadData(threadId, () => ({ messages: daemon.orch.getMessagesForPersistence(threadId) }))
  })
  return daemon
}

describe('the provider is told where every run ended', () => {
  const start = () => {
    const told: Array<string | null> = []
    const heads: Array<string | null | undefined> = []
    /** When the end was told: the run's status, and whether the head was on disk. */
    const when: Array<{ status?: string; saved?: boolean }> = []
    /** As a provider's saved session: it takes one end for each turn it holds (`sessionHead.ts`). */
    let holdsTurn = false
    /** The daemon that runs: what a dead one's own turn still says goes nowhere. */
    let running: number | undefined
    let ending: Ending = 'finished'
    const daemon = () => {
      const pid = running = daemons.length
      const adapter = piAdapter((input) => {
        heads.push(input.headEntryId)
        holdsTurn = true
        if (ending === 'finished') return 'the answer'
        if (ending === 'finished without text') return ''
        if (ending === 'failed') throw new Error('the model refused')
        if (ending === 'paused') throw usageLimitError({ provider: 'openai', resetsAt: new Date(Date.now() + 500).toISOString(), estimated: false, limitKind: 'five_hour' })
        return new Promise<string>((_resolve, reject) => input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true }))
      })
      const startTurn = adapter.startTurn.bind(adapter)
      adapter.startTurn = (input, sink, ...rest) => {
        if (!ending.startsWith('finished')) sink.text({ phase: 'delta', content: 'half an', contentIndex: 0 })
        return startTurn(input, sink, ...rest)
      }
      return boot([adapterDriver(adapter, { runtime: { commitConversation: (threadId, head) => {
        if (pid !== running || !holdsTurn) return
        holdsTurn = false
        told.push(head)
        const daemon = daemons[pid]
        when.push({ status: daemon?.engine.listRuns(threadId)[0]?.status, saved: daemon?.store.loadThreadData(threadId).messages.some((message) => message.id === head) })
      } } })])
    }
    return { told, heads, when, daemon, end: (next: Ending) => { ending = next }, crash: (d: Phase6Daemon) => { running = undefined; return d.crash() } }
  }

  it.each<Ending>(['finished', 'finished without text', 'stopped', 'failed', 'paused', 'service stopped', 'crashed'])('%s: the head the next turn starts from', async (ending) => {
    const f = start()
    let d = f.daemon()
    const thread = d.store.createThread('Endings')
    d.orch.setThreadModelOverride(thread.id, PI)
    await d.orch.send('one', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-1' })
    f.end(ending)
    const second = d.orch.send('two', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-2' }).catch(() => undefined)
    await waitFor(() => f.heads.length === 2, 'the second turn to start')
    if (ending === 'stopped') await d.orch.abortRun(d.engine.listRuns(thread.id)[0].runId, 'stop-2', thread.id)
    if (ending === 'crashed') await f.crash(d)
    else if (ending === 'service stopped') await d.shutdown()
    else await second
    f.end('finished')
    if (ending === 'crashed' || ending === 'service stopped') d = f.daemon()

    const before = f.told.at(-1)
    expect(before).toEqual(expect.any(String))
    if (ending !== 'crashed' && ending !== 'service stopped') expect(f.when.at(-1)).toEqual({ status: expect.stringMatching(/^(running|stopping|finalizing)$/), saved: true })
    // A paused run carries on by itself.
    if (ending === 'paused') await waitFor(() => f.heads.length === 3, 'the limit to reset')
    else await d.orch.send('three', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-3' })
    expect(f.heads[2]).toBe(before)
    // The turn moved the history on: the head told is this ending's, not the first turn's.
    expect(f.heads[2]).not.toBe(f.heads[1])
  })

  it('two cut-off runs at one boot: the newest one\'s end is told', async () => {
    const f = start()
    const first = f.daemon()
    const thread = first.store.createThread('Two crashes')
    first.orch.setThreadModelOverride(thread.id, PI)
    f.end('crashed')
    void first.orch.send('one', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-1' }).catch(() => undefined)
    await waitFor(() => f.heads.length === 1, 'the first turn to start')
    await f.crash(first)
    // The boot could not write the first run's end to the thread: it stays pending.
    const write = vi.spyOn(ThreadDataStore.prototype, 'mutateThreadData').mockImplementationOnce(() => { throw new Error('disk full') })
    const second = f.daemon()
    write.mockRestore()
    void second.orch.send('two', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-2' }).catch(() => undefined)
    await waitFor(() => f.heads.length === 2, 'the second turn to start')
    await f.crash(second)

    const third = f.daemon()
    f.end('finished')
    const before = f.told.at(-1)
    expect(before).toEqual(expect.any(String))
    await third.orch.send('three', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-3' })
    expect(f.heads[2]).toBe(before)
  })

  it('a message recovered at boot, whose turn never started, is not in the session: nothing resumes it', async () => {
    const f = start()
    const first = f.daemon()
    const thread = first.store.createThread('Recovered message')
    first.orch.setThreadModelOverride(thread.id, PI)
    // A crash while the first message's turn was being set up, and a boot that could not write it to the thread.
    await first.worker.stop()
    const sent = await first.engine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: 'turn-1', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    first.engine.outbox.enqueue({ threadId: thread.id, runId: sent.runId, kind: 'turn.start', payload: { runId: sent.runId, threadId: thread.id, input: { content: 'one', mode: 'agent' }, displayUserMessage: true, source: 'gui' } })
    first.engine.outbox.claimNext(first.engine.leaseOwner, new Date().toISOString())
    await f.crash(first)
    const write = vi.spyOn(ThreadDataStore.prototype, 'mutateThreadData').mockImplementationOnce(() => { throw new Error('disk full') })
    const second = f.daemon()
    write.mockRestore()
    f.end('crashed')
    void second.orch.send('two', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-2' }).catch(() => undefined)
    await waitFor(() => f.heads.length === 1, 'the second turn to start')
    await f.crash(second)

    const third = f.daemon()
    expect(third.store.loadThreadData(thread.id).messages.filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['two', 'one'])
    expect(f.told.at(-1)).toBeNull()
  })
})

describe('a thread on Claude that a restart cut off', () => {
  const binaryAt = () => {
    const binary = join(home, 'claude')
    writeFileSync(binary, 'fixture')
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    return binary
  }
  const claudeDaemon = (binary: string, cli: FakeClaudeCli) => {
    const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: binary }),
      query: cli.query,
      probe: () => ({ kind: 'signed_in', account: { subject: 'test-account', credential: 'subscription' } })
    })
    services.push(service)
    return { service, d: boot([claudeDriverOver(service)]) }
  }

  it.each([
    { how: 'crash', answered: true, resumes: true },
    { how: 'service stop', answered: true, resumes: true },
    // Whether Claude Code kept the request is not known: the next turn hands the whole history to a new session.
    { how: 'crash', answered: false, resumes: false }
  ])('a $how, Claude had answered something ($answered): the next turn resumes its session ($resumes)', async ({ how, answered, resumes }) => {
    const binary = binaryAt()
    const cli = new FakeClaudeCli()
    cli.reply = (message, claude) => {
      if (answered) claude.emit(textDelta('Working on', String(message.uuid)))
    }
    const first = claudeDaemon(binary, cli)
    const thread = first.d.store.createThread('The long job')
    first.d.orch.setThreadModelOverride(thread.id, CLAUDE)
    void first.d.orch.send('the long job', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-1' }).catch(() => undefined)
    await waitFor(() => cli.processes.length === 1 && cli.last.inputs.length === 1, 'the turn to reach Claude')
    await new Promise((resolve) => setTimeout(resolve, 50))
    if (how === 'crash') {
      // What the killed process would have saved after this moment is lost.
      const providers = join(home, 'providers')
      cpSync(providers, join(home, 'providers-at-crash'), { recursive: true })
      await first.d.crash()
      await first.service.stop()
      rmSync(providers, { recursive: true })
      renameSync(join(home, 'providers-at-crash'), providers)
    } else {
      // As the service goes down: Claude Code is stopped while the turn still drains.
      await Promise.all([first.d.shutdown(), first.service.stop()])
    }

    const next = new FakeClaudeCli()
    next.reply = (message, claude) => claude.answer(String(message.uuid), 'Carrying on')
    const second = claudeDaemon(binary, next)
    await second.d.orch.send('go on', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-2' })
    expect(next.processes).toHaveLength(1)
    expect(next.last.options.resume).toBe(resumes ? SESSION : undefined)
    // Claude Code outlives a crash until its turn is done: what it still writes stays out of the conversation.
    expect(Boolean(next.last.options.forkSession)).toBe(resumes && how === 'crash')
    // Resumed, Claude Code has the history itself; a new session gets it in the prompt.
    expect(next.last.text(0).includes('the long job')).toBe(!resumes)
    // It may not have the words it was still writing: they come with the restart note.
    expect(next.last.text(0).includes('Working on')).toBe(answered)
    // The cut-off run names its session, so deleting the thread removes that session's files as well as the copy's.
    if (answered) expect(second.d.engine.store.threadsForSessions([SESSION]).get(SESSION)).toBe(thread.id)
  })
})
