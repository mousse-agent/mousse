/**
 * `background_extend` through the registry the Mousse MCP server serves, over a real `ThreadMonitors` with a scripted
 * socket: what the agent passes reaches the monitor it names, and a mode that runs no commands refuses it.
 */
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { ThreadMonitors } from '../../src/mms/monitors/ThreadMonitors'
import { appToolRegistry, appTurn, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const HOUR = 60 * 60_000

describe('background_extend', () => {
  let fx: DelegationFixture | undefined
  let monitors: ThreadMonitors | undefined
  afterEach(() => {
    monitors?.close()
    fx?.dispose()
    fx = monitors = undefined
  })

  const setup = async (readOnly = false) => {
    fx = delegationFixture()
    const { runId } = await fx.runningRun('parent')
    const service = monitors = new ThreadMonitors({ post: () => undefined, connect: () => Object.assign(new EventEmitter(), { terminate: () => undefined }) })
    const { registry, turns, request } = appToolRegistry(fx.engine, fakeAppToolHost({ monitors: () => service }).host)
    turns.register(appTurn({ threadId: 'parent', runId, ...(readOnly ? { mode: 'plan', modeFacts: { readOnly: true, agent: false, build: false } } : {}) }))
    const watch = (threadId: string) => service.startMonitor({ threadId, description: 'deploys', url: 'wss://example.test/feed', timeoutMinutes: 60 })
    const extend = (args: Record<string, unknown>) => registry.call('background_extend', args, request({ threadId: 'parent', runId }))
    const until = (threadId = 'parent') => service.list(threadId)[0]!.until
    return { watch, extend, until }
  }

  it('gives the one it names that many more minutes, and answers with its new end', async () => {
    const s = await setup()
    const { id, startedAt } = s.watch('parent')
    const outcome = await s.extend({ id, minutes: 120 })
    expect(outcome.isError).toBeFalsy()
    expect(Date.parse(s.until()) - Date.parse(startedAt)).toBe(3 * HOUR)
    expect(JSON.parse(outcome.text)).toMatchObject({ id, until: s.until() })
    // Any longer time, even one that ends past the last date there is.
    expect((await s.extend({ id, minutes: 1e15 })).isError).toBeFalsy()
  })

  it('refuses another thread\'s, one that does not run, and a call without an amount', async () => {
    const s = await setup()
    const { id } = s.watch('parent')
    const other = s.watch('other')
    for (const args of [{ id: other.id, minutes: 5 }, { id: 'mon-gone', minutes: 5 }, { id }]) expect((await s.extend(args)).isError).toBe(true)
    expect([s.until(), s.until('other')].map((until) => Date.parse(until) - Date.parse(other.startedAt)).every((ms) => Math.abs(ms - HOUR) < 1_000)).toBe(true)
  })

  it('is refused in a mode that runs no commands, as starting one is', async () => {
    const s = await setup(true)
    const { id, until } = s.watch('parent')
    expect((await s.extend({ id, minutes: 5 })).isError).toBe(true)
    expect(s.until()).toBe(until)
  })
})
