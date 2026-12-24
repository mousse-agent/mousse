/**
 * A command moved to the background while the agent waited for it: when a live Claude session says the agent was told how
 * it ended, and when it leaves that to Mousse. Input: what Claude Code writes after the move (order measured on 2.1.357).
 * `told` only once the model answers a request that carried the end; everything else must end in `left`, never in silence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MovedCommandEvent } from '../src/mms/harness/driver'
import { DEFAULT_LIVE_TIMINGS, LiveSession, type LiveRun } from '../src/mms/harness/vendors/claude/liveSession'
import { FakeClaudeCli, messageStart, notification, resultFrame, roster, taskStarted, textDelta, toolResult, toolUse, type Frame } from './run/fakeClaudeCli'

const FILE = '/tmp/claude/tasks/t1.output'
const movedResult = (callId = 'c1', taskId = 't1', extra: Frame = {}): Frame => ({
  ...toolResult(callId),
  tool_use_result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: taskId, backgroundOutputPath: FILE },
  ...extra
})
const ended = (status = 'completed', taskId = 't1'): Frame => ({ ...notification(taskId, status), tool_use_id: 'c1', run_id: `run-${taskId}`, output_file: FILE })
const wakeResult = (extra: Frame = {}, runId = 'run-t1'): Frame => ({ ...resultFrame({ origin: 'task-notification' }), origin: { kind: 'task-notification', producer: 'session-task', runId }, ...extra })
/** Another command of the same turn, done. */
const nextTool = (id: string): Frame[] => [toolUse(id, 'Bash', { command: 'true' }), toolResult(id)]

const MOVED = { kind: 'moved', taskId: 't1', callId: 'c1', command: 'npm test', outputFile: FILE }
const TOLD = { kind: 'told', callId: 'c1' }
const LEFT = { kind: 'left', callId: 'c1' }

describe('a command moved to the background', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }) })
  afterEach(() => { vi.useRealTimers() })
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)) }

  /** A session whose first turn runs `npm test`; `start` is what its call says. */
  const open = async (input: Record<string, unknown> = { command: 'npm test' }) => {
    const events: MovedCommandEvent[] = []
    let session!: LiveSession
    const follow = (run: LiveRun) => void run.done.then(() => session.commit(run), () => undefined)
    session = new LiveSession('thread', {
      backgroundWork: () => undefined,
      movedCommand: (event) => events.push(event),
      continuationStarted: (run) => { session.claimContinuation(run.id); run.attach(() => undefined); follow(run) },
      ended: () => undefined
    })
    const cli = new FakeClaudeCli()
    cli.reply = undefined
    session.attach(cli.query({ prompt: session.queue, options: {} as never }))
    const prompt = () => {
      const run = session.beginRun(() => undefined)
      follow(run)
      return { run, id: session.push(run, { type: 'user', message: { role: 'user', content: 'go' }, parent_tool_use_id: null, session_id: '' } as never) }
    }
    const say = async (...frames: Frame[]) => { cli.last.emit(...frames); await settle() }
    const first = prompt()
    await settle()
    await say(messageStart(first.id), toolUse('c1', 'Bash', input), taskStarted('c1', 't1'))
    return { session, events, cli, prompt, say, first, pass: async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await settle() } }
  }
  const WAIT = DEFAULT_LIVE_TIMINGS.wakeDeadlineMs

  it('is recorded as it moves, and told once the model answers the request after the next tool result', async () => {
    const w = await open()
    await w.say(roster({ id: 't1' }), movedResult())
    expect(w.events).toEqual([MOVED])
    await w.say(messageStart(), toolUse('c2', 'Bash', { command: 'true' }), ended())
    expect(w.events).toEqual([MOVED])
    // The rest of the message that made the call can still stream after the call's result: it answers nothing.
    await w.say(toolResult('c2'), textDelta('more of the same message'))
    expect(w.events).toEqual([MOVED])
    await w.say(messageStart())
    expect(w.events).toEqual([MOVED, TOLD])
  })

  it('is recorded also when a helper ran a hundred commands meanwhile', async () => {
    const w = await open()
    for (let i = 0; i < 100; i++) await w.say({ ...toolUse(`h${i}`, 'Bash', { command: 'true' }), parent_tool_use_id: 'agent' })
    await w.say(roster({ id: 't1' }), movedResult())
    expect(w.events).toEqual([MOVED])
  })

  it.each<[string, Record<string, unknown>, Frame]>([
    ['the agent started in the background', { command: 'npm test', run_in_background: true }, movedResult()],
    ['a helper runs', { command: 'npm test' }, movedResult('c1', 't1', { parent_tool_use_id: 'agent' })],
    ['that ended in the foreground', { command: 'npm test' }, toolResult('c1')]
  ])('a command %s is none of its business', async (_name, input, result) => {
    const w = await open(input)
    await w.say(roster({ id: 't1' }), result, ended(), ...nextTool('c2'), messageStart())
    w.session.close()
    expect(w.events).toEqual([])
  })

  it('an end after the turn is told by the turn Claude Code starts for it, by the result that names the end', async () => {
    const w = await open()
    await w.say(roster({ id: 't1' }), movedResult(), messageStart(), resultFrame({ uuids: [w.first.id] }), roster(), ended('failed'), messageStart(), textDelta('It failed.'))
    expect(w.events).toEqual([MOVED])
    await w.say(wakeResult())
    // The thread has no turn for it yet, so the event names it.
    expect(w.events).toEqual([MOVED, { ...TOLD, continuationId: expect.any(String) }])
  })

  it.each<[string, Frame]>([
    ['failed', wakeResult({ subtype: 'error_during_execution', is_error: true })],
    ['asked the model nothing', wakeResult({ num_turns: 0 })],
    ["was for another command's end", wakeResult({}, 'run-other')]
  ])('a turn for the end that %s tells nothing: Mousse has to, after the wait', async (_name, result) => {
    const w = await open()
    await w.say(roster({ id: 't1' }), movedResult(), messageStart(), resultFrame({ uuids: [w.first.id] }), roster(), ended(), messageStart(), result)
    expect(w.events).toEqual([MOVED])
    await w.pass(WAIT)
    expect(w.events).toEqual([MOVED, LEFT])
  })

  it('an end no turn came for is left to Mousse, but not while a turn runs that may still tell it', async () => {
    const w = await open()
    await w.say(roster({ id: 't1' }), movedResult(), messageStart(), toolUse('c2', 'Bash', { command: 'sleep 999' }), ended())
    await w.pass(WAIT * 3)
    expect(w.events).toEqual([MOVED])
    await w.say(resultFrame({ uuids: [w.first.id] }))
    await w.pass(WAIT)
    expect(w.events).toEqual([MOVED, LEFT])
  })

  it('a Stop between the request and its answer tells nothing', async () => {
    const w = await open()
    await w.say(roster({ id: 't1' }), movedResult(), messageStart(), ended(), ...nextTool('c2'))
    w.session.abandon(w.first.run)
    await w.say(messageStart())
    expect(w.events).toEqual([MOVED])
    w.session.close()
    expect(w.events).toEqual([MOVED, LEFT])
  })

  it.each<[string, (w: Awaited<ReturnType<typeof open>>) => void, object]>([
    ['is closed: the command stopped with it', (w) => w.session.close(), { ...LEFT, stopped: true }],
    ['dies: the command may run on', (w) => w.cli.last.end(), LEFT]
  ])('its process %s', async (_name, end, left) => {
    const w = await open()
    await w.say(roster({ id: 't1' }), movedResult(), messageStart())
    end(w)
    await settle()
    expect(w.events).toEqual([MOVED, left])
  })

  it('one the person stopped is told by the next prompt, whose answer closes it', async () => {
    const w = await open()
    await w.say(roster({ id: 't1' }), movedResult(), messageStart(), resultFrame({ uuids: [w.first.id] }), ended('stopped'))
    await w.pass(WAIT * 2)
    expect(w.events).toEqual([MOVED])
    const next = w.prompt()
    await settle()
    expect(w.events).toEqual([MOVED])
    await w.say(messageStart(next.id))
    expect(w.events).toEqual([MOVED, TOLD])
  })

  it('a cancel that dropped what Claude Code had queued leaves the end to Mousse', async () => {
    const w = await open()
    // A prompt the cancelled turn still had queued makes the cancel sweep the queue.
    w.session.push(w.first.run, { type: 'user', message: { role: 'user', content: 'more' }, parent_tool_use_id: null, session_id: '' } as never)
    await w.say(roster({ id: 't1' }), movedResult(), messageStart(), ended())
    w.session.abandon(w.first.run)
    await settle()
    expect(w.cli.last.interruptOptions.at(-1)).toEqual({ cancelQueued: true })
    expect(w.events).toEqual([MOVED, LEFT])
  })
})
