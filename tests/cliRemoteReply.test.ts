/**
 * A one-shot `mousse-cli --session <computer id>:<thread id> -p "…"` when the computer that runs the thread answers the
 * send as soon as the turn starts there (as a daemon with its effect worker does): the command waits for the turn there
 * (`runs.wait`) and prints its reply. The daemon is a fake that answers like the real one; the routed calls themselves are
 * `tests/net/bridge/routed/cliRemoteThreads.test.ts`.
 *
 * Inputs: the wait answers finished (with a reply, a cut reply, none), timeout (asked again), needs_input (said once,
 * asked again), idle; the run failed there; the computer has no `runs.wait`; a thread of this computer (never waits);
 * a queued message (never waits).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../src/cli/parseArgs'
import { openMms } from '../src/cli/mmsContext'
import { runChat } from '../src/cli/commands/chat'
import { waitForRemoteReply } from '../src/cli/remoteReply'

vi.mock('../src/cli/mmsContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/cli/mmsContext')>()),
  openMms: vi.fn(),
  closeMmsContext: vi.fn(async () => undefined)
}))
vi.mock('../src/cli/parseArgs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/cli/parseArgs')>()),
  readStdinIfPiped: vi.fn(async () => ''),
  isInteractiveStdin: vi.fn(() => false)
}))

const REMOTE = 'nod_0y6zn1atms1ah34pk7zyazghm8:7e5e322a-51eb-46cf-ab40-44ea1209cb65'
const LOCAL = '7e5e322a-51eb-46cf-ab40-44ea1209cb65'

/** A daemon that answers a send early (or as `sent` says) and each wait with the next of `waits`. */
function fakeDaemon(waits: unknown[], sent: Record<string, unknown> = { message: '', actions: [], runId: 'run-1' }) {
  const calls: Array<{ method: string; params: any }> = []
  const request = vi.fn(async (method: string, params?: any) => {
    calls.push({ method, params })
    if (method === 'orchestrator.send') return sent
    if (method === 'runs.wait') {
      const next = waits.shift()
      if (next instanceof Error) throw next
      if (!next) throw new Error('waited once too often')
      return next
    }
    if (method === 'thread.snapshot') return {}
    if (method === 'orchestrator.abort') return { ok: true }
    throw new Error(`unexpected ${method}`)
  })
  return { request, calls }
}

function captured() {
  const out: string[] = []
  const err: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => (out.push(String(chunk)), true)) as never)
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => (err.push(String(chunk)), true)) as never)
  return { out: () => out.join(''), err: () => err.join('') }
}

const run = async (daemon: ReturnType<typeof fakeDaemon>, ...argv: string[]) => {
  vi.mocked(openMms).mockResolvedValue({ homeDir: '', client: { request: daemon.request } as never })
  await runChat(parseArgs(argv))
}

beforeEach(() => {
  process.exitCode = undefined
})
afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
})

describe('a one-shot message to a thread on another computer that answers early', () => {
  it('waits for the turn there, asking again after a timeout, and prints its reply', async () => {
    const daemon = fakeDaemon([{ status: 'timeout' }, { status: 'finished', run: { runId: 'run-1', status: 'completed' }, resultText: 'All 12 tests pass.' }])
    const io = captured()
    await run(daemon, '-p', '--session', REMOTE, 'Run the tests.')
    expect(daemon.calls.filter((call) => call.method === 'runs.wait').map((call) => call.params)).toEqual([
      { threadId: REMOTE, runId: 'run-1', timeoutMs: 40_000 },
      { threadId: REMOTE, runId: 'run-1', timeoutMs: 40_000 }
    ])
    // That computer loads the thread; it is not read here first.
    expect(daemon.calls.some((call) => call.method === 'thread.snapshot')).toBe(false)
    expect(io.out()).toBe('All 12 tests pass.\n')
    expect(process.exitCode).toBeUndefined()
  })

  it('prints the reply in JSON', async () => {
    const daemon = fakeDaemon([{ status: 'finished', run: { runId: 'run-1', status: 'completed' }, resultText: 'Done.' }])
    const io = captured()
    await run(daemon, '--json', '-p', '--session', REMOTE, 'Go.')
    expect(JSON.parse(io.out())).toMatchObject({ message: 'Done.', threadId: REMOTE, source: 'cli' })
  })

  it('says when the reply was cut', async () => {
    const daemon = fakeDaemon([{ status: 'finished', run: { runId: 'run-1', status: 'completed' }, resultText: 'x'.repeat(4_000), resultChars: 9_000 }])
    const io = captured()
    await run(daemon, '-p', '--session', REMOTE, 'Write a lot.')
    expect(io.out()).toBe(`${'x'.repeat(4_000)}\n`)
    expect(io.err()).toContain('The reply is longer than this')
  })

  it('exits non-zero with the error when the turn failed there', async () => {
    const daemon = fakeDaemon([{ status: 'finished', run: { runId: 'run-1', status: 'failed', error: 'The provider is down.' } }])
    const io = captured()
    await run(daemon, '-p', '--session', REMOTE, 'Build it.')
    expect(io.err()).toBe('Error: The provider is down.\n')
    expect(process.exitCode).toBe(2)
  })

  it('says it was sent when that computer cannot be waited on, and exits zero', async () => {
    const outdated = Object.assign(new Error('Update Mousse on Laptop to do this.'), { code: 'computer_outdated', details: { name: 'Laptop', method: 'runs.wait' } })
    const daemon = fakeDaemon([outdated])
    const io = captured()
    await run(daemon, '-p', '--session', REMOTE, 'Hello.')
    expect(io.err()).toBe('Sent. Update Mousse on Laptop to see its reply here.\n')
    expect(process.exitCode).toBeUndefined()
  })

  it('Ctrl+C while it waits stops the run the message started, not the whole thread', async () => {
    const daemon = fakeDaemon([])
    daemon.request.mockImplementation(async (method: string, params?: any) => {
      daemon.calls.push({ method, params })
      if (method === 'orchestrator.send') return { message: '', actions: [], runId: 'run-1' }
      if (method === 'orchestrator.abort') return { ok: true }
      // The person presses Ctrl+C while the turn runs there; the turn then ends interrupted.
      process.emit('SIGINT')
      await new Promise((resolve) => setTimeout(resolve, 0))
      return { status: 'finished', run: { runId: 'run-1', status: 'interrupted' } }
    })
    captured()
    await run(daemon, '-p', '--session', REMOTE, 'Build it.')
    expect(daemon.calls.find((call) => call.method === 'orchestrator.abort')?.params).toEqual({ threadId: REMOTE, runId: 'run-1' })
  })

  it('says the message was accepted, with its ids, when the reply cannot be read, and exits 3', async () => {
    const daemon = fakeDaemon([Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' })])
    const io = captured()
    await run(daemon, '-p', '--session', REMOTE, '--request-id', '0b0e7c1e-3c55-4a8f-9a0d-6f3f1d2c4b5a', 'Ship it.')
    expect(io.err()).toContain('Sent: the message was accepted there (request 0b0e7c1e-3c55-4a8f-9a0d-6f3f1d2c4b5a, run run-1)')
    expect(io.err()).toContain('Laptop is offline.')
    expect(io.err()).toContain('--request-id 0b0e7c1e-3c55-4a8f-9a0d-6f3f1d2c4b5a')
    expect(process.exitCode).toBe(3)
  })

  it('never waits for a thread of this computer, or for a message that was queued', async () => {
    const local = fakeDaemon([], { message: 'Here.', actions: [], runId: 'run-1' })
    captured()
    await run(local, '-p', '--session', LOCAL, 'Hi.')
    const queued = fakeDaemon([], { message: '', actions: [], queued: true, runId: 'run-2' })
    await run(queued, '-p', '--session', REMOTE, 'Later.')
    expect([...local.calls, ...queued.calls].some((call) => call.method === 'runs.wait')).toBe(false)
  })
})

describe('waitForRemoteReply', () => {
  it('says once that the turn waits for an answer there, and keeps waiting', async () => {
    const daemon = fakeDaemon([
      { status: 'needs_input', needsInput: { requests: 1 } },
      { status: 'needs_input', needsInput: { requests: 1 } },
      { status: 'finished', run: { runId: 'run-1', status: 'completed' }, resultText: 'Deployed.' }
    ])
    const note = vi.fn()
    expect(await waitForRemoteReply(daemon, REMOTE, 'run-1', { note, pauseMs: 1 })).toEqual({ text: 'Deployed.' })
    expect(note).toHaveBeenCalledTimes(1)
    expect(note.mock.calls[0]![0]).toContain(`mousse-cli approvals list --thread ${REMOTE}`)
  })

  it('ends with nothing when there is nothing to wait for', async () => {
    expect(await waitForRemoteReply(fakeDaemon([{ status: 'idle' }]), REMOTE, 'run-1', { note: vi.fn() })).toEqual({})
  })
})
