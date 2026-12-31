/**
 * The Cursor driver behind the gateway (agent CLIs plan §6): turns replayed at the host protocol
 * through the real driver and session lifecycle, recovery of an active run that is provably the
 * thread's own, a transport failure that ends the turn once, a host crash that ends every live
 * turn once as interrupted, and the uncontrolled-tools rules.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdapterHost } from '../../src/mms/harness/adapter'
import { CursorHostCallError } from '../../src/mms/harness/cursor/hostClient'
import { cursorToolActivity } from '../../src/mms/harness/cursor/session'
import { cursorDriver } from '../../src/mms/harness/drivers/cursor'
import { isCursorAuthFailure, redactCursorText } from '../../src/mms/harness/hosts/cursorProtocol'
import type { Harness, TurnSpec } from '../../src/mms/harness/gateway'
import { instanceStateDir } from '../../src/mms/harness/instances'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import type { TurnInput, TurnResult } from '../../src/mms/harness/adapter'
import type { StreamingLlmToolEvent } from '../../src/mms/harness/turnEvents'
import { replayCursorHost } from '../../src/mms/run/testkit/cursorHostReplay'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { readTranscript, ReplayTransport } from '../../src/mms/run/testkit/ReplayTransport'
import { FakeCursorHost, hostFailure } from './fakeCursorHost'
import { CURSOR_CAPS } from '../../src/mms/harness/drivers/cursor'
import { deliveryControl, type DeliveryControl } from '../support/deliveryControl'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { transcriptSink } from '../support/transcriptSink'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

const FIXTURES = join(__dirname, '..', 'run', 'fixtures')
const INSTANCE = 'cursor:work'
const homes: string[] = []
const harnesses: Harness[] = []
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.stop()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function setup(connect: NonNullable<NonNullable<Parameters<typeof cursorDriver>[0]>['connect']>, initial?: (home: string) => unknown, extra: { loadDeadlineMs?: number; idleCloseMs?: number; delegateIdleCloseMs?: number; maxIdleAgents?: number; questions?: UserQuestionService } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mousse-cursor-driver-'))
  homes.push(home)
  const stateDir = instanceStateDir(home, INSTANCE)
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'secrets.json'), JSON.stringify({ apiKey: 'replay-key', apiKeySubject: 'cursor-user:1' }))
  if (initial) writeFileSync(join(stateDir, 'cursor.json'), JSON.stringify(initial(home)))
  let stored: unknown = { [INSTANCE]: { driver: 'cursor', enabled: true, config: { displayName: 'Work' } } }
  const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored }), write: (next) => { stored = next.instances } } })
  const { questions, ...driverOptions } = extra
  const harness = testHarness({ drivers: [cursorDriver({ connect, cancelDeadlineMs: 200, ...driverOptions })], instances, profileHome: home, ...(questions ? { questions } : {}) })
  const notices: Array<[string, string]> = []
  harness.setLiveHost({ notice: (threadId, text) => notices.push([threadId, text]) })
  harnesses.push(harness)
  const texts = new Map<string, string>()
  const spec = (threadId: string, binding: TurnSpec['binding'], options: { prompt?: string; history?: string; cwd?: string | null; child?: TurnInput['child']; signal?: AbortSignal; mcp?: { url: string; token: string }; tool?: (event: StreamingLlmToolEvent) => void; hold?: DeliveryControl; sink?: TurnSpec['sink']; prepareImages?: AdapterHost['prepareImages'] } = {}): TurnSpec => ({
    binding,
    input: {
      threadId,
      instanceId: binding.instanceId,
      llmProvider: '',
      model: binding.model,
      mode: 'agent',
      prompt: options.prompt ?? 'hi',
      cwd: options.cwd === undefined ? home : options.cwd,
      ...(options.child ? { child: options.child } : {}),
      headEntryId: options.history ?? '',
      priorHistory: options.history ?? '',
      signal: options.signal ?? new AbortController().signal
    } as unknown as TurnInput,
    sink: (options.hold ? options.hold.wrap.bind(options.hold) : <S>(sink: S) => sink)(options.sink ?? {
      text: (event: { phase: string; content: string }) => event.phase !== 'start' && texts.set(threadId, event.content),
      thinking: () => {},
      tool: options.tool ?? (() => {}),
      progress: () => {},
      providerRef: () => {},
      usage: () => {}
    } as unknown as TurnSpec['sink']),
    control: options.hold?.ctl ?? ({ delivery: noDelivery(), heartbeat: () => {} } as unknown as TurnSpec['control']),
    host: {
      ...(options.mcp ? { bridge: { mcp: options.mcp, turnToken: 't', sessionInstructions: '', turnPreamble: '', userMcp: 'native' } } : {}),
      ...(options.prepareImages ? { prepareImages: options.prepareImages } : {}),
    } as unknown as TurnSpec['host']
  })
  const turn = async (threadId: string, options: Parameters<typeof spec>[2] = {}) => {
    const binding = await harness.bind(harness.resolveStored({ instanceId: INSTANCE, llmProvider: '', model: 'default' }, { purpose: 'turn' }), { mode: 'agent', permissionMode: 'full' })
    const handle = harness.startTurn(spec(threadId, binding, options))
    // The engine records where the turn ended (`commitConversation`).
    return Object.assign(handle, { result: handle.result.then((ended) => {
      harness.commitConversation({ threadId, instanceId: INSTANCE, headEntryId: ended.text })
      return ended
    }) })
  }
  const state = () => JSON.parse(readFileSync(join(stateDir, 'cursor.json'), 'utf8')) as { sessions: Record<string, { agentId: string; runIds: string[]; headEntryId?: string }> }
  return { home, harness, turn, texts, notices, state }
}

function replay(name: string) {
  return new ReplayTransport(readTranscript(join(FIXTURES, name, 'cursor.ndjson')))
}

describe('Cursor turns at the host protocol', () => {
  it('recovers an active run of its own once: cancels the recorded run and sends the current message again', async () => {
    const transport = replay('active-run-conflict')
    const { turn } = setup(replayCursorHost(transport), (home) => ({
      sessions: { thread: { agentId: 'agent-1', cwd: home, headEntryId: '', runIds: ['run-0'] } }
    }))
    const result = await (await turn('thread', { prompt: 'Continue' })).result
    expect(result).toMatchObject({ text: 'Continuing', aborted: false })
    transport.assertDone()
  })

  it('refuses to cancel an active run Mousse did not record for the thread', async () => {
    const host = new FakeCursorHost({
      resume: (params) => ({ agentId: params.agentId }),
      send: () => {
        throw hostFailure('Agent agent-1 already has active run run-x', { activeRun: true })
      },
      listRuns: () => ({ runs: [{ id: 'run-x', status: 'running' }] })
    })
    const { turn } = setup(host.connect, (home) => ({
      sessions: { thread: { agentId: 'agent-1', cwd: home, headEntryId: '', runIds: ['run-0'] } }
    }))
    await expect((await turn('thread')).result).rejects.toThrow(/still running an earlier request/)
    expect(host.calls('cancelRun')).toEqual([])
    expect(host.calls('send')).toHaveLength(1)
  })

  it('runs a standalone turn (cwd: null) in a private per-thread workspace inside the instance state dir', async () => {
    const host = new FakeCursorHost({
      create: () => ({ agentId: 'agent-standalone' }),
      send: (params, fake) => {
        setImmediate(() => {
          fake.emit({ event: 'delta', runId: 'run-1', update: { type: 'text-delta', text: `hi from ${params.agentId}` } })
          fake.emit({ event: 'run_end', runId: 'run-1', status: 'finished' })
        })
        return { runId: 'run-1' }
      }
    })
    const { home, harness, turn } = setup(host.connect)
    const result = await (await turn('../../outside', { cwd: null })).result
    expect(result).toMatchObject({ text: 'hi from agent-standalone', aborted: false })
    const expected = harness.standaloneWorkspace(INSTANCE, '../../outside')
    expect(expected).toBeTruthy()
    expect(host.calls('create')[0]).toMatchObject({ cwd: expected })
    expect(existsSync(expected!)).toBe(true)
    expect(statSync(expected!).isDirectory()).toBe(true)
    expect(relative(home, expected!).startsWith('..')).toBe(false)
  })

  it('ends a turn whose reply is only a transport failure once, after its tool ran, and sends nothing again', async () => {
    const transport = replay('transport-failure-after-tool')
    const { turn } = setup(replayCursorHost(transport))
    await expect((await turn('thread', { prompt: 'Fix the build' })).result).rejects.toThrow(/lost its connection to Grok Build/)
    transport.assertDone()
  })

  it('a host crash ends both live turns once as interrupted; the next turn starts a new host and hands the history over', async () => {
    const transport = replay('host-crash-two-threads')
    const { turn, texts, state } = setup(replayCursorHost(transport))
    const first = await turn('a', { prompt: 'Fix the build' })
    await vi.waitFor(() => expect(texts.get('a')).toBe('Looking'))
    const second = await turn('b', { prompt: 'Write docs' })
    const [a, b] = (await Promise.all([first.result, second.result])) as [TurnResult, TurnResult]
    expect(a).toMatchObject({ text: 'Looking', aborted: true })
    expect(b).toMatchObject({ text: 'Drafting', aborted: true })
    // Neither agent may be resumed: their runs ended in an unknown state.
    expect(state().sessions.a?.headEntryId).toBeUndefined()
    const next = await (await turn('a', { prompt: 'Try again', history: 'user: Fix the build' })).result
    expect(next).toMatchObject({ text: 'Done', aborted: false })
    transport.assertDone()
  })
})

describe('Cursor behind the gateway', () => {
  it('approves tools itself: interactive purposes only, told once per thread', async () => {
    const host = new FakeCursorHost({
      create: () => ({ agentId: 'agent-1' }),
      send: (_params, fake) => {
        setTimeout(() => fake.emit({ event: 'run_end', runId: 'run-1', status: 'finished' }), 5)
        return { runId: 'run-1' }
      }
    })
    const { harness, turn, notices } = setup(host.connect)
    const selection = { instanceId: INSTANCE, llmProvider: '', model: 'default' }
    expect(harness.resolveStored(selection, { purpose: 'composer' })).toMatchObject({ caps: { toolControl: 'uncontrolled', events: 'rich' } })
    expect(() => harness.resolveStored(selection, { purpose: 'delegate_task' })).toThrow(expect.objectContaining({ code: 'policy_unenforceable' }))
    await (await turn('thread')).result
    await (await turn('thread')).result
    expect(notices).toEqual([['thread', 'Work approves tools itself.']])
    // Nothing to find or install: the page shows the bundled SDK and the key's sign-in.
    const [snapshot] = await harness.instances.snapshots({ kind: 'device' })
    expect(snapshot).toMatchObject({ driver: 'cursor', runs: { state: 'yes' }, binary: { source: 'bundled' }, auth: { state: 'signed_in', methodLabel: 'API key', canSignOut: true } })
  })

  it('a run the provider refused shows its status and message, credentials removed; a refused key still asks for a sign-in', async () => {
    const host = new FakeCursorHost({
      create: () => ({ agentId: 'agent-1' }),
      send: (_params, fake) => {
        setTimeout(() => fake.emit({ event: 'run_end', runId: 'run-1', status: 'error', error: { message: 'Model gpt-x is not available on your plan (key crsr_abcdefghijklmnopqrstuv)', status: 400 } }), 5)
        return { runId: 'run-1' }
      }
    })
    const { turn } = setup(host.connect)
    await expect((await turn('thread')).result).rejects.toMatchObject({ code: 'provider_api_error', message: '400 · Model gpt-x is not available on your plan (key [redacted])', details: { provider: 'cursor', status: 400 } })
    const refusedKey = new FakeCursorHost({
      create: () => ({ agentId: 'agent-1' }),
      send: (_params, fake) => {
        setTimeout(() => fake.emit({ event: 'run_end', runId: 'run-1', status: 'error', error: { message: 'Invalid API key', code: 'unauthenticated', auth: true } }), 5)
        return { runId: 'run-1' }
      }
    })
    const second = setup(refusedKey.connect)
    await expect((await second.turn('thread')).result).rejects.not.toMatchObject({ code: 'provider_api_error' })
  })

  it('passes the key on every agent call, and a stop cancels a run whose send was still in flight', async () => {
    let releaseSend!: () => void
    const host = new FakeCursorHost({
      create: () => ({ agentId: 'agent-1' }),
      send: () => new Promise((resolve) => { releaseSend = () => resolve({ runId: 'run-1' }) }),
      cancel: (_params, fake) => {
        setTimeout(() => fake.emit({ event: 'run_end', runId: 'run-1', status: 'cancelled' }), 5)
        return { cancelled: true }
      }
    })
    const { turn } = setup(host.connect)
    const stop = new AbortController()
    const handle = await turn('thread', { signal: stop.signal })
    await vi.waitFor(() => expect(host.calls('send')).toHaveLength(1))
    stop.abort()
    releaseSend()
    expect(await handle.result).toMatchObject({ aborted: true })
    expect(host.calls('cancel')).toEqual([{ runId: 'run-1' }])
    expect(host.calls('create')[0]).toMatchObject({ apiKey: 'replay-key', autoReview: true, settingSources: ['project', 'user', 'team', 'mdm', 'plugins'] })
  })

  it('a stop that misses the deadline ends the host: both live turns end once, interrupted, and the other thread is told why', async () => {
    const host = new FakeCursorHost({
      create: (_params, fake) => ({ agentId: `agent-${fake.calls('create').length}` }),
      send: (params) => ({ runId: `run-${String(params.agentId).slice(-1)}` }),
      // Cursor never confirms the cancel.
      cancel: () => new Promise(() => {})
    })
    const { turn, notices } = setup(host.connect)
    const stuck = await turn('a')
    await vi.waitFor(() => expect(stuck.providerRef()?.sessionId).toBe('agent-1'))
    const other = await turn('b')
    await vi.waitFor(() => expect(host.calls('send')).toHaveLength(2))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const interrupted = stuck.interrupt()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await interrupted).toBe('interrupted')
    } finally {
      vi.useRealTimers()
    }
    expect(await stuck.result).toMatchObject({ aborted: true })
    expect(await other.result).toMatchObject({ aborted: true })
    expect(host.transports).toHaveLength(1)
    expect(notices.filter(([threadId, text]) => threadId === 'b' && text.includes('restarted')).map(([, text]) => text)).toEqual(['Work was restarted to stop another chat, so this reply was cut short.'])
    expect(notices.some(([threadId, text]) => threadId === 'a' && text.includes('restarted'))).toBe(false)
  })
})

describe('Cursor delivery: text into the running run (`Run.steer`), images with the next run, Send now', () => {
  const STEER = 'Use pnpm, not npm'
  const IMAGE = { name: 'shot.png', mimeType: 'image/png', data: 'AAAA' }
  function world(steer: (params: Record<string, unknown>, fake: FakeCursorHost) => unknown = () => ({ outcome: 'complete_delivered' }), sending?: (n: number) => Promise<void> | undefined) {
    let runs = 0
    const host = new FakeCursorHost({
      create: () => ({ agentId: 'agent-1' }),
      send: async () => {
        const n = ++runs
        await sending?.(n)
        return { runId: `run-${n}` }
      },
      steer,
      cancel: (params, fake) => {
        setTimeout(() => fake.emit({ event: 'run_end', runId: params.runId as string, status: 'cancelled' }), 5)
        return { cancelled: true }
      }
    })
    const delta = (runId: string, update: Record<string, unknown>) => host.emit({ event: 'delta', runId, update } as never)
    const shell = { type: 'shell', args: { command: 'npm test' } }
    const toolStart = (runId: string, callId: string) => delta(runId, { type: 'tool-call-started', callId, toolCall: shell })
    const toolEnd = (runId: string, callId: string) => delta(runId, { type: 'tool-call-completed', callId, toolCall: { ...shell, result: { status: 'success', value: { exitCode: 0 } } } })
    const writes = (runId: string, text: string) => delta(runId, { type: 'text-delta', text })
    const end = (runId: string, status = 'finished') => host.emit({ event: 'run_end', runId, status } as never)
    const control = deliveryControl(CURSOR_CAPS)
    const { turn } = setup(host.connect)
    const sent = () => host.calls('send').map((params) => ({ text: params.text, ...(params.images ? { images: params.images } : {}) }))
    /** The run `n` was sent. */
    const running = (n: number) => vi.waitFor(() => expect(host.calls('send')).toHaveLength(n))
    return { host, control, turn: () => turn('thread', { hold: control }), toolStart, toolEnd, writes, end, sent, running }
  }

  it.each([
    ['text', undefined],
    ['images', [IMAGE]]
  ] as const)('a steer (%s) while Cursor only writes cancels the run at once, so no call it is writing starts, and is the next run', async (_name, images) => {
    const w = world()
    const handle = await w.turn()
    await w.running(1)
    w.writes('run-1', 'working')
    w.control.steer(STEER, images ? { images: [...images] } : {})
    await w.running(2)
    expect(w.host.calls('cancel')).toEqual([{ runId: 'run-1' }])
    expect(w.host.calls('steer')).toEqual([])
    w.end('run-2')
    expect(await handle.result).toMatchObject({ aborted: false })
    expect(w.sent()).toEqual([{ text: 'hi' }, { text: STEER, ...(images ? { images: [{ data: 'AAAA', mimeType: 'image/png' }] } : {}) }])
    expect(w.control.read).toEqual([STEER])
    w.control.close()
  })

  it('a second steer while the first one starts its run cancels that run as soon as it works, and is the run after it', async () => {
    let sent!: () => void
    const sending = new Promise<void>((resolve) => { sent = resolve })
    const w = world(undefined, (n) => (n === 2 ? sending : undefined))
    const handle = await w.turn()
    await w.running(1)
    w.writes('run-1', 'working')
    w.control.steer(STEER)
    await w.running(2)
    w.control.steer('And skip the docs')
    await vi.waitFor(() => expect(w.control.state('And skip the docs')).toBe('provider_owned'))
    sent()
    await vi.waitFor(() => expect(w.control.read).toEqual([STEER]))
    // Cursor showed nothing of that run yet, so its prompt may not be kept: not cancelled before it does.
    expect(w.host.calls('cancel')).toHaveLength(1)
    w.writes('run-2', 'Switching')
    await w.running(3)
    w.end('run-3')
    expect(await handle.result).toMatchObject({ aborted: false })
    expect(w.host.calls('cancel')).toEqual([{ runId: 'run-1' }, { runId: 'run-2' }])
    expect(w.sent().map((run) => run.text)).toEqual(['hi', STEER, 'And skip the docs'])
    expect(w.control.read).toEqual([STEER, 'And skip the docs'])
    w.control.close()
  })

  it('a steer that comes as the run is being sent cancels it once it works, or once its first call ended', async () => {
    for (const first of ['text', 'call'] as const) {
      const w = world()
      const handle = await w.turn()
      await w.running(1)
      // Nothing of the run came back yet.
      w.control.steer(STEER)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(w.host.calls('cancel')).toEqual([])
      if (first === 'call') {
        w.toolStart('run-1', 'call-1')
        await new Promise((resolve) => setTimeout(resolve, 30))
        expect(w.host.calls('cancel')).toEqual([])
        w.toolEnd('run-1', 'call-1')
      } else w.writes('run-1', 'working')
      await w.running(2)
      expect(w.host.calls('cancel')).toEqual([{ runId: 'run-1' }])
      w.end('run-2')
      await handle.result
      expect(w.control.read).toEqual([STEER])
      w.control.close()
    }
  })

  it('updates that came before the run was known are all read before it is cut: a call that already runs is not cancelled', async () => {
    let sent!: () => void
    const sending = new Promise<void>((resolve) => { sent = resolve })
    const w = world(undefined, (n) => (n === 2 ? sending : undefined))
    const handle = await w.turn()
    await w.running(1)
    w.writes('run-1', 'working')
    w.control.steer(STEER)
    await w.running(2)
    w.control.steer('And skip the docs')
    w.writes('run-2', 'Switching')
    w.toolStart('run-2', 'call-1')
    sent()
    await vi.waitFor(() => expect(w.control.read).toEqual([STEER]))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(w.host.calls('cancel')).toEqual([{ runId: 'run-1' }])
    w.toolEnd('run-2', 'call-1')
    await w.running(3)
    w.end('run-3')
    await handle.result
    expect(w.control.read).toEqual([STEER, 'And skip the docs'])
    w.control.close()
  })

  it('a steer queued before the agent is open goes in with the first run', async () => {
    const w = world()
    w.control.steer(STEER)
    const handle = await w.turn()
    await w.running(1)
    expect(w.sent()).toEqual([{ text: `hi\n\nAdditional guidance:\n${STEER}` }])
    w.end('run-1')
    await handle.result
    expect(w.host.calls('cancel')).toEqual([])
    expect(w.control.read).toEqual([STEER])
    w.control.close()
  })

  it.each([['which takes it', true], ['which does not take it: it is the next run', false]] as const)("a steer goes into the follow-up run an agent's note became, %s, and never cancels it: its calls are not reported", async (_name, taken) => {
    const w = world((params) => (params.runId === 'run-1' ? { outcome: 'queued', runId: 'run-follow' } : { outcome: taken ? 'complete_delivered' : 'revert_to_followup' }))
    const handle = await w.turn()
    await w.running(1)
    w.writes('run-1', 'working')
    w.control.steer('A note', { person: false })
    await vi.waitFor(() => expect(w.control.state('A note')).toBe('provider_owned'))
    w.control.steer(STEER)
    await vi.waitFor(() => expect(w.host.calls('steer').at(-1)).toEqual({ runId: 'run-follow', text: STEER }))
    // One that comes while that run goes on takes the same way.
    w.control.steer('And skip the docs')
    await vi.waitFor(() => expect(w.host.calls('steer').at(-1)).toEqual({ runId: 'run-follow', text: 'And skip the docs' }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(w.host.calls('cancel')).toEqual([{ runId: 'run-1' }])
    w.end('run-follow')
    if (!taken) {
      await w.running(2)
      w.end('run-2')
    }
    expect(await handle.result).toMatchObject({ aborted: false })
    expect(w.sent()).toEqual([{ text: 'hi' }, ...(taken ? [] : [{ text: `${STEER}\nAnd skip the docs` }])])
    expect(w.control.read).toEqual(['A note', STEER, 'And skip the docs'])
    w.control.close()
  })

  it('an automatic interrupt never cancels a follow-up run whose calls are not reported; Send now does', async () => {
    const w = world((params) => (params.text === 'A note' ? { outcome: 'queued', runId: 'run-follow' } : { outcome: 'revert_to_followup' }))
    const handle = await w.turn()
    await w.running(1)
    w.writes('run-1', 'working')
    w.control.steer('A note', { person: false })
    await vi.waitFor(() => expect(w.control.state('A note')).toBe('provider_owned'))
    // Refused during a call: from here the hold interrupts by itself once nothing it sees runs.
    w.toolStart('run-1', 'call-1')
    w.control.steer(STEER)
    await vi.waitFor(() => expect(w.control.log.map(([event]) => event)).toContain('rejected'))
    w.toolEnd('run-1', 'call-1')
    await vi.waitFor(() => expect(w.control.read).toEqual(['A note']))
    w.control.steer('And skip the docs')
    await vi.waitFor(() => expect(w.host.calls('steer').at(-1)).toEqual({ runId: 'run-follow', text: 'And skip the docs' }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(w.host.calls('cancel')).toEqual([{ runId: 'run-1' }])
    expect(w.control.wait()?.reason.interruptible).toBe(true)
    w.control.interrupt()
    await w.running(2)
    expect(w.host.calls('cancel')).toEqual([{ runId: 'run-1' }, { runId: 'run-follow' }])
    w.end('run-2')
    await handle.result
    expect(w.control.read).toEqual(['A note', STEER, 'And skip the docs'])
    w.control.close()
  })

  it('a follow-up run that ends before Cursor answers a steer into it: the turn waits for the answer, and the steer is the next run', async () => {
    let answer!: () => void
    const answered = new Promise<void>((resolve) => { answer = resolve })
    const w = world((params) => (params.text === 'A note' ? { outcome: 'queued', runId: 'run-follow' } : answered.then(() => ({ outcome: 'revert_to_followup' }))))
    const handle = await w.turn()
    await w.running(1)
    w.writes('run-1', 'working')
    w.control.steer('A note', { person: false })
    await vi.waitFor(() => expect(w.control.state('A note')).toBe('provider_owned'))
    w.end('run-1')
    await vi.waitFor(() => expect(w.control.read).toEqual(['A note']))
    w.control.steer(STEER)
    await vi.waitFor(() => expect(w.host.calls('steer')).toHaveLength(2))
    w.end('run-follow')
    await new Promise((resolve) => setTimeout(resolve, 30))
    answer()
    await w.running(2)
    w.end('run-2')
    await handle.result
    expect(w.control.read).toEqual(['A note', STEER])
    expect(w.control.log.filter(([event]) => event === 'uncertain')).toEqual([])
    w.control.close()
  })

  it("an agent's note never cancels the run: it goes in by `Run.steer`", async () => {
    const w = world()
    const handle = await w.turn()
    await w.running(1)
    w.writes('run-1', 'working')
    w.control.steer('A note', { person: false })
    await vi.waitFor(() => expect(w.control.read).toEqual(['A note']))
    w.end('run-1')
    await handle.result
    expect(w.host.calls('cancel')).toEqual([])
    w.control.close()
  })

  it('a text steer during a call goes into the running run; `complete_delivered` reads it, nothing is cancelled or sent again', async () => {
    const w = world()
    const handle = await w.turn()
    await w.running(1)
    w.toolStart('run-1', 'call-1')
    w.control.steer(STEER)
    await vi.waitFor(() => expect(w.control.read).toEqual([STEER]))
    expect(w.host.calls('steer')).toEqual([{ runId: 'run-1', text: STEER }])
    w.end('run-1')
    await handle.result
    expect(w.host.calls('cancel')).toEqual([])
    expect(w.sent()).toEqual([{ text: 'hi' }])
    w.control.close()
  })

  it('`{ outcome: queued, run }` leaves it with the provider, which takes it only after the run: once the call ends the run is cancelled for it, and the follow-up run carries it', async () => {
    const w = world(() => ({ outcome: 'queued', runId: 'run-follow' }))
    const handle = await w.turn()
    await w.running(1)
    w.toolStart('run-1', 'call-1')
    w.control.steer(STEER)
    await vi.waitFor(() => expect(w.control.state(STEER)).toBe('provider_owned'))
    expect(w.host.calls('cancel')).toEqual([])
    // Held for the run's end, and the call is over: Send now's path ends the run, with no click.
    w.toolEnd('run-1', 'call-1')
    await vi.waitFor(() => expect(w.host.calls('cancel')).toEqual([{ runId: 'run-1' }]))
    // The follow-up run the server started is adopted: it carries the steer, which is read once.
    await vi.waitFor(() => expect(w.control.read).toEqual([STEER]))
    w.writes('run-follow', 'Switching to pnpm')
    w.end('run-follow')
    expect(await handle.result).toMatchObject({ aborted: false })
    expect(w.sent()).toEqual([{ text: 'hi' }])
    expect(w.control.log.filter(([event]) => event === 'rejected')).toEqual([])
    w.control.close()
  })

  it('`revert_to_followup` queues it again: it waits for the running call only, then is the next run, read once', async () => {
    const w = world(() => ({ outcome: 'revert_to_followup' }))
    const handle = await w.turn()
    await w.running(1)
    w.toolStart('run-1', 'call-1')
    w.control.steer(STEER)
    await vi.waitFor(() => expect(w.control.log.map(([event]) => event)).toContain('rejected'))
    expect(w.control.wait()?.reason.kind).toBe('tool')
    expect(w.control.state(STEER)).toBe('queued')
    expect(w.host.calls('cancel')).toEqual([])
    w.toolEnd('run-1', 'call-1')
    await w.running(2)
    expect(w.control.read).toEqual([STEER])
    w.end('run-2')
    await handle.result
    expect(w.sent()).toEqual([{ text: 'hi' }, { text: STEER }])
    w.control.close()
  })

  it('a steer with images during a call is not sent by `Run.steer`: it waits for the call and goes with its images intact', async () => {
    const w = world()
    const handle = await w.turn()
    await w.running(1)
    w.toolStart('run-1', 'call-1')
    w.control.steer(STEER, { images: [IMAGE] })
    await vi.waitFor(() => expect(w.control.wait()?.reason).toMatchObject({ kind: 'tool', interruptible: true }))
    expect(w.host.calls('steer')).toEqual([])
    expect(w.host.calls('cancel')).toEqual([])
    w.toolEnd('run-1', 'call-1')
    await w.running(2)
    w.end('run-2')
    await handle.result
    expect(w.sent()).toEqual([{ text: 'hi' }, { text: STEER, images: [{ data: 'AAAA', mimeType: 'image/png' }] }])
    expect(w.control.read).toEqual([STEER])
    w.control.close()
  })

  it('Send now on an image steer cancels the run at once; the next run carries it, once', async () => {
    const w = world()
    const handle = await w.turn()
    await w.running(1)
    w.toolStart('run-1', 'call-1')
    w.control.steer(STEER, { images: [IMAGE] })
    await vi.waitFor(() => expect(w.control.wait()?.reason.interruptible).toBe(true))
    expect(w.control.interrupt()).toEqual({ ok: true })
    await vi.waitFor(() => expect(w.host.calls('cancel')).toEqual([{ runId: 'run-1' }]))
    await w.running(2)
    w.end('run-2')
    expect(await handle.result).toMatchObject({ aborted: false })
    expect(w.sent()).toEqual([{ text: 'hi' }, { text: STEER, images: [{ data: 'AAAA', mimeType: 'image/png' }] }])
    expect(w.control.read).toEqual([STEER])
    w.control.close()
  })

  it('a host that dies after taking a queued follow-up leaves the steer uncertain, never sent again', async () => {
    const w = world(() => ({ outcome: 'queued', runId: 'run-follow' }))
    const handle = await w.turn()
    await w.running(1)
    // A command runs: the follow-up stays queued behind it (no automatic interrupt).
    w.toolStart('run-1', 'call-1')
    w.control.steer(STEER)
    await vi.waitFor(() => expect(w.control.state(STEER)).toBe('provider_owned'))
    // Held for the run's end: it still waits, with Send now.
    expect(w.control.wait()?.reason).toMatchObject({ kind: 'tool', interruptible: true })
    w.host.crash()
    expect(await handle.result).toMatchObject({ aborted: true })
    await vi.waitFor(() => expect(w.control.state(STEER)).toBe('uncertain'))
    w.control.close()
  })
})

describe('Stop before the run exists', () => {
  const held = () => {
    let release!: (value: { agentId: string }) => void
    const promise = new Promise<{ agentId: string }>((resolve) => { release = resolve })
    return { promise, release }
  }

  it('a Stop while the agent is still being created ends the turn once, interrupted; the late agent is closed and removed', async () => {
    const creating = held()
    const host = new FakeCursorHost({ create: () => creating.promise, close: () => ({}), prune: () => ({}) })
    const { turn, state } = setup(host.connect)
    const handle = await turn('thread')
    await vi.waitFor(() => expect(host.calls('create')).toHaveLength(1))
    // The ref names the turn before its agent exists.
    expect(handle.providerRef()?.sessionId).toMatch(/^cursor-turn:/)
    expect(await handle.interrupt()).toBe('interrupted')
    expect(await handle.result).toMatchObject({ aborted: true })
    creating.release({ agentId: 'late-agent' })
    await vi.waitFor(() => expect(host.calls('close')).toEqual([{ agentId: 'late-agent' }]))
    await vi.waitFor(() => expect(host.calls('prune')).toEqual([expect.objectContaining({ agentIds: ['late-agent'] })]))
    expect(host.calls('send')).toEqual([])
    expect(() => state()).toThrow()
  })

  it('a Stop while the saved agent is reopening ends the turn once, interrupted; the late agent is closed and kept', async () => {
    const resuming = held()
    const host = new FakeCursorHost({ resume: () => resuming.promise, close: () => ({}) })
    const { turn, state } = setup(host.connect, (home) => ({
      sessions: { thread: { agentId: 'agent-1', cwd: home, headEntryId: '', runIds: [] } }
    }))
    const stop = new AbortController()
    const handle = await turn('thread', { signal: stop.signal })
    await vi.waitFor(() => expect(host.calls('resume')).toHaveLength(1))
    stop.abort()
    expect(await handle.result).toMatchObject({ aborted: true })
    resuming.release({ agentId: 'agent-1' })
    await vi.waitFor(() => expect(host.calls('close')).toEqual([{ agentId: 'agent-1' }]))
    expect(host.calls('create')).toEqual([])
    expect(state().sessions.thread?.agentId).toBe('agent-1')
  })

  it('a late answer to a stopped reopen does not close the agent the next turn reopened', async () => {
    const resumes: Array<(value: { agentId: string }) => void> = []
    const host = new FakeCursorHost({
      resume: () => new Promise((resolve) => resumes.push(resolve)),
      close: () => ({}),
      send: (_params, fake) => {
        const runId = `run-${fake.calls('send').length}`
        setTimeout(() => fake.emit({ event: 'run_end', runId, status: 'finished' }), 1)
        return { runId }
      }
    })
    const { turn } = setup(host.connect, (home) => ({
      sessions: { thread: { agentId: 'agent-1', cwd: home, headEntryId: '', runIds: [] } }
    }))
    const stop = new AbortController()
    const first = await turn('thread', { signal: stop.signal })
    await vi.waitFor(() => expect(resumes).toHaveLength(1))
    stop.abort()
    expect(await first.result).toMatchObject({ aborted: true })
    // The next turn reopens the same agent while the first reopen is still out.
    const second = await turn('thread')
    await vi.waitFor(() => expect(resumes).toHaveLength(2))
    resumes[1]!({ agentId: 'agent-1' })
    await vi.waitFor(() => expect(host.calls('send')).toHaveLength(1))
    resumes[0]!({ agentId: 'agent-1' })
    expect(await second.result).toMatchObject({ aborted: false })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(host.calls('close')).toEqual([])
  })

  it('a Stop that comes while a stuck prune runs opens no agent', async () => {
    const host = new FakeCursorHost({ prune: () => new Promise(() => {}), create: () => ({ agentId: 'agent-2' }), resume: () => ({ agentId: 'agent-1' }) })
    const { turn, harness } = setup(host.connect, (home) => ({
      sessions: { old: { agentId: 'agent-0', cwd: home, runIds: [] } }
    }))
    // Forgetting the old thread queues a prune; the host is not running, so the next turn sends it.
    const stop = new AbortController()
    const record = (harness as unknown as { record(id: string): { runtime: { forgetConversation(id: string): void } } }).record(INSTANCE)
    record.runtime.forgetConversation('old')
    const handle = await turn('thread', { signal: stop.signal })
    await vi.waitFor(() => expect(host.calls('prune')).toHaveLength(1))
    stop.abort()
    expect(await handle.result).toMatchObject({ aborted: true })
    expect(host.calls('create')).toEqual([])
    expect(host.calls('resume')).toEqual([])
  })

  it('a saved agent that does not reopen within the load deadline hands the history to a new one', async () => {
    const host = new FakeCursorHost({
      resume: () => new Promise(() => {}),
      create: () => ({ agentId: 'agent-2' }),
      close: () => ({}),
      prune: () => ({}),
      send: (_params, fake) => {
        setTimeout(() => fake.emit({ event: 'run_end', runId: 'run-1', status: 'finished' }), 1)
        return { runId: 'run-1' }
      }
    })
    const { turn, notices } = setup(host.connect, (home) => ({
      sessions: { thread: { agentId: 'agent-1', cwd: home, headEntryId: '', runIds: [] } }
    }), { loadDeadlineMs: 50 })
    expect(await (await turn('thread')).result).toMatchObject({ aborted: false })
    expect(notices).toContainEqual(['thread', "Work could not reopen this chat's agent, so the chat history was handed to a new one."])
    expect(host.calls('create')).toHaveLength(1)
    await vi.waitFor(() => expect(host.calls('prune')).toEqual([expect.objectContaining({ agentIds: ['agent-1'] })]))
  })
})

describe('The tool name a Cursor call shows as', () => {
  it('reads every grep output mode and a glob, and marks a failed search', () => {
    const grep = (output: Record<string, unknown>) =>
      cursorToolActivity({ type: 'grep', args: { pattern: 'x' }, result: { status: 'success', value: { workspaceResults: { '/a': output } } } })
    expect(grep({ type: 'count', output: { counts: [{ file: 'a.ts', count: 4 }, { file: 'b.ts', count: 1 }], total: 5 } })).toMatchObject({ resultCount: 5, output: 'a.ts:4\nb.ts:1' })
    expect(grep({ type: 'content', output: { matches: [], totalMatches: 0 } })).toMatchObject({ resultCount: 0, output: '' })
    expect(cursorToolActivity({ type: 'glob', args: { globPattern: '*.md', targetDirectory: 'docs' } })).toEqual({ kind: 'search', scope: 'files', query: '*.md', path: 'docs' })
    expect(cursorToolActivity({ type: 'grep', args: { pattern: 'x' }, result: { status: 'error', error: 'bad regex' } })).toMatchObject({ status: 'failed' })
    expect(cursorToolActivity({ type: 'grep', args: {} })).toBeUndefined()
    expect(cursorToolActivity({ type: 'shell', args: { command: 'ls' } })).toBeUndefined()
  })
})

describe('A host that ends while a send is in flight', () => {
  it('after Cursor accepted the prompt but before it answered: the turn ends once, interrupted, and the next one starts over without resending', async () => {
    const host = new FakeCursorHost({
      create: (_params, fake) => ({ agentId: `agent-${fake.calls('create').length}` }),
      prune: () => ({}),
      send: (params, fake) => {
        if (fake.calls('send').length === 1) {
          // The prompt reached Cursor (a tool already started), then the host died before its reply.
          fake.emit({ event: 'delta', runId: 'run-1', update: { type: 'tool-call-started', callId: 'c1', toolCall: { type: 'shell', args: { command: 'npm test' } } } })
          setTimeout(() => fake.crash(), 1)
          return new Promise(() => {})
        }
        setTimeout(() => fake.emit({ event: 'run_end', runId: 'run-2', status: 'finished' }), 1)
        return { runId: 'run-2' }
      }
    })
    const { turn, state } = setup(host.connect)
    expect(await (await turn('thread', { prompt: 'Fix the build' })).result).toMatchObject({ aborted: true })
    // Its agent may hold a half-run prompt: it is never resumed.
    expect(state().sessions.thread).toBeUndefined()
    expect(await (await turn('thread', { prompt: 'Try again', history: 'user: Fix the build' })).result).toMatchObject({ aborted: false })
    expect(host.calls('send').map((call) => call.text)).toEqual([
      'Fix the build',
      'Previous conversation (context only; do not repeat earlier actions):\nuser: Fix the build\n\nCurrent request:\nTry again'
    ])
    expect(host.calls('prune')).toEqual([expect.objectContaining({ agentIds: ['agent-1'] })])
  })

  it('during active-run recovery: the turn ends once, interrupted', async () => {
    const host = new FakeCursorHost({
      resume: (params) => ({ agentId: params.agentId }),
      send: () => {
        throw hostFailure('Agent agent-1 already has active run run-0', { activeRun: true })
      },
      listRuns: (_params, fake) => {
        setTimeout(() => fake.crash(), 1)
        return new Promise(() => {})
      }
    })
    const { turn } = setup(host.connect, (home) => ({
      sessions: { thread: { agentId: 'agent-1', cwd: home, headEntryId: '', runIds: ['run-0'] } }
    }))
    expect(await (await turn('thread')).result).toMatchObject({ aborted: true })
    expect(host.calls('send')).toHaveLength(1)
  })
})

describe('the Mousse MCP token', () => {
  it('a new token does not reopen the agent: each send carries the current one', async () => {
    const host = new FakeCursorHost({
      create: () => ({ agentId: 'agent-1' }),
      send: (_params, fake) => {
        const runId = `run-${fake.calls('send').length}`
        setTimeout(() => fake.emit({ event: 'delta', runId, update: { type: 'text-delta', text: 'ok' } }), 1)
        setTimeout(() => fake.emit({ event: 'run_end', runId, status: 'finished' }), 2)
        return { runId }
      }
    })
    const { turn } = setup(host.connect)
    await (await turn('thread', { mcp: { url: 'http://127.0.0.1/mcp', token: 'first' } })).result
    await (await turn('thread', { history: 'ok', mcp: { url: 'http://127.0.0.1/mcp', token: 'second' } })).result
    expect(host.calls('create')).toHaveLength(1)
    expect(host.calls('resume')).toEqual([])
    expect(host.calls('send').map((call) => (call.mcpServers as { mousse: { headers: Record<string, string> } }).mousse.headers.Authorization)).toEqual(['Bearer first', 'Bearer second'])
  })
})

describe('the host client', () => {
  it('classifies the pinned SDK refusal codes as a sign-out, and redacts keys from host logs', () => {
    expect(new CursorHostCallError({ message: 'Invalid API key', code: 'unauthenticated' }).auth).toBe(true)
    expect(new CursorHostCallError({ message: 'expired', code: 'AUTH_TOKEN_EXPIRED' }).auth).toBe(true)
    expect(new CursorHostCallError({ message: 'busy', code: 'resource_exhausted' }).auth).toBeUndefined()
    // A valid key without enough permission is not a sign-out, thrown or reported by a run.
    expect(isCursorAuthFailure({ name: 'AuthenticationError', code: 'NOT_HIGH_ENOUGH_PERMISSIONS' })).toBe(false)
    expect(new CursorHostCallError({ message: 'no access', code: 'NOT_HIGH_ENOUGH_PERMISSIONS' }).auth).toBeUndefined()
    expect(isCursorAuthFailure({ name: 'AuthenticationError' })).toBe(true)
    const redacted = redactCursorText('Authorization: Bearer abc.def apiKey="key_1234567890abcdef" crsr_abcdefghijkl ConnectError: [unavailable] reset')
    for (const secret of ['abc.def', 'key_1234567890abcdef', 'crsr_abcdefghijkl']) expect(redacted).not.toContain(secret)
    expect(redacted).toContain('ConnectError: [unavailable] reset')
  })
})

/**
 * Cursor's words reach the saved rows as written: an empty delta opens and splits nothing, a blank line Cursor wrote
 * after a tool call in the same run stays, and a steered run's row drops only the blank line the session put between
 * the two runs' text.
 */
describe("Cursor rows keep the agent's words", () => {
  it('empty deltas, a blank line after a tool call, and a steered run', async () => {
    let runs = 0
    const host = new FakeCursorHost({
      create: () => ({ agentId: 'agent-1' }),
      send: () => ({ runId: `run-${++runs}` }),
      cancel: (params, fake) => {
        setTimeout(() => fake.emit({ event: 'run_end', runId: params.runId as string, status: 'cancelled' }), 5)
        return { cancelled: true }
      }
    })
    const delta = (runId: string, update: Record<string, unknown>) => host.emit({ event: 'delta', runId, update } as never)
    const shell = { type: 'shell', args: { command: 'npm test' } }
    const hold = deliveryControl(CURSOR_CAPS)
    const { turn } = setup(host.connect)
    const transcript = transcriptSink()
    const handle = await turn('thread', { hold, sink: transcript.sink })
    const running = (n: number) => vi.waitFor(() => expect(host.calls('send')).toHaveLength(n))
    await running(1)
    delta('run-1', { type: 'thinking-delta', text: 'Check the fil' })
    delta('run-1', { type: 'text-delta', text: '' })
    delta('run-1', { type: 'thinking-delta', text: '' })
    delta('run-1', { type: 'thinking-delta', text: 'e.' })
    delta('run-1', { type: 'text-delta', text: 'old' })
    delta('run-1', { type: 'tool-call-started', callId: 'call-1', toolCall: shell })
    delta('run-1', { type: 'tool-call-completed', callId: 'call-1', toolCall: { ...shell, result: { status: 'success', value: { exitCode: 0 } } } })
    delta('run-1', { type: 'text-delta', text: '\n\n    next' })
    await vi.waitFor(() => expect(transcript.rows().at(-1)).toEqual({ kind: 'text', content: '\n\n    next' }))
    // A person's steer while Cursor writes ends the run and is the next one.
    hold.steer('Use pnpm', { images: [{ name: 'shot.png', mimeType: 'image/png', data: 'AAAA' }] })
    await running(2)
    delta('run-2', { type: 'text-delta', text: '    more' })
    host.emit({ event: 'run_end', runId: 'run-2', status: 'finished' } as never)
    const result = await handle.result
    expect(result).toMatchObject({ aborted: false, text: 'old\n\n    next\n\n    more' })
    expect(transcript.rows()).toEqual([
      { kind: 'thinking', content: 'Check the file.' },
      { kind: 'text', content: 'old' },
      { kind: 'tool', content: 'Shell: npm test' },
      { kind: 'text', content: '\n\n    next' },
      { kind: 'text', content: '    more' }
    ])
  })
})

describe('Cursor idle live agent retention', () => {
  it('bounds idle live agents (evicting delegated children first), closes them without losing saved history, and resumes on the next turn', async () => {
    let created = 0
    let runs = 0
    const host = new FakeCursorHost({
      create: () => ({ agentId: `agent-${++created}` }),
      resume: (params) => ({ agentId: params.agentId as string }),
      send: (params, fake) => {
        const runId = `run-${++runs}`
        setImmediate(() => {
          fake.emit({ event: 'delta', runId, update: { type: 'text-delta', text: `reply:${params.agentId}` } })
          fake.emit({ event: 'run_end', runId, status: 'finished' })
        })
        return { runId }
      }
    })
    const { turn, state } = setup(host.connect, undefined, { idleCloseMs: 60_000, delegateIdleCloseMs: 60_000, maxIdleAgents: 2 })

    await (await turn('i1')).result
    await (await turn('i2')).result
    expect(host.calls('close')).toEqual([])

    // Delegated child completes while 2 interactive agents are idle: the child is evicted first via `close`,
    // yet its saved session keeps its historyKey so a follow-up resumes via `resume` rather than `create`.
    await (await turn('child', { child: { readOnly: false } })).result
    expect(host.calls('close')).toEqual([{ agentId: 'agent-3' }])
    expect(state().sessions.child?.agentId).toBe('agent-3')
    expect(state().sessions.child?.headEntryId).toBeTruthy()
    expect(host.calls('prune')).toEqual([])

    // Resuming the evicted child reopens agent-3 via `resume` (not `create`).
    await (await turn('child', { child: { readOnly: false }, history: 'reply:agent-3' })).result
    expect(host.calls('resume')).toContainEqual(expect.objectContaining({ agentId: 'agent-3' }))
    expect(created).toBe(3)
  })
})
