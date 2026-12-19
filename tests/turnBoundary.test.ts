/**
 * A turn's `[turn-boundary]` lines (`src/mms/diagnostics/turnBoundary.ts`): every provider gets one `provider` line,
 * from its call to the reply's first text, or to the reply's end when no text came; and each phase says how long the
 * main thread was held in it, where the stall watch runs. A bot chat turn's wait counted from its owner's message is
 * checked where it is carried: tests/bots/botLanes.test.ts (the engine) and tests/bots/botTurnExecutor.test.ts (the
 * orchestrator).
 */
import { AsyncResource } from 'node:async_hooks'
import { afterEach, expect, it, vi } from 'vitest'
import { mainThreadBeat, mainThreadBeatStopped } from '../src/mms/diagnostics/mainThreadHeld'
import { inTurnBoundary, turnBoundaryMark, turnBoundaryOutput, turnBoundaryReplyDone, turnBoundaryStarted } from '../src/mms/diagnostics/turnBoundary'

interface Line { edge: string; ended?: string; heldMs?: number; phases: Record<string, { ms: number; heldMs?: number }> }

const threadId = 'thread-1'
// A provider's stream reads in the async context it started in (a warm process: an earlier turn's), never the turn's.
const stream = AsyncResource.bind((events: () => void) => events())
let now = 0

afterEach(() => {
  mainThreadBeatStopped()
  vi.restoreAllMocks()
})

it.each([
  {
    row: 'a provider that never says its prompt went out: one provider line, logged at the first text, after its first output',
    watch: false,
    provider: () => stream(() => {
      turnBoundaryMark(threadId, 'codex:turnStarted')
      turnBoundaryOutput(threadId, false)
      turnBoundaryOutput(threadId, false)
      turnBoundaryOutput(threadId, true)
      turnBoundaryOutput(threadId, true)
    }),
    ended: 'firstText', phases: ['codex:turnStarted', 'firstOutput', 'firstText'], beforeReplyDone: true
  },
  {
    row: 'a reply with no text: its provider line is logged at the reply\'s end',
    watch: false,
    provider: () => stream(() => turnBoundaryOutput(threadId, false)),
    ended: 'replyDone', phases: ['firstOutput', 'replyDone'], beforeReplyDone: false
  },
  {
    // The heartbeat is due every 250 ms; at the `prompt` mark it is 850 ms overdue (1100 − 250), a hold still under way.
    row: 'a hold of the main thread counts in the phase it fell in',
    watch: true,
    provider: () => {
      now = 1100
      turnBoundaryMark(threadId, 'prompt')
      mainThreadBeat(250)
      now = 1200
      stream(() => turnBoundaryOutput(threadId, true))
    },
    ended: 'firstText', phases: ['prompt', 'firstOutput', 'firstText'], beforeReplyDone: true, held: { prompt: 850 }
  }
])('$row', async ({ watch, provider, ended, phases, beforeReplyDone, held }) => {
  now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  if (watch) mainThreadBeat(250)
  const logged: string[] = []
  let atReplyDone = 0
  await inTurnBoundary({ threadId }, async () => {
    turnBoundaryStarted(threadId, 'harness')
    provider()
    atReplyDone = logged.length
    turnBoundaryReplyDone(threadId)
  }, (line) => logged.push(line))
  const lines = logged.map((line) => JSON.parse(line.slice('[turn-boundary] '.length)) as Line)
  expect(lines.map((line) => line.edge)).toEqual(['start', 'provider', 'end'])
  const [start, line] = lines as [Line, Line]
  expect(line.ended).toBe(ended)
  expect(Object.keys(line.phases)).toEqual(phases)
  expect(atReplyDone).toBe(beforeReplyDone ? 2 : 1)
  expect(Object.fromEntries(Object.entries(line.phases).flatMap(([name, phase]) => phase.heldMs ? [[name, phase.heldMs]] : []))).toEqual(held ?? {})
  // The total is there wherever the watch runs, and only there.
  expect(line.heldMs).toBe(watch ? 850 : undefined)
  expect(start.heldMs).toBe(watch ? 0 : undefined)
})
