/**
 * Owner check `phase1a.path-switch`: a running call and a terminal survive a path switch with no gap in
 * output. Both helpers run on a manual clock moved into the caller's renewal window; the
 * helper opens a renewed path (`path.reopen`), the app moves its subscriptions there and new calls with them,
 * keeps the old path for the call still running on it (here only `MOUSSE_NET_ENGINE_PATH_DRAIN_MS`, so the call is
 * cut off), then says `path.reopened` and the old path closes with `PATH_REPLACED`. The cut-off call is collected
 * on the new path; the terminal reads on without a reset.
 *
 * It needs the real helper (`MOUSSE_NET_HELPER`, a debug build: the manual clock is debug-only); without it, a
 * check run fails with `no_helper` and a plain test run skips it.
 * `scripts/net-engine-check.mjs phase1a.path-switch` runs it and prints the marker.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PROJECT_SHELL_AGENT_ID } from '../../../src/shared/types'
import type { EngineHelper } from '../../../src/mms/netEngine/helper/connections'
import {
  codeOf,
  eventually,
  pairProfiles,
  REAL_HELPER,
  step,
  terminalOutput,
  type Pair
} from './harness'

process.env.MOUSSE_HELPER_MANUAL_CLOCK = '1'
// The old path is kept this long for the call still running on it: shorter than the call, so the call is cut off
// and asked for again on the new path.
process.env.MOUSSE_NET_ENGINE_PATH_DRAIN_MS ??= '3000'
/** How long the owner's push runs: in a nightly for minutes, otherwise until the caller asked for it on the new path. */
const CALL_MS = Number(process.env.MOUSSE_NET_ENGINE_CHECK_CALL_MS || 0)
const SKEW_SECS = Number(process.env.MOUSSE_NET_CLOCK_SKEW_SECS || 600)
const LEAD_SECS = Number(process.env.MOUSSE_NET_RENEW_LEAD_SECS || 1_800)

/** The helper's `conn.up` of each connection it holds up. */
const upsOf = (engine: EngineHelper) =>
  (engine as unknown as { ups: Map<number, Record<string, unknown>> }).ups

describe.runIf(REAL_HELPER)('phase1a.path-switch', () => {
  let pair: Pair
  let threadId: string, projectId: string, ptyId: string
  const callerEvents: Array<Record<string, unknown>> = []
  beforeAll(async () => {
    pair = await pairProfiles({ back: false })
    const { fabric, callerComputer, ownerOnCaller } = pair
    // Use a fresh dial from the saved pairing so the join's path handoff has finished before the test starts.
    await fabric.restartEngine(callerComputer)
    callerComputer.engine.onEvent((event) => callerEvents.push(event))
    await fabric.connect(callerComputer, ownerOnCaller)
    const node = pair.ownerOnCaller
    const project = await pair.dispatch('projects.open', { node, path: pair.folder() })
    projectId = (project.project ?? project).id
    const created = await pair.dispatch('threads.create', { node, name: 'Switch', projectId })
    threadId = (created.thread ?? created).id
    await pair.dispatch('thread.snapshot', { threadId })
  }, 120_000)
  afterAll(() => pair?.close(), 120_000)

  const attached = () =>
    pair.caller.bridge.router.terminals
      .state()
      .some((term) => term.ptyId === ptyId && term.attached)

  it(
    'keeps a running call and a terminal through a path switch, with no gap in output',
    async () => {
      const before = pair.shells.length
      const created = await step(undefined, () =>
        pair.dispatch('pty.create', { threadId, agentId: `${PROJECT_SHELL_AGENT_ID}:tab-switch` })
      )
      ptyId = created.ptyId
      const shell = pair.shells[before]!
      await step(undefined, () => eventually(() => expect(attached()).toBe(true), 20_000))

      const callerEngine = pair.callerComputer.engine
      const connectionId = () => {
        const client = pair.caller.netEngine.client(pair.ownerOnCaller) as unknown as {
          connection: { id: string }
        }
        return Number(client.connection.id)
      }
      await eventually(() => expect(upsOf(callerEngine).get(connectionId())?.dir).toBe('out'))
      const oldConn = connectionId()
      const deadline = Number(upsOf(callerEngine).get(oldConn)?.deadline)
      expect(Number.isFinite(deadline)).toBe(true)

      // The terminal prints a numbered line every 50 ms through the switch; the window must see each once, in order.
      const shownLines = () =>
        terminalOutput(pair.events, ptyId)
          .split('\r\n')
          .filter((text) => text.startsWith('line '))
      let line = 0
      const printer = setInterval(() => shell.pty.say(`line ${++line}\r\n`), 50)
      // A reset of the terminal's stream (detached, or read again from a snapshot) is a gap, even if filled later.
      let detached = 0
      const watch = setInterval(() => {
        if (!attached()) detached += 1
      }, 20)

      // The owner's push counts how often it ran.
      let runs = 0
      let pushFinished = false
      let finishPush: (() => void) | undefined
      const push = vi.spyOn(pair.owner.gitService, 'push').mockImplementation((async () => {
        runs += 1
        await new Promise<void>((resolve) => {
          const timer = CALL_MS ? setTimeout(resolve, CALL_MS) : undefined
          finishPush = () => {
            clearTimeout(timer)
            resolve()
          }
        })
        pushFinished = true
      }) as never)
      // How long the caller is ready to wait each time it asks for the result of the call that was cut off.
      const waits: number[] = []
      const rpc = pair.owner.net.runtime().rpc
      const ask = rpc.result.bind(rpc)
      const asked = vi.spyOn(rpc, 'result').mockImplementation((id, peer, wait) => {
        waits.push((wait?.deadlineAt ?? 0) - Date.now())
        return ask(id, peer, wait)
      })
      try {
        await step('gap', () => eventually(() => expect(shownLines()).toContain('line 1')))
        const call = pair.dispatch('git.push', { projectId }).then(
          () => 'done',
          (error: unknown) => `failed ${codeOf(error) ?? String(error)}`
        )
        await step(undefined, () => eventually(() => expect(runs).toBe(1), 30_000))

        // Put both clocks just inside the renewal window. The owner must move first so it accepts the
        // renewed path's certificate when the caller starts renewal.
        expect(connectionId()).toBe(oldConn)
        const renewAt = deadline - SKEW_SECS - LEAD_SECS + 10
        for (const engine of [pair.ownerComputer.engine, callerEngine]) {
          const now = Number((await engine.request('test.clock', {})).now)
          await engine.request('test.clock', { advance_secs: renewAt - now })
        }

        // The renewed path is in use, and the old one closed as replaced once the app said so.
        await step('not_switched', () =>
          eventually(() => {
            const reopen = callerEvents.find(
              (event) => event.ev === 'path.reopen' && event.from === oldConn
            )
            expect(reopen).toBeDefined()
            expect(connectionId()).toBe(Number(reopen!.conn))
            expect(
              callerEvents.some(
                (event) =>
                  event.ev === 'conn.down' &&
                  event.conn === oldConn &&
                  event.reason === 'path_replaced'
              )
            ).toBe(true)
          }, 60_000)
        )
        expect(pushFinished).toBe(false)

        const firstLineAfterSwitch = line + 1
        await step('gap', () =>
          eventually(() => expect(shownLines()).toContain(`line ${firstLineAfterSwitch}`))
        )

        // The caller asks for the cut-off call once on the new path, ready to wait for the ten minutes a push may take.
        await step('false_outcome', async () => {
          await eventually(() => expect(waits).toHaveLength(1), 30_000)
          expect(waits[0]).toBeGreaterThan(9 * 60_000)
          expect(pushFinished).toBe(false)
        })
        if (!CALL_MS) finishPush!()

        // The call cut off with the old path is collected on the new one: it ran once and its result is the real one.
        const outcome = await step(undefined, () => call)
        await step('false_outcome', () => {
          expect(outcome).toBe('done')
          expect(runs).toBe(1)
        })
      } finally {
        finishPush?.()
        push.mockRestore()
        asked.mockRestore()
        clearInterval(printer)
        clearInterval(watch)
      }

      const last = line
      await step('gap', () =>
        eventually(() => {
          expect(shownLines()).toEqual(Array.from({ length: last }, (_, index) => `line ${index + 1}`))
        }, 30_000)
      )
      await step('gap', () => expect(detached).toBe(0))
      // Calls go on over the new path.
      await step('not_switched', () =>
        pair.dispatch('pty.write', { threadId, ptyId, data: 'after\r' })
      )
      expect(shell.pty.written.join('')).toContain('after')
    },
    CALL_MS + 240_000
  )
})

describe.runIf(!REAL_HELPER && !!process.env.MOUSSE_NET_ENGINE_CHECK_OUT)(
  'phase1a.path-switch',
  () => {
    it('needs the real helper', async () => {
      await step('no_helper', () => {
        throw new Error(
          'phase1a.path-switch runs only with MOUSSE_NET_HELPER (a debug helper build)'
        )
      })
    })
  }
)
