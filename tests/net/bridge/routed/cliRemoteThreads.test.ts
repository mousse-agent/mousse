/**
 * Issue #2202 slice 8: `mousse-cli` commands that take a thread work for a thread on another computer
 * (`<computer id>:<thread id>`). Two real daemons linked by Bridge; the command runs as it does from a terminal, its
 * daemon connection a `cli` connection of the caller, so each call goes through the caller's router and the owner's
 * checks. The owner's turns are stood in for (no provider runs). These daemons run no effect worker, so the owner
 * answers a send when its turn ends; the wait for a reply after an early answer is `tests/cliRemoteReply.test.ts`.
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
import { runApprovals } from '../../../../src/cli/commands/approvals'
import { prepareWorkflowCommand } from '../../../../src/cli/commands/workflow'
import { cleanupAll, linked } from './routerFixture'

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

type Loose = Record<string, any>
let t: Awaited<ReturnType<typeof linked>>
/** What the owner's turns were handed, and what the next one replies. */
let turns: unknown[] = []
let reply = ''
let seq = 0

beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)

beforeEach(() => {
  vi.restoreAllMocks()
  turns = []
  reply = ''
  process.exitCode = undefined
  const cli = t.connection(`cli-${++seq}`, 'cli')
  vi.mocked(openMms).mockResolvedValue({
    homeDir: '',
    client: { request: (method: string, params?: unknown) => t.dispatch(method, params ?? {}, cli) } as never
  })
  const open = (input: unknown): Promise<unknown> => {
    turns.push(input)
    return Promise.resolve({ message: reply, actions: [] })
  }
  vi.spyOn(t.owner.orchestrator as unknown as Loose, 'startTurn').mockImplementation(((_session: unknown, request: Loose) => open(request.input)) as never)
  vi.spyOn(t.owner.orchestrator as unknown as Loose, 'runTurnOnSession').mockImplementation(((_session: unknown, input: unknown) => open(input)) as never)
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
  it('runs there and prints the reply', async () => {
    const thread = t.thread()
    reply = 'All 12 tests pass.'
    const io = captured()
    await runChat(parseArgs(['-p', '--session', t.qualified(thread.id), 'Run the tests.']))
    expect(JSON.stringify(turns)).toContain('Run the tests.')
    expect(io.out()).toBe('All 12 tests pass.\n')
    expect(process.exitCode).toBeUndefined()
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
    expect(JSON.stringify(turns)).toContain('Hello there.')
    expect(io.err()).toMatch(/^Sent\. Update Mousse on .+ to see its reply here\.\n$/)
    expect(process.exitCode).toBeUndefined()
  }, 120_000)

  it('/steer reaches the turn there', async () => {
    const thread = t.thread()
    const steer = vi.spyOn(t.owner.orchestrator, 'steerThreadOrEnqueueExternal').mockReturnValue({ steered: true, queued: false } as never)
    const io = captured()
    await runChat(parseArgs(['-p', '--session', t.qualified(thread.id), '/steer', 'Use the staging server.']))
    expect(steer).toHaveBeenCalledWith(thread.id, 'Use the staging server.', expect.anything())
    expect(io.out()).toBe('Steer accepted: Use the staging server.\n')
  }, 120_000)
})

describe('the command line\'s thread list', () => {
  it('has the other computers\' threads by their qualified ids only when it asks for them', async () => {
    const theirs = t.thread('Theirs')
    const mine = t.caller.threads.createThread('Mine')
    await t.caller.bridge.lists.reconcile()
    const cli = t.connection('cli-list', 'cli')
    await vi.waitFor(async () => {
      const listed = await t.dispatch('threads.list', { otherComputers: true }, cli)
      expect(listed.threads.map((row: Loose) => row.id)).toEqual(expect.arrayContaining([mine.id, t.qualified(theirs.id)]))
    }, { timeout: 20_000 })
    // `-c` and "the one open thread" read the list without asking: they pick one of this computer's.
    const plain = await t.dispatch('threads.list', {}, cli)
    expect(plain.threads.map((row: Loose) => row.id)).toContain(mine.id)
    expect(plain.threads.some((row: Loose) => row.node)).toBe(false)
  }, 120_000)
})

describe('approvals of a thread on another computer', () => {
  it('approvals answer --thread answers the request there, as a person on this computer', async () => {
    const thread = t.thread()
    vi.spyOn(t.owner.questions, 'getRequest').mockReturnValue({ threadId: thread.id } as never)
    vi.spyOn(t.owner.questions, 'getPending').mockReturnValue(undefined as never)
    const settle = vi.spyOn(t.owner.questions, 'settle').mockReturnValue({ ok: true } as never)
    const io = captured()
    await runApprovals(parseArgs(['approvals', 'answer', 'ask-1', 'allow', '--thread', t.qualified(thread.id)]))
    expect(settle).toHaveBeenCalledWith('ask-1', expect.objectContaining({ permission: 'allow' }), expect.objectContaining({ kind: 'user', via: 'bridge', node: t.callerNode }))
    expect(io.err()).toBe('')
  }, 120_000)
})

describe('workflows', () => {
  it('refuse a thread of another computer, before connecting', async () => {
    await expect(prepareWorkflowCommand(parseArgs(['workflow', 'run', 'review', '--session', t.qualified('abc')]))).rejects.toThrow(
      'Workflows run on the computer they are started on'
    )
  })
})
