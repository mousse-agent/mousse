/**
 * Owner answers a bot relays (docs/plans/owner-answer-relay.md), the thread's side: a real `OrchestratorService`, Run
 * Engine and tool registry over a temporary profile, with the bot's threads faked as botSupervision.test.ts does and its
 * bindings (`BotThreads.ownerReplies`, bots.db's side: tests/bots/ownerAnswerRelay.test.ts) kept in a map. The thread's
 * agent asks with `question_ask` and the bot relays with `request_answer` `ownerReply`, both through the registry.
 *
 * Inputs, by the rules of the design:
 * - what the owner gave: typed words with every kind of whitespace, a tap, typed words equal to an option id
 * - what asked: Mousse's `question_ask` (the only origin that takes a relay), a question asked any other way (a
 *   provider's own, or a tool approval asked as a plain question), an approval whose save failed, two questions at once,
 *   a question asked without waiting
 * - the binding: refused by the bot's side, bound to another request, already reserved by a call that never finished
 * - who: the bot that started the thread, another of the owner's bots
 * - order: the owner answers in the thread first; the same call again; another call with the same binding
 * - after: Forget, a handoff to another provider, a fork
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { ApprovalTag } from '../../src/mms/orchestrator/UserQuestionService'
import type { McpCallRequest } from '../../src/mms/run/mcp/appTools'
import { BOT_THREAD_ACT_TOOLS, BOT_THREAD_READ_TOOLS } from '../../src/shared/bots/personal/manifest'
import type { OwnerReplyBinding, OwnerReplyBindings, OwnerReplyState } from '../../src/shared/bots/personal/authority'
import { botMessageLink, keptToolOutput, ownerRelayLine, RELAYED_RESULT_KEPT, relayedNote, relayedResultText } from '../../src/shared/ownerRelay'
import { transcriptSink } from '../support/transcriptSink'
import type { UserQuestion } from '../../src/shared/types'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { RunCounters } from '../../src/mms/harness/budget'
import { appTurn } from './appToolsFixture'
import { phase6Daemon, piAdapter, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

const OWNER_TEXT = '  Use the\n\n  staging\tdb,   not prod.  \n'
const DB: UserQuestion = { id: 'db', prompt: 'Which database?', options: [{ id: 'pg', label: 'Postgres' }, { id: 'sqlite', label: 'SQLite' }] }
const APPROVAL: UserQuestion[] = [{ id: 'permission', prompt: 'Allow a command?\nnpm test', options: [{ id: 'allow', label: 'Allow once' }, { id: 'reject', label: 'Reject' }] }]
const TAG: ApprovalTag = { action: 'command', permissionKey: 'test:command', options: [{ id: 'allow', decision: 'allow', scope: 'once' }, { id: 'reject', decision: 'reject' }], tool: { name: 'Bash', input: { command: 'npm test' }, cwd: '/work' } }

/** A bot chat turn's authority, holding `appTools`. */
const authority = (activationId: string, appTools: string[]) => createBotAuthority({
  activationId, role: 'activation', permissions: { tools: [], appTools, mcp: [], skills: [], workspace: null },
  waiting: () => false, counters: new RunCounters(), time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null
})

describe('a bot relays its owner\'s answer to a question of a thread it started', () => {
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

  const world = async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-owner-relay-'))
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
    /** A run working in `threadId` now, as a turn's tools need. */
    const running = async (threadId: string, key: string) => {
      const sent = await d.engine.dispatch({ kind: 'send', threadId, clientRequestId: key, source: 'internal' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      d.engine.markStarting(sent.runId)
      const run = d.engine.markRunning(sent.runId)
      d.engine.recordExecutionBinding(run.runId, { instanceId: 'pi:openai', driver: 'pi', accountGeneration: 0, homeId: 'default', configRevision: 0, model: 'gpt-replay', policy: { mode: 'default', origin: 'interactive', approvals: 'ask', permissionMode: 'ask' } })
      return run
    }
    const chatRuns: Record<string, string> = {}
    for (const [botId, chat] of Object.entries(chats)) {
      chatRuns[botId] = (await running(chat.id, `send-${botId}`)).runId
      d.orch.appToolTurns.register(appTurn({ threadId: chat.id, runId: chatRuns[botId]!, bot: authority(`act-${botId}`, [...held]) }))
    }
    const botOfChat = (threadId: string) => Object.entries(chats).find(([, chat]) => chat.id === threadId)?.[0]

    // bots.db's side, as a map: each binding, and where it stands.
    const bindings = new Map<string, { botId: string; binding: OwnerReplyBinding | { refused: string }; state?: OwnerReplyState; target?: { threadId: string; requestId: string } }>()
    const ownerReplies: OwnerReplyBindings = {
      targetOf: (botId, id) => {
        const entry = bindings.get(id)
        if (entry?.botId !== botId) return undefined
        return entry.target ?? ('target' in entry.binding ? { threadId: entry.binding.target.threadId, requestId: entry.binding.target.requestId } : undefined)
      },
      resolve: (botId, _activationId, id) => {
        const entry = bindings.get(id)
        return entry?.botId === botId ? entry.binding : { refused: 'no such answer' }
      },
      stateOf: (_botId, id) => bindings.get(id)?.state,
      reserve: (_botId, id, key) => {
        const entry = bindings.get(id)!
        if (entry.state) return { fresh: false, was: entry.state }
        entry.state = { state: 'reserved', key }
        return { fresh: true }
      },
      record: (_botId, id, outcome) => {
        const entry = bindings.get(id)!
        if (entry.state?.state !== 'reserved') return
        entry.state = 'delivered' in outcome
          ? { state: 'delivered', key: entry.state.key, threadId: outcome.delivered.threadId, ...(outcome.delivered.rowId ? { rowId: outcome.delivered.rowId } : {}) }
          : { state: 'closed', key: entry.state.key, reason: outcome.closed }
      }
    }
    d.orch.setBotThreads({
      roleOf: (threadId) => (botOfChat(threadId) ? 'activation' : undefined),
      botOf: (threadId) => {
        const botId = botOfChat(threadId)
        return botId ? { botId, name: names[botId]! } : undefined
      },
      ownerTurn: () => ({}),
      ownerReplies
    })
    d.orch.setBotSupervision((botId) => (names[botId] ? { name: names[botId]! } : undefined))
    const job = d.store.createThread('Fix login', project.id, undefined, { createdByThreadId: chats.b1.id, startedByBot: { botId: 'b1', name: 'alpha' } })
    d.orch.setThreadPermissionMode(job.id, 'full')
    const run = await running(job.id, 'send-job')
    d.orch.appToolTurns.register(appTurn({ threadId: job.id, runId: run.runId }))

    const registry = d.orch.mcpToolRegistry()
    const callAs = (threadId: string, runId: string, toolCallId: string): McpCallRequest => ({
      credential: { threadId, runId, provider: 'codex', accessLevel: 'manage', binding: 'drained_turn', current: () => true },
      toolCallId,
      signal: new AbortController().signal
    })
    let calls = 0
    /** The thread's agent asks with `question_ask`; the request it waits on, and the tool result it gets back. */
    const ask = async (args: Record<string, unknown> = { questions: [DB] }) => {
      const before = new Set(d.questions.listShownForThread(job.id).map((entry) => entry.requestId))
      const result = registry.call('question_ask', args, callAs(job.id, run.runId, `ask-${++calls}`))
      let requestId: string | undefined
      await vi.waitFor(() => {
        requestId = d.questions.listShownForThread(job.id).find((entry) => !before.has(entry.requestId))?.requestId
        expect(requestId).toBeDefined()
      })
      return { requestId: requestId!, result }
    }
    /** The owner's answer bound in bot `botId`'s chat as `id`, to `requestId`. */
    const bind = (id: string, requestId: string, answer: OwnerReplyBinding['answer'], botId: 'b1' | 'b2' = 'b1') =>
      bindings.set(id, { botId, binding: { target: { threadId: job.id, requestId, questionId: 'db' }, answer, messageId: `bm_${id}`, botName: names[botId]! } })
    /** The bot passes it on: `request_answer` with `ownerReply`, as the bot's chat turn calls it. */
    const relay = async (ownerReply: string, requestId: string, key = `relay-${++calls}`, botId: 'b1' | 'b2' = 'b1') => {
      const outcome = await registry.call('request_answer', { requestId, ownerReply, clientRequestId: key }, callAs(chats[botId].id, chatRuns[botId]!, key))
      return JSON.parse(outcome.text) as Record<string, unknown>
    }
    const relayRows = () => d.orch.getOrCreateSession(job.id).messages.filter((message) => message.ownerRelay)
    return { d, job, run, chats, bindings, ask, bind, relay, relayRows }
  }

  it('delivers the exact saved words, marked as the user\'s through the bot, to the asking agent and the transcript', async () => {
    const w = await world()
    const asked = await w.ask()
    w.bind('q1', asked.requestId, { kind: 'typed', text: OWNER_TEXT })
    expect(await w.relay('q1', asked.requestId, 'k1')).toMatchObject({ ok: true, answered: 'question', threadId: w.job.id })
    const result = JSON.parse((await asked.result).text) as { answers: Record<string, string>; relayed: Record<string, Record<string, string>> }
    expect(result.answers).toEqual({ db: OWNER_TEXT })
    expect(result.relayed.db).toMatchObject({ from: 'user', via: 'their bot alpha', answered: 'typed', source: botMessageLink('b1', 'bm_q1') })
    // The transcript: one system row whose words live only in `ownerRelay`, never in its text; nothing as the user.
    const [row] = w.relayRows()
    expect(row).toMatchObject({ role: 'system', content: ownerRelayLine('alpha'), ownerRelay: { kind: 'typed', text: OWNER_TEXT, prompt: 'Which database?', botId: 'b1', messageId: 'bm_q1' } })
    expect(row!.content).not.toContain('staging')
    expect(w.d.orch.getOrCreateSession(w.job.id).messages.some((message) => message.role === 'user')).toBe(false)
    expect(w.bindings.get('q1')!.state).toEqual({ state: 'delivered', key: expect.any(String), threadId: w.job.id, rowId: row!.id })
  })

  it('a tap goes as the option it chose; typed words equal to an option id stay typed', async () => {
    const w = await world()
    const tapped = await w.ask()
    w.bind('tap', tapped.requestId, { kind: 'option', optionId: 'pg', label: 'Postgres' })
    expect(await w.relay('tap', tapped.requestId)).toMatchObject({ ok: true })
    expect(JSON.parse((await tapped.result).text)).toMatchObject({ answers: { db: 'pg' }, relayed: { db: { answered: 'tapped an option' } } })
    const typed = await w.ask()
    w.bind('typed', typed.requestId, { kind: 'typed', text: 'pg' })
    expect(await w.relay('typed', typed.requestId)).toMatchObject({ ok: true })
    expect(JSON.parse((await typed.result).text)).toMatchObject({ answers: { db: 'pg' }, relayed: { db: { answered: 'typed' } } })
    expect(w.relayRows().map((row) => ({ text: row.ownerRelay!.text, option: row.ownerRelay!.option?.id }))).toEqual([{ text: undefined, option: 'pg' }, { text: 'pg', option: undefined }])
  })

  it('settles only a waiting question_ask with one question; anything else stays as it was and the binding stays unused', async () => {
    const w = await world()
    const settledLater = vi.fn()
    // A question asked another way (a provider's own, or a tool approval asked as a plain question, with no tag).
    const plain = w.d.questions.requestAnswers([{ id: 'approval', prompt: 'Allow delete_repo?', options: [{ id: 'approve', label: 'Allow' }, { id: 'reject', label: 'Reject' }] }], w.job.id)
    void plain.then(settledLater, settledLater)
    // An approval whose save failed: the public view loses its tag; the request in memory keeps it.
    const create = vi.spyOn(w.d.engine.approvals, 'create').mockImplementation(() => { throw new Error('disk full') })
    const approval = w.d.questions.requestAnswers(APPROVAL, w.job.id, { approval: TAG })
    create.mockRestore()
    void approval.then(settledLater, settledLater)
    const pending = w.d.questions.listPendingForThread(w.job.id).map((entry) => entry.requestId)
    expect(w.d.questions.getRequest(pending[1]!)?.approval).toBeUndefined()
    const two = await w.ask({ questions: [DB, { id: 'size', prompt: 'How big?', options: [{ id: 's', label: 'Small' }, { id: 'l', label: 'Large' }] }] })
    const open = await w.ask({ questions: [DB], wait: false })
    const cases = [
      { name: 'untagged', requestId: pending[0]! },
      { name: 'unsaved approval', requestId: pending[1]! },
      { name: 'two questions', requestId: two.requestId },
      { name: 'without waiting', requestId: open.requestId }
    ]
    for (const entry of cases) {
      w.bind(entry.name, entry.requestId, { kind: 'option', optionId: 'approve', label: 'Allow' })
      const outcome = await w.relay(entry.name, entry.requestId)
      expect({ name: entry.name, ok: outcome.ok, state: w.bindings.get(entry.name)!.state }).toEqual({ name: entry.name, ok: false, state: undefined })
    }
    expect(w.d.questions.listShownForThread(w.job.id).map((entry) => entry.requestId).sort()).toEqual([...pending, two.requestId, open.requestId].sort())
    await Promise.resolve()
    expect(settledLater).not.toHaveBeenCalled()
    expect(w.relayRows()).toEqual([])
  })

  it('fails closed on a source the bot side refuses, an answer bound to another request, and another bot', async () => {
    const w = await world()
    const asked = await w.ask()
    w.bindings.set('gone', { botId: 'b1', binding: { refused: 'Your owner asked you to forget that answer. Nothing was sent.' }, target: { threadId: w.job.id, requestId: asked.requestId } })
    expect(await w.relay('gone', asked.requestId)).toMatchObject({ ok: false, reason: 'source_refused', message: expect.stringContaining('forget') })
    w.bind('other', 'req-elsewhere', { kind: 'typed', text: 'yes' })
    expect(await w.relay('other', asked.requestId)).toMatchObject({ ok: false, reason: 'misbound' })
    w.bind('beta', asked.requestId, { kind: 'typed', text: 'yes' }, 'b2')
    expect(await w.relay('beta', asked.requestId, 'kb', 'b2')).toMatchObject({ ok: false, reason: 'not_supervised' })
    expect(w.d.questions.listPendingForThread(w.job.id).map((entry) => entry.requestId)).toEqual([asked.requestId])
  })

  it('delivers once: the same call replays, another call is told, and one Mousse stopped in the middle of sends nothing', async () => {
    const w = await world()
    const asked = await w.ask()
    w.bind('once', asked.requestId, { kind: 'typed', text: 'Postgres, please' })
    expect(await w.relay('once', asked.requestId, 'k1')).toMatchObject({ ok: true })
    expect(await w.relay('once', asked.requestId, 'k1')).toMatchObject({ ok: true, replayed: true })
    expect(await w.relay('once', asked.requestId, 'k2')).toMatchObject({ ok: false, reason: 'already_relayed' })
    expect(w.relayRows()).toHaveLength(1)

    // A call reserved the binding and Mousse stopped before it recorded what happened: never sent again.
    const next = await w.ask()
    w.bind('cut', next.requestId, { kind: 'typed', text: 'SQLite' })
    w.bindings.get('cut')!.state = { state: 'reserved', key: 'lost-call' }
    expect(await w.relay('cut', next.requestId, 'k3')).toMatchObject({ ok: false, reason: 'uncertain' })
    expect(w.d.questions.listPendingForThread(w.job.id).map((entry) => entry.requestId)).toEqual([next.requestId])
  })

  it('the owner answering in the thread first wins; the relay sends nothing and keeps its binding unused', async () => {
    const w = await world()
    const asked = await w.ask()
    expect(w.d.questions.settle(asked.requestId, { db: 'sqlite' }, { kind: 'user', via: 'gui' })).toEqual({ ok: true })
    w.bind('late', asked.requestId, { kind: 'typed', text: 'pg' })
    expect(await w.relay('late', asked.requestId)).toMatchObject({ ok: false })
    expect(JSON.parse((await asked.result).text)).toEqual({ db: 'sqlite' })
    expect(w.bindings.get('late')!.state).toBeUndefined()
    expect(w.relayRows()).toEqual([])
  })

  it('never forwards words that hold a value saved as a secret; one saved later is masked wherever the row is kept', async () => {
    const w = await world()
    const masker = (secret: string) => (text: string) => text.split(secret).join('••••')
    const failing = () => { throw new Error('secrets unreadable') }
    // The thread's own secrets, the bot's (its chat's), the profile's store, and a masker that fails: each refuses.
    const cases: Array<{ name: string; text: string; secrets: Parameters<typeof w.d.orch.setSecrets>[0] }> = [
      { name: 'thread', text: 'the password is hunter2', secrets: { tools: {} as never, masker: (threadId) => (threadId === w.job.id ? masker('hunter2') : undefined) } },
      { name: 'bot', text: 'use chat-secret', secrets: { tools: {} as never, masker: (threadId) => (threadId === w.chats.b1.id ? masker('chat-secret') : undefined) } },
      { name: 'store', text: 'store-secret it is', secrets: { tools: {} as never, masker: () => undefined, storeMasker: () => masker('store-secret') } },
      { name: 'failing', text: 'anything', secrets: { tools: {} as never, masker: () => failing } }
    ]
    for (const entry of cases) {
      w.d.orch.setSecrets(entry.secrets)
      const asked = await w.ask()
      w.bind(entry.name, asked.requestId, { kind: 'typed', text: entry.text })
      const outcome = await w.relay(entry.name, asked.requestId)
      expect({ name: entry.name, reason: outcome.reason, state: w.bindings.get(entry.name)!.state }).toEqual({ name: entry.name, reason: 'protected_value', state: undefined })
      expect(w.d.questions.listPendingForThread(w.job.id).map((pending) => pending.requestId)).toContain(asked.requestId)
      w.d.questions.dismiss(asked.requestId)
    }
    expect(w.relayRows()).toEqual([])

    // Words with no secret in them go; a value saved as a secret afterwards is masked in the row as kept and as shown.
    w.d.orch.setSecrets(undefined)
    const asked = await w.ask()
    w.bind('later', asked.requestId, { kind: 'typed', text: 'pick the vault-key one' })
    expect(await w.relay('later', asked.requestId)).toMatchObject({ ok: true })
    w.d.orch.setSecrets({ tools: {} as never, masker: (threadId) => (threadId === w.job.id ? masker('vault-key') : undefined) })
    expect(JSON.stringify(w.d.orch.getMessagesForPersistence(w.job.id))).not.toContain('vault-key')
    expect(w.relayRows()[0]!.ownerRelay!.text).toBe('pick the •••• one')
  })

  it('Forget blanks the words in the thread\'s row; a handoff and a fork never carry them', async () => {
    const w = await world()
    // A turn of the conversation before: what a handoff and a fork do carry.
    w.d.orch.recordAgentDefinitionMessages(w.job.id, [
      { id: 'u1', role: 'user', content: 'Fix the login page', timestamp: new Date().toISOString(), turnId: w.run.runId },
      { id: 'a1', role: 'assistant', content: 'Which database should I use?', timestamp: new Date().toISOString(), turnId: w.run.runId }
    ])
    const asked = await w.ask()
    w.bind('words', asked.requestId, { kind: 'typed', text: OWNER_TEXT })
    expect(await w.relay('words', asked.requestId)).toMatchObject({ ok: true })
    await asked.result
    w.d.engine.markTerminal(w.run.runId, 'completed')

    // A handoff to another provider: the conversation goes, the relayed words do not.
    const sent = await w.d.engine.dispatch({ kind: 'send', threadId: w.job.id, clientRequestId: 'send-next', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    w.d.engine.markStarting(sent.runId)
    const target = w.d.engine.markRunning(sent.runId)
    const plan = w.d.engine.handoffs.plan({ threadId: w.job.id, targetRunId: target.runId, from: { provider: 'openai' }, to: { provider: 'claude-subscription', model: 'sonnet' }, caps: CLAUDE_SUBSCRIPTION_CAPABILITIES })
    expect(plan.history.map((item) => item.text)).toContain('Fix the login page')
    expect(JSON.stringify(plan.history)).not.toContain('staging')
    w.d.engine.markTerminal(target.runId, 'completed')

    // A fork: the conversation is copied, the relayed answer stays in its thread.
    const forked = await w.d.engine.forkThread({ sourceThreadId: w.job.id, clientRequestId: 'fork-relay' })
    const copies = w.d.orch.getOrCreateSession(forked.threadId).messages
    expect(copies.some((message) => message.content === 'Fix the login page')).toBe(true)
    expect(copies.some((message) => message.ownerRelay)).toBe(false)

    // Forget: the row keeps who and where, and loses the words; once more changes nothing.
    const [row] = w.relayRows()
    expect(w.d.orch.forgetOwnerRelays([{ threadId: w.job.id, rowId: row!.id }, { threadId: 'gone-thread', rowId: 'x' }])).toEqual([{ threadId: w.job.id, rowId: row!.id }, { threadId: 'gone-thread', rowId: 'x' }])
    const [blank] = w.relayRows()
    expect(blank!.ownerRelay).toEqual({ kind: 'typed', botId: 'b1', botName: 'alpha', messageId: 'bm_words', prompt: 'Which database?', forgotten: true })
    expect(JSON.stringify(w.d.orch.getMessagesForPersistence(w.job.id))).not.toContain('staging')
    expect(w.d.orch.forgetOwnerRelays([{ threadId: w.job.id, rowId: row!.id }])).toHaveLength(1)
  })

  it('checks the words against one strict read of the secrets: one that can\'t be read refuses, though the maskers read it as empty', async () => {
    const w = await world()
    const masker = (secret: string) => (text: string) => text.split(secret).join('••••')
    // The everyday maskers see nothing (they read an unreadable file as empty); the one strict read decides.
    const cases: Array<{ name: string; text: string; strictMasker: (threadIds: readonly string[]) => ((text: string) => string) | undefined }> = [
      { name: 'unreadable', text: 'nothing secret here', strictMasker: () => { throw new Error('The secret store could not be read.') } },
      { name: 'held', text: 'it is profile-key', strictMasker: (threadIds) => (threadIds.includes(w.job.id) && threadIds.includes(w.chats.b1.id) ? masker('profile-key') : undefined) }
    ]
    for (const entry of cases) {
      w.d.orch.setSecrets({ tools: {} as never, masker: () => undefined, storeMasker: () => undefined, strictMasker: entry.strictMasker })
      const asked = await w.ask()
      w.bind(entry.name, asked.requestId, { kind: 'typed', text: entry.text })
      expect({ name: entry.name, outcome: await w.relay(entry.name, asked.requestId), state: w.bindings.get(entry.name)!.state }).toMatchObject({ name: entry.name, outcome: { ok: false, reason: 'protected_value' }, state: undefined })
      w.d.questions.dismiss(asked.requestId)
    }
    expect(w.relayRows()).toEqual([])
  })

  it('a Forget whose save fails leaves the row as it was and to do, never counted as done', async () => {
    const w = await world()
    const asked = await w.ask()
    w.bind('save', asked.requestId, { kind: 'typed', text: OWNER_TEXT })
    expect(await w.relay('save', asked.requestId)).toMatchObject({ ok: true })
    // The row is named in the reservation before it is written, and recorded as delivered under the same id.
    const [row] = w.relayRows()
    expect(w.bindings.get('save')!.state).toMatchObject({ state: 'delivered', rowId: row!.id })
    const orch = w.d.orch as unknown as { persistFn?: (threadId?: string | null) => void }
    const save = orch.persistFn
    orch.persistFn = () => { throw new Error('disk full') }
    expect(w.d.orch.forgetOwnerRelays([{ threadId: w.job.id, rowId: row!.id }])).toEqual([])
    expect(w.relayRows()[0]!.ownerRelay).toMatchObject({ text: OWNER_TEXT })
    expect(w.relayRows()[0]!.ownerRelay!.forgotten).toBeUndefined()
    // Once it can be saved, the next sweep blanks it.
    orch.persistFn = save
    expect(w.d.orch.forgetOwnerRelays([{ threadId: w.job.id, rowId: row!.id }])).toHaveLength(1)
    expect(w.relayRows()[0]!.ownerRelay).toMatchObject({ forgotten: true })
  })
})

describe('the tool row of a relayed question_ask', () => {
  // What askUser returns for a relayed answer, its note built as it builds it.
  const note = relayedNote({ kind: 'typed', botId: 'b1', botName: 'alpha', messageId: 'bm_1' })
  const relayed = relayedResultText({ db: OWNER_TEXT }, { db: note })
  const call = (sink: ReturnType<typeof transcriptSink>['sink'], callId: string, named: { title: string; details: string[] }, response: string) => {
    sink.tool({ kind: 'mcp_tool_call', phase: 'start', callId, summary: '', ...named })
    sink.tool({ kind: 'mcp_tool_call', phase: 'complete', callId, summary: 'The tool returned successfully.', ...named, response })
  }

  const outputOf = (messages: ReturnType<typeof transcriptSink>['messages'], index: number) => (messages[index]!.activity as { output?: string } | undefined)?.output

  it('keeps a fixed line for Mousse\'s question_ask, never the words, in each runtime\'s spelling of it', () => {
    const { sink, messages } = transcriptSink()
    call(sink, 'pi', { title: 'Tool question_ask', details: ['Tool: question_ask'] }, relayed)
    call(sink, 'claude', { title: 'mcp__mousse__question_ask', details: [] }, relayed)
    // ACP names a Mousse tool by its title, and reports the result as the row's output.
    const acp = { title: 'question_ask (mousse MCP Server)', details: [] }
    sink.tool({ kind: 'mcp_tool_call', phase: 'start', callId: 'acp', summary: '', ...acp, activity: { toolName: acp.title } })
    sink.tool({ kind: 'mcp_tool_call', phase: 'complete', callId: 'acp', summary: 'The tool returned successfully.', ...acp, activity: { output: relayed } })
    expect([0, 1, 2].map((index) => outputOf(messages, index))).toEqual([RELAYED_RESULT_KEPT, RELAYED_RESULT_KEPT, RELAYED_RESULT_KEPT])
    expect(JSON.stringify(messages)).not.toContain('staging')
    // Cut to its head, as a runtime cuts a long result, it still says it was relayed.
    expect(keptToolOutput('question_ask', relayed.slice(0, 200))).toBe(RELAYED_RESULT_KEPT)
  })

  it('knows the tool by an old name the registry still takes, and the result however it is spaced', () => {
    const { sink, messages } = transcriptSink()
    // `ask_user` is `question_ask` to the registry (`canonicalToolName`), in ACP's spelling too.
    call(sink, 'alias', { title: 'mcp__mousse__ask_user', details: [] }, relayed)
    call(sink, 'acp-alias', { title: 'ask_user (mousse MCP Server)', details: [] }, relayed)
    // A runtime that hands the result on compact (Codex's structured content) or re-serialised from its object (ACP).
    const compact = JSON.stringify(JSON.parse(relayed))
    call(sink, 'compact', { title: 'mcp__mousse__question_ask', details: [] }, compact)
    const acp = { title: 'question_ask (mousse MCP Server)', details: [] }
    sink.tool({ kind: 'mcp_tool_call', phase: 'start', callId: 'raw', summary: '', ...acp, activity: { toolName: acp.title } })
    sink.tool({ kind: 'mcp_tool_call', phase: 'complete', callId: 'raw', summary: 'The tool returned successfully.', ...acp, activity: { output: JSON.stringify({ relayed: { db: note }, answers: { db: OWNER_TEXT } }, null, 1) } })
    expect([0, 1, 2, 3].map((index) => outputOf(messages, index))).toEqual([RELAYED_RESULT_KEPT, RELAYED_RESULT_KEPT, RELAYED_RESULT_KEPT, RELAYED_RESULT_KEPT])
    expect(JSON.stringify(messages)).not.toContain('staging')
  })

  it('a relayed result streamed in pieces is never kept, before it is known or after', () => {
    const { sink, messages } = transcriptSink()
    const acp = { title: 'question_ask (mousse MCP Server)', details: [] }
    const cut = relayed.indexOf('"answers"')
    sink.tool({ kind: 'mcp_tool_call', phase: 'start', callId: 'acp', summary: '', ...acp, activity: { toolName: acp.title } })
    sink.tool({ kind: 'mcp_tool_call', phase: 'update', callId: 'acp', summary: '', ...acp, activity: { output: relayed.slice(0, cut) } })
    expect(outputOf(messages, 0)).toBe(RELAYED_RESULT_KEPT)
    // The answers stream after it is known: they never join it.
    sink.tool({ kind: 'mcp_tool_call', phase: 'update', callId: 'acp', summary: '', ...acp, activity: { output: relayed.slice(cut) } })
    expect(outputOf(messages, 0)).toBe(RELAYED_RESULT_KEPT)
    // A completion that carries only the last piece keeps the fixed line too.
    sink.tool({ kind: 'mcp_tool_call', phase: 'complete', callId: 'acp', summary: 'The tool returned successfully.', ...acp, activity: { output: relayed.slice(cut) } })
    expect(outputOf(messages, 0)).toBe(RELAYED_RESULT_KEPT)
    expect(JSON.stringify(messages)).not.toContain('staging')
  })

  it('keeps every other output as it was: another tool\'s with a relayed field, another Mousse tool\'s, a plain answer', () => {
    const { sink, messages } = transcriptSink()
    const plain = JSON.stringify({ db: 'pg' }, null, 2)
    const lookalike = JSON.stringify({ relayed: { db: 'yes' }, answers: { db: OWNER_TEXT } }, null, 2)
    call(sink, 'github', { title: 'mcp__github__get_issue', details: [] }, relayed)
    call(sink, 'thread_read', { title: 'mcp__mousse__thread_read', details: [] }, relayed)
    call(sink, 'relay-tool', { title: 'mcp__mousse-relay__question_ask', details: [] }, relayed)
    call(sink, 'lookalike', { title: 'mcp__mousse__question_ask', details: [] }, lookalike)
    call(sink, 'plain', { title: 'Tool question_ask', details: ['Tool: question_ask'] }, plain)
    expect([0, 1, 2, 3, 4].map((index) => outputOf(messages, index))).toEqual([relayed, relayed, relayed, lookalike, plain])
  })

  it('never takes the fixed line itself for a relayed result: a call that streams it keeps all it streamed', () => {
    const { sink, messages } = transcriptSink()
    const stream = (callId: string, title: string, pieces: string[]) => {
      sink.tool({ kind: 'mcp_tool_call', phase: 'start', callId, summary: '', title, details: [], activity: { toolName: title } })
      for (const piece of pieces) sink.tool({ kind: 'mcp_tool_call', phase: 'update', callId, summary: '', title, details: [], activity: { output: piece } })
      sink.tool({ kind: 'mcp_tool_call', phase: 'complete', callId, summary: 'The tool returned successfully.', title, details: [] })
    }
    // Another tool, and Mousse's question_ask with an answer that is not relayed, each streaming the line, then more (a
    // tool row's output is what it streamed so far).
    stream('other', 'mcp__github__get_issue', [RELAYED_RESULT_KEPT, `${RELAYED_RESULT_KEPT} and the rest of the issue`])
    stream('own', 'mcp__mousse__question_ask', [RELAYED_RESULT_KEPT, `${RELAYED_RESULT_KEPT} is what the user typed`])
    expect([0, 1].map((index) => outputOf(messages, index))).toEqual([`${RELAYED_RESULT_KEPT} and the rest of the issue`, `${RELAYED_RESULT_KEPT} is what the user typed`])
  })
})
