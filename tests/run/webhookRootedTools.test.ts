/**
 * The one provenance rule of the authority compiler (docs/plans/tool-api.md §1.3 "Provenance"): work whose task tree a
 * webhook delivery started never takes the owner's actions (`WEBHOOK_ROOTED_REFUSED`), and is told why. A plain
 * scheduled run is the owner's and takes them.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { AppearanceToolHost } from '../../src/mms/run/mcp/appTools'
import { WEBHOOK_ROOTED_REFUSED } from '../../src/mms/run/mcp/appTools/authority'
import type { AgentActor } from '../../src/mms/run/types'
import { scheduledReceiptId, webhookOccurrenceKey } from '../../src/mms/scheduled/ScheduledJobStore'
import { getDefaultSettings, type MousseSettings } from '../../src/shared/settings'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

describe('a run whose tree a webhook started', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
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
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    /** A running run on `threadId`, sent as `send` says, with a turn registered for it. */
    const started = async (threadId: string, send: { clientRequestId: string; source: string; actor?: AgentActor }) => {
      const sent = await fx!.engine.dispatch({ kind: 'send', threadId, ...send })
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
    const webhook = () => started('hook', { clientRequestId: scheduledReceiptId('job-1', webhookOccurrenceKey('delivery-1')), source: 'schedule' })
    return { started, running, call, usable, webhook, delegate: fx.delegate }
  }

  it('is refused the owner actions, naming why, and keeps every other tool', async () => {
    const w = world()
    const run = await w.webhook()
    const refusal = refusalOf(await w.call('hook', run, 'theme_set', { theme: 'dark' }))
    expect(refusal).toMatchObject({ code: 'started_by_webhook', refused: { code: 'not_granted', retry: 'never' } })
    expect(refusal!.message).toContain('started by a webhook')
    expect(w.usable('hook', run)).not.toContain('theme_set')
    const edit = await w.call('hook', run, 'automation_update', { id: 'paused-job', enabled: true })
    expect(refusalOf(edit)?.code).toBe('started_by_webhook')
    expect(w.usable('hook', run)).toContain('theme_read')
    expect((await w.call('hook', run, 'theme_read', {})).isError).toBeFalsy()
    expect([...WEBHOOK_ROOTED_REFUSED].sort()).toEqual(['automation_enable', 'automation_update', 'computer_use_request', 'create_quick_action', 'schedule_create', 'schedule_run', 'schedule_update', 'theme_set', 'voice_settings_set'])
  })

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
})
