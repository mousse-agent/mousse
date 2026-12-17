/**
 * Issue #172: Codex's thread items become typed activity items. The item readers are checked on their
 * own; a hand-authored app-server stream (`run/fixtures/activity/codex.ndjson`, item shapes from the
 * codex-cli 0.162.1 schema) runs through the adapter and a real `TranscriptAssembler`; and a scripted
 * app-server drives the cases a recording cannot: Stop, helpers that settle or never do, large output.
 * Codex has one way to run a turn, so there is no one-shot/live pair to compare.
 */
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import type { CodexLaunch, CodexProcess } from '../src/mms/harness/vendors/codex/CodexAppServerClient'
import { CODEX_MODEL_PROVIDER, CodexProviderService, type CodexChatInput } from '../src/mms/harness/vendors/codex/CodexProviderService'
import { codexToolEvent, editedLines } from '../src/mms/harness/vendors/codex/codexActivity'
import type { ThreadItem } from '../src/mms/harness/vendors/codex/protocol'
import { CODEX_APP_SERVER_BOUNDARY, codexFixtureAccessToken } from '../src/mms/run/testkit/codexAppServerReplay'
import { TranscriptAssembler, type TranscriptStreamState } from '../src/mms/run/transcript/TranscriptAssembler'
import { runtimeToolEvent } from '../src/mms/run/transcript/promptRuntime'
import { diffSides, type AgentActivityItem, type ProviderToolEvent } from '../src/shared/agentActivity'
import type { ChatMessage } from '../src/shared/types'

const item = (value: Record<string, unknown>): ThreadItem => value as unknown as ThreadItem
const eventOf = (value: Record<string, unknown>, phase: 'start' | 'complete') => codexToolEvent(item(value), phase)!

// ---------------------------------------------------------------------------------------------
// The item readers
// ---------------------------------------------------------------------------------------------

describe('codexToolEvent: patches', () => {
  const patch = (changes: unknown[], status = 'completed') => ({ type: 'fileChange', id: 'p1', changes, status })

  it('an added or deleted file is counted by its lines whatever its text holds, @@ included', () => {
    const ruby = 'class A\n  @@count = 0\n\n  def x; end\nend\n'
    const text = 'contact: foo@@bar\n\nlast\n'
    const counts = (kind: string, diff: string) => {
      const changes = [{ path: 'f.rb', kind: { type: kind }, diff }]
      const { changes: listed } = eventOf(patch(changes), 'complete').activity as { changes: Array<{ added: number; removed: number; diff?: string }> }
      return { added: listed[0]!.added, removed: listed[0]!.removed, diff: listed[0]!.diff, edited: editedLines(item(patch(changes))) }
    }
    expect(counts('add', ruby)).toMatchObject({ added: 5, removed: 0, diff: ruby, edited: 5 })
    expect(counts('delete', ruby)).toMatchObject({ added: 0, removed: 5, edited: 5 })
    expect(counts('add', text)).toMatchObject({ added: 3, removed: 0, edited: 3 })
    expect(counts('delete', text)).toMatchObject({ added: 0, removed: 3, edited: 3 })
    // A real hunk in an added file's payload is still read as one.
    expect(counts('add', '@@ -0,0 +1,2 @@\n+a\n+b\n')).toMatchObject({ added: 2, removed: 0 })
    expect(diffSides(ruby, 'add')).toEqual({ oldText: '', newText: ruby })
    expect(diffSides(text, 'delete')).toEqual({ oldText: text, newText: '' })
  })
})

// ---------------------------------------------------------------------------------------------
// The saved rows
// ---------------------------------------------------------------------------------------------

/** The saved rows of a run of tool events, through a real assembler. */
function assembled() {
  const rows: ChatMessage[] = []
  const state: TranscriptStreamState = {
    activeAssistantMessageId: null,
    activeThinkingMessageId: null,
    activeToolCallMessageIds: new Map(),
    callToMessage: new Map()
  }
  const assembler = new TranscriptAssembler(
    {
      getMessage: (id) => rows.find((row) => row.id === id),
      addMessage: (row) => void rows.push(row),
      updateMessage: (row) => {
        const index = rows.findIndex((entry) => entry.id === row.id)
        if (index !== -1) rows[index] = row
      },
      removeMessage: () => undefined,
      emitAdded: () => undefined,
      emitUpdated: () => undefined,
      persist: () => undefined,
      setPhase: () => undefined
    },
    state
  )
  const byCall = (callId: string): AgentActivityItem => {
    const row = rows.find((entry) => entry.activity?.callId === callId)
    if (!row?.activity) throw new Error(`no item for ${callId}`)
    return row.activity
  }
  return { rows, assembler, byCall, feed: (events: ProviderToolEvent[]) => events.forEach((event) => assembler.tool(runtimeToolEvent(event))) }
}

const itemsOf = (rows: ChatMessage[]) => rows.flatMap((row) => (row.activity ? [row.activity] : []))

// ---------------------------------------------------------------------------------------------
// The recorded stream, through the adapter
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// A scripted app-server
// ---------------------------------------------------------------------------------------------

describe('Codex activity against a scripted app-server', () => {
  type Message = { id?: number | string; method?: string; params?: Record<string, unknown> }
  const PARENT = 'thr-1'
  const HELPER = 'helper-1'
  const token = codexFixtureAccessToken('fixture-workspace')
  let home: string
  const services: CodexProviderService[] = []
  const questions = new UserQuestionService()

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    home = mkdtempSync(join(tmpdir(), 'mousse-codex-activity-s-'))
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ tokens: { account_id: 'fixture-workspace', access_token: token } }))
    const binary = join(home, 'codex')
    writeFileSync(binary, '#!/bin/sh\nexit 0\n')
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'codex'), { recursive: true })
    writeFileSync(join(home, 'providers', 'codex', 'settings.json'), JSON.stringify({ binaryPath: binary }))
  })
  afterEach(() => {
    for (const service of services.splice(0)) service.stop()
    rmSync(home, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  /** An app-server stand-in: a signed-in account, and whatever `onTurnStart` writes after a turn starts. */
  function server(options: {
    onTurnStart?: (send: (value: unknown) => void) => void
    onInterrupt?: (send: (value: unknown) => void, params: Record<string, unknown>) => void
    /** Answers a request before the defaults: a JSON-RPC `{ result }` or `{ error }`, or undefined for the default. */
    respond?: (message: Message) => { result?: unknown; error?: unknown } | undefined
  } = {}) {
    const messages: Message[] = []
    let latest: PassThrough | undefined
    const launch = (): CodexProcess => {
      const stdout = new PassThrough()
      const stdin = new PassThrough()
      const process = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill(signal: NodeJS.Signals = 'SIGTERM') {
          if (process.signalCode) return false
          process.signalCode = signal
          setImmediate(() => process.emit('exit', null, signal))
          return true
        }
      })
      const send = (value: unknown) => stdout.write(JSON.stringify(value) + '\n')
      latest = stdout
      let pending = ''
      stdin.on('data', (chunk: Buffer) => {
        pending += chunk.toString()
        let end: number
        while ((end = pending.indexOf('\n')) !== -1) {
          const message = JSON.parse(pending.slice(0, end)) as Message
          pending = pending.slice(end + 1)
          messages.push(message)
          if (message.id === undefined || !message.method) continue
          const custom = options.respond?.(message)
          if (custom) {
            send({ id: message.id, ...custom })
            if (message.method === 'turn/interrupt') options.onInterrupt?.(send, message.params ?? {})
            if (message.method === 'turn/start') options.onTurnStart?.(send)
            continue
          }
          const result =
            message.method === 'initialize' ? { userAgent: 'test', codexHome: '/h/.codex', platformFamily: 'unix', platformOs: 'macos' }
            : message.method === 'account/read' ? { account: { type: 'chatgpt', email: 'me@example.com', planType: 'plus' }, workspaceRouting: { chatgptAccountId: 'fixture-workspace' }, requiresOpenaiAuth: true }
            : message.method === 'getAuthStatus' ? { authMethod: 'chatgpt', authToken: token }
            : message.method === 'config/read' ? { config: {} }
            : message.method === 'thread/list' ? { data: [], nextCursor: null }
            : message.method === 'thread/start' ? { thread: { id: PARENT }, model: 'gpt-x', modelProvider: CODEX_MODEL_PROVIDER, cwd: home }
            : message.method === 'turn/start' ? { turn: { id: 'turn-1', status: 'inProgress', error: null } }
            : {}
          send({ id: message.id, result })
          if (message.method === 'turn/interrupt') options.onInterrupt?.(send, message.params ?? {})
          if (message.method === 'turn/start') options.onTurnStart?.(send)
        }
      })
      return process as unknown as CodexProcess
    }
    return { launch: launch as (spec: CodexLaunch) => CodexProcess, emit: (value: unknown) => latest?.write(JSON.stringify(value) + '\n'), messages }
  }

  function create(s: ReturnType<typeof server>, dependencies: Record<string, unknown> = {}): CodexProviderService {
    const service = new CodexProviderService(home, questions, { launch: s.launch, ...dependencies }, { env: () => ({ CODEX_HOME: home }), launch: () => ({ binaryPath: join(home, 'codex') }) })
    services.push(service)
    return service
  }

  /** Runs a chat, collecting the tool events the provider reports. */
  function chat(service: CodexProviderService, events: ProviderToolEvent[], patch: Partial<CodexChatInput> = {}) {
    return service.chat({ threadId: 'thread', cwd: home, model: 'gpt-x', prompt: 'go', onText: () => undefined, onTool: (event) => void events.push(event), ...patch })
  }

  const note = (method: string, params: Record<string, unknown>) => ({ method, params })
  const turnDone = (threadId: string, turn: string, status = 'completed') => note('turn/completed', { threadId, turn: { id: turn, status, error: null } })
  const itemFrame = (phase: 'started' | 'completed', threadId: string, turnId: string, value: Record<string, unknown>) => note(`item/${phase}`, { threadId, turnId, item: value })
  const cmd = (id: string, extra: Record<string, unknown> = {}) => ({ type: 'commandExecution', id, command: 'npm test', cwd: '/w', status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null, ...extra })
  const delta = (threadId: string, turnId: string, itemId: string, text: string) => note('item/commandExecution/outputDelta', { threadId, turnId, itemId, delta: text })
  const spawn = () =>
    itemFrame('completed', PARENT, 'turn-1', { type: 'collabAgentToolCall', id: 'spawn-1', tool: 'spawnAgent', status: 'completed', senderThreadId: PARENT, receiverThreadIds: [HELPER], prompt: 'Look around', model: 'gpt-x', agentsStates: { [HELPER]: { status: 'running', message: null } } })
  const helperTurn = (turn = 'h-turn-1') => note('turn/started', { threadId: HELPER, turn: { id: turn, status: 'inProgress', error: null } })
  const interruptReply = (send: (value: unknown) => void, params: Record<string, unknown>) => send(turnDone(params.threadId as string, params.threadId === HELPER ? 'h-turn-1' : 'turn-1', 'interrupted'))
  const completeOf = (events: ProviderToolEvent[], callId: string) => events.find((event) => event.callId === callId && event.phase === 'complete')
  const phases = (events: ProviderToolEvent[], callId: string) => events.filter((event) => event.callId === callId).map((event) => event.phase)

  it.each([
    ["a person's turn waits for the tree to be quiet", false, true],
    ["a bot's turn (subagents off) is not held for it", true, false]
  ] as const)('the process lists helper trees: %s', async (_name, bot, reads) => {
    const s = server({
      // A process that lists helper trees, and an owner config with nothing in it.
      respond: (message) =>
        message.method === 'thread/list' && (message.params as Record<string, unknown>).parentThreadId ? { error: { code: -32602, message: 'parentThreadId and ancestorThreadId are mutually exclusive' } }
        : message.method === 'initialize' ? { result: { userAgent: 'codex_cli_rs/0.170.0', codexHome: '/h/.codex', platformFamily: 'unix', platformOs: 'macos' } }
        : message.method === 'config/read' ? { result: { config: { mcp_servers: {}, features: {} }, layers: [] } }
        : undefined,
      onTurnStart: (send) => setImmediate(() => send(turnDone(PARENT, 'turn-1')))
    })
    await chat(create(s), [], bot ? { bot: { check: () => ({ ok: true }) } as unknown as CodexChatInput['bot'] } : {})
    // The tree's reads after the turn started are the quiet check's (the listing before it is the probe for tree mode).
    const methods = s.messages.map((message) => message.method)
    expect(methods.slice(methods.indexOf('turn/start')).some((method) => method === 'thread/read' || method === 'thread/list')).toBe(reads)
  })

  it('a helper nests its commands under its row, outlives the item that launched it, and is done when the run waited for it', async () => {
    const events: ProviderToolEvent[] = []
    let finish: () => void = () => undefined
    const s = server({
      onTurnStart: (send) => {
        finish = () => send(turnDone(HELPER, 'h-turn-1'))
        setImmediate(() => {
          send(spawn())
          send(helperTurn())
          send(itemFrame('started', HELPER, 'h-turn-1', cmd('hc1')))
          send(itemFrame('completed', HELPER, 'h-turn-1', cmd('hc1', { status: 'completed', aggregatedOutput: 'ok\n', exitCode: 0 })))
          // The parent's own turn ends first; the run holds for the helper.
          send(turnDone(PARENT, 'turn-1'))
        })
      }
    })
    const running = chat(create(s), events)
    await vi.waitFor(() => expect(events.some((event) => event.callId === `${HELPER}:hc1` && event.phase === 'complete')).toBe(true))
    await new Promise((done) => setTimeout(done, 60))
    // Still working: the spawn item completed, the helper did not.
    expect(completeOf(events, `helper:${HELPER}`)).toBeUndefined()
    finish()
    await running
    expect(events.find((event) => event.callId === `${HELPER}:hc1`)?.parentCallId).toBe(`helper:${HELPER}`)
    expect(completeOf(events, `helper:${HELPER}`)?.activity).toEqual({ status: 'done' })
    const harness = assembled()
    harness.feed(events)
    const row = harness.byCall(`helper:${HELPER}`)
    expect(row).toMatchObject({ kind: 'subagent', status: 'done', description: 'Look around' })
    expect(harness.byCall(`${HELPER}:hc1`)).toMatchObject({ parentId: row.id, status: 'done', output: 'ok\n' })
  })

  it('a helper still running when its run gives up on it is no_result, never done', async () => {
    const events: ProviderToolEvent[] = []
    const s = server({
      onTurnStart: (send) =>
        setImmediate(() => {
          send(spawn())
          send(helperTurn())
          send(turnDone(PARENT, 'turn-1'))
        })
    })
    await chat(create(s, { helperIdleCapMs: 40, helperPinCapMs: 40 }), events)
    expect(completeOf(events, `helper:${HELPER}`)?.activity).toEqual({ status: 'interrupted', interruptedBy: 'no_result', summary: 'No result reported' })
  })

  it('Stop with a command, a plan and a helper open: every row ends stopped, even a helper that reported done once Stop was requested', async () => {
    const events: ProviderToolEvent[] = []
    const s = server({
      onTurnStart: (send) =>
        setImmediate(() => {
          send(spawn())
          send(helperTurn())
          send(note('turn/plan/updated', { threadId: PARENT, turnId: 'turn-1', explanation: null, plan: [{ step: 'Work', status: 'inProgress' }] }))
          send(itemFrame('started', PARENT, 'turn-1', cmd('run-1')))
          send(itemFrame('started', HELPER, 'h-turn-1', cmd('hc1')))
        }),
      onInterrupt: (send, params) => {
        if (params.threadId === HELPER) {
          // The helper's end is reported before the abort reaches the turn's own handler.
          send(itemFrame('completed', PARENT, 'turn-1', { type: 'subAgentActivity', id: 'sub-1', kind: 'completed', agentThreadId: HELPER, agentPath: '/' }))
          send(turnDone(HELPER, 'h-turn-1'))
        } else send(turnDone(PARENT, 'turn-1', 'interrupted'))
      }
    })
    const service = create(s)
    const stop = new AbortController()
    const running = chat(service, events, { signal: stop.signal })
    running.catch(() => undefined)
    await vi.waitFor(() => expect(events.some((event) => event.callId === `${HELPER}:hc1`)).toBe(true))
    await service.interrupt(PARENT)
    await vi.waitFor(() => expect(events.some((event) => event.callId === `helper:${HELPER}` && event.phase === 'complete')).toBe(true))
    stop.abort(new Error('Stopped'))
    await expect(running).rejects.toThrow('Stopped')
    const stopped = { status: 'interrupted', interruptedBy: 'stop', summary: 'Stopped' }
    for (const callId of ['run-1', 'plan:turn-1', `helper:${HELPER}`, `${HELPER}:hc1`]) expect(completeOf(events, callId)?.activity, callId).toEqual(stopped)
    const harness = assembled()
    harness.feed(events)
    for (const entry of itemsOf(harness.rows)) expect(entry, entry.callId).toMatchObject({ status: 'interrupted', interruptedBy: 'stop' })
    expect(itemsOf(harness.rows)).toHaveLength(4)
  })

  it('a helper\'s commands and their output are not the turn\'s own calls: they never restart a held steer\'s window', async () => {
    const events: ProviderToolEvent[] = []
    const s = server({
      onTurnStart: (send) =>
        setImmediate(() => {
          send(spawn())
          send(helperTurn())
          send(itemFrame('started', PARENT, 'turn-1', cmd('own-1')))
          send(itemFrame('started', HELPER, 'h-turn-1', cmd('hc1')))
          for (const text of ['a\n', 'b\n', 'c\n']) send(delta(HELPER, 'h-turn-1', 'hc1', text))
          send(itemFrame('completed', PARENT, 'turn-1', cmd('own-1', { status: 'completed', aggregatedOutput: '', exitCode: 0 })))
          send(turnDone(PARENT, 'turn-1'))
        })
    })
    await chat(create(s, { helperIdleCapMs: 40, helperPinCapMs: 40 }), events)
    const helperEvents = events.filter((event) => event.callId === `${HELPER}:hc1`)
    expect(helperEvents.map((event) => event.phase)).toEqual(expect.arrayContaining(['start', 'update']))
    const harness = assembled()
    // Each event as the orchestrator sees it: its row exists (or has just closed) when the hold is told.
    for (const event of events) {
      harness.feed([event])
      if (event.callId === `${HELPER}:hc1` || event.callId === `helper:${HELPER}`) expect(harness.assembler.ownsForegroundCall(event.callId), `${event.phase} ${event.callId}`).toBe(false)
      if (event.callId === 'own-1') expect(harness.assembler.ownsForegroundCall(event.callId)).toBe(true)
    }
  })

  it('a cut steer taken while the run waits for its helpers starts the next turn, and never interrupts it', async () => {
    const events: ProviderToolEvent[] = []
    let turns = 0
    const interrupted: string[] = []
    const s = server({
      onTurnStart: (send) =>
        setImmediate(() => {
          turns += 1
          if (turns === 1) {
            send(spawn())
            send(helperTurn())
            send(turnDone(PARENT, 'turn-1'))
            return
          }
          // The steer's turn: the helper ends, and so does the turn.
          send(itemFrame('completed', PARENT, 'turn-1', { type: 'subAgentActivity', id: 'sub-1', kind: 'completed', agentThreadId: HELPER, agentPath: '/' }))
          send(turnDone(HELPER, 'h-turn-1'))
          send(turnDone(PARENT, 'turn-1'))
        }),
      onInterrupt: (send, params) => {
        interrupted.push(params.threadId as string)
        interruptReply(send, params)
      }
    })
    let ready = false
    let steer: { text: string; token: string; cut: boolean } | undefined = { text: 'use pnpm', token: 'drain-1', cut: true }
    const accepted: string[] = []
    const returned: string[] = []
    const result = chat(create(s), events, {
      // Taken once the first turn has completed and only the helper runs.
      drainSteerEntry: () => {
        if (!ready) return undefined
        const entry = steer
        steer = undefined
        return entry
      },
      steerTaken: () => undefined,
      onSteer: (text, token) => void accepted.push(`${text}@${token}`),
      returnSteer: (text) => void returned.push(text),
      onTool: (event) => {
        events.push(event)
        if (event.callId === `helper:${HELPER}` && event.phase === 'start') setTimeout(() => (ready = true), 100)
      }
    })
    await expect(result).resolves.toBeDefined()
    expect(turns).toBe(2)
    expect(interrupted.filter((thread) => thread === PARENT)).toEqual([])
    expect(accepted).toEqual(['use pnpm@drain-1'])
    expect(returned).toEqual([])
  })

  it('a turn that completes after Stop was requested leaves the plan to Stop: it ends stopped, not done', async () => {
    const events: ProviderToolEvent[] = []
    const s = server({
      onTurnStart: (send) =>
        setImmediate(() => {
          send(spawn())
          send(helperTurn())
          send(note('turn/plan/updated', { threadId: PARENT, turnId: 'turn-1', explanation: null, plan: [{ step: 'Work', status: 'inProgress' }] }))
        })
    })
    const service = create(s)
    const stop = new AbortController()
    const running = chat(service, events, { signal: stop.signal })
    running.catch(() => undefined)
    await vi.waitFor(() => expect(events.some((event) => event.callId === 'plan:turn-1')).toBe(true))
    await service.interrupt(PARENT)
    // The turn finishes normally just as Stop lands; the helper keeps the chat waiting until the abort.
    s.emit(turnDone(PARENT, 'turn-1'))
    await new Promise((done) => setTimeout(done, 60))
    expect(completeOf(events, 'plan:turn-1')).toBeUndefined()
    stop.abort(new Error('Stopped'))
    await expect(running).rejects.toThrow('Stopped')
    expect(completeOf(events, 'plan:turn-1')?.activity).toEqual({ status: 'interrupted', interruptedBy: 'stop', summary: 'Stopped' })
    const harness = assembled()
    harness.feed(events)
    expect(harness.byCall('plan:turn-1')).toMatchObject({ status: 'interrupted', interruptedBy: 'stop' })
  })

  it('a helper that is still being stopped after the chat ended adds no rows', async () => {
    const events: ProviderToolEvent[] = []
    const s = server({
      onTurnStart: (send) =>
        setImmediate(() => {
          send(spawn())
          send(helperTurn())
        }),
      // Only the parent's turn answers its interrupt: the helper stays running, so the sweep keeps the run.
      onInterrupt: (send, params) => params.threadId === PARENT && send(turnDone(PARENT, 'turn-1', 'interrupted'))
    })
    const stop = new AbortController()
    const running = chat(create(s), events, { signal: stop.signal })
    running.catch(() => undefined)
    await vi.waitFor(() => expect(events.some((event) => event.callId === `helper:${HELPER}`)).toBe(true))
    stop.abort(new Error('Stopped'))
    await expect(running).rejects.toThrow('Stopped')
    const before = events.length
    s.emit(itemFrame('started', HELPER, 'h-turn-1', cmd('late-1')))
    s.emit(delta(HELPER, 'h-turn-1', 'late-1', 'x'))
    s.emit(itemFrame('completed', HELPER, 'h-turn-1', cmd('late-1', { status: 'completed' })))
    await new Promise((done) => setTimeout(done, 80))
    expect(events).toHaveLength(before)
  })

  describe("a helper's own helper (no thread listing)", () => {
    const GRAND = 'grand-1'
    const grandSpawn = () => itemFrame('completed', HELPER, 'h-turn-1', { type: 'subAgentActivity', id: 'h-sub-1', kind: 'started', agentThreadId: GRAND, agentPath: '/' })
    const grandTurn = () => note('turn/started', { threadId: GRAND, turn: { id: 'g-turn-1', status: 'inProgress', error: null } })

    for (const order of ['spawn first', 'turn first'] as const)
      it(`keeps the run open until it ends (${order}), and shows none of its work`, async () => {
        const events: ProviderToolEvent[] = []
        const s = server({
          onTurnStart: (send) =>
            setImmediate(() => {
              send(spawn())
              send(helperTurn())
              if (order === 'turn first') send(grandTurn())
              send(grandSpawn())
              if (order === 'spawn first') send(grandTurn())
              send(itemFrame('started', GRAND, 'g-turn-1', cmd('gc1')))
              send(turnDone(HELPER, 'h-turn-1'))
              send(turnDone(PARENT, 'turn-1'))
            })
        })
        let settled = false
        const running = chat(create(s), events).finally(() => (settled = true))
        await vi.waitFor(() => expect(completeOf(events, `helper:${HELPER}`)).toBeDefined())
        await new Promise((done) => setTimeout(done, 60))
        expect(settled).toBe(false)
        s.emit(turnDone(GRAND, 'g-turn-1'))
        await running
        expect(events.some((event) => event.callId.includes(GRAND))).toBe(false)
      })

    for (const order of ['spawn first', 'turn first'] as const)
      it(`is interrupted by Stop (${order})`, async () => {
        const interrupted: Array<Record<string, unknown>> = []
        const s = server({
          onTurnStart: (send) =>
            setImmediate(() => {
              send(spawn())
              send(helperTurn())
              if (order === 'turn first') send(grandTurn())
              send(grandSpawn())
              if (order === 'spawn first') send(grandTurn())
              send(turnDone(HELPER, 'h-turn-1'))
              send(turnDone(PARENT, 'turn-1'))
            }),
          onInterrupt: (send, params) => {
            interrupted.push(params)
            if (params.threadId === GRAND) send(turnDone(GRAND, 'g-turn-1', 'interrupted'))
          }
        })
        const events: ProviderToolEvent[] = []
        const stop = new AbortController()
        const running = chat(create(s), events, { signal: stop.signal })
        running.catch(() => undefined)
        await vi.waitFor(() => expect(completeOf(events, `helper:${HELPER}`)).toBeDefined())
        stop.abort(new Error('Stopped'))
        await expect(running).rejects.toThrow('Stopped')
        await vi.waitFor(() => expect(interrupted).toContainEqual(expect.objectContaining({ threadId: GRAND, turnId: 'g-turn-1' })))
      })
  })

  it('a Mousse delegation call never carries its prompt on any event', async () => {
    const events: ProviderToolEvent[] = []
    const call = { type: 'mcpToolCall', id: 'd1', server: 'mousse', tool: 'delegate_task', arguments: { title: 'Review', prompt: 'SECRET PROMPT TEXT'.repeat(2000) } }
    const s = server({
      onTurnStart: (send) =>
        setImmediate(() => {
          send(itemFrame('started', PARENT, 'turn-1', { ...call, status: 'inProgress' }))
          send(itemFrame('completed', PARENT, 'turn-1', { ...call, status: 'completed', result: { content: [{ type: 'text', text: JSON.stringify({ delegationId: 'x1', childThreadId: 't9' }) }] } }))
          send(turnDone(PARENT, 'turn-1'))
        })
    })
    await chat(create(s), events)
    expect(JSON.stringify(events)).not.toContain('SECRET PROMPT TEXT')
    const harness = assembled()
    harness.feed(events)
    expect(JSON.stringify(harness.rows)).not.toContain('SECRET PROMPT TEXT')
  })
})
