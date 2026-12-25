/**
 * A bot's recovery of a run a restart cut off, in the service (issue #2541): a real `OrchestratorService` and Run Engine
 * over a temporary profile. The service passes the recovery to the Run Engine as a continuation of that run, which the
 * thread admits once, whoever asks first, and never after a Stop.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BOT_THREAD_ACT_TOOLS, BOT_THREAD_READ_TOOLS } from '../../src/shared/bots/personal/manifest'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import type { AgentActor } from '../../src/mms/run/types'
import { appTurn } from './appToolsFixture'
import { PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

describe("a bot's recovery of a run a restart cut off", () => {
  let previousHome: string | undefined
  const homes: string[] = []
  const daemons: Phase6Daemon[] = []
  afterEach(async () => {
    for (const daemon of daemons.splice(0).reverse()) await daemon.stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  /** A daemon with a project and a bot "alpha" whose chat turn holds every thread tool. */
  const world = () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-bot-recovery-'))
    previousHome ??= process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    homes.push(home)
    const d = phase6Daemon(home, [piAdapter((input) => `done: ${input.prompt.length}`)])
    daemons.push(d)
    mkdirSync(join(home, 'project'))
    const project = d.projects.openProject(join(home, 'project'))
    const chat = d.store.createThread('alpha', project.id)
    d.orch.setThreadModelOverride(chat.id, PI)
    const runId = 'run:bot-chat:1'
    d.orch.appToolTurns.register(appTurn({ threadId: chat.id, runId, bot: { activationId: 'act-1', appTools: new Set([...BOT_THREAD_READ_TOOLS, ...BOT_THREAD_ACT_TOOLS]) } as unknown as BotAuthority }))
    const actor: AgentActor = { kind: 'agent', threadId: chat.id, runId, toolCallId: 'call-1' }
    d.orch.setBotThreads({
      roleOf: (threadId) => (threadId === chat.id ? 'activation' : undefined),
      botOf: (threadId) => (threadId === chat.id ? { botId: 'b1', name: 'alpha', look: { colour: 'teal', accessory: 'crown', eyes: 'heart' } } : undefined),
      ownerTurn: () => ({}),
      ownerDevice: () => undefined
    })
    const orch = d.orch as unknown as {
      sendToThreadAsAgent(threadId: string, input: { content: string }, options: Record<string, unknown>): Promise<{ runId: string; replayed?: boolean }>
    }
    const settled = (run: string) => waitFor(() => ['completed', 'failed', 'cancelled', 'interrupted'].includes(d.engine.getRun(run)?.status ?? ''), `run ${run}`)
    return { d, project, chat, actor, orch, settled }
  }

  it.each(['recovery first', 'Continue first', 'new message first', 'Stop since'] as const)('continues that run at most once, with %s', async (order) => {
    const w = world()
    const target = w.d.store.createThread('Cut off', w.project.id)
    w.d.orch.setThreadModelOverride(target.id, PI)
    const cut = await w.d.engine.dispatch({ kind: 'send', starter: 'local', threadId: target.id, clientRequestId: 'before-restart', source: 'gui' })
    if (cut.status !== 'accepted') throw new Error('send rejected')
    w.d.engine.markStarting(cut.runId)
    w.d.engine.markRunning(cut.runId)
    w.d.engine.markTerminal(cut.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    const recover = (key: string) => w.orch.sendToThreadAsAgent(target.id, { content: 'Carry on where you stopped.' }, {
      clientRequestId: `thread_send:${w.chat.id}:act-1:${key}`, actor: w.actor, continuation: { runId: cut.runId, restartRecovery: true }
    })
    const manual = () => w.d.orch.send('Continue where you left off.', false, { threadId: target.id, clientRequestId: `continue:${cut.runId}`, continuationOfRunId: cut.runId })
    if (order === 'Stop since') {
      w.d.engine.stopSubtree({ threadId: target.id, clientRequestId: 'owner-stop' })
      await expect(recover('r1')).rejects.toMatchObject({ code: 'continuation_stopped' })
      expect(w.d.engine.listRuns(target.id)).toHaveLength(1)
      return
    }
    if (order === 'Continue first') {
      await manual()
      await expect(recover('r1')).rejects.toMatchObject({ code: 'continuation_exists' })
    } else if (order === 'new message first') {
      // A person's ordinary new message, which names no run it continues, is admitted after the bot read the thread and
      // before its recovery reaches the Run Engine: the thread carried on, so the recovery is refused.
      await w.d.orch.send('Something new.', false, { threadId: target.id, clientRequestId: 'new-message' })
      await expect(recover('r1')).rejects.toMatchObject({ code: 'continuation_exists' })
    } else {
      const recovered = await recover('r1')
      expect(w.d.engine.getRun(recovered.runId)?.outcome?.continuationOf).toBe(cut.runId)
      // The same request again replays; another key, or the person's Continue, makes no second continuation.
      expect(await recover('r1')).toMatchObject({ runId: recovered.runId, replayed: true })
      await expect(recover('r2')).rejects.toMatchObject({ code: 'continuation_exists' })
      await expect(manual()).rejects.toMatchObject({ code: 'continuation_exists' })
      await w.settled(recovered.runId)
      expect(w.d.orch.getMessages(target.id).some((entry) => entry.role === 'system' && entry.content === 'Continuing run 1 after a restart.')).toBe(true)
    }
    expect(w.d.engine.listRuns(target.id)).toHaveLength(2)
  })

  it.each(['new message first', 'nothing since'] as const)('a restart the owner tapped goes only while its run is still the thread\'s latest, with %s', async (order) => {
    const w = world()
    const target = w.d.store.createThread('Stopped', w.project.id)
    w.d.orch.setThreadModelOverride(target.id, PI)
    const stopped = await w.d.engine.dispatch({ kind: 'send', starter: 'local', threadId: target.id, clientRequestId: 'before-stop', source: 'gui' })
    if (stopped.status !== 'accepted') throw new Error('send rejected')
    w.d.engine.markStarting(stopped.runId)
    w.d.engine.markRunning(stopped.runId)
    w.d.engine.markTerminal(stopped.runId, 'interrupted', { interruptedBy: 'user' })
    // The person's ordinary new message is admitted after the bot's checks and before its restart reaches the thread.
    if (order === 'new message first') await w.d.orch.send('Something new.', false, { threadId: target.id, clientRequestId: 'new-message' })
    const restart = () => w.orch.sendToThreadAsAgent(target.id, { content: 'Restart where you stopped.' }, {
      clientRequestId: `thread_send:${w.chat.id}:act-1:restart:${target.id}`, actor: w.actor, predecessor: stopped.runId
    })
    if (order === 'new message first') {
      await expect(restart()).rejects.toMatchObject({ code: 'continuation_superseded' })
      expect(w.d.engine.listRuns(target.id)).toHaveLength(2)
    } else {
      expect((await restart()).runId).toBeTruthy()
      expect(w.d.engine.listRuns(target.id)).toHaveLength(2)
    }
  })
})