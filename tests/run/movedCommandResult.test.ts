/**
 * A command that went on in the background while the agent waited for it, as Claude Code does itself at a command's time
 * limit (SPEC §12.9): the reply stays open for it and says so, its row gets the real exit code and output, and the agent is
 * told how it ended also when Claude Code cannot (a Stop, a crash, a restart). A real orchestrator, run engine, run database and Claude adapter; only the Claude
 * Code process is replaced (`FakeClaudeCli`), writing what the real one writes.
 */
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claudeCodeDriver } from '../../src/mms/harness/drivers/claudeCode'
import { withBuiltInAgents } from '../../src/mms/run/testkit/harness'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { KEPT_COMMANDS } from '../../src/mms/run/MovedCommands'
import { FakeClaudeCli, lifecycle, messageStart, notification, resultFrame, roster, taskStarted, textDelta, toolResult, toolStart, toolUse } from './fakeClaudeCli'
import { CLAUDE, phase6Daemon, waitFor } from './phase6Fixture'

describe('a command that went on in the background', () => {
  let home: string | undefined
  let previousHome: string | undefined
  const stops: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /** A daemon whose Claude answers every prompt but the first: that one runs `npm test`, which moves, and the reply waits for it. */
  const daemon = (dir: string, pid: number, reap: () => Promise<'ended' | 'killed' | 'survived'> = async () => 'ended') => {
    const binary = join(dir, 'claude')
    const cli = new FakeClaudeCli()
    // Without a process there is nothing to end (`reap`); never a real one's id, since `reap` is replaced.
    cli.pid = 999_999
    const output = join(dir, 'task.output')
    cli.reply = (message, claude) => {
      const uuid = String(message.uuid)
      if (!/\brun the tests\W*$/.test(claude.text(claude.inputs.length - 1))) return claude.emit(messageStart(uuid), textDelta('Answered.'), resultFrame({ uuids: [uuid] }))
      claude.emit(
        messageStart(uuid),
        toolStart('c1', 'Bash'),
        toolUse('c1', 'Bash', { command: 'npm test' }),
        taskStarted('c1', 't1'),
        roster({ id: 't1' }),
        { ...toolResult('c1'), tool_use_result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 't1', backgroundOutputPath: output, timedOutAfterMs: 120000 } },
        messageStart(),
        textDelta('The tests still run.'),
        resultFrame({ uuids: [uuid] })
      )
    }
    const service = new ClaudeSubscriptionProviderService(dir, new UserQuestionService(), {
      launchConfig: () => ({ binaryPath: binary }),
      query: cli.query,
      // A native session is resumed only when the account the turn runs as is known: a fake key set here.
      baseEnv: () => ({ ...process.env, ANTHROPIC_API_KEY: 'sk-ant-api03-fake-local' }),
      reap,
      runAuth: async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })
    })
    // The `claude` instance runs on this service through the real driver, live host included.
    const instances = withBuiltInAgents()
    instances.setEntry('claude', { driver: 'claude', enabled: true, config: { binaryPath: binary } })
    const d = phase6Daemon(dir, [], { pid, drivers: [claudeCodeDriver({ builtIn: () => service })], instances })
    stops.push(async () => service.stop(), d.stop)
    return { ...d, cli, service }
  }

  const start = async (reap?: Parameters<typeof daemon>[2]) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-moved-command-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    writeFileSync(join(home, 'claude'), 'fixture')
    chmodSync(join(home, 'claude'), 0o755)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: join(home, 'claude'), models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    const output = join(home, 'task.output')
    writeFileSync(output, 'test 1 ok\n')
    const d = daemon(home, 1, reap)
    const thread = d.store.createThread('Tests')
    d.orch.setThreadModelOverride(thread.id, CLAUDE)
    const done = d.orch.send('run the tests', false, { starter: 'local', threadId: thread.id, clientRequestId: 'turn-1' })
    done.catch(() => undefined)
    const waits = () => d.orch.getTurnState(thread.id).step?.kind === 'command'
    await waitFor(waits, 'the reply to wait for the command')
    /** Claude Code reports the end and starts its own turn for it. */
    const end = () => d.cli.last.emit(
      roster(),
      { ...notification('t1', 'failed'), summary: 'Background command "npm test" failed with exit code 1', tool_use_id: 'c1', run_id: 'r1', output_file: output },
      messageStart(),
      { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, parent_tool_use_id: null },
      textDelta('One test failed.'),
      { ...resultFrame(), origin: { kind: 'task-notification', runId: 'r1' } }
    )
    const replies = () => d.orch.getMessages(thread.id).filter((message) => message.role === 'assistant').map((message) => message.content)
    return { d, id: thread.id, output, done, waits, end, replies, write: (text: string) => appendFileSync(output, text) }
  }
  type Daemon = ReturnType<typeof daemon>
  const row = (d: Daemon, id: string) => {
    const { status, summary, exitCode, output, interruptedBy } = d.orch.getMessages(id).find((message) => message.activity?.callId === 'c1')!.activity as unknown as Record<string, unknown>
    return { status, summary, exitCode, output, interruptedBy }
  }
  let sends = 0
  /** Sends "next" and returns the prompt Claude Code got. */
  const next = async (d: Daemon, id: string): Promise<string> => {
    await d.orch.send('next', false, { starter: 'local', threadId: id, clientRequestId: `next-${++sends}` })
    const content = d.cli.last.inputs.at(-1)!.message.content
    return typeof content === 'string' ? content : content.map((block) => (block.type === 'text' ? block.text : '')).join('')
  }
  const line = (how: string, output: string) => `- npm test: ${how}. Output: ${output}`

  it('ends while the reply waits: the row shows its exit code and output without secrets, and once Claude Code told the agent, Mousse does not', async () => {
    const w = await start()
    w.d.orch.setSecrets({ tools: {} as never, masker: () => (text) => text.replaceAll('hunter2', '[secret]') })
    expect(row(w.d, w.id)).toMatchObject({ status: 'done', summary: 'Running in the background', exitCode: undefined })
    w.write('password hunter2 refused\n\n[exited with code 1]\n')
    w.end()
    await w.done
    expect(row(w.d, w.id)).toEqual({ status: 'failed', summary: 'Background command "npm test" failed with exit code 1', exitCode: 1, output: 'test 1 ok\npassword [secret] refused\n', interruptedBy: undefined })
    expect(await next(w.d, w.id)).toBe('next')
  })

  // Seen on the real Claude Code under load.
  it('its end is reported before the output file says so: the row still gets the whole output and the exit code', async () => {
    const w = await start()
    w.d.cli.last.emit(
      roster(),
      { ...notification('t1', 'failed'), summary: 'Background command "npm test" failed with exit code 1', tool_use_id: 'c1', run_id: 'r1', output_file: w.output },
      messageStart(),
      textDelta('One test failed.'),
      { ...resultFrame(), origin: { kind: 'task-notification', runId: 'r1' } }
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    w.write('test 2 failed\n\n[exited with code 1]\n')
    await waitFor(() => row(w.d, w.id).status !== 'done', 'the row to have its end')
    expect(row(w.d, w.id)).toMatchObject({ status: 'failed', exitCode: 1, output: 'test 1 ok\ntest 2 failed\n' })
  })

  it('the reply says what it waits for, takes a message at once, and answers both in one reply', async () => {
    const w = await start()
    expect(w.d.orch.getTurnState(w.id)).toMatchObject({ step: { kind: 'command', command: 'npm test' } })
    const answer = w.d.cli.reply!
    w.d.cli.reply = undefined
    expect(w.d.orch.steerThreadOrEnqueue(w.id, 'also the README', { starter: 'local', source: 'gui-steer' })).toMatchObject({ steered: true })
    await waitFor(() => w.d.cli.last.inputs.length === 2, 'the message to reach the agent')
    expect(w.d.orch.getTurnState(w.id).step).toEqual({ kind: 'waiting' })
    answer(w.d.cli.last.inputs[1]!, w.d.cli.last)
    await waitFor(() => w.d.orch.getMessages(w.id).some((message) => message.content === 'Answered.') && w.waits(), 'the reply to wait again')
    expect(w.d.orch.getMessages(w.id).filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['run the tests', 'also the README'])
    w.write('\n[exited with code 1]\n')
    w.end()
    await w.done
    expect(w.replies()).toEqual(['The tests still run.', 'Answered.\n\nOne test failed.'])
    expect(w.d.orch.getTurnState(w.id).step).toBeUndefined()
    const turns = new Set(w.d.orch.getMessages(w.id).map((message) => message.turnId))
    expect(turns.size).toBe(1)
  })

  describe('the reply waits, and the thread has something else to do', () => {
    type Started = Awaited<ReturnType<typeof start>>
    /** What Enter does while the agent works. */
    const queue = (w: Started, text: string) => w.d.orch.send(text, false, { starter: 'local', threadId: w.id, clientRequestId: `queued-${++sends}` })
    const turnOf = (w: Started, text: string) => w.d.orch.getMessages(w.id).find((message) => message.role === 'user' && message.content === text)?.turnId
    /** The next reply waits for the same command, on the same process, and takes its end. */
    const takesOver = async (w: Started, text: string) => {
      await waitFor(() => turnOf(w, text) !== undefined && w.waits(), 'the next reply to wait')
      expect(turnOf(w, text)).not.toBe(turnOf(w, 'run the tests'))
      expect(w.d.cli.last.closed).toBe(false)
      expect(row(w.d, w.id)).toMatchObject({ status: 'done', summary: 'Running in the background' })
      w.write('\n[exited with code 1]\n')
      w.end()
      await waitFor(() => !w.d.orch.isActiveTurnRunning(w.id), 'the next reply to end')
      expect(w.replies().at(-1)).toBe('Answered.\n\nOne test failed.')
      expect(row(w.d, w.id)).toMatchObject({ status: 'failed', exitCode: 1 })
      expect(await next(w.d, w.id)).toBe('next')
    }

    it('a queued message starts its own turn at once, and that reply takes over the wait', async () => {
      const w = await start()
      const at = Date.now()
      expect(await queue(w, 'also the README')).toMatchObject({ queued: true })
      await w.done
      await waitFor(() => w.d.cli.last.inputs.length === 2, 'the message to reach the agent')
      expect(Date.now() - at).toBeLessThan(5_000)
      expect(w.replies()[0]).toBe('The tests still run.')
      await takesOver(w, 'also the README')
    })

    it('a message queued while the agent still wrote: the reply does not begin to wait', async () => {
      const w = await start()
      const answer = w.d.cli.reply!
      w.d.cli.reply = undefined
      w.d.orch.steerThreadOrEnqueue(w.id, 'first', { starter: 'local', source: 'gui-steer' })
      await waitFor(() => w.d.cli.last.inputs.length === 2, 'the steer to reach the agent')
      await queue(w, 'also the README')
      expect(w.d.orch.isActiveTurnRunning(w.id)).toBe(true)
      w.d.cli.reply = answer
      answer(w.d.cli.last.inputs[1]!, w.d.cli.last)
      await w.done
      await takesOver(w, 'also the README')
    })

    it('a queued message that may not start yet ends nothing, until it may', async () => {
      const w = await start()
      const asked = new AbortController()
      const answer = w.d.questions.requestAnswers([{ id: 'q', prompt: 'Which one?', options: [{ id: 'a', label: 'A' }] }], w.id, { signal: asked.signal })
      answer.catch(() => undefined)
      await queue(w, 'also the README')
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(w.waits()).toBe(true)
      expect(turnOf(w, 'also the README')).toBeUndefined()
      asked.abort()
      await takesOver(w, 'also the README')
    })

    it('a message held for the person ends nothing: only they send it', async () => {
      const w = await start()
      w.d.engine.queue.mutate(w.id, (items) => [...items, { id: 'held', threadId: w.id, content: 'also the README', intent: 'normal', state: 'pending', heldAfterStop: true, heldForChangedHistory: true, enqueuedAt: new Date().toISOString(), order: 0 }])
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(w.d.engine.queue.list(w.id)).toMatchObject([{ id: 'held', heldForChangedHistory: true }])
      expect(w.waits()).toBe(true)
      w.write('\n[exited with code 1]\n')
      w.end()
      await w.done
      expect(w.replies()).toEqual(['The tests still run.\n\nOne test failed.'])
    })

    it('a scheduled turn gets the thread at its next try', async () => {
      const w = await start()
      const occurrence = { jobId: 'job', occurrenceKey: 'job:1', threadId: w.id } as never
      expect(await w.d.orch.runIsolatedScheduledJob('/review', occurrence)).toMatchObject({ status: 'busy' })
      await w.done
      await waitFor(() => !w.d.orch.isActiveTurnRunning(w.id), 'the reply to end')
      expect(w.d.cli.last.closed).toBe(false)
    })

    it('a message the turn could not take any more runs next, before a later one', async () => {
      const w = await start()
      const answer = w.d.cli.reply!
      w.d.cli.reply = undefined
      const steer = (text: string) => w.d.orch.steerThreadOrEnqueue(w.id, text, { starter: 'local', source: 'gui-steer' })
      const read = (index: number, ...frames: Parameters<FakeClaudeCli['emit']>) => w.d.cli.last.emit(messageStart(String(w.d.cli.last.inputs[index]!.uuid)), ...frames)
      steer('first')
      await waitFor(() => w.d.cli.last.inputs.length === 2, 'the first message to reach the agent')
      read(1, textDelta('Writing.'))
      steer('second')
      await waitFor(() => w.d.cli.last.inputs.length === 3, 'the second message to reach the agent')
      // The turn ends without it: Claude Code is asked to drop it, and has not answered yet.
      let answered: () => void = () => undefined
      w.d.cli.last.cancelAsyncGate = new Promise<void>((resolve) => { answered = resolve })
      w.d.cli.last.emit(resultFrame({ uuids: [String(w.d.cli.last.inputs[1]!.uuid)] }))
      await waitFor(() => w.d.cli.last.cancelAsyncCalls.length === 1, 'Claude Code to be asked')
      steer('third')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(w.d.cli.last.inputs).toHaveLength(3)
      // It had taken the second one after all, which the reply answers. The third was refused, and must not wait for the command.
      w.d.cli.last.emit(lifecycle(String(w.d.cli.last.inputs[2]!.uuid), 'started'))
      w.d.cli.reply = answer
      answered()
      read(2, textDelta('Second.'), resultFrame({ uuids: [String(w.d.cli.last.inputs[2]!.uuid)] }))
      await w.done
      await queue(w, 'fourth')
      await waitFor(() => turnOf(w, 'fourth') !== undefined, 'the later message to run')
      const order = w.d.orch.getMessages(w.id).filter((message) => message.role === 'user').map((message) => message.content)
      expect(order).toEqual(['run the tests', 'first', 'second', 'third', 'fourth'])
      expect(turnOf(w, 'third')).not.toBe(turnOf(w, 'second'))
    })
  })

  it.each([
    ['still ran', '', 'was stopped before it finished', { status: 'interrupted', summary: 'Stopped', interruptedBy: 'stop' }],
    // Seen on the real Claude Code: resumed, it told its model that this command "didn't finish".
    ['had just finished', '\n[exited with code 0]\n', 'finished with exit code 0', { status: 'done', exitCode: 0, output: 'test 1 ok\n' }]
  ])('Stop closes Claude Code while the command %s: the next prompt says how it ended, once', async (_name, written, how, shown) => {
    const w = await start()
    w.write(written)
    await w.d.orch.stopThread(w.id, 'user')
    await w.done.catch(() => undefined)
    await waitFor(() => w.d.cli.last.closed, 'Claude Code to close')
    expect(row(w.d, w.id)).toMatchObject(shown)
    const prompt = await next(w.d, w.id)
    expect(prompt).toContain(line(how, w.output))
    expect(prompt.endsWith('next')).toBe(true)
    expect(await next(w.d, w.id)).toBe('next')
  })

  it.each([
    ['ran on to its end', 'test 2 ok\n\n[exited with code 0]\n', 'finished with exit code 0', { status: 'done', exitCode: 0, output: 'test 1 ok\ntest 2 ok\n' }],
    ['left no end', '', 'no end was recorded, so it may have been cut off or still run', { status: 'interrupted', summary: 'No result reported' }]
  ])('Mousse crashes and the command %s: the next prompt says so, and nothing says it was cut off', async (_name, written, how, shown) => {
    const w = await start()
    // The profile's save of the transcript.
    w.d.store.saveThreadData(w.id, { messages: w.d.orch.getMessages(w.id), agents: [], tasks: [], contextState: w.d.orch.getContextStateForSave(w.id) })
    await w.d.crash()
    w.write(written)
    const second = daemon(home!, 2)
    const prompt = await next(second, w.id)
    expect(prompt).toContain(line(how, w.output))
    expect(prompt).not.toMatch(/This work was cut off|Background work you started stopped/)
    expect(row(second, w.id)).toMatchObject(shown)
    expect(await next(second, w.id)).toBe('next')
  })

  it('a prompt the model never answered does not count: the next one tells it again', async () => {
    const w = await start()
    await w.d.orch.stopThread(w.id, 'user')
    await w.done.catch(() => undefined)
    const reply = w.d.cli.reply
    w.d.cli.reply = (message, claude) => claude.emit(resultFrame({ uuids: [String(message.uuid)], error: 'invalid request' }))
    await w.d.orch.send('next', false, { starter: 'local', threadId: w.id, clientRequestId: 'refused' }).catch(() => undefined)
    w.d.cli.reply = reply
    expect(await next(w.d, w.id)).toContain(line('was stopped before it finished', w.output))
  })

  /** Sends a prompt the model does not answer. */
  const refused = async (d: Daemon, id: string, ...first: Parameters<FakeClaudeCli['emit']>) => {
    const reply = d.cli.reply
    d.cli.reply = (message, claude) => claude.emit(...first, resultFrame({ uuids: [String(message.uuid)], error: 'invalid request' }))
    await d.orch.send('next', false, { starter: 'local', threadId: id, clientRequestId: `refused-${++sends}` }).catch(() => undefined)
    d.cli.reply = reply
  }
  const crashed = async (w: Awaited<ReturnType<typeof start>>) => {
    w.d.store.saveThreadData(w.id, { messages: w.d.orch.getMessages(w.id), agents: [], tasks: [], contextState: w.d.orch.getContextStateForSave(w.id) })
    await w.d.crash()
    return daemon(home!, 2)
  }

  it.each([['told before it', true], ['still owed', false]])('/clear after a command whose end was %s: its row learns the end, and the new context hears nothing of it', async (_name, told) => {
    const w = await start()
    w.d.store.saveThreadData(w.id, { messages: w.d.orch.getMessages(w.id), agents: [], tasks: [], contextState: w.d.orch.getContextStateForSave(w.id) })
    await w.d.crash()
    w.write('\n[exited with code 0]\n')
    const second = daemon(home!, 2)
    if (told) expect(await next(second, w.id)).toContain(line('finished with exit code 0', w.output))
    second.orch.clearConversationContext(w.id)
    expect(await next(second, w.id)).not.toContain('npm test')
    expect(row(second, w.id)).toMatchObject({ status: 'done', exitCode: 0 })
    expect(await next(second, w.id)).toBe('next')
    // Nothing is left to tell, so the row counts among those a thread keeps only the newest of.
    const left = second.engine.store.db.statement('SELECT told_turn AS turn FROM moved_commands').all()
    expect(left).toEqual([{ turn: expect.any(String) }])
  })

  it('Stop cannot end Claude Code: the next prompt does not claim that the command was stopped', async () => {
    const w = await start(async () => 'survived')
    await w.d.orch.stopThread(w.id, 'user').catch(() => undefined)
    await w.done.catch(() => undefined)
    await waitFor(() => w.d.cli.last.closed, 'Claude Code to close')
    expect(await next(w.d, w.id)).toContain(line('no end was recorded, so it may have been cut off or still run', w.output))
  })

  it('an end read for a prompt the model never answered is kept, also when the output file is gone', async () => {
    const w = await start()
    const second = await crashed(w)
    w.write('\n[exited with code 3]\n')
    await refused(second, w.id)
    rmSync(w.output)
    expect(await next(second, w.id)).toContain(line('finished with exit code 3', w.output))
  })

  // Seen on the real Claude Code: resumed after a crash, it calls the command stopped, though nobody saw it end.
  it('a resumed Claude Code that calls the command stopped is not believed', async () => {
    const w = await start()
    const second = await crashed(w)
    await refused(second, w.id, { ...notification('t1', 'stopped'), summary: "Background shell command didn't finish before the previous session ended", tool_use_id: 'c1', output_file: w.output })
    expect(row(second, w.id)).toMatchObject({ status: 'interrupted', summary: 'No result reported' })
    expect(await next(second, w.id)).toContain(line('no end was recorded, so it may have been cut off or still run', w.output))
  })

  it('a row that had no result yet takes the end that comes later', async () => {
    const w = await start()
    const second = await crashed(w)
    await refused(second, w.id)
    expect(row(second, w.id)).toMatchObject({ status: 'interrupted', summary: 'No result reported' })
    w.write('test 2 ok\n\n[exited with code 0]\n')
    expect(await next(second, w.id)).toContain(line('finished with exit code 0', w.output))
    expect(row(second, w.id)).toEqual({ status: 'done', summary: 'Finished', exitCode: 0, output: 'test 1 ok\ntest 2 ok\n', interruptedBy: undefined })
  })

  it('commands of an agent that uses a task id again and writes no output file are each told', async () => {
    const w = await start()
    await w.d.orch.stopThread(w.id, 'user')
    await w.done.catch(() => undefined)
    await next(w.d, w.id)
    const commands = w.d.engine.movedCommands
    commands.record(w.id, { callId: 'a', taskId: '1', command: 'make lint' })
    commands.ended(w.id, 'a', { exitCode: 2 })
    commands.record(w.id, { callId: 'b', taskId: '1', command: 'make docs' })
    commands.owe(w.id, 'a')
    commands.owe(w.id, 'b')
    const prompt = await next(w.d, w.id)
    expect(prompt).toContain('- make lint: finished with exit code 2.\n- make docs: no end was recorded, so it may have been cut off or still run.\n')
    expect(prompt).not.toMatch(/output file|Output:/)
    expect(await next(w.d, w.id)).toBe('next')
  })

  describe('the conversation changes after the agent was told', () => {
    type Started = Awaited<ReturnType<typeof start>>
    const boundary = { headEntryId: null } as never
    /** Undo of the last turn, as `actions.undoLatest` does it; returns its Redo. */
    const undo = (w: Started) => {
      const messages = w.d.orch.getMessagesForPersistence(w.id)
      const from = messages.findIndex((message) => message.turnId === messages.at(-1)!.turnId)
      w.d.orch.restoreConversationBoundary(w.id, from, boundary)
      return () => w.d.orch.restoreConversationActionEnd(w.id, from, messages.length, boundary)
    }
    const stopped = async (): Promise<Started> => {
      const w = await start()
      await w.d.orch.stopThread(w.id, 'user')
      await w.done.catch(() => undefined)
      await waitFor(() => w.d.cli.last.closed, 'Claude Code to close')
      return w
    }
    /** The reply waits no longer (a scheduled turn wants the thread), so the end gets a turn of its own. */
    const tellsItself = async (w: Started, apart: boolean) => {
      await w.d.orch.runIsolatedScheduledJob('/review', { jobId: 'job', occurrenceKey: 'job:1', threadId: w.id } as never)
      await w.done
      await waitFor(() => !w.d.orch.isActiveTurnRunning(w.id), 'the reply to end')
      w.write('\n[exited with code 3]\n')
      const say = w.d.cli.last.emit.bind(w.d.cli.last)
      say(roster(), { ...notification('t1', 'failed'), tool_use_id: 'c1', run_id: 'r1', output_file: w.output }, messageStart(), textDelta('One test failed.'))
      if (apart) await waitFor(() => w.d.orch.isActiveTurnRunning(w.id), 'the turn for the end')
      say({ ...resultFrame(), origin: { kind: 'task-notification', runId: 'r1' } })
      await waitFor(() => w.d.orch.getMessages(w.id).some((message) => message.content === 'One test failed.') && !w.d.orch.isActiveTurnRunning(w.id), 'the reply to the end')
    }
    /** Stopped, and told so by Mousse with the next prompt. */
    const told = async (): Promise<Started> => {
      const w = await stopped()
      expect(await next(w.d, w.id)).toContain(line('was stopped before it finished', w.output))
      return w
    }

    it('Undo of the turn that told it: the next prompt tells it again, once', async () => {
      const w = await told()
      undo(w)
      expect(await next(w.d, w.id)).toContain(line('was stopped before it finished', w.output))
      expect(await next(w.d, w.id)).toBe('next')
    })

    it('Undo of the reply that took over the wait and heard the end', async () => {
      const w = await start()
      await w.d.orch.send('also the README', false, { starter: 'local', threadId: w.id, clientRequestId: `queued-${++sends}` })
      await w.done
      await waitFor(() => w.replies().at(-1) === 'Answered.' && w.waits(), 'the next reply to wait')
      w.write('\n[exited with code 3]\n')
      w.end()
      await waitFor(() => !w.d.orch.isActiveTurnRunning(w.id), 'the next reply to end')
      undo(w)
      expect(await next(w.d, w.id)).toContain(line('finished with exit code 3', w.output))
      expect(await next(w.d, w.id)).toBe('next')
    })

    it.each([['before Mousse has a turn for it', false], ['while its turn runs', true]])("Undo of Claude Code's own turn for the end, which told it %s", async (_name, apart) => {
      const w = await start()
      await tellsItself(w, apart)
      undo(w)
      expect(await next(w.d, w.id)).toContain(line('finished with exit code 3', w.output))
      expect(await next(w.d, w.id)).toBe('next')
    })

    it.each([['before Mousse has a turn for it', false], ['while its turn runs', true]])("Claude Code's own turn told it %s: Mousse does not tell it again", async (_name, apart) => {
      const w = await start()
      await tellsItself(w, apart)
      expect(await next(w.d, w.id)).toBe('next')
    })

    it('an edited prompt or another version without that turn: told there, and not again in the one that has it', async () => {
      const w = await told()
      const version = w.d.orch.getMessagesForPersistence(w.id)
      w.d.orch.replaceConversationState(w.id, version.slice(0, version.findIndex((message) => message.turnId === version.at(-1)!.turnId)))
      expect(await next(w.d, w.id)).toContain(line('was stopped before it finished', w.output))
      expect(await next(w.d, w.id)).toBe('next')
    })

    it('Redo brings the turn back: nothing is told', async () => {
      const w = await told()
      undo(w)()
      expect(await next(w.d, w.id)).toBe('next')
    })

    it('Undo of the turn that ran the command: the agent hears nothing of it, unless Redo brings that turn back', async () => {
      const w = await stopped()
      const redo = undo(w)
      expect(await next(w.d, w.id)).toBe('next')
      undo(w)
      redo()
      expect(await next(w.d, w.id)).toContain(line('was stopped before it finished', w.output))
    })

    it('what the agent was told stays as it was said, and its task id is free again', async () => {
      const w = await told()
      const commands = w.d.engine.movedCommands
      expect(commands.hasTask(w.id, 't1')).toBe(false)
      // A later process that could not be ended says nothing about this command.
      commands.stopFailed(w.id)
      undo(w)
      expect(await next(w.d, w.id)).toContain(line('was stopped before it finished', w.output))
    })

    it('a thread keeps its newest told commands only, and every one that is still owed', async () => {
      const w = await told()
      const commands = w.d.engine.movedCommands
      const turn = w.d.orch.getMessages(w.id).at(-1)!.turnId!
      commands.record(w.id, { callId: 'owed', taskId: 'x', command: 'make lint', turn })
      for (let i = 0; i < KEPT_COMMANDS; i++) {
        commands.record(w.id, { callId: `told-${i}`, taskId: `x${i}`, command: 'make', turn })
        commands.told(w.id, `told-${i}`, turn)
      }
      commands.owe(w.id, 'owed')
      expect(await next(w.d, w.id)).toContain('- make lint: ')
      const kept = w.d.engine.store.db.statement('SELECT call_id AS id FROM moved_commands ORDER BY rowid').all().map((entry) => entry.id)
      expect(kept).toEqual(['owed', ...Array.from({ length: KEPT_COMMANDS }, (_, i) => `told-${i}`)])
    })
  })

  it('Mousse stops while it waits for the exit code in the output file: the row does not stay at running', async () => {
    const w = await start()
    w.d.cli.last.emit(roster(), { ...notification('t1', 'completed'), tool_use_id: 'c1', output_file: w.output })
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(row(w.d, w.id).summary).toBe('Running in the background')
    w.d.orch.beginShutdown()
    expect(row(w.d, w.id)).toMatchObject({ status: 'done', summary: 'task t1 completed' })
  })

  it("the prompt hides the thread's secrets in the command it names", async () => {
    const w = await start()
    await w.d.orch.stopThread(w.id, 'user')
    await w.done.catch(() => undefined)
    w.d.orch.setSecrets({ tools: {} as never, masker: () => (text) => text.replaceAll('npm test', '[secret]') })
    const prompt = await next(w.d, w.id)
    expect(prompt).toContain('- [secret]: was stopped before it finished')
    expect(prompt).not.toContain('npm test')
  })
})
