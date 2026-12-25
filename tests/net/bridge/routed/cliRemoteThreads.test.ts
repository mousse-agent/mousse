/**
 * Issue #2202 slice 8: `mousse-cli` commands that take a thread work for a thread on another computer
 * (`<computer id>:<thread id>`). Two real daemons linked by Bridge; the command runs as it does from a terminal, its
 * daemon connection a `cli` connection of the caller, so each call goes through the caller's router and the owner's
 * checks. The owner's worker runs a scripted turn body without starting a provider.
 *
 * Inputs listed before the cases:
 * - a one-shot message: the turn there replies; the computer runs a Mousse without `runs.wait`; a steer of the turn there;
 * - the command line's thread list: asked with the other computers (the interactive `/threads`) and without (`-c` and
 *   "the open thread" still pick one of this computer's);
 * - answering an approval there by `--thread`;
 * - a workflow with a thread of another computer.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../../../src/cli/parseArgs'
import { openMms } from '../../../../src/cli/mmsContext'
import { runChat } from '../../../../src/cli/commands/chat'
import { readRunResultText, REMOTE_SEND_RESULT_MAX_CHARS } from '../../../../src/mms/run/delegation/hold'
import { cleanupAll, linked, scriptTurns } from './routerFixture'

vi.mock('../../../../src/cli/mmsContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/cli/mmsContext')>()),
  openMms: vi.fn(),
  closeMmsContext: vi.fn(async () => undefined)
}))
// A one-shot command: nothing is piped, and the terminal is not interactive.
vi.mock('../../../../src/cli/parseArgs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/cli/parseArgs')>()),
  readStdinIfPiped: vi.fn(async () => ''),
  isInteractiveStdin: vi.fn(() => false)
}))

let t: Awaited<ReturnType<typeof linked>>
const prompts: string[] = []
let seq = 0

beforeAll(async () => {
  t = await linked({ startDaemons: true })
  scriptTurns(t.owner, ({ prompt }) => {
    prompts.push(prompt)
    return 'Done.'
  })
}, 120_000)
afterAll(cleanupAll)

beforeEach(() => {
  vi.restoreAllMocks()
  prompts.length = 0
  process.exitCode = undefined
  const cli = t.connection(`cli-${++seq}`, 'cli')
  vi.mocked(openMms).mockResolvedValue({
    homeDir: '',
    client: { request: (method: string, params?: unknown) => t.dispatch(method, params ?? {}, cli) } as never
  })
})

/** What the command prints, on stdout and stderr. */
function captured() {
  const out: string[] = []
  const err: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => (out.push(String(chunk)), true)) as never)
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => (err.push(String(chunk)), true)) as never)
  return { out: () => out.join(''), err: () => err.join('') }
}

describe('a one-shot message to a thread on another computer', () => {
  // The owner's run engine is driven directly: these daemons' stood-in turns never reach the terminal write.
  it('keeps the reply there of a send from here, so a wait from here reads it; a person\'s turn there keeps none', async () => {
    const engine = t.owner.runEngine
    const ended = async (threadId: string, options: { sentFrom?: string }, text: string): Promise<string> => {
      const sent = await engine.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: `kept-${++seq}`, source: 'gui', ...options } as never)
      if (sent.status !== 'accepted') throw new Error('not accepted')
      engine.markStarting(sent.runId)
      engine.markRunning(sent.runId)
      engine.markTerminal(sent.runId, 'completed', undefined, { resultText: text })
      return sent.runId
    }
    const thread = t.thread()
    const fromHere = await ended(thread.id, { sentFrom: t.callerNode }, 'Deployed to staging.')
    expect(readRunResultText(engine.store, thread.id, fromHere)).toBe('Deployed to staging.')
    const waited = await t.dispatch('runs.wait', { threadId: t.qualified(thread.id), runId: fromHere, timeoutMs: 1_000 }, t.connection('cli-wait', 'cli'))
    expect(waited).toMatchObject({ status: 'finished', resultText: 'Deployed to staging.' })
    // A long reply is kept only in part, enough for a reader here to see it was cut.
    const long = await ended(thread.id, { sentFrom: t.callerNode }, 'x'.repeat(20_000))
    expect(readRunResultText(engine.store, thread.id, long)).toHaveLength(REMOTE_SEND_RESULT_MAX_CHARS)
    // A message a person sends on that computer itself: its text stays in its transcript only.
    const local = await ended(thread.id, {}, 'A local answer.')
    expect(readRunResultText(engine.store, thread.id, local)).toBeUndefined()
  }, 120_000)

  it('to a computer without runs.wait, is sent and says to update that computer to see the reply here', async () => {
    const thread = t.thread()
    const client = t.client()
    const real = client.versions.bind(client)
    vi.spyOn(client, 'versions').mockImplementation(async (node, session) => {
      const { 'runs.wait': _wait, ...versions } = (await real(node, session)) ?? {}
      return versions
    })
    const io = captured()
    await runChat(parseArgs(['-p', '--session', t.qualified(thread.id), 'Hello there.']))
    await vi.waitFor(() => expect(prompts).toContain('Hello there.'))
    expect(io.err()).toMatch(/^Sent\. Update Mousse on .+ to see its reply here\.\n$/)
    expect(process.exitCode).toBeUndefined()
  }, 120_000)
})
