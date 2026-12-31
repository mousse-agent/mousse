/**
 * Whether new work may go on in a bot's private work thread for what it runs on (`BotEngineHost.workerCompatible`,
 * docs/plans/bot-persistent-workers.md §2), and that a turn there is held to it until its runtime is reached
 * (`PreparedBotTurn.workerPredecessorRunId`). Asked of the real orchestrator, run engine and provider gateway, with a
 * runtime that is scripted and an account each test signs in. What counts throughout: no turn that is refused ever
 * reaches the runtime, so nothing of the thread's history leaves. The same world shows work on such a thread keeping its
 * whole task or splitting off a part (§2): inputs are a child's brief, a correction, an owner's message meanwhile, a late
 * Stop for the work before it, and a revoked grant with an old card and late results.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BotTurnPayload, PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { botItem } from '../../src/mms/bots/memory/items'
import { appToolRegistry, appTurn, fakeAppToolHost } from './appToolsFixture'
import { botFixture, chatOf, createBot, flush } from '../bots/botFixture'
import { createProfileBotMemory } from '../../src/mms/bots/memory/profileMemory'
import { starterManifest } from '../../src/mms/bots/chat/projection'
import { botManifestDigest, compileBotThread } from '../../src/mms/bots/grants/compile'
import { PI_NATIVE_TOOLS } from '../../src/mms/harness/pi/nativeTools'
import type { ProviderSelection } from '../../src/shared/harness/types'
import type { TurnInput } from '../../src/mms/harness/adapter'
import type { Harness } from '../../src/mms/harness/gateway'
import { adapterDriver } from '../../src/mms/run/testkit/harness'
import type { ThreadEvent } from '../../src/mms/run/types'
import { CLAUDE, claudeAdapter, holdTurnStarts, PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon, type ScriptedAdapter } from './phase6Fixture'

vi.setConfig({ testTimeout: 30_000 })

const SELECTION: ProviderSelection = { instanceId: PI.instanceId, model: PI.model }

let home: string
let previousHome: string | undefined
let d: Phase6Daemon
let pi: ScriptedAdapter
let claude: ScriptedAdapter
let onPi: (input: TurnInput) => Promise<string> | string
let homeThread: string
let worker: string
let owned: Set<string>
/** Who is signed in now, as the runtime reads it; undefined: it can't tell. `guess`: an id its driver is not sure of. */
let account: string | undefined
/** This profile has no sign-in for the runtime. */
let notSignedIn: boolean
/** What the bots prepare for the next dispatch, over the defaults. */
let turn: Partial<PreparedBotTurn>
let sends = 0

const harness = () => (d.orch as unknown as { harness: Harness }).harness

/** A bot's turn as it is prepared under the grant a new bot starts with, in a scratch folder of its own. */
const prepared = (payload: BotTurnPayload): PreparedBotTurn => {
  const scratch = join(home, 'scratch', payload.activationId)
  mkdirSync(scratch, { recursive: true })
  const grant = starterManifest()
  const digest = botManifestDigest(grant)
  const compiled = compileBotThread({
    grant, digest, thread: {}, scratch, profileHome: home, remaining: { maxTurns: 40, deadlineMs: 600_000 },
    nativeNames: (tools) => ({ ok: true, names: tools.flatMap((tool) => [...(PI_NATIVE_TOOLS[tool] ?? [])]) })
  })
  if (!compiled.ok) throw new Error(compiled.error.message)
  return {
    activationId: payload.activationId, dispatchN: payload.dispatchN, prompt: `Do ${payload.activationId}`, selection: SELECTION, policy: compiled.policy,
    authority: { time: { signal: new AbortController().signal }, appTools: new Set<string>(), check: () => ({ ok: true }), counters: { charge: () => ({ ok: true as const, count: 1 }) } } as never,
    scratch, skills: [], history: 'thread', ...turn
  }
}

const boot = () => {
  onPi = () => 'The cordless one.\n[ASK_COMPLETE]'
  pi = piAdapter((input) => onPi(input))
  claude = claudeAdapter(() => 'Another answer.')
  const runtime = { identity: async () => account, subjectUnsure: (subject: string) => subject === 'guess', signOut: async () => {}, notSignedIn: () => notSignedIn }
  const caps = { botControl: 'exact', toolControl: 'exact', budgets: 'hard', spendLimits: 'reserved', runtime } as const
  d = phase6Daemon(home, [], { drivers: [adapterDriver(pi, caps), adapterDriver(claude, caps)] })
  d.orch.setPersistCallback((threadId) => {
    if (threadId && d.orch.hasSession(threadId))
      d.store.mutateThreadData(threadId, () => ({ messages: d.orch.liveMessagesForSave(threadId) as never, contextState: d.orch.getContextStateForSave(threadId) ?? null }))
  })
  d.orch.setBotThreads({
    roleOf: (id) => (owned.has(id) ? 'activation' : undefined),
    botOf: (id) => (owned.has(id) ? { botId: 'b1', name: 'alpha' } : undefined),
    homeOf: (id) => (owned.has(id) ? homeThread : undefined)
  })
  d.engine.setBotPort({ authorizeSubagent: () => ({ ok: true }), reserveSubagent: () => {}, onSubagentSettled: () => true })
  d.orch.setBotDispatcher({ prepare: prepared, settle: () => {}, ownerOf: (id) => (owned.has(id) ? 'alpha' : undefined) })
}

/** One main dispatch of the bot's work `activationId`, to its end. */
const work = async (activationId: string, over: Partial<PreparedBotTurn> = {}, threadId = worker) => {
  turn = over
  const sent = await d.engine.sendWithStart({ kind: 'send', starter: 'local', threadId, clientRequestId: `${activationId}:d${sends += 1}`, source: 'bot' },
    (runId): BotTurnPayload => ({ kind: 'bot', runId, threadId, activationId, dispatchN: 1 }))
  if (sent.status !== 'accepted') throw new Error('the run was refused')
  d.orch.notifyEffects()
  await waitFor(() => ['completed', 'failed', 'cancelled', 'interrupted'].includes(d.engine.getRun(sent.runId)!.status), `run ${sent.runId}`)
  return sent.runId
}
const statusOf = (runId: string) => d.engine.getRun(runId)!.status
const compatible = (runId: string, selection = SELECTION, threadId = worker) => d.orch.workerCompatible({ threadId, runId, selection })
/** A turn that was refused, before the runtime had a word of it, for `code`. */
const refused = (runId: string, code: string) => {
  expect(statusOf(runId)).toBe('failed')
  expect(JSON.stringify(d.engine.getRun(runId)!.outcome)).toContain(code)
  expect(pi.turns).toHaveLength(1)
  expect(claude.turns).toHaveLength(0)
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-worker-compatible-')))
  previousHome = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  owned = new Set()
  account = 'owner'
  notSignedIn = false
  boot()
  homeThread = d.store.ensureExecutionThread('bot:b1:home', 'Home', undefined, undefined, { botOwned: true }).id
  worker = d.store.ensureExecutionThread('bot:b1:act:a', 'Work', undefined, { parentTaskId: homeThread }, { botOwned: true }).id
  owned.add(worker)
})
afterEach(async () => {
  await d.stop().catch(() => undefined)
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/**
 * A personal bot over this test's daemon: its real engine, journal and memory, its owner's chat turns and its work all run
 * by the orchestrator. `chat` sends the owner's message and gives what the bot does in that turn its tools.
 */
const personalBot = async () => {
  const f = botFixture()
  f.host.threads.ensureExecutionThread = (key, name, project, ownership) => d.store.ensureExecutionThread(key, name, project, ownership, { botOwned: true })
  const { memory, journal, pack } = createProfileBotMemory({
    memory: { db: f.store.db, clock: () => f.clock.now, log: () => {} },
    activations: f.store,
    journal: {
      asksFirstEnabled: () => true, readThread: id => d.store.loadThreadData(id),
      transcriptStamp: id => d.store.transcriptStamp(id), listThreads: () => []
    }
  })
  f.host.ownerAskMemory = memory
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hi.' })
  f.candidates[0] = SELECTION
  f.host.runs = () => d.engine
  f.host.journal = journal
  f.host.context = pack
  f.host.clearContext = id => d.orch.clearConversationContext(id)
  f.host.workerIdle = input => d.orch.workerIdle(input)
  f.host.workerCompatible = input => d.orch.workerCompatible(input)
  f.host.notifyEffects = () => d.orch.notifyEffects()
  const chatThread = f.store.registry(botId)!.homeThreadId!
  /** The turns the runtimes were given for work, not for the chat. */
  const workTurns = () => [...pi.turns, ...claude.turns].filter((seen) => seen.threadId !== chatThread)
  let inChat: (runId: string) => Promise<void> = async () => {}
  /** Each turn as the bots prepared it, by its run. */
  const turns = new Map<string, PreparedBotTurn>()
  /** Changes a turn as the bot prepared it. */
  const hooks: { prepared?: (made: PreparedBotTurn) => void } = {}
  /** Wires the bots into the daemon. */
  const attach = () => {
    const prepare = f.bots.prepare.bind(f.bots)
    vi.spyOn(f.bots, 'prepare').mockImplementation((payload) => {
      const made = prepare(payload)
      if ('refused' in made) return made
      hooks.prepared?.(made)
      turns.set(payload.runId, made)
      return made
    })
    onPi = async (input) => {
      if (input.threadId !== chatThread) return 'The cordless one.\n[ASK_COMPLETE]'
      await inChat(input.runId!)
      return 'On it.'
    }
    Object.assign(pi, { threadQuiet: () => true })
    d.orch.setBotThreads(f.bots)
    d.engine.setBotPort(f.bots)
    d.orch.setBotDispatcher(f.bots)
  }
  attach()
  /** Mousse stops and starts again, its bots after its daemon as in the app. */
  const restart = async () => {
    f.bots.close()
    await d.shutdown()
    boot()
    f.bots = new BotEngine(f.host)
    attach()
    await f.bots.reconcileOnStartup()
  }
  type Tools = { from: string; save: (...texts: string[]) => string[]; create: (args: Record<string, unknown>) => Promise<{ workId: string; attempt: string; worker?: string; replayed?: true }> }
  const chat = async <T>(text: string, act: (tools: Tools) => Promise<T>): Promise<T> => {
    let result: { value: T } | { error: unknown } | undefined
    inChat = async (runId) => {
      const from = turns.get(runId)!.activationId
      const { id } = f.store.get("SELECT id FROM bot_messages WHERE activation_id = ? AND author = 'owner'", from) as { id: string }
      memory.append({ botId, activationId: from, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: `bm:${id}`, text })
      const app = appToolRegistry(d.engine, fakeAppToolHost({ botRole: () => 'home' }).host, { bots: () => ({ host: f.bots.tools }) })
      app.turns.register(appTurn({ threadId: chatThread, runId, bot: turns.get(runId)!.authority }))
      try {
        result = { value: await act({
          from,
          save: (...texts) => f.bots.tools.ownerAsks!.save(botId, from, texts, memory).map((saved) => saved.ask),
          create: async (args) => {
            const answer = await app.registry.call('thread_create', { kind: 'subagent', ...args }, app.request({ threadId: chatThread, runId, toolCallId: `mcp:${sends += 1}` }))
            if (answer.isError) throw new Error(answer.text)
            return JSON.parse(answer.text)
          }
        }) }
      } catch (error) { result = { error } }
    }
    const from = (await f.bots.service.chatSend({ botId, text, clientRequestId: `chat-${sends += 1}` })).message.activationId!
    await waitFor(() => ['done', 'failed'].includes(f.store.activation(from)!.status), text)
    expect(f.store.activation(from)!.status).toBe('done')
    if (!result) throw new Error('the chat turn never ran')
    if ('error' in result) throw result.error
    return result.value
  }
  const ended = async (workId: string) => {
    await waitFor(() => ['done', 'failed', 'cancelled'].includes(f.store.activation(workId)!.status), `work ${workId}`)
    await flush()
    return f.store.activation(workId)!
  }
  /** Work the bot did and reported, its thread free for other work. */
  const worked = async (workId: string) => {
    expect((await ended(workId)).status).toBe('done')
    const { threadId, runId } = f.store.lastMainDispatch(workId)!
    await waitFor(() => d.orch.workerIdle({ botId, threadId, homeThreadId: chatThread, runId: runId! }), `idle after ${workId}`)
    expect(journal.workerCaptured?.({ botId, threadId, activationId: workId })).toMatchObject({ runId })
    return { threadId, runId: runId! }
  }
  const itemOf = (ask: string) => botItem(memory, botId, f.bots.tools.ownerAsks && String(f.store.get('SELECT item_id FROM bot_owner_asks WHERE ask_id = ?', ask)!.item_id))!
  return { f, botId, chatThread, chat, ended, worked, workTurns, turns, hooks, itemOf, restart }
}

it('admits and runs a second saved ask through the bot, journal, orchestrator and gateway together', async () => {
  const { f, botId, chat, worked, workTurns } = await personalBot()
  try {
    const second = await chat('Compare drills and check the top choice.', async ({ save, create }) => {
      const [first, second] = save('Compare drills.', 'Check the top choice.')
      const a = await create({ ask: first, title: 'Compare drills', brief: 'Compare drills.' })
      const { threadId } = await worked(a.workId)
      const b = await create({ ask: second, title: 'Check it', brief: 'Check the top choice.', worker: a.workId })
      expect(b.worker).toBe(a.workId)
      expect(await worked(b.workId)).toMatchObject({ threadId })
      expect(workTurns()[1]?.priorHistory).toContain('The cordless one.')
      expect(workTurns()[1]?.cwd).not.toBe(workTurns()[0]?.cwd)
      // It kept the whole of it: no child, and one report of its own.
      expect(d.engine.delegations.listForRootActivation(b.workId)).toEqual([])
      return b.workId
    })
    // It shows once the chat turn that asked for it has answered.
    await waitFor(() => chatOf(f, botId).some((message) => message.activationId === second), 'the second report')
    expect(chatOf(f, botId).filter((message) => message.activationId === second)).toHaveLength(1)
  } finally {
    f.close()
  }
})

/**
 * A personal bot's work and its children by script. `work(run)` waits for the turn of that work or child to be with the
 * runtime: `sent` is all the runtime was given for it, `call` its tools as the bots gave them to it, `heard` what
 * Mousse handed it while it works, and `say` ends it with its last words.
 */
const scripted = (p: Awaited<ReturnType<typeof personalBot>>) => {
  const rest = onPi
  type Live = { sent: string; heard: string[]; signal: AbortSignal; call: (tool: string, args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>; say: (text: string) => void }
  const live = new Map<string, Live>()
  const heard = new Map<string, string[]>()
  const app = appToolRegistry(d.engine, fakeAppToolHost({ botRole: (id) => p.f.bots.roleOf(id) }).host, { bots: () => ({ host: p.f.bots.tools }) })
  // As the profile does (`MmsProfileServices`): a child's result goes to its work once it is published.
  const engine = d.engine
  let closed = false
  const deliver = (event: ThreadEvent) => {
    if (event.type === 'delegation.status' && (event.payload as { status?: unknown }).status !== 'running') setImmediate(() => { if (!closed) engine.deliverBotResults() })
  }
  engine.on('event', deliver)
  const start = pi.startTurn.bind(pi)
  vi.spyOn(pi, 'startTurn').mockImplementation((input, sink, ctl, host) => {
    const got: string[] = []
    heard.set(input.runId, got)
    ctl.delivery.register({ offer: (batch) => { got.push(JSON.stringify(batch)); ctl.delivery.consumed(batch.token) } })
    return start(input, sink, ctl, host)
  })
  onPi = (input) => {
    if (input.threadId === p.chatThread) return rest(input)
    const bot = p.turns.get(input.runId)!
    app.turns.register(appTurn({ threadId: input.threadId, runId: input.runId, bot: bot.authority }))
    return new Promise<string>((say) => {
      const { signal, ...sent } = input
      live.set(input.runId, {
        sent: JSON.stringify([sent, bot.prompt, bot.preamble, bot.instructions]), heard: heard.get(input.runId)!, signal, say,
        call: (tool, args) => app.registry.call(tool, args, app.request({ threadId: input.threadId, runId: input.runId, toolCallId: `mcp:${sends += 1}` }))
      })
    })
  }
  const turn = async (runId: () => string | undefined | null) => {
    await waitFor(() => live.has(runId() ?? ''), 'the turn to reach its runtime')
    return { runId: runId()!, ...live.get(runId()!)! }
  }
  return {
    work: (workId: string) => turn(() => p.f.store.lastMainDispatch(workId)?.runId),
    child: (workId: string) => turn(() => d.engine.delegations.listForRootActivation(workId).at(-1)?.childRunId),
    /** Ends every turn still held and the bots, so a test that failed midway leaves the daemon free to stop. */
    close: () => {
      closed = true
      engine.off('event', deliver)
      for (const { say } of live.values()) say('')
      p.f.close()
    }
  }
}

const SPLIT_ASKS = ['Compare drills.', 'Check the top choice.', 'Remember the gate code 4711.']
/** The first of three saved asks done, and the second on its worker, both with the runtime by `scripted`. */
const splitting = async () => {
  const p = await personalBot()
  const { work, child, close } = scripted(p)
  const { a, second, third } = await p.chat(SPLIT_ASKS.join(' '), async ({ save, create }) => {
    const [first, second, third] = save(...SPLIT_ASKS) as [string, string, string]
    return { a: await create({ ask: first, title: 'Compare drills', brief: 'Compare drills.' }), second, third }
  })
  ;(await work(a.workId)).say('The cordless one.\n[ASK_COMPLETE]')
  const on = await p.worked(a.workId)
  const b = await p.chat('Now the check.', ({ create }) => create({ ask: second, title: 'Check it', brief: 'Check the top choice.', worker: a.workId }))
  expect(b.worker).toBe(a.workId)
  const running = await work(b.workId)
  expect(p.f.store.activation(b.workId)!.threadId).toBe(on.threadId)
  expect(running.sent).toContain('The cordless one.')
  const started = await running.call('thread_create', { kind: 'subagent', title: 'Stock', brief: 'Is model X9 in stock at Toolhouse?' })
  expect(started.isError, started.text).toBeFalsy()
  return { ...p, work, close, a, b, second, third, on, running, helper: await child(b.workId) }
}

it('work on a reused worker splits off one part, corrects it, and reports once, whatever a late Stop for the work before it says', async () => {
  const { f, botId, chat, worked, a, b, second, third, on, running, helper, itemOf, close } = await splitting()
  try {
    // The child has its brief, and nothing of the worker's conversation, the work it is part of, or the owner's messages.
    expect(helper.sent).toContain('Is model X9 in stock at Toolhouse?')
    for (const kept of ['cordless', ...SPLIT_ASKS, '4711', 'Now the check.']) expect(helper.sent).not.toContain(kept)

    // What the owner writes meanwhile goes to neither: the work decides what its child hears.
    await chat('The shed key is under the pot.', async () => {})
    expect([running.heard, helper.heard]).toEqual([[], []])

    // The Stop of the work before it, pressed on the thread they share.
    expect(await d.orch.abortRun(on.runId, 'late-stop', on.threadId, 'local')).toMatchObject({ status: 'ignored' })
    expect(await f.bots.stopBotWork({ threadId: on.threadId, runId: on.runId, activationId: a.workId }, 'local')).toBe('changed')
    expect([running.signal.aborted, helper.signal.aborted]).toEqual([false, false])

    const corrected = await running.call('thread_send', { subagent: 'Stock', content: 'It is model X10, not X9.' })
    expect(corrected.isError, corrected.text).toBeFalsy()
    await waitFor(() => helper.heard.length > 0, 'the correction')
    expect(helper.heard).toEqual([expect.stringContaining('It is model X10, not X9.')])
    expect(helper.heard[0]).not.toContain('shed key')

    helper.say('X10 is in stock: 4 left.')
    const result = await running.call('thread_wait', { subagent: 'Stock' })
    expect(result.isError, result.text).toBeFalsy()
    expect(result.text).toContain('X10 is in stock: 4 left.')
    // Nothing of it is the owner's until the work reports it.
    expect(JSON.stringify(chatOf(f, botId))).not.toContain('X10')
    running.say('The X10 is in stock, 4 left.\n[ASK_COMPLETE]')
    await worked(b.workId)
    expect(chatOf(f, botId).filter((message) => JSON.stringify(message).includes('X10'))).toEqual([expect.objectContaining({ activationId: b.workId, text: 'The X10 is in stock, 4 left.' })])
    expect(itemOf(second).state).toBe('done')
    expect(f.store.activation(a.workId)!.status).toBe('done')
    expect(f.store.dispatches(b.workId)).toHaveLength(1)

    // Work that had a child hands its thread to no other: the next starts on its own.
    const c = await chat('And the gate code.', ({ create }) => create({ ask: third, title: 'Gate code', brief: 'Remember the gate code.', worker: b.workId }))
    expect(c.worker).toBe('fresh')
  } finally {
    close()
  }
})

it('a grant revoked while the child works ends both, and neither its late result nor the old approval reaches the work asked for next', async () => {
  const { f, botId, chat, ended, work, b, second, third, running, helper, itemOf, close } = await splitting()
  try {
    const asked = await running.call('permission_ask', { permission: { tool: 'threads' }, reason: 'To look in your threads.' })
    expect(asked.isError, asked.text).toBeFalsy()
    const card = f.store.escalations({ activationId: b.workId })[0]!
    expect(card.status).toBe('open')
    const { digest } = f.store.activeGrant(botId)!
    f.bots.revoke(botId)
    expect((await running.call('thread_send', { subagent: 'Stock', content: 'Hurry.' })).isError).toBe(true)
    await waitFor(() => running.signal.aborted && helper.signal.aborted, 'both turns to be stopped')
    expect(await ended(b.workId)).toMatchObject({ status: 'cancelled', endReason: 'grant_revoked' })

    // Its card can't give back what the owner took.
    expect(f.store.escalation(card.id)?.status).toBe('withdrawn')
    await expect(f.bots.answerAsk(botId, card.id, 'allow')).rejects.toMatchObject({ code: 'ask_answered' })
    expect(f.store.activeGrant(botId)).toBeUndefined()

    // The owner allows the very same permissions again and asks for the next thing.
    expect(f.bots.approve(botId, digest).digest).toBe(digest)
    const c = await chat('Go on with the gate code.', ({ create }) => create({ ask: third, title: 'Gate code', brief: 'Remember the gate code.', worker: b.workId }))
    expect(c.worker).toBe('fresh')
    const next = await work(c.workId)
    expect(next.sent).not.toContain('cordless')

    helper.say('X9 is sold out.')
    running.say('X9 is sold out, I think.\n[ASK_COMPLETE]')
    await waitFor(() => d.engine.getRun(helper.runId)!.status === 'interrupted' && d.engine.getRun(running.runId)!.status === 'interrupted', 'the old turns to end')
    await flush()
    // Re-approval cannot make a card from the previous grant actionable again.
    await expect(f.bots.answerAsk(botId, card.id, 'allow')).rejects.toMatchObject({ code: 'ask_answered' })
    expect(f.store.activeGrant(botId)?.digest).toBe(digest)
    await flush()

    expect(next.heard).toEqual([])
    // The next work knows no such child.
    expect((await next.call('thread_wait', { subagent: 'Stock' })).isError).toBe(true)
    expect(f.store.activation(b.workId)!.status).toBe('cancelled')
    expect(f.store.dispatches(b.workId)).toHaveLength(1)
    next.say('Noted.\n[ASK_COMPLETE]')
    expect((await ended(c.workId)).status).toBe('done')
    expect(JSON.stringify(chatOf(f, botId))).not.toContain('sold out')
    expect(itemOf(second).state).toBe('building')
    expect(itemOf(third).state).toBe('done')
  } finally {
    close()
  }
})

it.each([
  ['of account once the worker is claimed', 'bot_worker_changed'],
  ['of file access once the worker is claimed', 'bot_worker_changed'],
  ['of account while its turn is set up', 'bot_worker_changed'],
  ['of account once its turn is bound', 'binding_stale']
])('a change %s ends the claimed work unsent, and only a new request for it runs, on a thread of its own', async (when, code) => {
  const { f, botId, chat, ended, worked, workTurns, hooks, itemOf } = await personalBot()
  try {
    const change = () => { account = 'someone else' }
    const claimed = await chat('Compare drills and check the top choice.', async ({ save, create }) => {
      const [first, second] = save('Compare drills.', 'Check the top choice.') as [string, string]
      const a = await create({ ask: first, title: 'Compare drills', brief: 'Compare drills.' })
      const on = await worked(a.workId)
      if (when === 'of account once the worker is claimed' || when === 'of file access once the worker is claimed') f.host.workerCompatible = (input) => {
        const suits = d.orch.workerCompatible(input)
        if (when === 'of account once the worker is claimed') change()
        else f.store.setFileAccess(botId, f.store.fileAccess(botId).revision, () => ({ kind: 'wholeComputer', access: 'read' }))
        return suits
      }
      if (when === 'of account while its turn is set up') hooks.prepared = (made) => {
        if (!made.workerPredecessorRunId) return
        const bind = made.beforeBind!
        made.beforeBind = () => { change(); return bind() }
      }
      const start = harness().startTurn.bind(harness())
      if (when === 'of account once its turn is bound') vi.spyOn(harness(), 'startTurn').mockImplementation((spec) => { if (spec.sameAccountOnly) change(); return start(spec) })
      const request = { ask: second, title: 'Check it', brief: 'Check the top choice.', worker: a.workId }
      const b = await create(request)
      expect(b.worker).toBe(a.workId)
      const row = await ended(b.workId)
      expect(row).toMatchObject({ status: 'failed', threadId: on.threadId })
      expect(row.endReason).toContain(code)
      // The same request again is that same work, on the worker it was given: nothing starts.
      const { runId } = f.store.lastMainDispatch(b.workId)!
      expect(await create(request)).toMatchObject({ workId: b.workId, attempt: b.attempt, worker: a.workId, replayed: true })
      expect(await create({ ...request, worker: 'fresh' })).toMatchObject({ workId: b.workId, worker: a.workId, replayed: true })
      expect(f.store.dispatches(b.workId).map((dispatch) => dispatch.runId)).toEqual([runId])
      expect(f.store.dispatch(b.workId, 1)!.prompt).toMatchObject({ continuedFrom: a.workId, continuedRun: on.runId })
      return { a, b, first, second, request, ...on, bRun: runId! }
    })
    const { a, b, first, second, request, threadId, bRun } = claimed
    // Only the first work ever reached a runtime.
    expect(workTurns()).toHaveLength(1)
    // The owner is told, and nothing is tried again by itself.
    expect(f.store.listActivations().filter((row) => row.trigger.kind === 'work')).toHaveLength(2)
    // What failed is found by its own request, which stays open; the work before it stays done.
    expect(f.bots.listWork(botId).recent).toEqual(expect.arrayContaining([expect.objectContaining({ workId: b.workId, title: 'Check it', status: 'failed' }), expect.objectContaining({ workId: a.workId, status: 'done' })]))
    expect(itemOf(second).state).toBe('building')
    expect(f.bots.tools.ownerAsks!.attempt(botId, second)).toBe(b.attempt)
    expect(itemOf(first).state).toBe('done')
    expect(f.store.dispatchByRun(bRun)?.activationId).toBe(b.workId)
    expect(chatOf(f, botId).filter((message) => message.activationId === b.workId)).toEqual([expect.objectContaining({ kind: 'error', error: expect.objectContaining({ text: expect.stringMatching(code === 'binding_stale' ? /account of this provider changed.*Send the message again/ : /^The provider, account or settings changed.*Ask me again/) }) })])

    // The owner asks again: it runs under the account signed in now, with nothing of the earlier thread.
    const retried = await chat('Try the check again.', async ({ create }) => {
      const again = await create({ ...request, retryFrom: b.attempt })
      // Asked twice, it is one retry.
      expect(await create(request)).toMatchObject({ workId: again.workId, attempt: again.attempt, replayed: true })
      return again
    })
    expect(retried).toMatchObject({ worker: 'fresh' })
    expect(retried.workId).not.toBe(b.workId)
    const fresh = await worked(retried.workId)
    expect(fresh.threadId).not.toBe(threadId)
    expect(workTurns()).toHaveLength(2)
    expect(workTurns()[1]).toMatchObject({ threadId: fresh.threadId })
    expect(JSON.stringify(workTurns()[1])).not.toContain('The cordless one.')
    expect(itemOf(second).state).toBe('done')
    // The first attempt is still what it was.
    expect(f.store.activation(b.workId)).toMatchObject({ status: 'failed', threadId })
    expect(f.store.dispatches(b.workId).map((dispatch) => dispatch.runId)).toEqual([bRun])
  } finally {
    f.close()
  }
})

it.each(['owner', 'someone else'])('claimed work that Mousse stopped before its turn began keeps its worker after a restart signed in as %s, and is held to its account', async (now) => {
  const { f, chat, ended, worked, workTurns, turns, itemOf, restart } = await personalBot()
  try {
    const { a, b, second, threadId, runId } = await chat('Compare drills and check the top choice.', async ({ save, create }) => {
      const [first, second] = save('Compare drills.', 'Check the top choice.') as [string, string]
      const a = await create({ ask: first, title: 'Compare drills', brief: 'Compare drills.' })
      const on = await worked(a.workId)
      f.host.workerCompatible = (input) => {
        const suits = d.orch.workerCompatible(input)
        holdTurnStarts(d.engine, on.threadId)
        return suits
      }
      const b = await create({ ask: second, title: 'Check it', brief: 'Check the top choice.', worker: a.workId })
      expect(b.worker).toBe(a.workId)
      return { a, b, second, ...on }
    })
    const claimed = f.store.lastMainDispatch(b.workId)!
    expect(d.engine.getRun(claimed.runId!)!.status).toBe('queued')
    account = now
    await restart()
    const row = await ended(b.workId)
    expect(row.threadId).toBe(threadId)
    const last = f.store.lastMainDispatch(b.workId)!
    expect(last.prompt).toMatchObject({ continuedFrom: a.workId, continuedRun: runId })
    expect(turns.get(last.runId!)?.workerPredecessorRunId).toBe(runId)
    if (now === 'owner') {
      expect(row.status).toBe('done')
      expect(workTurns()).toHaveLength(1)
      expect(workTurns()[0]!.priorHistory).toContain('The cordless one.')
      expect(itemOf(second).state).toBe('done')
    } else {
      expect(row).toMatchObject({ status: 'failed', endReason: expect.stringContaining('bot_worker_changed') })
      expect(workTurns()).toHaveLength(0)
      expect(itemOf(second).state).toBe('building')
    }
  } finally {
    f.close()
  }
})

it('new work goes on in the thread on the same proven account, with its history and a scratch folder of its own', async () => {
  const a = await work('a')
  expect(statusOf(a)).toBe('completed')
  expect(compatible(a)).toBe(true)
  const b = await work('b', { workerPredecessorRunId: a })
  expect(statusOf(b)).toBe('completed')
  expect(pi.turns[1]!.priorHistory).toContain('The cordless one.')
  expect(pi.turns.map((seen) => seen.cwd)).toEqual([join(home, 'scratch', 'a'), join(home, 'scratch', 'b')])
  // And on from there.
  expect(compatible(b)).toBe(true)
  expect(statusOf(await work('b', { workerPredecessorRunId: b }))).toBe('completed')
})

it.each<[string, ProviderSelection]>([
  ['another model', { ...SELECTION, model: 'gpt-other' }],
  ['another effort', { ...SELECTION, effort: 'high' }],
  ['the same model and account through another entry', { ...SELECTION, instanceId: 'pi:openrouter' }],
  ['another provider', { instanceId: CLAUDE.instanceId, model: CLAUDE.model }]
])('%s does not suit it, when admitted and when started', async (_name, selection) => {
  const a = await work('a')
  // The other provider's account is known too.
  await harness().readAccount(selection.instanceId)
  expect(compatible(a, selection)).toBe(false)
  const b = await work('b', { workerPredecessorRunId: a, selection })
  refused(b, 'bot_worker_changed')
  expect(compatible(a, { instanceId: 'gone', model: PI.model })).toBe(false)
})

it('another account read since, one that can\'t be read, or one signed out, does not suit it', async () => {
  const a = await work('a')
  account = 'someone else'
  await harness().readAccount(PI.instanceId)
  expect(compatible(a)).toBe(false)
  // Signed back in as before: the runtime may have dropped its sessions meanwhile, so what is new starts anew.
  account = 'owner'
  await harness().readAccount(PI.instanceId)
  expect(compatible(a)).toBe(false)

  const other = d.store.ensureExecutionThread('bot:b1:act:o', 'Work', undefined, { parentTaskId: homeThread }, { botOwned: true }).id
  owned.add(other)
  const o = await work('o', {}, other)
  expect(compatible(o, SELECTION, other)).toBe(true)
  account = undefined
  await harness().readAccount(PI.instanceId)
  expect(compatible(o, SELECTION, other)).toBe(false)
  account = 'owner'
  await harness().readAccount(PI.instanceId)
  expect(compatible(o, SELECTION, other)).toBe(true)
  notSignedIn = true
  expect(compatible(o, SELECTION, other)).toBe(false)
  notSignedIn = false
  await harness().instances.signOut(PI.instanceId)
  expect(compatible(o, SELECTION, other)).toBe(false)
})

it.each([['can\'t name', undefined], ['is not sure of', 'guess']])('an account its provider %s proves nothing', async (_name, who) => {
  account = who
  const a = await work('a')
  expect(statusOf(a)).toBe('completed')
  expect(compatible(a)).toBe(false)
  refused(await work('b', { workerPredecessorRunId: a }), 'bot_worker_changed')
})

it('settings changed since do not suit it', async () => {
  const a = await work('a')
  await harness().instances.configure(PI.instanceId, { env: { REGION: 'eu' } } as never)
  await harness().readAccount(PI.instanceId)
  expect(compatible(a)).toBe(false)
  refused(await work('b', { workerPredecessorRunId: a }), 'bot_worker_changed')
})

it('the work before it must be a run of this thread that names what it ran on, as every other run there', async () => {
  const first = await work('a')
  const a = await work('a')
  const elsewhere = d.store.ensureExecutionThread('bot:b1:act:o', 'Work', undefined, { parentTaskId: homeThread }, { botOwned: true }).id
  owned.add(elsewhere)
  const o = await work('o', {}, elsewhere)
  expect(compatible(o)).toBe(false)
  expect(compatible('gone')).toBe(false)
  expect(compatible(a)).toBe(true)
  const db = d.engine.store.db
  const bindingOf = (runId: string) => (db.statement('SELECT execution_binding AS b FROM run_attempts WHERE run_id = ?').get(runId) as { b: string }).b
  const set = (runId: string, binding: string | null) => db.statement('UPDATE run_attempts SET execution_binding = ? WHERE run_id = ?').run(binding, runId)
  // An earlier run on another model, one that says nothing, and the last one saying nothing.
  const saved = bindingOf(first)
  set(first, JSON.stringify({ ...JSON.parse(saved), model: 'gpt-other' }))
  expect(compatible(a)).toBe(false)
  set(first, null)
  expect(compatible(a)).toBe(false)
  const turns = pi.turns.length
  expect(statusOf(await work('b', { workerPredecessorRunId: a }))).toBe('failed')
  expect(pi.turns).toHaveLength(turns)
})

it('an account that changed after admission is found before the thread\'s history is prepared', async () => {
  const a = await work('a')
  expect(compatible(a)).toBe(true)
  // Nobody told Mousse: its own read at the start finds it.
  account = 'someone else'
  expect(compatible(a)).toBe(true)
  const prepare = vi.spyOn(d.orch as never as { prepareTurnTransfers(): Promise<unknown> }, 'prepareTurnTransfers')
  refused(await work('b', { workerPredecessorRunId: a }), 'bot_worker_changed')
  expect(prepare).not.toHaveBeenCalled()
})

it('an account that changes while the turn is set up is found once it is bound', async () => {
  const a = await work('a')
  const starts = vi.spyOn(harness(), 'startTurn')
  const policy = prepared({ activationId: 'b', dispatchN: 1 } as BotTurnPayload).policy
  refused(await work('b', { workerPredecessorRunId: a, beforeBind: () => { account = 'someone else'; return { policy } } }), 'bot_worker_changed')
  expect(starts).not.toHaveBeenCalled()
})

it.each([['changes', 'someone else'], ['can\'t be read', undefined]])('an account that %s after the turn was bound is found before its runtime is reached', async (_name, who) => {
  const a = await work('a')
  const start = harness().startTurn.bind(harness())
  vi.spyOn(harness(), 'startTurn').mockImplementation((spec) => { account = who; return start(spec) })
  refused(await work('b', { workerPredecessorRunId: a }), 'binding_stale')
})

it('after a restart no account is proven until one is read, which a turn already admitted does itself', async () => {
  const a = await work('a')
  await d.shutdown()
  boot()
  expect(compatible(a)).toBe(false)
  const b = await work('b', { workerPredecessorRunId: a })
  expect(statusOf(b)).toBe('completed')
  expect(pi.turns[0]!.priorHistory).toContain('The cordless one.')
  expect(compatible(b)).toBe(true)
})

it('a turn that goes on with no other work\'s history is not held to it', async () => {
  await work('a')
  account = 'someone else'
  expect(statusOf(await work('a'))).toBe('completed')
  expect(pi.turns).toHaveLength(2)
})
