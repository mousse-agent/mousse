/**
 * A reply whose command was moved to the background stays open until the agent was told how it ended: a live Claude
 * session over a fake Claude Code, which writes what the real one writes (order measured on 2.1.357). The run may end
 * only once nothing is waited for, takes what Claude Code runs next (its own turn for the end, a steer), and never waits
 * longer than ten minutes from the command's start.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MovedCommandEvent } from '../src/mms/harness/driver'
import { COMMAND_WAIT_MS, DEFAULT_LIVE_TIMINGS, END_TURN_MS, LiveSession, type LiveRun } from '../src/mms/harness/vendors/claude/liveSession'
import { FakeClaudeCli, messageStart, notification, resultFrame, roster, taskStarted, textDelta, toolResult, toolUse, type Frame } from './run/fakeClaudeCli'

const MINUTE = 60_000
/** The call `callId` runs `command`, which goes on as `taskId`. */
const move = (command = 'npm test', callId = 'c1', taskId = 't1', others: string[] = []): Frame[] => [
  toolUse(callId, 'Bash', { command }),
  taskStarted(callId, taskId),
  roster(...[...others, taskId].map((id) => ({ id }))),
  { ...toolResult(callId), tool_use_result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: taskId, backgroundOutputPath: `/tmp/${taskId}.output` } }
]
const ended = (taskId = 't1', status = 'completed'): Frame => ({ ...notification(taskId, status), run_id: `run-${taskId}` })
const ownResult = (taskId = 't1', extra: Frame = {}): Frame => ({ ...resultFrame(), origin: { kind: 'task-notification', producer: 'session-task', runId: `run-${taskId}` }, ...extra })
/** Claude Code sends the model a request. */
const asks: Frame = { type: 'system', subtype: 'status', status: 'requesting' }
/** Claude Code's own turn for an end. */
const tells = (text: string, taskId = 't1'): Frame[] => [messageStart(), textDelta(text), ownResult(taskId)]

describe('a reply whose command went on in the background', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }) })
  afterEach(() => { vi.useRealTimers() })
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)) }

  const open = async (meta: Record<string, unknown> = {}) => {
    const events: MovedCommandEvent['kind'][] = []
    const background: boolean[] = []
    let session!: LiveSession
    /** What the thread shows: each reply's words, and whether it is over. */
    const replies: Array<{ run: LiveRun; text: string; over?: 'ended' | 'failed'; waits: Array<string | undefined> }> = []
    const follow = (run: LiveRun, attach: boolean) => {
      const reply: (typeof replies)[number] = { run, text: '', waits: [] }
      replies.push(reply)
      run.onWaiting = (command) => { if (reply.waits.at(-1) !== command || !reply.waits.length) reply.waits.push(command) }
      run.done.then(() => { reply.over = 'ended'; session.commit(run) }, () => { reply.over = 'failed' })
      const read = (frame: unknown) => { reply.text += (frame as { event?: { delta?: { text?: string } } }).event?.delta?.text ?? '' }
      if (attach) run.attach(read)
      return { reply, read }
    }
    session = new LiveSession('thread', {
      backgroundWork: (active) => background.push(active),
      movedCommand: (event) => events.push(event.kind),
      continuationStarted: (run) => { session.claimContinuation(run.id); follow(run, true) },
      ended: () => undefined
    })
    session.meta = meta
    const cli = new FakeClaudeCli()
    cli.reply = undefined
    session.attach(cli.query({ prompt: session.queue, options: {} as never }))
    const message = (text: string) => ({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' }) as never
    const prompt = () => {
      let read: (frame: unknown) => void = () => undefined
      const run = session.beginRun((frame) => read(frame))
      read = follow(run, false).read
      return { run, id: session.push(run, message('go')) }
    }
    const say = async (...frames: Frame[]) => { cli.last.emit(...frames); await settle() }
    const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await settle() }
    const { run, id } = prompt()
    await settle()
    return { session, cli, events, background, replies, reply: replies[0]!, run, id, prompt, say, pass }
  }
  /** The reply said what it had to, and its command still runs. */
  const waiting = async (meta?: Record<string, unknown>) => {
    const w = await open(meta)
    await w.say(messageStart(w.id), ...move(), messageStart(), textDelta('Started. '), resultFrame({ uuids: [w.id] }))
    return w
  }

  it('waits, and Claude Code\'s own turn for the end goes on in it: one reply, over once the agent answered', async () => {
    const w = await waiting()
    await w.pass(5 * MINUTE)
    expect(w.reply).toMatchObject({ text: 'Started. ', waits: ['npm test'] })
    expect(w.reply.over).toBeUndefined()
    await w.say(roster(), ended(), messageStart(), textDelta('All pass.'))
    expect(w.reply.over).toBeUndefined()
    await w.say(ownResult())
    expect(w.replies).toHaveLength(1)
    expect(w.reply).toMatchObject({ text: 'Started. All pass.', over: 'ended', waits: ['npm test', undefined] })
    expect(w.events).toEqual(['moved', 'told'])
    expect(w.background).toEqual([true, false])
  })

  it('an end that comes while the last words are written still belongs to it', async () => {
    const w = await open()
    await w.say(messageStart(w.id), ...move(), messageStart(), textDelta('Started. '), roster(), ended(), resultFrame({ uuids: [w.id] }))
    expect(w.reply.over).toBeUndefined()
    await w.say(...tells('All pass.'))
    expect(w.replies).toHaveLength(1)
    expect(w.reply).toMatchObject({ text: 'Started. All pass.', over: 'ended' })
  })

  it('once the agent was told, no later turn is taken for that end', async () => {
    const w = await waiting()
    await w.say(roster(), ended(), ...tells('All pass.'))
    await w.say(messageStart(), textDelta('Something else.'))
    expect(w.replies).toHaveLength(1)
  })

  it('the end of work a cut-off turn left is told in it too, and is owed no more', async () => {
    const w = await open()
    await w.say(messageStart(w.id), taskStarted('c0', 't0'), roster({ id: 't0' }), roster(), ended('t0'))
    w.session.abandon(w.run)
    await w.say(resultFrame({ uuids: [w.id], error: 'aborted' }))
    const next = w.prompt()
    await w.say(messageStart(next.id), ...move(), messageStart(), textDelta('Started. '), resultFrame({ uuids: [next.id] }))
    await w.say(...tells('The old work is done. ', 't0'))
    expect(w.replies[1]!.over).toBeUndefined()
    await w.say(roster(), ended(), ...tells('All pass.'))
    expect(w.replies).toHaveLength(2)
    expect(w.replies[1]).toMatchObject({ text: 'Started. The old work is done. All pass.', over: 'ended' })
    expect(w.background.at(-1)).toBe(false)
  })

  it('a command whose end the agent already knows keeps nothing open', async () => {
    const w = await open()
    await w.say(messageStart(w.id), ...move(), messageStart(), ended(), toolUse('c2', 'Read', {}), toolResult('c2'), messageStart(), textDelta('All pass.'), resultFrame({ uuids: [w.id] }))
    expect(w.reply).toMatchObject({ over: 'ended', waits: [] })
    expect(w.background.at(-1)).toBe(false)
  })

  it('two commands: it waits for the second after it was told of the first', async () => {
    const w = await open()
    await w.say(messageStart(w.id), ...move(), messageStart(), ...move('npm run build', 'c2', 't2', ['t1']), messageStart(), resultFrame({ uuids: [w.id] }))
    await w.say(roster({ id: 't2' }), ended(), ...tells('Tests pass. '))
    expect(w.reply.over).toBeUndefined()
    expect(w.reply.waits.at(-1)).toBe('npm run build')
    await w.say(roster(), ended('t2'), ...tells('It builds.', 't2'))
    expect(w.replies).toHaveLength(1)
    expect(w.reply).toMatchObject({ text: 'Tests pass. It builds.', over: 'ended' })
  })

  it('a message goes in at once, is answered in it, and it waits on', async () => {
    const w = await waiting()
    const id = await w.session.steer(w.run, 'also the README')
    expect(id).toEqual(expect.any(String))
    expect(w.reply.waits.at(-1)).toBeUndefined()
    await w.say(messageStart(id as string), textDelta('README done. '), resultFrame({ uuids: [id as string] }))
    expect(w.reply.over).toBeUndefined()
    expect(w.reply.waits.at(-1)).toBe('npm test')
    await w.say(roster(), ended(), ...tells('All pass.'))
    expect(w.replies).toHaveLength(1)
    expect(w.reply).toMatchObject({ text: 'Started. README done. All pass.', over: 'ended' })
  })

  // Seen on the real Claude Code: the end is in the request the message then starts, whatever its cut left of the answer.
  it('a message that cuts the turn that tells the end: its answer closes the end, and nothing waits for another turn', async () => {
    const w = await waiting()
    await w.say(roster(), ended(), { type: 'system', subtype: 'init' })
    const id = await w.session.steer(w.run, 'also the README') as string
    await w.say(ownResult('t1', { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' }))
    expect(w.reply.over).toBeUndefined()
    expect(w.events).toEqual(['moved'])
    await w.say(messageStart(id), textDelta('Both done.'), resultFrame({ uuids: [id] }))
    expect(w.reply).toMatchObject({ text: 'Started. Both done.', over: 'ended' })
    expect(w.events).toEqual(['moved', 'told'])
    expect(w.background.at(-1)).toBe(false)
  })

  it('ten minutes after the command started it ends, and the command\'s end gets a reply of its own', async () => {
    const w = await open()
    await w.say(messageStart(w.id), ...move())
    await w.pass(4 * MINUTE)
    await w.say(messageStart(), textDelta('Started.'), resultFrame({ uuids: [w.id] }))
    await w.pass(COMMAND_WAIT_MS - 4 * MINUTE - 1_000)
    expect(w.reply.over).toBeUndefined()
    await w.pass(1_000)
    expect(w.reply).toMatchObject({ text: 'Started.', over: 'ended' })
    expect(w.events).toEqual(['moved'])
    await w.say(roster(), ended(), ...tells('All pass.'))
    expect(w.replies.map((reply) => [reply.text, reply.over])).toEqual([['Started.', 'ended'], ['All pass.', 'ended']])
    expect(w.events).toEqual(['moved', 'told'])
  })

  it('a command the person stopped is waited for no longer', async () => {
    const w = await waiting()
    await w.say(ended('t1', 'stopped'))
    expect(w.reply.over).toBe('ended')
    expect(w.background.at(-1)).toBe(false)
  })

  it('an end no turn comes for is left to Mousse, and it ends within seconds', async () => {
    const w = await waiting()
    await w.pass(MINUTE)
    await w.say(roster(), ended())
    await w.pass(END_TURN_MS - 1)
    expect(w.reply.over).toBeUndefined()
    await w.pass(1)
    expect(w.reply.over).toBe('ended')
    expect(w.events).toEqual(['moved', 'left'])
  })

  // Measured on the real Claude Code: the end's request goes out 15 ms after it, however long the model then takes.
  it('it gives a slow model time to answer the turn that tells the end, two minutes at most', async () => {
    const w = await waiting()
    await w.say(roster(), ended(), asks)
    await w.pass(MINUTE)
    expect(w.reply.over).toBeUndefined()
    await w.say(...tells('All pass.'))
    expect(w.replies).toHaveLength(1)
    expect(w.reply).toMatchObject({ text: 'Started. All pass.', over: 'ended' })
    expect(w.events).toEqual(['moved', 'told'])
    const silent = await waiting()
    await silent.say(roster(), ended(), asks)
    await silent.pass(DEFAULT_LIVE_TIMINGS.wakeDeadlineMs)
    expect(silent.reply.over).toBe('ended')
    expect(silent.events).toEqual(['moved', 'left'])
  })

  // The frames of the real Claude Code: an empty turn for the first end, then one request that holds both.
  it('two commands end while the agent writes: one answer for both, and it ends within seconds', async () => {
    const w = await open()
    await w.say(messageStart(w.id), ...move(), messageStart(), ...move('npm run build', 'c2', 't2', ['t1']), messageStart(), textDelta('Started. '))
    await w.say(roster({ id: 't2' }), ended(), roster(), ended('t2'), resultFrame({ uuids: [w.id] }))
    await w.say(ownResult('t1', { num_turns: 0 }), asks)
    await w.pass(10_000)
    expect(w.reply.over).toBeUndefined()
    await w.say(...tells('Both pass.', 't2'))
    await w.pass(END_TURN_MS)
    expect(w.replies).toHaveLength(1)
    expect(w.reply).toMatchObject({ text: 'Started. Both pass.', over: 'ended' })
    // Nothing proves that the request held the first one.
    expect(w.events).toEqual(['moved', 'moved', 'told', 'left'])
  })

  it('an end that came between the last tool result and the request that held it keeps it open for seconds only', async () => {
    const w = await open()
    await w.say(messageStart(w.id), ...move(), messageStart(), toolUse('c2', 'Read', {}), toolResult('c2'), roster(), ended(), messageStart(), textDelta('All pass.'), resultFrame({ uuids: [w.id] }))
    await w.pass(END_TURN_MS)
    expect(w.reply.over).toBe('ended')
    expect(w.events).toEqual(['moved', 'left'])
  })

  it('something else to do ends the wait, and the next reply waits for the same command, no longer than the first would have', async () => {
    const w = await waiting()
    await w.pass(4 * MINUTE)
    w.session.releaseWait(w.run)
    expect(w.reply.over).toBeUndefined()
    await settle()
    expect(w.reply).toMatchObject({ text: 'Started. ', over: 'ended' })
    expect(w.events).toEqual(['moved'])
    const next = w.prompt()
    await w.say(messageStart(next.id), textDelta('README done. '), resultFrame({ uuids: [next.id] }))
    expect(w.replies[1]!.over).toBeUndefined()
    expect(w.replies[1]!.waits).toEqual(['npm test'])
    await w.pass(COMMAND_WAIT_MS - 4 * MINUTE - 1_000)
    expect(w.replies[1]!.over).toBeUndefined()
    await w.say(roster(), ended(), ...tells('All pass.'))
    expect(w.replies).toHaveLength(2)
    expect(w.replies[1]).toMatchObject({ text: 'README done. All pass.', over: 'ended' })
    expect(w.events).toEqual(['moved', 'told'])
    expect(w.cli.last.closed).toBe(false)
  })

  it('something else to do does not take the turn away that is about to tell the end', async () => {
    const w = await waiting()
    await w.say(roster(), ended())
    w.session.releaseWait(w.run)
    await settle()
    expect(w.reply.over).toBeUndefined()
    await w.say(...tells('All pass.'))
    expect(w.replies).toHaveLength(1)
    expect(w.reply).toMatchObject({ text: 'Started. All pass.', over: 'ended' })
  })

  it('a message Claude Code had not read when the turn ended comes back at once, not after the wait', async () => {
    const w = await open()
    await w.say(messageStart(w.id), ...move(), messageStart(), textDelta('Started. '))
    const id = await w.session.steer(w.run, 'also the README') as string
    await w.say(resultFrame({ uuids: [w.id] }))
    expect(w.cli.last.cancelAsyncCalls).toEqual([id])
    expect(w.reply).toMatchObject({ over: 'ended', waits: [] })
    expect(await w.session.unreadFate(w.run, id, true)).toBe('dropped')
  })

  it('the ten minutes start once the person allowed the command', async () => {
    const w = await open()
    const [asked, ...ran] = move()
    await w.say(messageStart(w.id), asked!)
    await w.pass(5 * MINUTE)
    w.session.callAllowed('c1')
    await w.say(...ran, messageStart(), resultFrame({ uuids: [w.id] }))
    await w.pass(COMMAND_WAIT_MS - 1_000)
    expect(w.reply.over).toBeUndefined()
    await w.pass(1_000)
    expect(w.reply.over).toBe('ended')
  })

  it.each<[string, (w: Awaited<ReturnType<typeof open>>) => void]>([
    ['is closed', (w) => w.session.close()],
    ['dies', (w) => w.cli.last.end()]
  ])('its process %s: it ends with what it said, not as a failure', async (_name, end) => {
    const w = await waiting()
    end(w)
    await settle()
    expect(w.reply).toMatchObject({ text: 'Started. ', over: 'ended' })
    expect(w.events).toEqual(['moved', 'left'])
  })

  it('cancelled while it waits, it interrupts nothing; cancelled in the turn that tells the end, it does', async () => {
    const idle = await waiting()
    idle.session.abandon(idle.run)
    expect(idle.cli.last.interruptOptions).toEqual([])
    expect(idle.session.busy).toBe(false)
    expect(idle.session.owedResults).toBe(0)
    const telling = await waiting()
    await telling.say(roster(), ended(), messageStart())
    telling.session.abandon(telling.run)
    expect(telling.cli.last.interruptOptions).toHaveLength(1)
  })

  it('another turn of the thread ends the wait', async () => {
    const w = await waiting()
    w.prompt()
    await settle()
    expect(w.reply.over).toBe('ended')
  })

  it.each<[string, Record<string, unknown>, Frame]>([
    ['a failed turn', {}, { subtype: 'error_during_execution', is_error: true }],
    ['a bot, whose process runs nothing between turns', { bot: true }, {}]
  ])('%s does not wait', async (_name, meta, extra) => {
    const w = await open(meta)
    await w.say(messageStart(w.id), ...move(), messageStart(), { ...resultFrame({ uuids: [w.id] }), ...extra })
    expect(w.reply).toMatchObject({ over: 'ended', waits: [] })
  })
})
