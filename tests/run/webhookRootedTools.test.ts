/**
 * The one provenance rule of the authority compiler (docs/plans/tool-api.md §1.3 "Provenance"): work whose task tree a
 * webhook delivery started never takes the owner's actions (`WEBHOOK_ROOTED_REFUSED`), and is told why. A plain
 * scheduled run is the owner's and takes them.
 *
 * Also what a run leaves to wake its thread later (a wake-up, a background command, an open secret request, each through
 * its tool and its real service; a pull request watch is in tests/pullRequestWatchTools.test.ts and
 * tests/pullRequestWatchService.test.ts), and notices that reach the thread together: the turn is that run's work,
 * whoever wrote in the thread in between, and so is what it sends on. A run keeps it as it starts, so it holds when what
 * it comes from can no longer be read.
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { ThreadMonitors } from '../../src/mms/monitors/ThreadMonitors'
import type { AppearanceToolHost } from '../../src/mms/run/mcp/appTools'
import { postNote } from '../../src/mms/run/mcp/appTools/threadNotes'
import type { AgentActor, AgentNotePayload, MonitorEventPayload, ThreadWakePayload } from '../../src/mms/run/types'
import { scheduledReceiptId, webhookOccurrenceKey } from '../../src/mms/scheduled/ScheduledJobStore'
import { createSecretToolHost } from '../../src/mms/secrets/secretToolHost'
import { SecretRequests } from '../../src/mms/secrets/SecretRequests'
import { SecretVault } from '../../src/mms/secrets/SecretVault'
import { ThreadWakes } from '../../src/mms/wakes/ThreadWakes'
import { getDefaultSettings, type MousseSettings } from '../../src/shared/settings'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

describe('a run whose tree a webhook started', () => {
  let fx: DelegationFixture | undefined
  const cleanup: Array<() => void> = []
  afterEach(() => {
    for (const undo of cleanup.splice(0)) undo()
    fx?.dispose()
    fx = undefined
  })

  const world = () => {
    fx = delegationFixture()
    let appearance: MousseSettings['appearance'] = getDefaultSettings().appearance
    const host: AppearanceToolHost = {
      get: () => appearance,
      set: (patch) => (appearance = { ...appearance, ...patch } as MousseSettings['appearance']),
      importWallpaper: () => ({ ok: false, error: 'not here' }) as never,
      restorePoint: { get: () => undefined, set: () => undefined }
    }
    const fake = fakeAppToolHost({ appearance: () => host, permissionModeFor: () => 'full' })
    fake.host.automations = () => ({
      drafts: {} as never,
      isManagerThread: () => false,
      botOf: () => undefined,
      ordinaryThread: () => true
    })
    const later = services()
    Object.assign(fake.host, later.host)
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    /** A running run on `threadId`, sent as `send` says, with a turn registered for it. */
    const started = async (threadId: string, send: { clientRequestId: string; source: string; actor?: AgentActor }) => {
      const sent = await fx!.engine.dispatch({ kind: 'send', starter: 'local', threadId, ...send })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      return running(threadId, sent.runId)
    }
    const running = (threadId: string, runId: string) => {
      fx!.engine.markStarting(runId)
      fx!.engine.markRunning(runId)
      turns.register(appTurn({ threadId, runId }))
      return runId
    }
    const call = (threadId: string, runId: string, name: string, args: Record<string, unknown>) => registry.call(name, args, request({ threadId, runId }))
    const usable = (threadId: string, runId: string) => registry.usableNow(turns.get(runId)!)
    const webhook = (threadId = 'hook') => started(threadId, { clientRequestId: scheduledReceiptId('job-1', webhookOccurrenceKey('delivery-1')), source: 'schedule' })
    const owner = (threadId = 'hook') => started(threadId, { clientRequestId: `gui:${Math.random()}`, source: 'gui' })
    /** The turn the waiting notices of `threadId` start, running. */
    const woken = (threadId = 'hook') => {
      fx!.reconciler.runOnce()
      const run = fx!.engine.listRuns(threadId, { limit: 1 })[0]!
      expect(run).toMatchObject({ source: 'wake', status: 'queued' })
      return running(threadId, run.runId)
    }
    return { started, running, call, usable, webhook, owner, woken, later, finish: fx.finish, delegate: fx.delegate }
  }

  /** The services behind the tools that wake a thread later, posting to its inbox as the daemon has them do. */
  const services = () => {
    const engine = fx!.engine
    const dir = mkdtempSync(join(tmpdir(), 'mousse-left-to-wake-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const post = (threadId: string, payload: ThreadWakePayload | MonitorEventPayload | AgentNotePayload, key: string): void => { postNote(engine, key, payload, threadId, 'local') }
    let now = Date.now()
    let fire: (() => void) | undefined
    const wakes = new ThreadWakes({
      file: join(dir, 'wakes.json'), post, threadState: () => ({ state: 'deleted' }), pullRequestState: async () => ({ none: true }), threadExists: () => true,
      now: () => now, setTimer: (callback) => { fire = callback; return 0 as never }, clearTimer: () => { fire = undefined }
    })
    wakes.start()
    const children: EventEmitter[] = []
    const monitors = new ThreadMonitors({
      env: () => ({}), post, working: () => undefined, kill: () => undefined, groupAlive: () => false, platform: 'linux',
      spawn: () => {
        const stream = () => Object.assign(new EventEmitter(), { setEncoding: () => undefined })
        const child = Object.assign(new EventEmitter(), { stdout: stream(), stderr: stream(), pid: 1, exitCode: null, signalCode: null })
        children.push(child)
        return child as unknown as ChildProcess
      }
    })
    cleanup.push(() => monitors.close())
    const vault = new SecretVault({ profileRoot: dir, threadAlive: () => true })
    // The agent stops waiting at once: every answer is a late one.
    const requests = new SecretRequests(vault, Date.now, { waitMs: () => 0, post })
    const secrets = createSecretToolHost({ vault, requests, scratchRoot: dir })
    return {
      host: { threadWakes: () => wakes, monitors: () => monitors, secrets: () => secrets, projectPathFor: () => dir },
      post,
      wakeDue: async () => {
        now += 3_600_000
        fire?.()
        for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
      },
      commandEnds: () => { Object.assign(children[0]!, { exitCode: 0 }).emit('close', 0, null) },
      secretGiven: (threadId: string) => { requests.answer(threadId, requests.list(threadId)[0]!.requestId, 'a-made-up-value', 'day') }
    }
  }
  type World = ReturnType<typeof world>

  it('carries to its subagents and to the messages its agents send', async () => {
    const w = world()
    const run = await w.webhook()
    const child = await w.delegate(run, 'call-1')
    const childRun = w.running(child.childThreadId, child.childRunId)
    expect(refusalOf(await w.call(child.childThreadId, childRun, 'theme_set', { theme: 'dark' }))?.code).toBe('started_by_webhook')
    // Its agent's message to another thread is in the chain the webhook's run started.
    const actor: AgentActor = { kind: 'agent', threadId: 'hook', runId: run, toolCallId: 'mcp:send-1', hops: 1, chain: `chain:${run}` }
    const sent = await w.started('other', { clientRequestId: 'agent-send-1', source: 'mcp', actor })
    expect(refusalOf(await w.call('other', sent, 'theme_set', { theme: 'dark' }))?.code).toBe('started_by_webhook')
  })

  it('a plain scheduled run, and a person\'s, take them', async () => {
    const w = world()
    const scheduled = await w.started('job', { clientRequestId: scheduledReceiptId('job-2', '2026-11-30T09:00:00.000Z'), source: 'schedule' })
    expect((await w.call('job', scheduled, 'theme_set', { theme: 'dark' })).isError).toBeFalsy()
    const person = await w.started('mine', { clientRequestId: 'gui-1', source: 'gui' })
    expect(w.usable('mine', person)).toContain('theme_set')
    expect((await w.call('mine', person, 'theme_set', { theme: 'system' })).isError).toBeFalsy()
  })

  const setsTheme = async (w: World, runId: string, threadId = 'hook') => {
    const outcome = await w.call(threadId, runId, 'theme_set', { theme: 'dark' })
    return refusalOf(outcome)?.code ?? (outcome.isError ? outcome.text : 'done')
  }

  /** What a run leaves with a tool, and what then wakes its thread. */
  const LEFT: Array<[what: string, tool: string, args: Record<string, unknown>, happens: (w: World) => unknown]> = [
    ['a wake-up', 'wake', { brief: 'Look again.', inMinutes: 30 }, (w) => w.later.wakeDue()],
    ['a background command', 'background_run', { description: 'Build', command: 'make' }, (w) => w.later.commandEnds()],
    ['a secret request', 'secret_request', { label: 'Test key', reason: 'To log in.' }, (w) => w.later.secretGiven('hook')]
  ]
  it.each(LEFT)('%s wakes the thread for the run that set it, whoever wrote there in between', async (_what, tool, args, happens) => {
    for (const [sets, writes, outcome] of [['webhook', 'owner', 'started_by_webhook'], ['owner', 'webhook', 'done']] as const) {
      const w = world()
      const run = await w[sets]()
      const left = await w.call('hook', run, tool, args)
      expect(left.isError, left.text).toBeFalsy()
      w.finish(run)
      w.finish(await w[writes]())
      await happens(w)
      expect(await setsTheme(w, w.woken()), `set by the ${sets}`).toBe(outcome)
      for (const undo of cleanup.splice(0)) undo()
      fx!.dispose()
    }
  })

  it('notices that wake a thread together are a webhook\'s work when any one is, in either order', async () => {
    for (const order of [['webhook', 'owner'], ['owner', 'webhook'], ['owner', 'owner']] as const) {
      const w = world()
      for (const [index, by] of order.entries()) {
        const run = await w[by](`sender-${index}`)
        // One left a wake-up, the other's agent sent a note.
        if (index) w.later.post('hook', { kind: 'thread_wake', wakeId: 'w1', label: 'At 10:00', brief: 'Look again.', text: 'Look again.', attention: 'needed', setByRun: run }, 'wake-1')
        else w.later.post('hook', { kind: 'agent_note', senderThreadId: `sender-${index}`, senderRunId: run, senderTitle: null, senderAccess: 'agent', from: 'sibling', text: 'Look.', attention: 'needed' }, 'note-1')
        w.finish(run)
      }
      expect(await setsTheme(w, w.woken()), order.join(', ')).toBe(order.includes('webhook' as never) ? 'started_by_webhook' : 'done')
      for (const undo of cleanup.splice(0)) undo()
      fx!.dispose()
    }
  })

  it('a turn told that several threads are done, and what it sends on, is a webhook\'s work when any one was sent by one', async () => {
    const w = world()
    const [owners, hooks] = [await w.owner('a'), await w.webhook('b')]
    const told = async (noticeRuns: string[]) => {
      const key = noticeRuns.join()
      const chain = `chain:${noticeRuns[0]}`
      const sent = await fx!.engine.dispatch({ kind: 'send', starter: 'local', threadId: 'hook', clientRequestId: key, source: 'queue', noticeHops: 1, noticeChain: chain, noticeRuns })
      if (sent.status !== 'accepted') throw new Error(sent.reason)
      const outcomes = [await setsTheme(w, w.running('hook', sent.runId))]
      // Its message is in the chain of the first notice.
      const next = await w.started('other', { clientRequestId: `on:${key}`, source: 'mcp', actor: { kind: 'agent', threadId: 'hook', runId: sent.runId, toolCallId: `mcp:${key}`, hops: 2, chain } })
      outcomes.push(await setsTheme(w, next, 'other'))
      w.finish(next)
      w.finish(sent.runId)
      return outcomes
    }
    expect(await told([owners])).toEqual(['done', 'done'])
    expect(await told([owners, hooks])).toEqual(['started_by_webhook', 'started_by_webhook'])
    expect(await told([hooks, owners])).toEqual(['started_by_webhook', 'started_by_webhook'])
  })

  /** The turn of a wake-up run `run` of `hook` set, once `run` is over. */
  const wokenFor = (w: World, run: string, key: string) => {
    w.later.post('hook', { kind: 'thread_wake', wakeId: key, label: 'At 10:00', brief: 'Look again.', text: 'Look again.', attention: 'needed', setByRun: run }, key)
    w.finish(run)
    return w.woken()
  }

  it.each([['a webhook request', true, 'started_by_webhook'], ['its owner', false, 'done']] as const)(
    'what a bot started for %s stays so once the bot is gone', async (_who, webhook, outcome) => {
      const w = world()
      fx!.engine.botWebhook = () => webhook
      const bots = await w.started('bot', { clientRequestId: 'bot-1', source: 'bot' })
      const run = await w.started('hook', { clientRequestId: 'send-1', source: 'mcp', actor: { kind: 'agent', threadId: 'bot', runId: bots, toolCallId: 'mcp:send-1', hops: 1 } })
      // The bots know nothing of its runs any more.
      fx!.engine.botWebhook = () => undefined
      const woken = wokenFor(w, run, 'wake-1')
      for (const id of [bots, run, woken]) expect(fx!.engine.getRun(id)!.outcome?.webhookRooted).toBe(webhook)
      expect(await setsTheme(w, woken)).toBe(outcome)
      // A message of the bot's that starts now can't be told, so it counts as a webhook's.
      const late = await w.started('late', { clientRequestId: 'bot-2', source: 'bot' })
      expect(fx!.engine.getRun(late)!.outcome?.webhookRooted).toBeUndefined()
      expect(await setsTheme(w, late, 'late')).toBe('started_by_webhook')
    }
  )

  it.each([['webhook', 'started_by_webhook'], ['owner', 'done']] as const)('a thread that keeps waking itself stays the %s\'s however long it goes on', async (by, outcome) => {
    const w = world()
    let run = await w[by]()
    expect(fx!.engine.getRun(run)!.outcome?.webhookRooted, 'the first run comes from no other').toBeUndefined()
    for (let turn = 0; turn < 70; turn++) run = wokenFor(w, run, `wake-${turn}`)
    expect(await setsTheme(w, run)).toBe(outcome)
  })
})
