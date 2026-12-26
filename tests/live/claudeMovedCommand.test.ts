/**
 * Live check: a command that went on in the background while the agent waited for it, on the real Claude Code, which does
 * this itself at a command's time limit (`timeout` of the Bash call). The command is never touched (one process, started
 * once), its whole output and its exit code reach the agent and its row, and the reply stays open for it: the agent
 * answers its end there, and a person's message goes in meanwhile. A Stop ends it while the agent writes and while the
 * reply only waits. Where Claude Code cannot tell its agent any more (Stop, a crash), the next prompt does. The real
 * `claude` runs through the Agent SDK under a real orchestrator, run engine and Claude driver, with a throwaway
 * `CLAUDE_CONFIG_DIR`, against a fake Messages endpoint in this process (fake key, no sign-in). Runs only with
 * MOUSSE_LIVE_CLAUDE=1; MOUSSE_CLAUDE_BINARY may name the executable (default: the Agent SDK's own).
 */
import { createServer, type Server, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { claudeCodeDriver } from '../../src/mms/harness/drivers/claudeCode'
import { withBuiltInAgents } from '../../src/mms/run/testkit/harness'
import { CLAUDE, phase6Daemon, waitFor } from '../run/phase6Fixture'

const live = process.env.MOUSSE_LIVE_CLAUDE === '1'
const binary = process.env.MOUSSE_CLAUDE_BINARY ||
  join(process.cwd(), 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === 'win32' ? 'claude.exe' : 'claude')

type Block = { type: string; text?: string; content?: unknown }
type Message = { role: string; content: string | Block[] }
const textOf = (message: Message): string => (typeof message.content === 'string' ? message.content : message.content.map((block) => block.text ?? (typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''))).join('\n'))

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// The command is a POSIX shell's.
describe.skipIf(!live || !existsSync(binary) || process.platform === 'win32')('a command moved to the background on the real Claude Code', () => {
  let root: string
  let server: Server
  let port = 0
  let label = ''
  let command = ''
  /** The request whose answer goes on for a long time (the first is 1). */
  let longAnswer = 0
  /** That request gets no answer at all. */
  let silent = false
  /** The second request runs another command, which moves too; the answer to the third goes on until both ended. */
  let second = ''
  /** What each request of the thread's own agent held after its first prompt, newest last. */
  const requests: string[] = []
  /** The newest of them, first prompt included. */
  let whole = ''
  const open = new Set<ServerResponse>()

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-live-moved-')))
    server = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => (raw += chunk))
      req.on('end', () => {
        if (!req.url?.includes('/v1/messages') || req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":1}'); return }
        const body = JSON.parse(raw) as { model: string; messages: Message[]; tools?: unknown[] }
        const texts = body.messages.map(textOf)
        const prompt = texts.findIndex((text) => text.includes(`start ${label}`))
        const main = Boolean(body.tools?.length) && prompt !== -1
        if (main) requests.push(texts.slice(prompt + 1).join('\n'))
        if (main) whole = texts.join('\n')
        open.add(res)
        res.on('close', () => open.delete(res))
        if (main && silent && requests.length === longAnswer) return
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (type: string, data: object) => { if (!res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`) }
        const end = (stop: string) => {
          send('content_block_stop', { index: 0 })
          send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } })
          send('message_stop', {})
          res.end()
        }
        send('message_start', { message: { id: `m${Date.now()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
        const run = !main ? '' : requests.length === 1 ? command : requests.length === 2 ? second : ''
        if (run) {
          send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${label}${requests.length === 2 ? '_2' : ''}`, name: 'Bash', input: {} } })
          send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: run, description: 'Run the tests', timeout: 2_000 }) } })
          return end('tool_use')
        }
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: main ? `Reply ${requests.length}` : 'ok' } })
        if (!main || requests.length !== (second ? 3 : longAnswer)) return end('end_turn')
        if (second) setTimeout(() => { clearInterval(words); end('end_turn') }, 6_000)
        const words = setInterval(() => {
          if (res.destroyed) return clearInterval(words)
          send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '.' } })
        }, 200)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    port = (server.address() as { port: number }).port
  }, 30_000)

  afterAll(() => {
    for (const res of open) res.destroy()
    server?.close()
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  const stops: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
    vi.unstubAllEnvs()
  })

  /** A thread whose command ran past its limit: Claude Code moved it, and its reply waits for it (or is still written). */
  async function moved(name: string, options: { seconds: number; longAnswer?: number; silent?: boolean; two?: boolean }) {
    label = name
    longAnswer = options.longAnswer ?? 0
    silent = options.silent === true
    requests.length = 0
    const home = join(root, name)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    // Each start of the command writes a line: its own process and the Claude Code process that runs it.
    const started = join(home, 'started')
    command = `echo "$$ $PPID" >> '${started}'; echo first line; sleep ${options.seconds}; echo last line; (exit 3)`
    second = options.two ? 'sleep 4; (exit 4)' : ''
    vi.stubEnv('MOUSSE_HOME', home)
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude-config'))
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: join(home, 'claude-config'), ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-ant-api03-live-moved', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
    delete env.ANTHROPIC_AUTH_TOKEN
    delete env.CLAUDE_CODE_OAUTH_TOKEN
    let service!: ClaudeSubscriptionProviderService
    const instances = withBuiltInAgents()
    instances.setEntry('claude', { driver: 'claude', enabled: true, config: { binaryPath: binary } })
    const d = phase6Daemon(home, [], { drivers: [claudeCodeDriver({ builtIn: () => service })], instances })
    service = new ClaudeSubscriptionProviderService(home, d.questions, {
      launchConfig: () => ({ binaryPath: binary }),
      baseEnv: () => env,
      runAuth: vi.fn(async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }))
    })
    stops.push(async () => service.stop(), d.stop)
    const thread = d.store.createThread(name)
    d.orch.setThreadModelOverride(thread.id, CLAUDE)
    d.store.updateThreadMeta(thread.id, { permissionMode: 'full' })
    let sends = 0
    const send = (text: string) => d.orch.send(text, false, { threadId: thread.id, clientRequestId: `send-${++sends}` })
    /** Sends "next" and returns the request that held it. */
    const next = async (): Promise<string> => {
      const before = requests.length
      await send('next')
      await waitFor(() => requests.length > before && !d.orch.isActiveTurnRunning(thread.id), 'the next reply', 60_000)
      return requests.at(-1)!
    }
    const first = send(`start ${name}`)
    first.catch(() => undefined)
    await waitFor(() => d.engine.movedCommands.get(thread.id, `toolu_${name}`) !== undefined, 'the command to move', 60_000)
    const waits = () => d.orch.getTurnState(thread.id).step?.kind === 'command'
    if (longAnswer !== 2 && !second) await waitFor(waits, 'the reply to wait for the command', 60_000)
    const [pid, claude] = readFileSync(started, 'utf8').trim().split(' ').map(Number) as [number, number]
    const record = d.engine.movedCommands.get(thread.id, `toolu_${name}`)!
    return {
      d, id: thread.id, send, next, waits, done: first, pid, claude, output: record.outputFile!,
      starts: () => readFileSync(started, 'utf8').trim().split('\n').length,
      /** The commands the agent was not told of yet. */
      records: () => Number(d.engine.store.db.statement('SELECT count(*) AS n FROM moved_commands WHERE told_turn IS NULL').get()!.n),
      replies: () => d.orch.getMessages(thread.id).filter((message) => message.role === 'assistant').map((message) => message.content),
      steer: (text: string) => expect(d.orch.steerThreadOrEnqueue(thread.id, text, { starter: 'local', source: 'gui-steer' })).toMatchObject({ steered: true }),
      /** Undo of the last turn, as `actions.undoLatest` does it. */
      undo: () => {
        const messages = d.orch.getMessagesForPersistence(thread.id).filter((message) => message.hiddenBeforeUndo === undefined)
        const turn = messages.at(-1)!.turnId
        d.orch.restoreConversationBoundary(thread.id, d.orch.getMessagesForPersistence(thread.id).findIndex((message) => message.turnId === turn), { headEntryId: null } as never)
      },
      row: () => d.orch.getMessages(thread.id).find((message) => message.activity?.callId === `toolu_${name}`)!.activity as unknown as Record<string, unknown>
    }
  }

  it('runs on untouched, and its whole output and exit code reach the agent and its row', async () => {
    const w = await moved('limit', { seconds: 9 })
    expect(requests[1]).toMatch(/did not complete within its 2s timeout and was moved to the background/)
    expect(alive(w.pid)).toBe(true)
    expect(w.row()).toMatchObject({ status: 'done', summary: 'Running in the background' })
    await w.done
    expect(w.records()).toBe(0)
    expect(w.starts()).toBe(1)
    expect(requests).toHaveLength(3)
    expect(requests[2]).toMatch(/exit code 3/)
    expect(requests[2]).toContain(w.output)
    expect(readFileSync(w.output, 'utf8')).toMatch(/^first line\nlast line\n/)
    // The report can come before the file has the exit code: the row waits for it, a second at most.
    await waitFor(() => w.row().status !== 'done', 'the row to have its end')
    expect(w.row()).toMatchObject({ status: 'failed', exitCode: 3, output: 'first line\nlast line\n' })
    // One reply holds both.
    expect(w.replies()).toEqual(['Reply 2\n\nReply 3'])
    // Claude Code told it: Mousse says nothing more.
    expect(await w.next()).not.toContain('How commands of yours')
  }, 120_000)

  it('a queued message starts its own turn at once, and that reply takes the end; without that turn the next prompt tells it', async () => {
    const w = await moved('queued', { seconds: 12 })
    const at = Date.now()
    expect(await w.send('also the README')).toMatchObject({ queued: true })
    await waitFor(() => requests.length === 3, 'the message to reach the agent', 20_000)
    expect(Date.now() - at).toBeLessThan(5_000)
    expect(requests[2]).toContain('also the README')
    await w.done
    await waitFor(w.waits, 'the next reply to wait', 20_000)
    expect(alive(w.pid)).toBe(true)
    await waitFor(() => !w.d.orch.isActiveTurnRunning(w.id), 'the next reply to end', 60_000)
    expect(requests).toHaveLength(4)
    expect(requests[3]).toMatch(/exit code 3/)
    expect(w.replies()).toEqual(['Reply 2', 'Reply 3\n\nReply 4'])
    expect(w.starts()).toBe(1)
    expect(w.records()).toBe(0)
    // Without the turn that told it, the agent does not know any more.
    w.undo()
    await w.next()
    expect(whole).toContain(`finished with exit code 3. Output: ${w.output}`)
    await w.next()
    // Once in the conversation, not once per prompt.
    expect(whole.split('How commands of yours')).toHaveLength(2)
  }, 120_000)

  it('two commands end while the agent writes: one more answer for both, and the reply ends within seconds', async () => {
    const w = await moved('two', { seconds: 6, two: true })
    await waitFor(() => requests.length === 4, 'the agent to be told', 60_000)
    expect(requests[3]).toMatch(/exit code 3/)
    expect(requests[3]).toMatch(/exit code 4/)
    const at = Date.now()
    await w.done
    expect(Date.now() - at).toBeLessThan(10_000)
    expect(requests).toHaveLength(4)
    // Claude Code names one of them as told. Nothing proves the other, so the next prompt tells it once more.
    expect(w.records()).toBe(1)
    await w.next()
    expect(whole).toContain('How commands of yours')
    expect(w.records()).toBe(0)
  }, 120_000)

  it('a message goes in while the reply waits, and the command runs on to its end in the same reply', async () => {
    const w = await moved('message', { seconds: 12 })
    const at = Date.now()
    w.steer('also the README')
    await waitFor(() => requests.length === 3, 'the message to reach the agent', 20_000)
    expect(Date.now() - at).toBeLessThan(5_000)
    expect(requests[2]).toContain('also the README')
    await waitFor(w.waits, 'the reply to wait again', 20_000)
    expect(alive(w.pid)).toBe(true)
    await w.done
    expect(requests).toHaveLength(4)
    expect(requests[3]).toMatch(/exit code 3/)
    expect(w.starts()).toBe(1)
    expect(w.records()).toBe(0)
  }, 120_000)

  // The message cuts the turn that tells the command's end: the agent has it, so the reply must not wait for that again.
  it.each([['while its answer is written', false], ['before the model answers', true]])('a message cuts the turn that tells the end %s: the next request still holds the end, and the reply ends', async (_name, silent) => {
    const w = await moved(silent ? 'cut-early' : 'cut', { seconds: 6, longAnswer: 3, silent })
    await waitFor(() => requests.length === 3, 'the agent to be told', 60_000)
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    w.steer('also the README')
    await waitFor(() => requests.length === 4, 'the message to reach the agent', 20_000)
    expect(requests[3]).toContain('also the README')
    expect(requests[3]).toMatch(/exit code 3/)
    const at = Date.now()
    await w.done
    expect(Date.now() - at).toBeLessThan(10_000)
    expect(w.records()).toBe(0)
  }, 180_000)

  it.each([['while the reply waits for it', 0], ['while the agent writes', 2]])('Stop %s ends the command, and the next prompt says so', async (_name, longAnswer) => {
    const w = await moved(longAnswer ? 'stop-busy' : 'stop-idle', { seconds: 600, longAnswer })
    expect(alive(w.pid)).toBe(true)
    await w.d.orch.stopThread(w.id, 'user')
    await waitFor(() => !alive(w.pid), 'the command to end', 20_000)
    await waitFor(() => w.row().status === 'interrupted', 'the row to say so')
    const prompt = await w.next()
    expect(prompt).toContain(`was stopped before it finished. Output: ${w.output}`)
    expect(w.starts()).toBe(1)
    expect(w.records()).toBe(0)
  }, 120_000)

  // Claude Code writes a command's exit code to its output file: killed, it leaves none, and nothing may claim one.
  it('Claude Code is killed and the command runs on: the next prompt says its end is unknown and where its whole output is', async () => {
    const w = await moved('killed', { seconds: 9 })
    process.kill(w.claude, 'SIGKILL')
    await waitFor(() => !alive(w.claude), 'Claude Code to end')
    expect(alive(w.pid)).toBe(true)
    await waitFor(() => !alive(w.pid), 'the command to end', 30_000)
    const prompt = await w.next()
    expect(prompt).toContain(`no end was recorded, so it may have been cut off or still run. Output: ${w.output}`)
    expect(w.row()).toMatchObject({ status: 'interrupted', summary: 'No result reported', output: 'first line\nlast line\n' })
    expect(w.starts()).toBe(1)
    expect(w.records()).toBe(0)
  }, 120_000)
})
