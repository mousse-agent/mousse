/**
 * A bot answers for the threads it started (supervision): a real `OrchestratorService` and Run Engine over a temporary
 * profile, with the bot's threads faked as `botThreadsDaemon.test.ts` does. The bot that started a thread answers that
 * thread's own questions and approvals, whoever started the turn, labelled as the bot that started it and held to the
 * thread's own mode; and such a request is marked supervised (no ping, not in Needs me) only while the bot can answer it.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalTag } from '../../src/mms/orchestrator/UserQuestionService'
import { BOT_THREAD_ACT_TOOLS, BOT_THREAD_READ_TOOLS } from '../../src/shared/bots/personal/manifest'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import type { PermissionMode } from '../../src/shared/permissionMode'
import type { AgentActor } from '../../src/mms/run/types'
import type { UserQuestion, UserQuestionAnswers } from '../../src/shared/types'
import { appTurn } from './appToolsFixture'
import { phase6Daemon, piAdapter, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

const QUESTION: UserQuestion[] = [{ id: 'db', prompt: 'Which database?', options: [{ id: 'pg', label: 'Postgres' }, { id: 'sqlite', label: 'SQLite' }] }]
const APPROVAL: UserQuestion[] = [{ id: 'permission', prompt: 'Allow a command?\nnpm test', options: [{ id: 'allow', label: 'Allow once' }, { id: 'allow_always', label: 'Always for this thread' }, { id: 'reject', label: 'Reject' }] }]
const tag = (action: ApprovalTag['action'] = 'command', reason?: string): ApprovalTag => ({
  action,
  permissionKey: `test:${action}`,
  ...(reason ? { reason } : {}),
  options: [{ id: 'allow', decision: 'allow', scope: 'once' }, { id: 'allow_always', decision: 'allow', scope: 'always' }, { id: 'reject', decision: 'reject' }],
  tool: { name: 'Bash', input: { command: 'npm test' }, cwd: '/work' }
})

describe('a bot answers for the threads it started', () => {
  const homes: string[] = []
  const daemons: Phase6Daemon[] = []
  let previousHome: string | undefined
  afterEach(async () => {
    for (const daemon of daemons.splice(0).reverse()) {
      daemon.questions.shutdown()
      await daemon.stop().catch(() => undefined)
    }
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  /**
   * Two bots, alpha (b1) and beta (b2), each with a chat thread holding a turn with every thread tool. `job` is a thread
   * alpha started; `child` its subagent.
   */
  const world = () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-bot-supervision-'))
    previousHome ??= process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    homes.push(home)
    const d = phase6Daemon(home, [piAdapter(() => 'done')])
    daemons.push(d)
    mkdirSync(join(home, 'project'))
    const project = d.projects.openProject(join(home, 'project'))
    const held = new Set([...BOT_THREAD_READ_TOOLS, ...BOT_THREAD_ACT_TOOLS])
    const chats = { b1: d.store.createThread('alpha', project.id), b2: d.store.createThread('beta', project.id) }
    const names: Record<string, string> = { b1: 'alpha', b2: 'beta' }
    const actors: Record<string, AgentActor> = {}
    for (const [botId, chat] of Object.entries(chats)) {
      const runId = `run:${botId}`
      d.orch.appToolTurns.register(appTurn({ threadId: chat.id, runId, bot: { activationId: `act-${botId}`, appTools: held } as unknown as BotAuthority }))
      actors[botId] = { kind: 'agent', threadId: chat.id, runId, toolCallId: `call-${botId}` }
    }
    const botOfChat = (threadId: string) => Object.entries(chats).find(([, chat]) => chat.id === threadId)?.[0]
    d.orch.setBotThreads({
      roleOf: (threadId) => (botOfChat(threadId) ? 'activation' : undefined),
      botOf: (threadId) => {
        const botId = botOfChat(threadId)
        return botId ? { botId, name: names[botId]! } : undefined
      },
      ownerTurn: () => ({})
    })
    const paused = new Set<string>()
    d.orch.setBotSupervision((botId) => (names[botId] && !paused.has(botId) ? { name: names[botId]! } : undefined))
    const job = d.store.createThread('Fix login', project.id, undefined, { createdByThreadId: chats.b1.id, startedByBot: { botId: 'b1', name: 'alpha' } })
    d.store.updateThreadMeta(job.id, { permissionMode: 'full' })
    const child = d.store.createThread('Child', project.id, undefined, { lineage: { parentThreadId: job.id, rootThreadId: job.id, relationship: 'subagent' } })
    let sends = 0
    /** A run working in `threadId`, started by a person (`gui`) or not (`internal`), in `mode`. */
    const runIn = async (threadId: string, source: 'gui' | 'internal' = 'internal', mode: PermissionMode = 'ask') => {
      const sent = await d.engine.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: `send-${++sends}`, source })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      d.engine.markStarting(sent.runId)
      const run = d.engine.markRunning(sent.runId)
      d.engine.recordExecutionBinding(run.runId, { instanceId: 'pi:openai', driver: 'pi', accountGeneration: 0, homeId: 'default', configRevision: 0, model: 'gpt-replay', policy: { mode: 'default', origin: 'interactive', approvals: 'ask', permissionMode: mode } })
      return run.runId
    }
    /** Asks in `threadId`; returns the request id and what the asking agent gets back. */
    const ask = (threadId: string, approval?: ApprovalTag) => {
      const answered = d.questions.requestAnswers(approval ? APPROVAL : QUESTION, threadId, approval ? { approval } : {}).catch((error: unknown) => error)
      const requestId = d.questions.listPendingForThread(threadId).at(-1)!.requestId
      return { requestId, answered }
    }
    let calls = 0
    const host = d.orch.mcpToolHost()
    const answer = (botId: 'b1' | 'b2', threadId: string, requestId: string, answers: UserQuestionAnswers, key = `k${++calls}`) =>
      host.answerApproval!(threadId, requestId, answers, { clientRequestId: `approval_respond:${actors[botId]!.threadId}:${key}`, actor: { ...actors[botId]!, toolCallId: key } })
    const rows = (threadId: string) => d.orch.getOrCreateSession(threadId).messages
    return { d, project, job, child, paused, runIn, ask, answer, rows }
  }

  it('approves on a thread it started, named as itself, no wider than the thread\'s own mode', async () => {
    const w = world()
    await w.runIn(w.job.id)
    const asked = w.ask(w.job.id, tag('command'))
    expect(w.answer('b1', w.job.id, asked.requestId, { permission: 'allow' })).toEqual({ ok: true, decision: 'allow', replayed: false })
    expect(w.d.engine.approvals.get(asked.requestId)).toMatchObject({ status: 'answered', answeredBy: { kind: 'agent' } })
    expect(w.rows(w.job.id).some((row) => row.role === 'system' && /^Approved by alpha \(the bot that started this thread\)/.test(String(row.content)))).toBe(true)
    // Once the owner narrows the thread to Auto-accept edits, a command is above it; an edit is not.
    w.d.store.updateThreadMeta(w.job.id, { permissionMode: 'accept_edits' })
    const command = w.ask(w.job.id, tag('command'))
    expect(w.answer('b1', w.job.id, command.requestId, { permission: 'allow' })).toEqual({ ok: false, reason: 'mode_forbids' })
    const edit = w.ask(w.job.id, tag('edit'))
    expect(w.answer('b1', w.job.id, edit.requestId, { permission: 'allow' })).toMatchObject({ ok: true, decision: 'allow' })
  })

  it('refuses what the provider keeps for a person and "always", on a thread it started', async () => {
    const w = world()
    await w.runIn(w.job.id)
    const reserved = w.ask(w.job.id, tag('command', 'One of your own Claude Code rules asks about this, so it asks in Full access too.'))
    expect(w.answer('b1', w.job.id, reserved.requestId, { permission: 'allow' })).toEqual({ ok: false, reason: 'person_only' })
    w.d.questions.dismiss(reserved.requestId)
    const asked = w.ask(w.job.id, tag('command'))
    expect(w.answer('b1', w.job.id, asked.requestId, { permission: 'allow_always' })).toEqual({ ok: false, reason: 'agent_no_standing_grant' })
    expect(w.d.engine.approvals.get(asked.requestId)).toMatchObject({ status: 'pending' })
  })

  it('marks a request supervised only while its bot can answer it: not a paused bot, not a subagent\'s, whoever started the turn', async () => {
    const w = world()
    await w.runIn(w.job.id)
    const asked = w.ask(w.job.id, tag('command'))
    expect(w.d.orch.supervisorOf(w.job.id, asked.requestId)).toEqual({ botId: 'b1', name: 'alpha' })
    expect(w.d.orch.waitSupervised(w.job.id)).toBe(true)
    // A secret request waits for the owner alone.
    expect(w.d.orch.waitSupervised(w.job.id, true)).toBe(false)
    // Paused (or deleted, or "use your threads" off): the owner is asked again.
    w.paused.add('b1')
    expect(w.d.orch.supervisorOf(w.job.id, asked.requestId)).toBeUndefined()
    expect(w.d.orch.waitSupervised(w.job.id)).toBe(false)
    w.paused.delete('b1')
    // The thread's subagent is the owner's; a turn the owner started in another thread the bot started is the bot's.
    await w.runIn(w.child.id)
    const below = w.ask(w.child.id)
    expect(w.d.orch.supervisorOf(w.child.id, below.requestId)).toBeUndefined()
    const mine = w.d.store.createThread('Owner took over', w.project.id, undefined, { startedByBot: { botId: 'b1', name: 'alpha' } })
    await w.runIn(mine.id, 'gui')
    const owners = w.ask(mine.id)
    expect(w.d.orch.supervisorOf(mine.id, owners.requestId)).toEqual({ botId: 'b1', name: 'alpha' })
    expect(w.d.orch.waitSupervised(mine.id)).toBe(true)
  })
})
