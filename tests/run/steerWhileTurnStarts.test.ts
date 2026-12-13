/**
 * A message sent now from another device while the reply is still starting is taken, never refused. A device's message
 * carries its mode limit, and a turn's mode is known only once it has bound, a moment after the turn exists. Until then
 * the message waits first in the queue and joins the turn as soon as its mode is known, as a window's does while the
 * turn is set up. Real `OrchestratorService`, Run Engine and protocol handlers, with the call a phone or another
 * computer makes (`clientType: 'bridge'` with the device's limit, as `OwnerRoutes.handlerContext` builds it); only
 * the provider is scripted, and the turn is held at one point of its start.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MmsRemoteBackend } from '../../src/mms/bridge/remote/MmsBackend'
import type { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { AdapterHost, ProviderAdapter, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { readDurableQueue } from '../../src/mms/queue/durableQueue'
import type { PermissionMode } from '../../src/shared/permissionMode'
import type { NodeId } from '../../src/shared/net/ids'
import { phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

const MODEL = { llmProvider: 'claude-subscription', model: 'vendor-model' }
const PHONE = 'phone-1' as NodeId

/** A provider whose held turns read steers while they run, until released. */
class SteeringAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly capabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES
  readonly prompts: string[] = []
  readonly steers: string[] = []
  readonly held = new Set<string>()
  private readonly releases = new Map<string, () => void>()

  configured(): boolean {
    return true
  }

  release(prompt: string): void {
    this.held.delete(prompt)
    this.releases.get(prompt)?.()
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.prompts.push(input.prompt)
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    const take = (): void => {
      const entry = ctl.drainSteerEntry?.()
      if (!entry) return
      this.steers.push(entry.text)
      ctl.steerTaken?.(entry.token)
      sink.steerAccepted(entry.text, entry.token)
    }
    if (this.held.has(input.prompt)) {
      await new Promise<void>((resolve) => {
        const timer = setInterval(take, 5)
        const done = (): void => {
          clearInterval(timer)
          this.releases.delete(input.prompt)
          resolve()
        }
        this.releases.set(input.prompt, done)
        input.signal.addEventListener('abort', done, { once: true })
      })
    }
    take()
    const text = `reply to ${input.prompt}`
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    host.context.nativeHistoryAfterTurn(text)
    return { text, aborted: false, modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [], providerRef }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

describe('a message sent now from another device while the reply starts', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined
  /** Every held start, let go before the daemon stops, so a failed test never leaves its turn waiting. */
  const gates: Array<() => void> = []

  afterEach(async () => {
    for (const release of gates.splice(0)) release()
    vi.restoreAllMocks()
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /** A thread running in `mode`, and calls from a device this computer limits to `limit`. */
  const world = (mode: PermissionMode = 'accept_edits', limit: PermissionMode = 'accept_edits') => {
    home = mkdtempSync(join(tmpdir(), 'mousse-steer-starting-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    const adapter = new SteeringAdapter()
    const d = phase6Daemon(home, [adapter])
    daemon = d
    const project = d.projects.openProject(join(home, 'project'))
    const thread = d.store.createThread('Starting', project.id)
    d.orch.setThreadModelOverride(thread.id, MODEL)
    d.orch.setThreadPermissionMode(thread.id, mode)
    const ctx = {
      mms: { orchestrator: d.orch, threads: d.store, runEngine: d.engine, settings: { get: () => d.settings }, providerInstances: { overrideFor: (model: typeof MODEL) => model } },
      globalSequence: () => 0,
      connection: { id: `bridge:${PHONE}`, binding: { profileId: 'p', epoch: 1 }, clientType: 'bridge', capabilities: new Set(), bridgeCaller: { node: PHONE, user: 'owner', maxPermissionMode: limit } }
    } as unknown as HandlerContext
    /** A call as a phone or another computer makes it here (`routed.<method>`). */
    const device = (method: string, params: Record<string, unknown>) => dispatchMethod(ctx, method, { threadId: thread.id, ...params }) as Promise<Record<string, unknown>>
    const pending = () => d.orch.listQueue(thread.id).map((item) => item.content)
    return { d, adapter, thread, device, pending }
  }
  type World = ReturnType<typeof world>

  /** Starts a held turn `first` and holds its start at `at`; `release` lets the start go on. */
  const startingTurn = async (w: World, at: 'setup' | 'unbound') => {
    const gate = deferred()
    gates.push(gate.resolve)
    w.adapter.held.add('first')
    if (at === 'setup') {
      // Admitted, its folders not ready: the turn does not exist yet.
      vi.spyOn(w.d.orch, 'waitForThreadFolders').mockImplementationOnce(async () => {
        await gate.promise
        return 'ready'
      })
    } else {
      // The turn exists and reads steers, but has not bound its mode yet.
      const orch = w.d.orch as unknown as { bindTurn: (...args: unknown[]) => Promise<unknown> }
      const bind = orch.bindTurn.bind(orch)
      vi.spyOn(orch, 'bindTurn').mockImplementationOnce(async (...args: unknown[]) => {
        await gate.promise
        return bind(...args)
      })
    }
    const first = w.d.orch.send('first', false, { threadId: w.thread.id, clientRequestId: 'first' })
    void first.catch(() => undefined)
    const session = w.d.orch.getOrCreateSession(w.thread.id)
    await waitFor(() => (at === 'setup' ? session.turnAdmitted && !session.activeTurn : Boolean(session.activeTurn)), `turn held at ${at}`)
    const runId = session.activeTurn?.runId ?? session.admissionRunId!
    // The state the message lands in: no mode to check a mode limit against yet.
    expect(w.d.engine.bindingForRun(runId)).toBeUndefined()
    return { first, runId, release: gate.resolve }
  }

  /** How each device sends it: what the call answers when it is taken. */
  const paths = {
    // The phone in Steer mode on a reply it did not start (`computerSession.steer`): queue it, then Send now.
    'phone: queue, then Send now': async (w: World) => {
      const queued = await w.device('queue.enqueue', { content: 'S' })
      return w.device('queue.promoteToSteer', { itemId: (queued.item as { id: string }).id })
    },
    // A window on another computer sending with Steer (`routed.orchestrator.send` with `steer`).
    'another computer: send with Steer': (w: World, runId: string) =>
      w.device('orchestrator.send', { content: 'S', mode: 'agent', clientRequestId: 'steer-s', steer: true, steerRunId: runId }),
    // A device steering the reply with no run named (`routed.orchestrator.steer`).
    'device: steer the reply': (w: World) => w.device('orchestrator.steer', { text: 'S' })
  }
  const taken: Record<keyof typeof paths, Record<string, unknown>> = {
    'phone: queue, then Send now': { ok: true },
    'another computer: send with Steer': { steerApplied: true },
    'device: steer the reply': { ok: true }
  }

  describe.each(['setup', 'unbound'] as const)('while the turn is at %s', (at) => {
    it.each(Object.keys(paths) as Array<keyof typeof paths>)('%s: taken, waits first, and joins the starting turn once', async (path) => {
      const w = world()
      const { first, runId, release } = await startingTurn(w, at)

      await expect(paths[path](w, runId)).resolves.toMatchObject(taken[path])

      release()
      await waitFor(() => w.adapter.steers.includes('S'), 'the message joined the turn')
      w.adapter.release('first')
      await first
      await waitFor(() => !w.d.orch.isActiveTurnRunning(w.thread.id) && w.pending().length === 0, 'thread idle')
      await new Promise((resolve) => setTimeout(resolve, 100))
      // It joined the turn it was sent into: once, and never as a turn of its own.
      expect(w.adapter.steers).toEqual(['S'])
      expect(w.adapter.prompts).toEqual(['first'])
    })
  })

  it('a Send now and a later Steer from the device join the turn in the order they were sent', async () => {
    const w = world()
    const { first, release } = await startingTurn(w, 'unbound')

    await expect(paths['phone: queue, then Send now'](w)).resolves.toMatchObject({ ok: true })
    await expect(w.device('orchestrator.steer', { text: 'T' })).resolves.toMatchObject({ ok: true })

    release()
    await waitFor(() => w.adapter.steers.join('\n').includes('T'), 'both joined the turn')
    w.adapter.release('first')
    await first
    expect(w.adapter.steers.join('\n')).toBe('S\nT')
    expect(w.adapter.prompts).toEqual(['first'])
  })

  it('a message the starting turn cannot take (it runs looser than the device may) stays first and runs next, once', async () => {
    const w = world('full', 'ask')
    const { first, runId, release } = await startingTurn(w, 'unbound')

    await expect(paths['phone: queue, then Send now'](w)).resolves.toMatchObject({ ok: true })
    expect(w.pending()).toEqual(['S'])
    expect(readDurableQueue(w.d.store, w.thread.id).find((item) => item.content === 'S')?.steerOnStart).toEqual({ runId })

    release()
    w.adapter.release('first')
    await first
    await waitFor(() => w.adapter.prompts.includes('S'), 'the message ran as its own turn')
    expect(w.adapter.steers).toEqual([])
    expect(w.adapter.prompts).toEqual(['first', 'S'])
  })

  describe('a Send now that cannot join the reply says why in plain words, with its code', () => {
    /** A bound, held turn `first` with a device's message queued behind it. */
    const running = async (w: World) => {
      w.adapter.held.add('first')
      const first = w.d.orch.send('first', false, { threadId: w.thread.id, clientRequestId: 'first' })
      await waitFor(() => w.adapter.prompts.includes('first'), 'first turn running')
      const runId = w.d.engine.getActiveRun(w.thread.id)!.runId
      const queued = await w.device('queue.enqueue', { content: 'S' })
      return { first, runId, itemId: (queued.item as { id: string }).id }
    }

    it.each([
      // The reply runs with more access than the device may give a message.
      { why: 'ceiling_exceeded', mode: 'full' as const, limit: 'ask' as const, named: () => undefined },
      // The device named a reply that has ended (another runs now).
      { why: 'run_not_active', mode: 'accept_edits' as const, limit: 'accept_edits' as const, named: () => 'run:thread:x:ordinal:1' }
    ])('$why', async ({ why, mode, limit, named }) => {
      const w = world(mode, limit)
      const { first, runId, itemId } = await running(w)
      const expectedRunId = named()

      const refused = await w.device('queue.promoteToSteer', { itemId, ...(expectedRunId ? { expectedRunId } : {}) }).then(() => undefined, (error: unknown) => error as { code?: string; message?: string })
      expect(refused?.code).toBe(why)
      expect(refused?.message).not.toContain(runId)
      expect(refused?.message).not.toMatch(/run:|Run /)
      // Nothing changed: the message waits in the queue.
      expect(w.pending()).toEqual(['S'])

      w.adapter.release('first')
      await first
    })

    it('over the older phone link too: { ok: false } with the code and the plain words', async () => {
      const w = world('full', 'ask')
      const { first, runId, itemId } = await running(w)
      const backend = new MmsRemoteBackend({ orchestrator: w.d.orch, threads: w.d.store, projects: w.d.projects } as unknown as MmsProfileServices)

      const answer = (await backend.execute('queue.promoteToSteer', { threadId: w.thread.id, itemId }, { node: PHONE })) as { ok: boolean; code?: string; error?: string }
      expect(answer).toMatchObject({ ok: false, code: 'ceiling_exceeded' })
      expect(answer.error).not.toContain(runId)
      expect(w.pending()).toEqual(['S'])

      w.adapter.release('first')
      await first
    })
  })
})
