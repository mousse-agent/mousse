import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PI_RPC_CAPS } from '../../src/mms/harness/drivers/pi'
import { instanceEnv } from '../../src/mms/harness/env'
import { PiRpcEngine } from '../../src/mms/harness/pi/engine'
import type { AdapterHost, TurnControl, TurnInput, TurnSink } from '../../src/mms/harness/adapter'
import type { PermissionPrompter } from '../../src/mms/harness/acp/permissions'
import type { ProviderRef } from '../../src/mms/run/types'
import type { ChatImageAttachment } from '../../src/shared/types'
import { isRetriesExhausted } from '../../src/shared/harness/types'
import { deliveryControl } from '../support/deliveryControl'
import { DefinitionTurnRecord } from '../../src/mms/agentDefinitions/definitionTurnRecord'
import { cleanBase, scratchDir } from './piRpcFixture'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

// The engine's process lifecycle against a stand-in for Pi's RPC mode (`fixtures/pi-rpc-stub.mjs`):
// stalls, crashes with a helper that holds Pi's output, warm Stop, failed turns, refs during cold
// starts. The stub talks only to the engine's own bridge on 127.0.0.1.

const stub = resolve(__dirname, 'fixtures', 'pi-rpc-stub.mjs')
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function setup(options: { warmMs?: number; delegateWarmMs?: number; maxIdleSessions?: number; promptDeadlineMs?: number; commandDeadlineMs?: number; interruptDeadlineMs?: number; apiKey?: () => string; sweepHook?: () => Promise<void>; onCommand?: (type: string) => void } = {}) {
  const scratch = scratchDir('mousse-pi-life-')
  cleanups.push(() => scratch.cleanup())
  const stateDir = join(scratch.dir, 'state')
  const userHome = join(scratch.dir, 'user')
  mkdirSync(userHome, { recursive: true })
  const env = instanceEnv({ instanceId: 'pi:stub', driver: 'pi', configRevision: 0, home: join(stateDir, 'home'), searchPath: [], base: cleanBase(userHome) })
  const spawned: Array<{ pid: number; threadId: string }> = []
  const engine = new PiRpcEngine({
    instanceId: 'pi:stub', provider: 'stub', label: 'Stub', capabilities: PI_RPC_CAPS, env: () => env, stateDir,
    runtime: () => ({ root: scratch.dir, entry: stub, extension: join(scratch.dir, 'unused.mjs') }),
    catalog: () => ({ revision: 1, provider: { id: 'stub', builtin: false, models: [] } }),
    readyDeadlineMs: 10_000,
    commandDeadlineMs: options.commandDeadlineMs ?? 5_000,
    ...(options.promptDeadlineMs ? { promptDeadlineMs: options.promptDeadlineMs } : {}),
    ...(options.interruptDeadlineMs ? { interruptDeadlineMs: options.interruptDeadlineMs } : {}),
    ...(options.warmMs ? { warmMs: options.warmMs } : {}),
    ...(options.delegateWarmMs !== undefined ? { delegateWarmMs: options.delegateWarmMs } : {}),
    ...(options.maxIdleSessions !== undefined ? { maxIdleSessions: options.maxIdleSessions } : {}),
    onSpawn: (pid, threadId) => spawned.push({ pid, threadId }),
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    ...(options.sweepHook ? { sweepHook: options.sweepHook } : {}),
    ...(options.onCommand ? { onCommand: options.onCommand } : {})
  })
  cleanups.push(() => engine.stop())
  const project = (name: string, config: Record<string, unknown> = {}) => {
    const dir = join(scratch.dir, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'pi-stub.json'), JSON.stringify(config))
    return dir
  }
  return { engine, spawned, project, stateDir }
}

function turn(cwd: string, overrides: Partial<TurnInput> = {}) {
  const controller = new AbortController()
  const refs: ProviderRef[] = []
  const noop = () => {}
  const input: TurnInput = {
    runId: 'r', attemptId: 'a', threadId: 't', cwd, instanceId: 'pi:stub', model: 'm', llmProvider: 'stub', modelPinned: true,
    mode: 'agent' as TurnInput['mode'], prompt: 'hi', messages: [], signal: controller.signal, ...overrides
  }
  const sink: TurnSink = {
    text: noop, thinking: noop, tool: noop, nativeMessages: noop, compaction: noop, retry: noop, progress: noop, usage: noop,
    providerRef: (ref) => void refs.push(ref), providerMetrics: noop, lineEdits: noop
  }
  const ctl: TurnControl = { delivery: noDelivery(), heartbeat: noop }
  const host: AdapterHost = { tools: {} }
  return { input, sink, ctl, host, controller, refs }
}

/**
 * Starts the turn. A test that fails before it awaits the turn leaves it running, and the cleanup's `engine.stop()` then
 * ends it interrupted: that rejection is marked handled here, so it is not reported against a later test. A test that
 * awaits the turn still sees it.
 */
const run = (engine: PiRpcEngine, t: ReturnType<typeof turn>) => {
  const pending = engine.startTurn(t.input, t.sink, t.ctl, t.host).then((result) => {
    engine.commitConversation(t.input.threadId, 'h1')
    return result
  })
  pending.catch(() => undefined)
  return pending
}

describe('Pi RPC engine lifecycle (stub Pi)', () => {
  it('a crash with a helper holding Pi’s output ends interrupted, kills the helper, and stop() waits for it', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'crash' })
    await expect(run(engine, turn(cwd))).rejects.toMatchObject({ code: 'interrupted' })
    const helper = Number(readFileSync(join(cwd, 'helper.pid'), 'utf8'))
    cleanups.push(() => { try { process.kill(helper) } catch { /* gone */ } })
    if (process.platform === 'win32') await vi.waitFor(() => expect(alive(helper)).toBe(false), { timeout: 15_000, interval: 100 })
    await engine.stop()
  }, 40_000)

  it('Stop for a thread with no live turn kills its warm process and background work', async () => {
    const { engine, spawned, project } = setup()
    const cwd = project('p', { helperAtStart: true })
    await run(engine, turn(cwd))
    const pid = spawned[0].pid
    const helper = Number(readFileSync(join(cwd, 'helper.pid'), 'utf8'))
    cleanups.push(() => { try { process.kill(helper) } catch { /* gone */ } })
    expect(alive(pid)).toBe(true)
    expect(alive(helper)).toBe(true)
    await expect(engine.stopThread('t')).resolves.toBe('stopped')
    await vi.waitFor(() => {
      expect(alive(pid)).toBe(false)
      expect(alive(helper)).toBe(false)
    }, { timeout: 15_000, interval: 100 })
    await expect(engine.stopThread('t')).resolves.toBe('not_active')
  }, 40_000)

  it('flags retriesExhausted only when the last allowed attempt failed; an early refusal keeps its own error', async () => {
    const { engine, project } = setup()
    const refused = project('refused', { events: [
      { type: 'auto_retry_start', attempt: 1, maxAttempts: 5, delayMs: 1, errorMessage: '503' },
      { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'mousse_anthropic_oauth_refused' } },
      { type: 'auto_retry_end', success: false, attempt: 1, finalError: 'mousse_anthropic_oauth_refused' }
    ] })
    const early = await run(engine, turn(refused)).catch((error: unknown) => error)
    expect(isRetriesExhausted(early)).toBe(false)
    expect(early).toMatchObject({ code: 'auth_expired' })
    const exhausted = project('exhausted', { events: [
      { type: 'auto_retry_start', attempt: 5, maxAttempts: 5, delayMs: 1, errorMessage: '503' },
      { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '503 Service unavailable' } },
      { type: 'auto_retry_end', success: false, attempt: 5, finalError: '503 Service unavailable' }
    ] })
    expect(isRetriesExhausted(await run(engine, turn(exhausted, { threadId: 't2' })).catch((error: unknown) => error))).toBe(true)
  }, 30_000)

  it('hands out the registered turn token as the attempt token Mousse calls are stamped with', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'turn' })
    const t = turn(cwd)
    t.host.bridge = { mcp: null, turnToken: 'registered-turn-token', sessionInstructions: 'rules', turnPreamble: '', userMcp: 'proxy' }
    await run(engine, t)
    expect(JSON.parse(readFileSync(join(cwd, 'turn.json'), 'utf8'))).toMatchObject({ attemptToken: 'registered-turn-token', sessionInstructions: 'rules' })
  }, 30_000)

  it('reuses the warm process (same pid) while the key is unchanged, and restarts it after the key rotates', async () => {
    let key = 'key-1'
    const { engine, spawned, project } = setup({ apiKey: () => key })
    const cwd = project('p')
    await run(engine, turn(cwd))
    await run(engine, turn(cwd, { runId: 'r2', headEntryId: 'h1' }))
    expect(spawned).toHaveLength(1)
    key = 'key-2'
    await run(engine, turn(cwd, { runId: 'r3', headEntryId: 'h1' }))
    expect(spawned).toHaveLength(2)
    await vi.waitFor(() => expect(alive(spawned[0].pid)).toBe(false), { timeout: 10_000, interval: 100 })
  }, 30_000)

  it('Stop with text queued in Pi that no steer of the turn sent ends the turn aborted and reports nothing for it', async () => {
    const { engine, project } = setup()
    const t = turn(project('p', { onPrompt: 'hang', queued: ['first steer', 'second steer'] }))
    const h = onHold(t)
    const pending = run(engine, t)
    await vi.waitFor(() => expect(t.refs.some((ref) => ref.sessionId)).toBe(true), { timeout: 10_000 })
    t.controller.abort()
    await expect(pending).resolves.toMatchObject({ aborted: true })
    expect(h.control.log).toEqual([])
  }, 30_000)

  it('a steer send that hangs until Pi is killed sends nothing more to Pi: the notes come back once each and the finished reply stands', async () => {
    const commands: string[] = []
    const { engine, project } = setup({ commandDeadlineMs: 1_500, onCommand: (type) => void commands.push(type) })
    const cwd = project('p', { onPrompt: 'steerAtEnd', steer: 'hangSecond' })
    const t = turn(cwd)
    const h = onHold(t)
    const result = run(engine, t)
    // Two agent notes, one after the other: the first is answered and stays unread in Pi, the second's send hangs.
    await vi.waitFor(() => expect(t.refs.some((ref) => ref.sessionId)).toBe(true), { timeout: 10_000 })
    h.steer('steer 1', false)
    await vi.waitFor(() => expect(h.control.state('steer 1')).toBe('provider_owned'), { timeout: 10_000, interval: 10 })
    h.steer('steer 2', false)
    const ended = await result
    expect(ended.aborted).toBeFalsy()
    expect(ended.text).toContain('done')
    // Neither was read: each comes back once, never acknowledged on the native send's answer alone.
    expect(new Set(h.record.returned)).toEqual(new Set(['steer 1', 'steer 2']))
    expect(h.record.returned).toHaveLength(2)
    expect(h.record.accepted).toEqual([])
    expect(commands.filter((type) => ['steer', 'clear_queue', 'abort'].includes(type)).slice(0, 2)).toEqual(['steer', 'steer'])
  }, 30_000)

  it('Stop waits for a steer send still unanswered before it clears Pi’s queue, so the steer is held once and Pi keeps nothing', async () => {
    const commands: string[] = []
    const { engine, project } = setup({ onCommand: (type) => void commands.push(type) })
    const t = turn(project('p', { onPrompt: 'stepThenHang', steerDelayMs: 800 }))
    const h = onHold(t)
    const pending = run(engine, t)
    await vi.waitFor(() => expect(t.refs.some((ref) => ref.sessionId)).toBe(true), { timeout: 10_000 })
    h.steer('late steer', false)
    await vi.waitFor(() => expect(commands).toContain('steer'), { timeout: 10_000, interval: 10 })
    // Stop while Pi has not answered the steer yet.
    t.controller.abort()
    await expect(pending).resolves.toMatchObject({ aborted: true })
    // `clear_queue` went after Pi queued the steer, and returned it: confirmed unread, held for the person, Pi's queue empty.
    expect(commands.filter((type) => ['steer', 'clear_queue', 'abort'].includes(type))).toEqual(['steer', 'clear_queue', 'abort'])
    expect(h.control.log.filter(([event]) => event === 'held')).toHaveLength(1)
    expect(h.control.state('late steer')).toBe('held')
  }, 30_000)

  it('stop() with a turn running (the instance removed) kills the process and ends the turn', async () => {
    const { engine, spawned, project } = setup()
    const t = turn(project('p', { onPrompt: 'hang' }))
    const pending = run(engine, t)
    await vi.waitFor(() => expect(t.refs.some((ref) => ref.sessionId)).toBe(true), { timeout: 10_000 })
    await engine.stop()
    expect(alive(spawned[0].pid)).toBe(false)
    await expect(pending).rejects.toMatchObject({ code: 'interrupted' })
  }, 30_000)

  it('stop() and thread Stop wait for the cleanup after an explicit kill of a warm process', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let swept = false
    const { engine, project } = setup({ sweepHook: async () => { await held; swept = true } })
    await run(engine, turn(project('p')))
    // Kept warm, then still closing: the thread is not quiet, and another one is.
    expect(engine.threadQuiet('t')).toBe(false)
    let done = false
    const stopping = engine.stopThread('t').then(() => { done = true })
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(done).toBe(false)
    expect(engine.threadQuiet('t')).toBe(false)
    expect(engine.threadQuiet('u')).toBe(true)
    let stopped = false
    const shutdown = engine.stop().then(() => { stopped = true })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(stopped).toBe(false)
    release()
    await Promise.all([stopping, shutdown])
    expect(swept).toBe(true)
    expect(engine.threadQuiet('t')).toBe(true)
  }, 30_000)

  it('Stop for a thread whose process has not spawned yet: nothing spawns afterwards', async () => {
    const { engine, spawned, project } = setup()
    const t = turn(project('p'))
    const pending = run(engine, t)
    await expect(engine.stopThread('t')).resolves.toBe('stopped')
    await expect(pending).resolves.toMatchObject({ aborted: true })
    await new Promise((done) => setTimeout(done, 1500))
    for (const { pid } of spawned) expect(alive(pid)).toBe(false)
  }, 30_000)

  it('a turn stopped through interrupt() returns aborted', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'hang' })
    const t = turn(cwd)
    const pending = run(engine, t)
    await vi.waitFor(() => expect(t.refs.some((ref) => ref.sessionId)).toBe(true), { timeout: 10_000 })
    await expect(engine.interrupt(t.refs.at(-1)!)).resolves.toBe('interrupted')
    await expect(pending).resolves.toMatchObject({ aborted: true })
  }, 30_000)

  it('a ref names its own turn from the first one: Stop and kill during a cold start reach no other thread', async () => {
    const { engine, spawned, project } = setup()
    const busy = turn(project('b', { onPrompt: 'hang' }), { threadId: 'b' })
    const runningB = run(engine, busy)
    await vi.waitFor(() => expect(busy.refs.some((ref) => ref.sessionId)).toBe(true), { timeout: 10_000 })
    const cold = turn(project('a', { readyDelayMs: 3000 }), { threadId: 'a' })
    const startingA = run(engine, cold)
    const refA = cold.refs[0]
    expect(refA.nativeTurnId).toBeTruthy()
    expect(refA.sessionId).toBeUndefined()
    // During A's cold start: kill/Stop of A leave B running.
    engine.terminate(refA)
    await expect(engine.interrupt(refA)).resolves.toBe('interrupted')
    await expect(startingA).resolves.toMatchObject({ aborted: true })
    const pidB = spawned.find((entry) => entry.threadId === 'b')!.pid
    expect(alive(pidB)).toBe(true)
    // A ref with neither key nor session matches nothing.
    await expect(engine.interrupt({ provider: 'stub', instanceId: 'pi:stub' })).resolves.toBe('not_active')
    await expect(engine.interrupt(busy.refs.at(-1)!)).resolves.toBe('interrupted')
    await expect(runningB).resolves.toMatchObject({ aborted: true })
  }, 40_000)

  it('stop() during a cold start leaves no process behind', async () => {
    const { engine, spawned, project } = setup()
    const pending = run(engine, turn(project('p', { readyDelayMs: 2000 }))).catch((error: unknown) => error)
    await vi.waitFor(() => expect(spawned).toHaveLength(1), { timeout: 10_000 })
    await engine.stop()
    await pending
    expect(alive(spawned[0].pid)).toBe(false)
  }, 30_000)
})

// -- Pi cuts in (docs/design/steer-and-interruptions.md §3) ------------------------------------------

/**
 * The turn on the real delivery path, as the orchestrator runs it (`DeliveryController`): it decides from the tool
 * events the engine reports, offers each batch once under its token, and records what the engine reports. `record`
 * names each batch `drain-N` by the order it was offered.
 */
function onHold(t: ReturnType<typeof turn>) {
  const control = deliveryControl(PI_RPC_CAPS)
  cleanups.push(() => control.close())
  const toolStarts: number[] = []
  const toolEnds: number[] = []
  const texts: string[] = []
  const compactions: string[] = []
  const opened: string[] = []
  const closed = new Map<string, string>()
  const responses = new Map<string, string>()
  const sink = control.wrap({
    ...t.sink,
    tool: (event) => {
      if (event.phase === 'start' && event.callId) {
        if (!opened.includes(event.callId)) opened.push(event.callId)
        toolStarts.push(Date.now())
      }
      if (event.phase === 'complete' && event.callId) {
        closed.set(event.callId, String(event.summary))
        responses.set(event.callId, String(event.response ?? ''))
        toolEnds.push(Date.now())
      }
    },
    text: (event) => {
      if (event.phase === 'complete') texts.push(event.content)
    },
    compaction: (phase) => void compactions.push(phase)
  })
  Object.assign(t.sink, sink)
  t.ctl.delivery = control.ctl.delivery
  const name = (token: string) => `drain-${control.offers.findIndex((offer) => offer.token === token) + 1}`
  const textOf = (token: string) => control.offers.find((offer) => offer.token === token)?.text ?? ''
  const reported = (...events: string[]) => control.log.filter(([event]) => events.includes(event)).map(([, token]) => token)
  const record = {
    get taken() { return [...new Set(reported('providerOwned', 'consumed'))].map(name) },
    // What the model read: a Send now batch for what Pi already held carries no text of its own.
    get accepted() { return reported('consumed').map(textOf).filter(Boolean) },
    // Taken (the provider owned it) and then given back; a refusal at the offer itself is not a hand-back.
    get returned() {
      const owned = new Set(reported('providerOwned'))
      return control.log.filter(([event, token]) => ['rejected', 'held', 'uncertain'].includes(event) && owned.has(token)).map(([, token]) => textOf(token))
    },
    get held() {
      return control.waits.flatMap((wait) => !wait ? [] : wait.reason.kind === 'tool' ? wait.reason.calls.map((call) => call.name.toLowerCase()) : [wait.reason.kind === 'approval' ? 'answer' : wait.reason.kind === 'turn_end' ? 'turn' : wait.reason.kind])
    },
    get forced() { return control.offers.filter((offer) => offer.trigger === 'interrupt').map((offer) => name(offer.token)) },
    toolStarts, toolEnds, texts, compactions, opened, closed, responses
  }
  return {
    record,
    control,
    /** A person's steer (or an agent's, `person: false`) for the running turn, with the images sent with it. */
    steer: (text: string, person = true, images?: ChatImageAttachment[]) => void control.steer(text, { person, ...(images ? { images } : {}) }),
    /** Send now on the wait shown. */
    sendNow: () => control.interrupt(),
    /** Until the turn reported its first tool call (announced or running). */
    toolStarted: () => vi.waitFor(() => expect(toolStarts.length).toBeGreaterThan(0), { timeout: 10_000, interval: 10 }),
    /** Until the engine reported a compaction start. */
    compactionStarted: () => vi.waitFor(() => expect(compactions).toContain('start'), { timeout: 10_000, interval: 10 }),
    /** Until the turn reported its first tool call's result. */
    toolEnded: () => vi.waitFor(() => expect(toolEnds.length).toBeGreaterThan(0), { timeout: 10_000, interval: 10 })
  }
}

type StubLog = { at: number; command?: string; message?: string; images?: unknown[]; event?: string; aborted?: boolean; read?: string; prompt?: string; cleared?: string[]; refused?: string; abortedBeforeRequest?: boolean }
const stubLog = (cwd: string): StubLog[] => (existsSync(join(cwd, 'log.jsonl')) ? readFileSync(join(cwd, 'log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as StubLog) : [])
const commandsIn = (cwd: string) => stubLog(cwd).flatMap((entry) => (entry.command ? [entry.command] : []))
const promptsIn = (cwd: string) => stubLog(cwd).flatMap((entry) => (entry.command === 'prompt' ? [entry.message] : []))
const firstAt = (cwd: string, match: (entry: StubLog) => boolean) => stubLog(cwd).find(match)?.at
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
/** A tool step whose `turn_end` releases a steer held during it as Pi's native steer. */
const toolStep = (runMs = 300) => ({ tools: [{ name: 'bash', args: { command: 'npm test' }, runMs }] })
/**
 * A tool step whose `turn_end` comes 600 ms after the tool's result. A person's steer sent in that gap does not cut
 * (the step's end is a moment away): it goes in natively at `turn_end`, so its release machinery runs (§3.2).
 */
const gapStep = (runMs = 300) => ({ ...toolStep(runMs), endMs: 600 })

/**
 * The thread's questions for a turn that asks before a command (Ask): `allow` answers every open one with Allow;
 * `deaf` neither answers nor lets a steer or a withdrawal end the question. A steer's answer rejects.
 */
function asker(options: { deaf?: boolean; allowFirst?: boolean } = {}) {
  const asked: string[] = []
  const waiting = new Set<(answer: string | undefined) => void>()
  const permission: PermissionPrompter = {
    choose: (request, wait) => new Promise((resolve) => {
      asked.push(request.title)
      if (options.deaf) return
      if (options.allowFirst && asked.length === 1) return resolve('allow')
      const answer = (value: string | undefined) => {
        if (!waiting.delete(answer)) return
        resolve(value)
      }
      waiting.add(answer)
      wait?.signal?.addEventListener('abort', () => answer(undefined), { once: true })
    })
  }
  const bridge = { mcp: null, turnToken: 'turn-token', sessionInstructions: '', turnPreamble: '', userMcp: 'proxy' as const, permission }
  return { bridge, asked, allow: () => [...waiting].forEach((answer) => answer('allow')) }
}

describe('Pi cuts in (stub Pi)', () => {
  it('two cuts in a row each wait for their own settlement and go in once', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[{ forever: true }], [{ forever: true }], [{ text: 'both done' }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await vi.waitFor(() => expect(promptsIn(cwd)).toEqual(['hi']), { timeout: 10_000 })
    await sleep(200)
    h.steer('first')
    await vi.waitFor(() => expect(promptsIn(cwd)).toEqual(['hi', 'first']), { timeout: 10_000 })
    await sleep(200)
    h.steer('second')
    const result = await pending
    expect(result.aborted).toBeFalsy()
    expect(promptsIn(cwd)).toEqual(['hi', 'first', 'second'])
    expect(h.record.accepted).toEqual(['first', 'second'])
    expect(stubLog(cwd).filter((entry) => entry.refused)).toEqual([])
  }, 30_000)

  for (const steerDelayMs of [0, 600]) {
    it(`a person's steer while an agent's note is ${steerDelayMs ? 'still being sent to' : 'queued in'} Pi's queue: clear_queue, abort, and one continuation carries both, in order, each once`, async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', steerDelayMs, runs: [[{ forever: true }], [{ text: 'ok' }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await vi.waitFor(() => expect(promptsIn(cwd)).toEqual(['hi']), { timeout: 10_000 })
      // An agent's note goes into Pi's own queue (`steer`): Pi reads it at its next step, which a reply that runs on
      // never reaches. Pi owns it, unread.
      h.steer('note from an agent', false)
      await vi.waitFor(() => expect(commandsIn(cwd)).toContain('steer'), { timeout: 10_000 })
      expect(h.control.state('note from an agent')).toBe('provider_owned')
      // A person's steer arrives meanwhile: offered at once, beside the note Pi owns.
      h.steer('a person cuts in')
      const result = await pending
      expect(result.aborted).toBeFalsy()
      expect(commandsIn(cwd)).toEqual(['prompt', 'steer', 'clear_queue', 'abort', 'prompt'])
      expect(promptsIn(cwd)).toEqual(['hi', 'note from an agent\na person cuts in'])
      expect(h.record.accepted).toEqual(['note from an agent', 'a person cuts in'])
      expect(h.record.taken).toEqual(['drain-1', 'drain-2'])
      // Never acknowledged on the native send's answer alone, and Pi's queue was emptied: read once, in the continuation.
      expect(stubLog(cwd).filter((entry) => entry.read === 'note from an agent')).toEqual([])
    }, 30_000)
  }

  // A cut's continuation carrying a steer's image is proved against the real Pi child (`piRpcSteerCut.test.ts`).
  it('a call shows while the model writes it, and its announcement fills it in', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[{ text: 'Publishing now.', writeMs: 50, tools: [{ name: 'publish_applet', args: { title: 'Trends' } }] }]] })
    const t = turn(cwd)
    const events: Array<Parameters<TurnSink['tool']>[0]> = []
    t.sink.tool = (event) => void events.push(event)
    await run(engine, t)
    expect(events.map((event) => [event.phase, event.callId, event.writing ?? false])).toEqual([['start', 'call_1', true], ['start', 'call_1', false], ['complete', 'call_1', false]])
    expect(events[1]!.response).toContain('Trends')
  }, 30_000)

  it('a use_tool call says which tool it runs while its arguments are still written', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[{ writeMs: 50, tools: [{ name: 'use_tool', args: { tool: 'publish_applet', arguments: { title: 'Trends' } } }] }]] })
    const t = turn(cwd)
    const events: Array<Parameters<TurnSink['tool']>[0]> = []
    t.sink.tool = (event) => void events.push(event)
    await run(engine, t)
    expect(events.filter((event) => event.writing).map((event) => event.activity?.useToolTarget)).toEqual([undefined, 'publish_applet'])
  }, 30_000)

  it('a person’s steer cuts in while a call is written: the call ends unrun and holds nothing', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[{ writeMs: 20_000, tools: [{ name: 'publish_applet' }] }], [{ text: 'ok' }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await h.toolStarted()
    h.steer('make it blue')
    expect((await pending).aborted).toBeFalsy()
    expect(promptsIn(cwd)).toEqual(['hi', 'make it blue'])
    expect(h.record.closed.get('call_1')).toMatch(/^Not run/)
  }, 30_000)

  it('a request that fails while it writes a call ends that call, and the retry’s call runs', async () => {
    const { engine, project } = setup()
    const step = { text: 'Publishing now.', writeMs: 20, tools: [{ name: 'publish_applet' }] }
    const cwd = project('p', { onPrompt: 'script', runs: [[{ ...step, writeFails: true }, step]] })
    const t = turn(cwd)
    const h = onHold(t)
    const events: Array<Parameters<TurnSink['tool']>[0]> = []
    const definition = new DefinitionTurnRecord()
    const { tool, text } = t.sink
    t.sink.tool = (event) => { events.push(event); definition.tool(event); tool(event) }
    t.sink.text = (event) => { definition.text(event); text(event) }
    const result = await run(engine, t)
    expect(h.record.closed.get('call_1')).toMatch(/^Not run/)
    // It never ran, so no event of it counts as tool use, its end included.
    expect(events.filter((event) => event.callId === 'call_1').map((event) => [event.phase, event.writing])).toEqual([['start', true], ['complete', true]])
    // A custom agent's history has the note once, and only the call that ran.
    expect(definition.history('hi', 'done').map((entry) => entry.content)).toEqual(['hi', 'Publishing now.', 'done', 'done'])
    expect(h.record.closed.get('call_2')).toBe('The tool returned successfully.')
    expect(result.text).toBe('Publishing now.\n\ndone')
    expect(h.record.texts.filter((text) => text === 'Publishing now.')).toHaveLength(1)
  }, 30_000)

  it('an agent’s steer with an image goes to Pi as a native steer that carries the image', async () => {
    const shot: ChatImageAttachment = { name: 'shot.png', mimeType: 'image/png', data: 'iVBORw0KGgo=' }
    const shotContent = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[toolStep(), { text: 'one two three', deltaMs: 40 }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await h.toolStarted()
    h.steer('see the screenshot', false, [shot])
    expect((await pending).aborted).toBeFalsy()
    expect(stubLog(cwd).filter((entry) => entry.command === 'steer').map((entry) => entry.images)).toEqual([[shotContent]])
  }, 30_000)

  it('a person’s steer after a tool’s result goes in natively at the step’s end, and cuts the next reply Pi started without it (release at turn_end)', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[gapStep(), { forever: true }], [{ text: 'answered' }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await h.toolEnded()
    h.steer('wait, use pnpm')
    const result = await pending
    expect(result.aborted).toBeFalsy()
    // Never cut before the step's end: it went in natively there.
    expect(firstAt(cwd, (entry) => entry.command === 'steer')!).toBeGreaterThanOrEqual(firstAt(cwd, (entry) => entry.event === 'turn_end')!)
    expect(commandsIn(cwd)).toEqual(['prompt', 'steer', 'clear_queue', 'abort', 'prompt'])
    expect(promptsIn(cwd)).toEqual(['hi', 'wait, use pnpm'])
    expect(h.record.accepted).toEqual(['wait, use pnpm'])
  }, 30_000)

  it('an agent’s steer queued at turn_end never cuts: Pi reads it at its next step', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[toolStep(), { text: 'one two three four five six', deltaMs: 40 }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await h.toolStarted()
    h.steer('a subagent finished', false)
    const result = await pending
    expect(result.aborted).toBeFalsy()
    expect(commandsIn(cwd)).toEqual(['prompt', 'steer'])
    expect(stubLog(cwd).some((entry) => entry.read === 'a subagent finished')).toBe(true)
    expect(h.record.accepted).toEqual(['a subagent finished'])
  }, 30_000)

  for (const order of ['okThenStart', 'startThenOk'] as const) {
    it(`(b) the native steer's answer and the reply's start in one stdout chunk (${order}): cut once`, async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', runs: [[gapStep(), { waitSteer: order, forever: true }], [{ text: 'answered' }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await h.toolEnded()
      h.steer('use pnpm')
      const result = await pending
      expect(result.aborted).toBeFalsy()
      expect(commandsIn(cwd)).toEqual(['prompt', 'steer', 'clear_queue', 'abort', 'prompt'])
      expect(promptsIn(cwd)).toEqual(['hi', 'use pnpm'])
      expect(h.record.accepted).toEqual(['use pnpm'])
    }, 30_000)
  }

  it('a native steer Pi reads before answering it is taken once, and its answer changes nothing: no cut', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[gapStep(), { waitSteer: 'readFirst', text: 'answering the steer' }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await h.toolEnded()
    h.steer('use pnpm')
    const result = await pending
    expect(result.aborted).toBeFalsy()
    expect(commandsIn(cwd)).toEqual(['prompt', 'steer'])
    expect(h.record.accepted).toEqual(['use pnpm'])
    expect(h.record.taken).toHaveLength(1)
    expect(h.record.returned).toEqual([])
  }, 30_000)

  it('a tool announced while the cut waits for the native steer’s answer: no abort, the steer is held again and goes in after the tool', async () => {
    const { engine, project } = setup()
    const cwd = project('p', {
      onPrompt: 'script', steerDelayMs: 500,
      runs: [[gapStep(), { text: 'checking', tools: [{ name: 'bash', args: { command: 'npm test' }, runMs: 1500 }] }, { forever: true }], [{ text: 'answered' }]]
    })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await h.toolEnded()
    h.steer('use pnpm')
    const result = await pending
    expect(result.aborted).toBeFalsy()
    // The check at dispatch handed it back once; nothing was aborted until the second command had its result.
    expect(h.record.returned).toEqual(['use pnpm'])
    expect(h.record.held).toContain('bash')
    expect(h.record.toolEnds).toHaveLength(2)
    expect(firstAt(cwd, (entry) => entry.command === 'abort')!).toBeGreaterThanOrEqual(h.record.toolEnds[1])
    expect(h.record.closed.get('call_2')).toBe('The tool returned successfully.')
    expect(h.record.accepted).toEqual(['use pnpm'])
    expect(promptsIn(cwd)).toEqual(['hi', 'use pnpm'])
  }, 30_000)

  it('a steer during a retry’s backoff cuts it, and the continuation prompt is sent', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[{ fail: true, delayMs: 8000 }], [{ text: 'answered' }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await vi.waitFor(() => expect(stubLog(cwd).some((entry) => entry.event === 'auto_retry_start')).toBe(true), { timeout: 10_000 })
    const steeredAt = Date.now()
    h.steer('try another way')
    const result = await pending
    expect(result.aborted).toBeFalsy()
    expect(Date.now() - steeredAt).toBeLessThan(5000)
    expect(promptsIn(cwd)).toEqual(['hi', 'try another way'])
    expect(h.record.accepted).toEqual(['try another way'])
    expect(result.text).toBe('answered')
  }, 30_000)

  it('the settlement barrier is the first agent_settled after the abort, not an agent_end: several agent_end come before it', async () => {
    const { engine, project } = setup()
    // A failed attempt (its own agent_end), the retried reply, then a cut whose abort is answered at once and whose
    // prompt settles 500 ms after its agent_end: only the agent_settled says the prompt is over.
    const cwd = project('p', { onPrompt: 'script', abortSettleDelayMs: 500, abortAnswerFirst: true, runs: [[{ fail: true, delayMs: 50 }, { forever: true }], [{ text: 'answered' }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await vi.waitFor(() => expect(stubLog(cwd).filter((entry) => entry.event === 'agent_end')).toHaveLength(1), { timeout: 10_000 })
    await sleep(300)
    h.steer('use pnpm')
    const result = await pending
    expect(result.aborted).toBeFalsy()
    const log = stubLog(cwd)
    const settled = log.find((entry) => entry.event === 'agent_settled')!
    expect(settled.aborted).toBe(true)
    expect(log.filter((entry) => entry.event === 'agent_end' && entry.at <= settled.at).length).toBeGreaterThanOrEqual(2)
    const continuation = log.find((entry) => entry.command === 'prompt' && entry.message === 'use pnpm')!
    expect(continuation.at).toBeGreaterThanOrEqual(settled.at)
    expect(log.filter((entry) => entry.refused)).toEqual([])
    expect(h.record.accepted).toEqual(['use pnpm'])
  }, 30_000)

  it('an abort that never settles misses the deadline: the steer comes back once and the turn ends as a Stop would', async () => {
    const { engine, project, spawned } = setup({ interruptDeadlineMs: 1000 })
    const cwd = project('p', { onPrompt: 'script', abort: 'never', runs: [[{ forever: true }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await vi.waitFor(() => expect(stubLog(cwd).some((entry) => entry.command === 'prompt')).toBe(true), { timeout: 10_000 })
    await sleep(200)
    const steeredAt = Date.now()
    h.steer('use pnpm')
    const result = await pending
    expect(result.aborted).toBe(true)
    expect(Date.now() - steeredAt).toBeLessThan(8000)
    expect(h.record.returned).toEqual(['use pnpm'])
    expect(h.record.accepted).toEqual([])
    expect(h.control.state('use pnpm')).toBe('queued')
    await vi.waitFor(() => expect(alive(spawned[0].pid)).toBe(false), { timeout: 10_000, interval: 100 })
  }, 30_000)

  it('a steer during a compaction waits for it: the compaction is never stopped, and the cut comes after it', async () => {
    const { engine, project } = setup()
    // Pi compacts while it prepares a step (after the previous step's end), as it does after a tool's result.
    const cwd = project('p', { onPrompt: 'script', runs: [[toolStep(100), { compactMs: 800, forever: true }], [{ text: 'answered' }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await h.compactionStarted()
    h.steer('use pnpm')
    const result = await pending
    expect(result.aborted).toBeFalsy()
    expect(h.record.held).toContain('compaction')
    expect(firstAt(cwd, (entry) => entry.command === 'abort')!).toBeGreaterThanOrEqual(firstAt(cwd, (entry) => entry.event === 'compaction_end')!)
    expect(h.record.accepted).toEqual(['use pnpm'])
  }, 30_000)

  it('Send now is refused during a compaction; once it ended and a tool runs, it cuts the tool at once', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[toolStep(100), { compactMs: 800, tools: [{ name: 'bash', args: { command: 'npm test' }, runMs: 20_000 }] }], [{ text: 'answered' }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await h.compactionStarted()
    h.steer('use pnpm')
    await vi.waitFor(() => expect(h.record.held).toContain('compaction'), { timeout: 5000, interval: 20 })
    expect(h.sendNow()).toEqual({ ok: false, reason: 'not_interruptible' })
    await vi.waitFor(() => expect(h.control.wait()?.reason).toMatchObject({ kind: 'tool', interruptible: true }), { timeout: 5000, interval: 20 })
    expect(h.sendNow()).toEqual({ ok: true })
    const result = await pending
    expect(result.aborted).toBeFalsy()
    const compacted = firstAt(cwd, (entry) => entry.event === 'compaction_end')!
    const abortAt = firstAt(cwd, (entry) => entry.command === 'abort')!
    expect(abortAt).toBeGreaterThanOrEqual(compacted)
    expect(abortAt - compacted).toBeLessThan(5000)
    expect(h.record.forced).toHaveLength(1)
    expect(h.record.accepted).toEqual(['use pnpm'])
  }, 30_000)

  it('a person’s steer held during a tool goes in natively at its end, never cut while it runs, and is read once', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[toolStep(), { forever: true }], [{ text: 'answered' }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await h.toolStarted()
    h.steer('wait, use pnpm')
    const result = await pending
    expect(result.aborted).toBeFalsy()
    // Held for the tool, never cut while it ran.
    expect(h.record.held).toContain('bash')
    expect(h.record.forced).toEqual([])
    expect(h.record.closed.get('call_1')).toBe('The tool returned successfully.')
    expect(firstAt(cwd, (entry) => entry.command === 'steer')!).toBeGreaterThanOrEqual(h.record.toolEnds[0])
    expect(firstAt(cwd, (entry) => entry.command === 'abort')!).toBeGreaterThanOrEqual(h.record.toolEnds[0])
    expect(commandsIn(cwd)).toEqual(['prompt', 'steer', 'clear_queue', 'abort', 'prompt'])
    expect(promptsIn(cwd)).toEqual(['hi', 'wait, use pnpm'])
    expect(h.record.accepted).toEqual(['wait, use pnpm'])
  }, 30_000)

  it('Send now during a running tool cuts it at once', async () => {
    const { engine, project } = setup()
    const cwd = project('p', { onPrompt: 'script', runs: [[{ tools: [{ name: 'bash', args: { command: 'npm run build' }, runMs: 60_000 }] }], [{ text: 'answered' }]] })
    const t = turn(cwd)
    const h = onHold(t)
    const pending = run(engine, t)
    await h.toolStarted()
    h.steer('use pnpm')
    await vi.waitFor(() => expect(h.record.held).toContain('bash'), { timeout: 5000, interval: 20 })
    await sleep(300)
    expect(commandsIn(cwd)).toEqual(['prompt'])
    const nowAt = Date.now()
    h.sendNow()
    await vi.waitFor(() => expect(commandsIn(cwd)).toContain('abort'), { timeout: 5000, interval: 20 })
    expect(firstAt(cwd, (entry) => entry.command === 'abort')! - nowAt).toBeLessThan(2000)
    const result = await pending
    expect(result.aborted).toBeFalsy()
    expect(h.record.forced).toHaveLength(1)
    expect(commandsIn(cwd)).toEqual(['prompt', 'clear_queue', 'abort', 'prompt'])
    expect(h.record.accepted).toEqual(['use pnpm'])
  }, 30_000)

  describe('ownership across generations', () => {
    it('agent steer A read by Pi while its answer is late, then person steer B cuts: A is taken once, its late answer changes nothing, and the continuation carries only B', async () => {
      const { engine, project } = setup()
      // A, sent at the tool step's end, is queued at once and answered 800 ms later; Pi prepares the next step for
      // 300 ms, takes A from its queue then, and shows it before the reply that B cuts.
      const cwd = project('p', { onPrompt: 'script', steerDelayMs: 800, runs: [[toolStep(), { prepareMs: 300, forever: true }], [{ text: 'answered' }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await h.toolStarted()
      h.steer('A from an agent', false)
      await vi.waitFor(() => expect(stubLog(cwd).some((entry) => entry.read === 'A from an agent')).toBe(true), { timeout: 10_000 })
      await sleep(100)
      h.steer('B from a person')
      const result = await pending
      expect(result.aborted).toBeFalsy()
      expect(h.record.accepted).toEqual(['A from an agent', 'B from a person'])
      expect(h.record.taken).toHaveLength(2)
      expect(promptsIn(cwd)).toEqual(['hi', 'B from a person'])
      expect(h.record.returned).toEqual([])
    }, 30_000)

    it('Stop while the cut waits for a native steer’s answer gives the steers back once; nothing starts after it', async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', steerDelayMs: 1000, runs: [[gapStep(), { forever: true }], [{ text: 'answered' }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await h.toolEnded()
      h.steer('use pnpm')
      await vi.waitFor(() => expect(commandsIn(cwd)).toContain('steer'), { timeout: 10_000 })
      await sleep(200)
      t.controller.abort()
      const result = await pending
      expect(result.aborted).toBe(true)
      await sleep(800)
      expect(h.record.returned).toEqual(['use pnpm'])
      expect(h.record.accepted).toEqual([])
      expect(promptsIn(cwd)).toEqual(['hi'])
    }, 30_000)

    it('Stop when Pi does not act on the cut’s abort ends at once: it does not wait for that abort', async () => {
      const { engine, project } = setup({ interruptDeadlineMs: 8000 })
      const cwd = project('p', { onPrompt: 'script', abort: 'ignoreFirst', runs: [[{ forever: true }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await vi.waitFor(() => expect(promptsIn(cwd)).toEqual(['hi']), { timeout: 10_000 })
      await sleep(200)
      h.steer('use pnpm')
      await vi.waitFor(() => expect(commandsIn(cwd)).toContain('abort'), { timeout: 10_000 })
      await sleep(200)
      const stoppedAt = Date.now()
      t.controller.abort()
      const result = await pending
      expect(result.aborted).toBe(true)
      expect(Date.now() - stoppedAt).toBeLessThan(3000)
      expect(h.record.returned).toEqual(['use pnpm'])
    }, 30_000)

    it('a refused continuation prompt gives the steer back once and ends the turn with what it has', async () => {
      const { engine, project } = setup()
      // Pi refuses every prompt after the first.
      const cwd = project('p', { onPrompt: 'script', runs: [[{ forever: true }]], refuseContinuation: true })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await vi.waitFor(() => expect(stubLog(cwd).some((entry) => entry.command === 'prompt')).toBe(true), { timeout: 10_000 })
      await sleep(200)
      h.steer('use pnpm')
      const result = await pending
      expect(result.aborted).toBeFalsy()
      expect(h.record.returned).toEqual(['use pnpm'])
      expect(h.record.accepted).toEqual([])
      expect(result.text).toMatch(/^word0/)
    }, 30_000)
  })

  describe('matching', () => {
    it('repeated identical steers are each taken once, by their own token', async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', runs: [[{ forever: true }], [{ forever: true }], [{ text: 'ok' }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await vi.waitFor(() => expect(promptsIn(cwd)).toEqual(['hi']), { timeout: 10_000 })
      await sleep(200)
      h.steer('again')
      await vi.waitFor(() => expect(promptsIn(cwd)).toEqual(['hi', 'again']), { timeout: 10_000 })
      await sleep(200)
      h.steer('again')
      await pending
      expect(h.record.accepted).toEqual(['again', 'again'])
      expect(new Set(h.record.taken).size).toBe(2)
    }, 30_000)

    it('a steer whose text is part of another, both read natively, is matched by its exact text', async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', runs: [[toolStep(), toolStep(), { text: 'ok' }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await h.toolStarted()
      h.steer('fix', false)
      await vi.waitFor(() => expect(commandsIn(cwd)).toContain('steer'), { timeout: 10_000 })
      h.steer('fix the bug', false)
      await pending
      const reads = stubLog(cwd).flatMap((entry) => (entry.read && entry.read !== 'hi' ? [entry.read] : []))
      expect(reads).toEqual(['fix', 'fix the bug'])
      expect(h.record.accepted).toEqual(['fix', 'fix the bug'])
      expect(h.record.taken).toEqual(['drain-1', 'drain-2'])
    }, 30_000)
  })

  describe('review fixes', () => {
    const gated = (command: string, runMs = 50) => ({ name: 'bash', args: { command }, gate: true, runMs })

    it('a steer while a call waits for approval waits for the person\'s answer: nothing is cut or answered for them, and it goes in after the call', async () => {
      const { engine, project } = setup()
      // The request after the call waits for the steer, and its reply runs until the cut: Pi cannot finish before either.
      const cwd = project('p', { onPrompt: 'script', runs: [[{ tools: [gated('rm -rf build')] }, { waitSteer: 'startThenOk', forever: true }], [{ text: 'answered' }]] })
      const t = turn(cwd, { permissionMode: 'ask' })
      const ask = asker()
      t.host.bridge = ask.bridge
      const h = onHold(t)
      const pending = run(engine, t)
      await vi.waitFor(() => expect(ask.asked).toHaveLength(1), { timeout: 10_000 })
      // Whatever the words say, they are not the answer: the card still needs one.
      h.steer('no, do not delete it')
      await sleep(1000)
      expect(promptsIn(cwd)).toEqual(['hi'])
      expect(commandsIn(cwd)).toEqual(['prompt'])
      // The person allows it on the card: the call runs, and the steer goes in after its result.
      ask.allow()
      const result = await pending
      expect(result.aborted).toBeFalsy()
      expect(h.record.closed.get('call_1')).not.toMatch(/^Not run/)
      expect(stubLog(cwd).some((entry) => entry.event === 'tool_execution_start' && (entry as { call?: string }).call === 'call_1')).toBe(true)
      expect(h.record.accepted).toEqual(['no, do not delete it'])
    }, 30_000)

    it('Send now while a call waits for the writer cuts at once: the abort does not wait for the writer', async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', runs: [[{ tools: [gated('npm run build')] }], [{ text: 'answered' }]] })
      const t = turn(cwd, { permissionMode: 'full' })
      // The writer never comes (another writer holds the workspace).
      t.host.tools = { toolAccess: { execute: () => new Promise(() => {}) } as never }
      const h = onHold(t)
      const pending = run(engine, t)
      await h.toolStarted()
      h.steer('skip the build')
      await vi.waitFor(() => expect(h.record.held).toContain('bash'), { timeout: 5000, interval: 20 })
      await sleep(200)
      expect(commandsIn(cwd)).toEqual(['prompt'])
      const nowAt = Date.now()
      h.sendNow()
      await vi.waitFor(() => expect(promptsIn(cwd)).toEqual(['hi', 'skip the build']), { timeout: 5000, interval: 20 })
      expect(Date.now() - nowAt).toBeLessThan(5000)
      const result = await pending
      expect(result.aborted).toBeFalsy()
      expect(h.record.forced).toHaveLength(1)
      expect(promptsIn(cwd)).toEqual(['hi', 'skip the build'])
    }, 30_000)

    it('Stop while a call waits for an approval nobody answers ends at once, not after the abort deadline', async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', runs: [[{ tools: [gated('echo hi')] }]] })
      const t = turn(cwd, { permissionMode: 'ask' })
      const ask = asker({ deaf: true })
      t.host.bridge = ask.bridge
      const h = onHold(t)
      const pending = run(engine, t)
      await vi.waitFor(() => expect(ask.asked).toHaveLength(1), { timeout: 10_000 })
      const stoppedAt = Date.now()
      t.controller.abort()
      const result = await pending
      expect(result.aborted).toBe(true)
      expect(Date.now() - stoppedAt).toBeLessThan(4000)
      // The model reads why the call did not run: a Stop, not a new message.
      expect(h.record.responses.get('call_1')).toMatch(/stopped the run/)
    }, 30_000)

    it('Send now whose clear_queue lands as Pi starts a compaction waits for it: a steer never stops a compaction', async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', clearDelayMs: 400, runs: [[toolStep(600), { compactMs: 1000, forever: true }], [{ text: 'answered' }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await h.toolStarted()
      h.steer('use pnpm')
      await vi.waitFor(() => expect(h.record.held).toContain('bash'), { timeout: 5000, interval: 20 })
      await sleep(250)
      h.sendNow()
      // The cut starts while the tool runs; Pi answers its clear_queue once the tool ended and the compaction began.
      await vi.waitFor(() => expect(commandsIn(cwd)).toContain('clear_queue'), { timeout: 2000, interval: 20 })
      expect(firstAt(cwd, (entry) => entry.command === 'clear_queue')!).toBeLessThan(firstAt(cwd, (entry) => entry.event === 'compaction_start') ?? Infinity)
      const result = await pending
      expect(result.aborted).toBeFalsy()
      expect(stubLog(cwd).filter((entry) => entry.event === 'compaction_end' && entry.aborted)).toEqual([])
      expect(firstAt(cwd, (entry) => entry.command === 'abort')!).toBeGreaterThanOrEqual(firstAt(cwd, (entry) => entry.event === 'compaction_end')!)
      expect(h.record.accepted).toEqual(['use pnpm'])
    }, 30_000)

    it('a steer starting with / goes in as written: Pi does not expand it, and it is read once', async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', runs: [[toolStep(), toolStep(), { text: 'ok' }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await h.toolStarted()
      h.steer('/review the diff', false)
      const result = await pending
      expect(result.aborted).toBeFalsy()
      expect(stubLog(cwd).filter((entry) => entry.read?.trim() === '/review the diff')).toHaveLength(1)
      expect(h.record.accepted).toEqual(['/review the diff'])
      expect(h.record.returned).toEqual([])
    }, 30_000)

    it('a second steer during a cut joins its continuation: one abort, one continuation with both', async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', abortSettleDelayMs: 800, runs: [[{ forever: true }], [{ text: 'both' }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await vi.waitFor(() => expect(promptsIn(cwd)).toEqual(['hi']), { timeout: 10_000 })
      await sleep(200)
      h.steer('first')
      await vi.waitFor(() => expect(commandsIn(cwd)).toContain('abort'), { timeout: 10_000 })
      h.steer('second')
      const result = await pending
      expect(result.aborted).toBeFalsy()
      expect(commandsIn(cwd).filter((command) => command === 'abort')).toHaveLength(1)
      expect(promptsIn(cwd)).toEqual(['hi', 'first\nsecond'])
      expect(h.record.accepted).toEqual(['first', 'second'])
    }, 30_000)

    it('a compaction whose end never comes holds no steer past the next step’s start', async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', runs: [[toolStep(100), { compactionLost: true, forever: true }], [{ text: 'answered' }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await vi.waitFor(() => expect(stubLog(cwd).some((entry) => entry.event === 'compaction_start')).toBe(true), { timeout: 10_000 })
      await sleep(200)
      h.steer('use pnpm')
      const result = await pending
      expect(result.aborted).toBeFalsy()
      expect(promptsIn(cwd)).toEqual(['hi', 'use pnpm'])
    }, 30_000)

    it('Pi crashes during a cut: the steer comes back once and the turn ends interrupted', async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', abort: 'crash', runs: [[{ forever: true }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await vi.waitFor(() => expect(promptsIn(cwd)).toEqual(['hi']), { timeout: 10_000 })
      await sleep(200)
      h.steer('use pnpm')
      await expect(pending).rejects.toThrow(/stopped unexpectedly/)
      expect(h.record.returned).toEqual(['use pnpm'])
      expect(h.record.accepted).toEqual([])
      expect(h.control.state('use pnpm')).toBe('queued')
    }, 30_000)

    it('a cut keeps only the words shown: what Pi received and never streamed stays out of the reply', async () => {
      const { engine, project } = setup()
      const cwd = project('p', { onPrompt: 'script', abortedText: 'never shown', runs: [[{ holdMs: 5000, text: 'x' }], [{ text: 'answered' }]] })
      const t = turn(cwd)
      const h = onHold(t)
      const pending = run(engine, t)
      await vi.waitFor(() => expect(promptsIn(cwd)).toEqual(['hi']), { timeout: 10_000 })
      await sleep(200)
      h.steer('use pnpm')
      const result = await pending
      expect(result.aborted).toBeFalsy()
      expect(result.text).toBe('answered')
    }, 30_000)
  })
})
