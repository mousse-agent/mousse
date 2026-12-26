/**
 * Live check: a person's steer on the real Claude Code. Sent from the composer during a command, it waits for the
 * command's result (the command is never cancelled, so its result is never "The user doesn't want…"), then reaches the
 * model; Send now cuts in at once and stops it; during a long reply, or while the model only thinks, either cuts in
 * at once, and once the model has it nothing says it still waits. Each shows once, and the turn goes on with it to an
 * answer. While Claude Code compacts the thread, steers wait for it with that reason and never cut it; while a request
 * that carries a steer has no answer yet, the steer is taken and no longer waits. The real `claude` runs
 * through the Agent SDK under a real orchestrator, run engine and Claude adapter, with a throwaway `CLAUDE_CONFIG_DIR`,
 * against a fake Messages endpoint in this process (fake key, no sign-in). Runs only with MOUSSE_LIVE_CLAUDE=1;
 * MOUSSE_CLAUDE_BINARY may name the executable (default: the Agent SDK's own).
 *
 * Inputs: the steer's entry (the composer's Steer, a queued message's Send now) x what the turn does when it lands
 * (a foreground Bash that sleeps, the same while the model goes on writing more commands, a reply that streams for a long time, a thought that streams for a long time). The
 * fake model takes 3 s to start answering the steer, as a real one does on a long conversation.
 */
import { createServer, type Server, type ServerResponse } from 'node:http'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { ClaudeSubscriptionAdapter } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { CLAUDE, phase6Daemon, waitFor } from '../run/phase6Fixture'

const live = process.env.MOUSSE_LIVE_CLAUDE === '1'
const binary = process.env.MOUSSE_CLAUDE_BINARY ||
  join(process.cwd(), 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === 'win32' ? 'claude.exe' : 'claude')

type Block = { type: string; text?: string; content?: unknown; tool_use_id?: string; is_error?: boolean }
type Message = { role: string; content: string | Block[] }

const STEER = 'STEER-use-pnpm'
const textOf = (message: Message): string => (typeof message.content === 'string' ? message.content : message.content.map((block) => block.text ?? (typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''))).join('\n'))

describe.skipIf(!live || !existsSync(binary))("a person's steer on the real Claude Code", () => {
  let root: string
  let server: Server
  let port = 0
  /** What the first request of the turn does: run a long command, or write a long reply. */
  let scenario: 'tool' | 'more-tools' | 'reply' | 'thinking' | 'compaction' | 'slow-start' = 'tool'
  /** Requests for a compaction's summary: when each came, and whether Claude Code gave it up. */
  const summaries: Array<{ at: number; cut: boolean }> = []
  /** The case running now: a request from an earlier case's process (a command that ended late) is answered and ignored. */
  let label = ''
  /** Main-loop requests, when they arrived, and whether they carried the steer. */
  const requests: Array<{ at: number; steer: boolean; interruptedTool: boolean; toolText: string }> = []
  const open = new Set<ServerResponse>()

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mousse-live-claude-steer-'))
    server = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => (raw += chunk))
      req.on('end', () => {
        if (!req.url?.includes('/v1/messages') || req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":1}'); return }
        const body = JSON.parse(raw) as { model: string; messages: Message[]; tools?: unknown[]; stream?: boolean }
        // Claude Code 2.1.353 hands a steer taken at a step to the model as a `system` message ("The user sent a new
        // message while you were working").
        const all = body.messages.filter((message) => message.role === 'user' || message.role === 'system').map(textOf).join('\n')
        const steer = all.includes(STEER)
        // Claude Code may send its own text after the tool's result: the call's result is the latest in the conversation.
        const toolResult = body.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === 'tool_result').at(-1)
        const main = Boolean(body.tools?.length) && all.includes(`start ${label}`)
        const toolText = toolResult ? (typeof toolResult.content === 'string' ? toolResult.content : JSON.stringify(toolResult.content ?? '')) : ''
        if (main) requests.push({ at: Date.now(), steer, interruptedTool: Boolean(toolResult?.is_error), toolText })
        const summary = scenario === 'compaction' && /create a detailed summary|detailed summary of the/i.test(textOf(body.messages.at(-1)!))
        open.add(res)
        // A provider that takes a while to say anything: not even the reply's start.
        if (scenario === 'slow-start' && main && steer) {
          setTimeout(() => respond(), 6_000)
          return
        }
        respond()
        function respond(): void {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.on('close', () => open.delete(res))
          // The thread is as good as full after its fourth step (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`): with fewer, Claude
          // Code 2.1.357 finds too little to compact.
          const filling = scenario === 'compaction' && main && !all.includes('SUMMARY')
          const input = filling && requests.length >= 4 ? 190_000 : 1
          const send = (type: string, data: object) => { if (!res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`) }
          const end = (stop: string) => {
            send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { ...(input > 1 ? { input_tokens: input } : {}), output_tokens: 1 } })
            send('message_stop', {})
            res.end()
          }
          send('message_start', { message: { id: `m${Date.now()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: input, output_tokens: 1 } } })
          const text = (words: string) => {
            send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
            send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: words } })
            send('content_block_stop', { index: 0 })
            end('end_turn')
          }
          if (summary) {
            const entry = { at: Date.now(), cut: false }
            summaries.push(entry)
            res.on('close', () => { if (!res.writableEnded) entry.cut = true })
            setTimeout(() => text(`<summary>SUMMARY of start ${label}</summary>`), 8_000)
            return
          }
          if (!main) return text('ok')
          // A real model takes a few seconds to start answering a long conversation: the steer is in by then.
          if (steer) {
            setTimeout(() => text(`ACK ${STEER}`), 3_000)
            return
          }
          if (filling) {
            send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${Date.now()}`, name: 'Bash', input: {} } })
            send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: 'echo done', description: 'Work' }) } })
            send('content_block_stop', { index: 0 })
            return end('tool_use')
          }
          // A model takes a moment to answer a tool's result: a steer released at the result lands while it writes.
          if (toolResult) {
            // Streamed a word at a time, as a model writes: a steer that waits for the model's first words cuts in here.
            send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
            let n = 0
            const words = setInterval(() => {
              if (res.destroyed || ++n > 15) {
                clearInterval(words)
                if (!res.destroyed) { send('content_block_stop', { index: 0 }); end('end_turn') }
                return
              }
              send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: n === 1 ? 'The command finished' : '.' } })
            }, 100)
            return
          }
          if (scenario === 'tool') {
            send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${Date.now()}`, name: 'Bash', input: {} } })
            send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: 'sleep 12 && echo slept', description: 'Wait' }) } })
            send('content_block_stop', { index: 0 })
            return end('tool_use')
          }
          if (scenario === 'more-tools') {
            // One command, then another every second in the same message, as a model that batches its calls writes them.
            const command = (index: number, input: string) => {
              send('content_block_start', { index, content_block: { type: 'tool_use', id: `toolu_${Date.now()}_${index}`, name: 'Bash', input: {} } })
              send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: input, description: 'Work' }) } })
              send('content_block_stop', { index })
            }
            command(0, 'sleep 4 && echo slept')
            let n = 0
            const timer = setInterval(() => {
              if (res.destroyed) return clearInterval(timer)
              command(++n, `sleep 2 && echo more >> more.txt`)
              if (n === 3) { clearInterval(timer); end('tool_use') }
            }, 1_500)
            return
          }
          if (scenario === 'thinking') {
            // The model only thinks, with no tool call and no text yet: a thought every 100 ms for 40 s.
            send('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } })
            let n = 0
            const timer = setInterval(() => {
              if (res.destroyed || ++n > 400) {
                clearInterval(timer)
                if (!res.destroyed) {
                  send('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig' } })
                  send('content_block_stop', { index: 0 })
                  send('content_block_start', { index: 1, content_block: { type: 'text', text: '' } })
                  send('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'done thinking' } })
                  send('content_block_stop', { index: 1 })
                  end('end_turn')
                }
                return
              }
              send('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: `thought${n} ` } })
            }, 100)
            return
          }
          // A long reply: a word every 100 ms for 40 s.
          send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
          let n = 0
          const timer = setInterval(() => {
            if (res.destroyed || ++n > 400) {
              clearInterval(timer)
              if (!res.destroyed) { send('content_block_stop', { index: 0 }); end('end_turn') }
              return
            }
            send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `word${n} ` } })
          }, 100)
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    port = (server.address() as { port: number }).port
  }, 30_000)

  afterAll(() => {
    for (const res of open) res.destroy()
    server?.close()
    // A command a steer stopped may still hold its folder for a moment on Windows.
    try { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* left in the temporary folder */ }
  })

  const stops: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
    vi.unstubAllEnvs()
  })

  async function running(label: string) {
    const home = join(root, label)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    const work = join(home, 'work')
    mkdirSync(work, { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    vi.stubEnv('MOUSSE_HOME', home)
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude-config'))
    let service!: ClaudeSubscriptionProviderService
    const d = phase6Daemon(home, [new ClaudeSubscriptionAdapter(() => service)])
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: join(home, 'claude-config'), ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-ant-api03-live-steer', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
    if (scenario === 'compaction') env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '100000'
    delete env.ANTHROPIC_AUTH_TOKEN
    delete env.CLAUDE_CODE_OAUTH_TOKEN
    service = new ClaudeSubscriptionProviderService(home, d.questions, {
      launchConfig: () => ({ binaryPath: binary }),
      baseEnv: () => env,
      runAuth: vi.fn(async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }))
    })
    stops.push(async () => service.stop())
    stops.push(d.stop)
    const thread = d.store.createThread(label)
    d.orch.setThreadModelOverride(thread.id, CLAUDE)
    d.store.updateThreadMeta(thread.id, { permissionMode: 'full' })
    let sends = 0
    const send = (text: string) => d.orch.send(text, false, { threadId: thread.id, clientRequestId: `send-${++sends}` })
    return { d, thread, send }
  }

  // [entry, what the turn does when the steer lands, how long after it began]. From the composer, a steer during the
  // command waits for its result. With Send now, a command younger than about 3 s has no task Claude Code named yet, so
  // it is stopped with an interrupt; an older one by its task.
  const CASES: Array<['composer' | 'send-now', 'tool' | 'more-tools' | 'reply' | 'thinking', number]> = [
    ['composer', 'more-tools', 1_000],
    ['composer', 'tool', 1_000],
    ['composer', 'tool', 5_000],
    ['send-now', 'tool', 1_000],
    ['send-now', 'tool', 5_000],
    ['composer', 'reply', 3_000],
    ['send-now', 'reply', 3_000],
    ['composer', 'thinking', 3_000]
  ]

  it.each(CASES)('steered from the %s during a long %s, %i ms in: read at once, shown once, and the turn answers it', async (entry, what, after) => {
    scenario = what
    requests.length = 0
    label = `${entry}-${what}-${after}`
    const w = await running(label)
    const first = w.send(`start ${label}`)
    first.catch(() => undefined)
    // The command runs (Claude Code reports it), or the reply is streaming.
    await waitFor(() => requests.length === 1, 'the first request', 60_000)
    await new Promise((resolve) => setTimeout(resolve, after))
    const queueSeen: string[] = []
    // What the Steer block says meanwhile, from the moment the model has the steer.
    const waitsSeen: string[] = []
    const watch = setInterval(() => {
      for (const item of w.d.orch.listQueue(w.thread.id)) queueSeen.push(`${item.state}`)
      const kind = w.d.orch.getTurnState(w.thread.id).steerWait?.reason.kind
      if (kind && requests.some((request) => request.steer)) waitsSeen.push(kind)
    }, 50)
    const steeredAt = Date.now()
    if (entry === 'composer') expect(w.d.orch.steerThreadOrEnqueue(w.thread.id, STEER, { starter: 'local' })).toMatchObject({ steered: true })
    else {
      const queued = await w.send(STEER)
      expect(w.d.orch.promoteQueueItem(w.thread.id, queued.queueItem!.id)).toMatchObject({ ok: true })
      // During a command the steer waits (shown, with Send now); during a reply it is already in.
      if (what === 'tool') {
        await waitFor(() => w.d.orch.getTurnState(w.thread.id).steerWait?.reason.interruptible === true, 'the steer to wait for the command', 10_000)
        const wait = w.d.orch.getTurnState(w.thread.id).steerWait!
        expect(w.d.orch.interruptSteer({ threadId: w.thread.id, runId: wait.runId, waitRev: wait.waitRev })).toMatchObject({ ok: true })
      }
    }
    await waitFor(() => requests.some((request) => request.steer), 'the model to get the steer', 60_000)
    const steered = requests.find((request) => request.steer)!
    const latency = steered.at - steeredAt
    await waitFor(() => !w.d.engine.getActiveRun(w.thread.id), 'the turn to end', 60_000)
    clearInterval(watch)
    const messages = w.d.orch.getMessages(w.thread.id)
    const visible = messages.filter((message: { hidden?: boolean }) => !message.hidden)
    const steerRows = visible.filter((message: { role: string; content: string }) => message.role === 'user' && message.content.includes(STEER))
    const answer = visible.filter((message: { role: string; content: string }) => message.role === 'assistant' && message.content.includes(`ACK ${STEER}`))
    const runs = w.d.engine.store.listRuns(w.thread.id)
    appendFileSync(join(tmpdir(), 'mousse-live-claude-steer.log'), `${new Date().toISOString()} ${entry}/${what}/${after}ms latency=${latency}ms runs=${JSON.stringify(runs.map((run: { status: string; source?: string }) => `${run.source}:${run.status}`))} requests=${JSON.stringify(requests.map((r) => ({ dt: r.at - steeredAt, steer: r.steer, interruptedTool: r.interruptedTool })))} queueStates=${[...new Set(queueSeen)].join(',')} waits=${[...new Set(waitsSeen)].join(',')} steerRows=${steerRows.length} answers=${answer.length}
`)
    expect(queueSeen.filter((state) => state === 'pending')).toEqual([])
    // Once the model has the steer, it is in: nothing says it still waits for the turn's end.
    expect(waitsSeen).toEqual([])
    expect(steerRows).toHaveLength(1)
    expect(answer).toHaveLength(1)
    if (entry === 'composer' && what === 'tool') {
      // It waited for the command, which ran to its end: its own output, never a refusal.
      expect(steered.interruptedTool).toBe(false)
      expect(steered.toolText).toContain('slept')
      expect(latency).toBeLessThan(15_000)
    } else expect(latency).toBeLessThan(5_000)
    if (what === 'more-tools') {
      // The running command ended on its own, and none of the ones the model was still writing ran.
      expect(steered.interruptedTool).toBe(false)
      expect(steered.toolText).toContain('slept')
      expect(readdirSync(root, { recursive: true }).filter((name) => String(name).endsWith('more.txt'))).toEqual([])
    }
    // Send now stopped the command.
    if (entry === 'send-now' && what === 'tool') expect(steered.interruptedTool).toBe(true)
  }, 180_000)

  /** The thread's shown words, in order, without its tool rows. */
  const shownIn = (w: Awaited<ReturnType<typeof running>>): string[] => w.d.orch.getMessages(w.thread.id)
    .filter((message: { hidden?: boolean; kind?: string }) => !message.hidden && (!message.kind || message.kind === 'message' || message.kind === 'context_compaction'))
    .map((message: { content: unknown }) => String(message.content))

  it('steered twice while it compacts: the compaction runs once to its end, the thread says so, and both then go in', async () => {
    scenario = 'compaction'
    requests.length = 0
    summaries.length = 0
    label = 'compaction'
    const w = await running(label)
    w.send(`start ${label}`).catch(() => undefined)
    await waitFor(() => summaries.length === 1, 'the compaction to start', 60_000)
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(w.d.orch.steerThreadOrEnqueue(w.thread.id, `${STEER}-1`, { starter: 'local' })).toMatchObject({ steered: true })
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    expect(w.d.orch.steerThreadOrEnqueue(w.thread.id, `${STEER}-2`, { starter: 'local' })).toMatchObject({ steered: true })
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    const wait = w.d.orch.getTurnState(w.thread.id).steerWait
    const during = shownIn(w)
    await waitFor(() => requests.some((request) => request.steer), 'the model to get the steers', 60_000)
    await waitFor(() => !w.d.engine.getActiveRun(w.thread.id), 'the turn to end', 60_000)
    appendFileSync(join(tmpdir(), 'mousse-live-claude-steer.log'), `${new Date().toISOString()} compaction summaries=${JSON.stringify(summaries)} wait=${JSON.stringify(wait?.reason)} shown=${JSON.stringify(shownIn(w))}\n`)
    expect(summaries.map((entry) => entry.cut)).toEqual([false])
    expect(wait).toMatchObject({ reason: { kind: 'compaction' } })
    expect(wait?.messageIds).toHaveLength(2)
    expect(during).toEqual([`start ${label}`, 'Compacting context…'])
    expect(shownIn(w)).toEqual([`start ${label}`, 'Context compacted', `${STEER}-1`, `${STEER}-2`, `ACK ${STEER}`])
    expect(w.d.orch.listQueue(w.thread.id)).toEqual([])
  }, 180_000)

  it('the request with the steer has no answer yet: it is taken, no longer waits, and is still the queue\'s until the model answers', async () => {
    scenario = 'slow-start'
    requests.length = 0
    label = 'slow-start'
    const w = await running(label)
    w.send(`start ${label}`).catch(() => undefined)
    await waitFor(() => requests.length === 1, 'the first request', 60_000)
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    expect(w.d.orch.steerThreadOrEnqueue(w.thread.id, STEER, { starter: 'local' })).toMatchObject({ steered: true })
    await waitFor(() => requests.some((request) => request.steer), 'the request with the steer', 60_000)
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    const state = w.d.orch.getTurnState(w.thread.id)
    const queued = w.d.orch.listQueue(w.thread.id).map((item) => item.id)
    await waitFor(() => !w.d.engine.getActiveRun(w.thread.id), 'the turn to end', 60_000)
    expect(queued).toHaveLength(1)
    expect(state.steersTaken).toEqual(queued)
    expect(state.steerWait).toBeUndefined()
    expect(shownIn(w).slice(-2)).toEqual([STEER, `ACK ${STEER}`])
  }, 180_000)
})
