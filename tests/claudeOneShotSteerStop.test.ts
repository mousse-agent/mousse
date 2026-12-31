/**
 * Issue #920: a steer into a Claude Code turn that runs as one query, as a person's turn does with live queries turned off.
 * The steer interrupts the query and goes in as the prompt of a query that restarts the turn. A Stop must not let that
 * query's process go on to send the steer to the model while Mousse hands it back to be sent again: the process is sent
 * SIGTERM at once, and what it wrote before it died decides whether the steer was read (`consumed`) or not (`held`).
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ClaudeSubscriptionProviderService } from '../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import type { ChatImageAttachment } from '../src/shared/types'
import { fakeDelivery } from './support/deliveryControl'

const dirs: string[] = []
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
beforeEach(() => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', temp('one-shot-steer-user-'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const SESSION = 'one-shot-session'
const init = { type: 'system', subtype: 'init', session_id: SESSION }
const interrupted = { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['interrupted'], session_id: SESSION }
const done = { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: SESSION }
const started = (uuid: string | undefined) => ({ type: 'command_lifecycle', command_uuid: uuid, state: 'started', session_id: SESSION })
/** The model's first streamed frame for the request that carries the steer. */
const answer = { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }, parent_tool_use_id: null, uuid: 'event-1', session_id: SESSION }

/** The Claude Code process behind a fake query, as the SDK's transport holds it: Mousse's handle signals it. */
type FakeProcess = { pid: number; exitCode: number | null; signalCode: string | null; kill: ReturnType<typeof vi.fn> }
type FakeQuery = { close: ReturnType<typeof vi.fn>; interrupt: ReturnType<typeof vi.fn>; process: FakeProcess; /** The prompt ended: the SDK closes Claude Code's input at the next result. */ promptEnded: boolean }
/** One query's frames: given the prompt it was started with and its own fake. */
type Script = (prompt: AsyncIterable<SDKUserMessage>, query: FakeQuery) => AsyncGenerator<unknown>

async function firstMessage(prompt: AsyncIterable<SDKUserMessage>): Promise<SDKUserMessage> {
  for await (const message of prompt) return message
  throw new Error('the query had no prompt')
}

/**
 * A person's turn with no live session (live queries turned off, so one query per run of the turn), each query from `scripts`
 * in order. `beforeStart(n)` runs as query `n` is being started, before the turn has it.
 */
function cappedTurn(scripts: Script[], steersQueued: { text: string; images?: ChatImageAttachment[] }[], beforeStart?: (index: number) => void, mcp?: { url: string; token: string }, oneShotSilenceMs?: number) {
  const home = temp('one-shot-steer-home-')
  const binary = join(home, 'claude')
  writeFileSync(binary, 'fixture')
  chmodSync(binary, 0o755)
  const directory = join(home, 'providers', 'claude-subscription')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
  const queries: FakeQuery[] = []
  const prompts: SDKUserMessage[] = []
  const events: string[] = []
  /** Each query's MCP registration (#358) and the moment it read its prompt, in order. */
  const order: string[] = []
  const query = ({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }): Query => {
    const index = queries.length
    const script = scripts[index]
    if (!script) throw new Error('no query left to start')
    const process: FakeProcess = {
      pid: 70_000 + index,
      exitCode: null,
      signalCode: null,
      kill: vi.fn((signal?: string) => {
        events.push(`kill ${index} ${signal}`)
        process.signalCode = signal ?? 'SIGTERM'
        return true
      })
    }
    const fake: FakeQuery = { close: vi.fn(() => { events.push(`close ${index}`) }), interrupt: vi.fn(async () => {}), process, promptEnded: false }
    queries.push(fake)
    const input = prompt[Symbol.asyncIterator]()
    const read = input.next().then(({ value, done }) => {
      if (done) throw new Error('the query had no prompt')
      prompts.push(value)
      order.push(`prompt ${index}`)
      void input.next().then((next) => { fake.promptEnded = next.done === true })
      return value
    })
    const replay = (async function* (): AsyncGenerator<SDKUserMessage> {
      yield await read
    })()
    beforeStart?.(index)
    const setMcpServers = vi.fn(async (servers: Record<string, unknown>) => {
      order.push(`servers ${index}: ${Object.keys(servers).join(', ')}`)
      return { added: Object.keys(servers), removed: [], errors: {} }
    })
    return Object.assign(script(replay, fake), { close: fake.close, interrupt: fake.interrupt, setMcpServers, transport: { process } }) as unknown as Query
  }
  const reap = vi.fn(async (pid: number) => {
    events.push(`reap ${pid - 70_000}`)
    return 'ended' as const
  })
  const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
    // The fixture binary, not whatever `claude` is on PATH: a machine without Claude Code must run this too.
    launchConfig: () => ({ binaryPath: binary }),
    query,
    reap,
    // No live session is allowed: the turn runs as one query.
    live: { maxSessions: 0 },
    ...(oneShotSilenceMs === undefined ? {} : { oneShotSilenceMs }),
    runAuth: async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })
  })
  const cwd = temp('one-shot-steer-cwd-')
  const stop = new AbortController()
  const delivery = fakeDelivery()
  const onSteerUnanswered = vi.fn()
  /** Offers the queued steers, one batch each (`batch-1`, `batch-2`, …), as a person's messages mid-turn. */
  const offer = (): void => {
    for (const entry of steersQueued) delivery.offer(entry.text, 'mid_turn', entry.images ? { images: entry.images } : {})
  }
  /** What became of each batch: `consumed`, `held`, … by token, in order. */
  const fates = () => delivery.reports.filter(([event]) => event !== 'providerOwned')
  const run = () => service.chat({ threadId: 'thread', cwd, model: 'sonnet', prompt: 'go', signal: stop.signal, onText: vi.fn(), ...(mcp ? { mcp } : {}), delivery: delivery.port, onSteerUnanswered })
  return { run, stop, offer, fates, delivery, onSteerUnanswered, queries, prompts, events, order, reap }
}

const ONE = [{ text: 'use the other file' }]
const TWO = [...ONE, { text: 'and keep the tests' }]

/** The first query: the steers are offered, and it waits for their interrupt, then ends interrupted. */
const interruptedByTheSteers = (offer: () => void): Script => async function* (_prompt, query) {
  yield init
  offer()
  await vi.waitFor(() => expect(query.interrupt).toHaveBeenCalled(), { timeout: 2_000, interval: 10 })
  yield interrupted
}

/** A restarted query a Stop reaches before Claude Code reads its prompt; one whose process is not killed reads it anyway. */
const stoppedBeforeRead = (stop: () => void): Script => async function* (prompt, query) {
  const { uuid } = await firstMessage(prompt)
  yield init
  stop()
  // The process is still up when Mousse sees the Stop.
  yield init
  // Not killed, Claude Code takes the prompt and sends it to the model: the hands-on failure.
  if (query.process.signalCode === null) {
    yield started(uuid)
    yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'echo' }] }, session_id: SESSION }
  }
}

describe('a Stop after a steer into a one-shot Claude Code turn (#920)', () => {
  it('a Stop before the restarted query starts: nothing is started, and the steer is handed back once', async () => {
    let turn!: ReturnType<typeof cappedTurn>
    turn = cappedTurn([
      async function* (prompt, query) {
        yield init
        turn.offer()
        await vi.waitFor(() => expect(query.interrupt).toHaveBeenCalled(), { timeout: 2_000, interval: 10 })
        turn.stop.abort()
        yield interrupted
      }
    ], ONE)
    await expect(turn.run()).rejects.toThrow()
    expect(turn.queries).toHaveLength(1)
    expect(turn.fates()).toEqual([['held', 'batch-1']])
  })

  it('a Stop while the restarted query is starting ends its process before it reads the steer, and hands the steer back once', async () => {
    let turn!: ReturnType<typeof cappedTurn>
    turn = cappedTurn([
      interruptedByTheSteers(() => turn.offer()),
      async function* (prompt, query) {
        const { uuid } = await firstMessage(prompt)
        yield init
        if (query.process.signalCode === null) {
          yield started(uuid)
          yield done
        }
      }
    ], ONE, (index) => {
      // The Stop lands as the process starts, before the turn holds the query.
      if (index === 1) turn.stop.abort()
    })
    await expect(turn.run()).rejects.toThrow()
    expect(turn.queries).toHaveLength(2)
    expect(turn.queries[1]!.process.kill).toHaveBeenCalledWith('SIGTERM')
    expect(turn.fates()).toEqual([['held', 'batch-1']])
  })

  it('a Stop after the restarted query starts, before it reads the steer: its process is killed and the steer handed back once', async () => {
    let turn!: ReturnType<typeof cappedTurn>
    turn = cappedTurn([interruptedByTheSteers(() => turn.offer()), stoppedBeforeRead(() => turn.stop.abort())], ONE)
    await expect(turn.run()).rejects.toThrow()
    expect(turn.queries).toHaveLength(2)
    // SIGTERM through Mousse's handle, before the output is closed, then the tree is reaped.
    expect(turn.queries[1]!.process.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
    expect(turn.events.indexOf('kill 1 SIGTERM')).toBeLessThan(turn.events.indexOf('close 1'))
    expect(turn.reap).toHaveBeenCalledWith(70_001, expect.anything())
    expect(turn.fates()).toEqual([['held', 'batch-1']])
  })

  // Hand-authored frames: Claude Code's resume writes its own "No response requested." and the result repeats it.
  // Only then is the steer unanswered (`onSteerUnanswered`), which a bot's turn answers in a continuation.
  it.each([
    ['repeats the line Claude Code made up', 'No response requested.', '', true],
    ['is the model\'s own', 'All tests pass.', 'All tests pass.', false]
  ])('the restarted query wrote nothing; its result %s: the turn\'s text is %j', async (_name, result, text, unanswered) => {
    let turn!: ReturnType<typeof cappedTurn>
    turn = cappedTurn([
      interruptedByTheSteers(() => turn.offer()),
      async function* (prompt) {
        const { uuid } = await firstMessage(prompt)
        yield init
        yield started(uuid)
        if (result === 'No response requested.')
          yield { type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: result }] }, session_id: SESSION }
        yield { ...done, result }
      }
    ], ONE)
    expect((await turn.run()).trim()).toBe(text)
    expect(turn.onSteerUnanswered).toHaveBeenCalledTimes(unanswered ? 1 : 0)
  })

  it.each([
    ['identified answer', 'identified', true],
    ['an ID-less older CLI answer', 'legacy', true],
    ['a foreign task result', 'foreign', false],
    ['a foreign command started without a result', 'foreign-start', false]
  ])('a Stop after %s settles the steer once', async (_label, stream, accepted) => {
    let turn!: ReturnType<typeof cappedTurn>
    turn = cappedTurn([
      interruptedByTheSteers(() => turn.offer()),
      async function* (prompt) {
        const { uuid } = await firstMessage(prompt)
        yield init
        if (stream === 'identified') yield started(uuid)
        if (stream === 'foreign-start') yield started('other-command')
        yield answer
        turn.stop.abort()
        if (stream === 'foreign') yield { ...done, origin: { kind: 'task-notification' } }
        yield init
      }
    ], ONE)
    await expect(turn.run()).rejects.toThrow()
    expect(turn.fates()).toEqual([[accepted ? 'consumed' : 'held', 'batch-1']])
  })

  it('two steers, then a Stop before the restarted query reads them: its process is killed and each is handed back once, in order', async () => {
    let turn!: ReturnType<typeof cappedTurn>
    turn = cappedTurn([interruptedByTheSteers(() => turn.offer()), stoppedBeforeRead(() => turn.stop.abort())], TWO)
    await expect(turn.run()).rejects.toThrow()
    expect(turn.prompts[1]!.message.content).toBe('use the other file\nand keep the tests')
    expect(turn.queries[1]!.process.kill).toHaveBeenCalledWith('SIGTERM')
    expect(turn.fates()).toEqual([['held', 'batch-1'], ['held', 'batch-2']])
  })

  it('two steers, then a Stop as the model answers them: each is accepted once and none is handed back', async () => {
    let turn!: ReturnType<typeof cappedTurn>
    turn = cappedTurn([
      interruptedByTheSteers(() => turn.offer()),
      async function* (prompt) {
        const { uuid } = await firstMessage(prompt)
        yield init
        turn.stop.abort()
        // Written before the SIGTERM landed: frames that are not a read, then the model's answer.
        yield init
        yield started(uuid)
        yield answer
      }
    ], TWO)
    await expect(turn.run()).rejects.toThrow()
    expect(turn.fates()).toEqual([['consumed', 'batch-1'], ['consumed', 'batch-2']])
  })

  // Hand-authored frames, in the order Claude Code 2.1.358 wrote them when a note cut in on a run with a background command:
  // the resumed process first ends the turn of the notification the interrupt left. At the first result after the prompt
  // has ended the SDK closes Claude Code's input, and every later call is refused as Mousse's hook cannot answer. The
  // process exits only once its input is closed, so it must close as soon as the prompt is over.
  const leftover = { ...done, result: '', num_turns: 0 }
  const answered = (uuid: string | undefined) => ({ ...done, user_message_uuids: [uuid] })
  const cancelled = (uuid: string | undefined) => ({ type: 'command_lifecycle', command_uuid: uuid, state: 'cancelled', session_id: SESSION })
  it.each([
    ['a labelled leftover, then the answer', { ...leftover, origin: { kind: 'task-notification' } }, answered, 'answered'],
    ['a leftover that names no turn, then the answer', leftover, answered, 'answered'],
    ['a labelled leftover, then the steer dropped', { ...leftover, origin: { kind: 'task-notification' } }, cancelled, 'failed']
  ])('the input stays open past a leftover result and closes when the steer is over: %s', async (_name, first, over, outcome) => {
    let turn!: ReturnType<typeof cappedTurn>
    let openAfterLeftover: boolean | undefined
    const closed: boolean[] = []
    const inputCloses = (query: FakeQuery) => vi.waitFor(() => expect(query.promptEnded).toBe(true), { timeout: 1_000, interval: 5 }).then(() => true, () => false)
    turn = cappedTurn([
      async function* (prompt, query) {
        yield* interruptedByTheSteers(() => turn.offer())(prompt, query)
        closed.push(await inputCloses(query))
      },
      async function* (prompt, query) {
        const { uuid } = await firstMessage(prompt)
        yield init
        yield first
        yield started(uuid)
        await new Promise((resolve) => setImmediate(resolve))
        openAfterLeftover = !query.promptEnded
        yield answer
        yield over(uuid)
        closed.push(await inputCloses(query))
      }
    ], ONE)
    expect(await turn.run().then(() => 'answered', () => 'failed')).toBe(outcome)
    expect(openAfterLeftover).toBe(true)
    await vi.waitFor(() => expect(closed).toEqual([true, true]))
    expect(turn.fates()).toEqual([['consumed', 'batch-1']])
  })

  it.each([
    ['is never taken: the process is ended and the steer goes back to be sent again', false, 'Claude Code ended before completing the turn', 'rejected'],
    ['is taken and answered slowly: nothing is ended', true, 'answered', 'consumed']
  ])('after a leftover result the steer %s', async (_name, taken, outcome, fate) => {
    let turn!: ReturnType<typeof cappedTurn>
    turn = cappedTurn([
      interruptedByTheSteers(() => turn.offer()),
      async function* (prompt, query) {
        const { uuid } = await firstMessage(prompt)
        yield init
        yield leftover
        if (taken) {
          yield started(uuid)
          await new Promise((resolve) => setTimeout(resolve, 300))
          yield answered(uuid)
        } else {
          // Its input is open, so it waits, and its output ends only when the query is closed.
          await vi.waitFor(() => expect(query.close).toHaveBeenCalled(), { timeout: 4_000, interval: 10 })
        }
      }
    ], ONE, undefined, undefined, 100)
    expect(await turn.run().then(() => 'answered', (error: Error) => error.message)).toBe(outcome)
    expect(turn.fates()).toEqual([[fate, 'batch-1']])
    // Signalled before it is closed: it must not read the steer once that is handed back.
    if (!taken) expect(turn.events.filter((event) => /^(kill|close) 1/.test(event))[0]).toBe('kill 1 SIGTERM')
    else expect(turn.queries[1]!.process.kill).not.toHaveBeenCalled()
  })

  it('each query a steer restarts the turn with gets the MCP servers over its input before it reads its prompt (#358)', async () => {
    let turn!: ReturnType<typeof cappedTurn>
    turn = cappedTurn([
      interruptedByTheSteers(() => turn.offer()),
      async function* (prompt) {
        const { uuid } = await firstMessage(prompt)
        yield init
        yield started(uuid)
        yield answer
        yield done
      }
    ], ONE, undefined, { url: 'http://127.0.0.1:9/mcp', token: 'mousse-token-358' })
    await turn.run()
    expect(turn.order).toEqual(['servers 0: mousse', 'prompt 0', 'servers 1: mousse', 'prompt 1'])
    expect(turn.fates()).toEqual([['consumed', 'batch-1']])
  })

  it('a stopped process that never ends its output is read no longer than the drain deadline, and the steer is handed back once', async () => {
    let turn!: ReturnType<typeof cappedTurn>
    turn = cappedTurn([
      interruptedByTheSteers(() => turn.offer()),
      async function* (prompt) {
        await firstMessage(prompt)
        yield init
        turn.stop.abort()
        yield init
        // Hangs: neither exits nor writes again.
        await new Promise(() => undefined)
      }
    ], ONE)
    const stoppedAt = Date.now()
    await expect(turn.run()).rejects.toThrow()
    expect(Date.now() - stoppedAt).toBeLessThan(4_000)
    expect(turn.fates()).toEqual([['held', 'batch-1']])
  })
})
