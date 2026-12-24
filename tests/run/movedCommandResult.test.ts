/**
 * A command that went on in the background while the agent waited for it, as Claude Code does itself at a command's time
 * limit (SPEC §12.9): its row gets the real exit code and output, and the agent is told how it ended also when Claude Code
 * cannot (a Stop, a crash, a restart). A real orchestrator, run engine, run database and Claude adapter; only the Claude
 * Code process is replaced (`FakeClaudeCli`), writing what the real one writes.
 */
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claudeCodeDriver } from '../../src/mms/harness/drivers/claudeCode'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { KEPT_COMMANDS } from '../../src/mms/run/MovedCommands'
import { FakeClaudeCli, messageStart, notification, resultFrame, roster, taskStarted, textDelta, toolResult, toolStart, toolUse } from './fakeClaudeCli'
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

  /** A daemon whose Claude answers every prompt but the first: that one runs `npm test`, which moves, and the reply ends. */
  const daemon = (dir: string, pid: number, reap: () => Promise<'ended' | 'killed' | 'survived'> = async () => 'ended') => {
    const binary = join(dir, 'claude')
    const cli = new FakeClaudeCli()
    // Without a process there is nothing to end (`reap`); never a real one's id, since `reap` is replaced.
    cli.pid = 999_999
    const output = join(dir, 'task.output')
    cli.reply = (message, claude) => {
      const uuid = String(message.uuid)
      if (!claude.text(claude.inputs.length - 1).includes('run the tests')) return claude.emit(messageStart(uuid), textDelta('Answered.'), resultFrame({ uuids: [uuid] }))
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
    const instances = new ProviderInstanceService()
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
    await d.orch.send('run the tests', false, { threadId: thread.id, clientRequestId: 'turn-1' })
    return { d, id: thread.id, output, write: (text: string) => appendFileSync(output, text) }
  }
  type Daemon = ReturnType<typeof daemon>
  const row = (d: Daemon, id: string) => {
    const { status, summary, exitCode, output, interruptedBy } = d.orch.getMessages(id).find((message) => message.activity?.callId === 'c1')!.activity as unknown as Record<string, unknown>
    return { status, summary, exitCode, output, interruptedBy }
  }
  let sends = 0
  /** Sends "next" and returns the prompt Claude Code got. */
  const next = async (d: Daemon, id: string): Promise<string> => {
    await d.orch.send('next', false, { threadId: id, clientRequestId: `next-${++sends}` })
    const content = d.cli.last.inputs.at(-1)!.message.content
    return typeof content === 'string' ? content : content.map((block) => (block.type === 'text' ? block.text : '')).join('')
  }
  const line = (how: string, output: string) => `- npm test: ${how}. Output: ${output}`

  it('ends after the reply: the row shows its exit code and output without secrets, and once Claude Code told the agent, Mousse does not', async () => {
    const w = await start()
    w.d.orch.setSecrets({ tools: {} as never, masker: () => (text) => text.replaceAll('hunter2', '[secret]') })
    expect(row(w.d, w.id)).toMatchObject({ status: 'done', summary: 'Running in the background', exitCode: undefined })
    w.write('password hunter2 refused\n\n[exited with code 1]\n')
    w.d.cli.last.emit(
      roster(),
      { ...notification('t1', 'failed'), summary: 'Background command "npm test" failed with exit code 1', tool_use_id: 'c1', run_id: 'r1', output_file: w.output },
      messageStart(),
      textDelta('One test failed.'),
      { ...resultFrame(), origin: { kind: 'task-notification', runId: 'r1' } }
    )
    await waitFor(() => w.d.orch.getMessages(w.id).some((message) => message.content === 'One test failed.') && !w.d.orch.isActiveTurnRunning(w.id), 'the reply to the end')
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

  it.each([
    ['still ran', '', 'was stopped before it finished', { status: 'interrupted', summary: 'Stopped', interruptedBy: 'stop' }],
    // Seen on the real Claude Code: resumed, it told its model that this command "didn't finish".
    ['had just finished', '\n[exited with code 0]\n', 'finished with exit code 0', { status: 'done', exitCode: 0, output: 'test 1 ok\n' }]
  ])('Stop closes Claude Code while the command %s: the next prompt says how it ended, once', async (_name, written, how, shown) => {
    const w = await start()
    w.write(written)
    await w.d.orch.stopThread(w.id, 'user')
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
    const reply = w.d.cli.reply
    w.d.cli.reply = (message, claude) => claude.emit(resultFrame({ uuids: [String(message.uuid)], error: 'invalid request' }))
    await w.d.orch.send('next', false, { threadId: w.id, clientRequestId: 'refused' }).catch(() => undefined)
    w.d.cli.reply = reply
    expect(await next(w.d, w.id)).toContain(line('was stopped before it finished', w.output))
  })

  /** Sends a prompt the model does not answer. */
  const refused = async (d: Daemon, id: string, ...first: Parameters<FakeClaudeCli['emit']>) => {
    const reply = d.cli.reply
    d.cli.reply = (message, claude) => claude.emit(...first, resultFrame({ uuids: [String(message.uuid)], error: 'invalid request' }))
    await d.orch.send('next', false, { threadId: id, clientRequestId: `refused-${++sends}` }).catch(() => undefined)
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
    const tellsItself = async (w: Started, apart: boolean) => {
      w.write('\n[exited with code 3]\n')
      const say = w.d.cli.last.emit.bind(w.d.cli.last)
      say(roster(), { ...notification('t1', 'failed'), tool_use_id: 'c1', run_id: 'r1', output_file: w.output }, messageStart(), textDelta('One test failed.'))
      if (apart) await waitFor(() => w.d.orch.isActiveTurnRunning(w.id), 'the turn for the end')
      say({ ...resultFrame(), origin: { kind: 'task-notification', runId: 'r1' } })
      await waitFor(() => w.d.orch.getMessages(w.id).some((message) => message.content === 'One test failed.') && !w.d.orch.isActiveTurnRunning(w.id), 'the reply to the end')
    }
    /** Stopped, and told so by Mousse with the next prompt. */
    const told = async (): Promise<Started> => {
      const w = await start()
      await w.d.orch.stopThread(w.id, 'user')
      expect(await next(w.d, w.id)).toContain(line('was stopped before it finished', w.output))
      return w
    }

    it('Undo of the turn that told it: the next prompt tells it again, once', async () => {
      const w = await told()
      undo(w)
      expect(await next(w.d, w.id)).toContain(line('was stopped before it finished', w.output))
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
      const w = await start()
      await w.d.orch.stopThread(w.id, 'user')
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
    w.d.orch.setSecrets({ tools: {} as never, masker: () => (text) => text.replaceAll('npm test', '[secret]') })
    const prompt = await next(w.d, w.id)
    expect(prompt).toContain('- [secret]: was stopped before it finished')
    expect(prompt).not.toContain('npm test')
  })
})
