/**
 * Issue #2202, slice 8: `terminal_read` with `threadId` naming a thread on another computer reads that thread's
 * terminals there, over two real daemons linked by Bridge. The caller's agent calls the tool through the app-tool
 * registry over the caller orchestrator's own host, so a call goes through the handler's branch, the reach check, the
 * routed `pty.agentRead`, the owner's terminal switch and the owner's own read of its terminals and secrets.
 *
 * Inputs listed before the cases:
 * - what is read there: a person's thread with a terminal that printed lines (one a secret of that computer's store),
 *   the page before a given line, a terminal id the thread does not have;
 * - who asks: an ordinary thread; a private thread; a personal bot is covered by `botThreadTools` (same branch);
 * - which thread: a qualified id there; the caller's own thread qualified with this computer, read here; a computer that
 *   is not one of the user's;
 * - what that computer allows: its terminal switch off for this device; that computer offline; a computer too old for
 *   the read.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { qualifyId } from '../../../../src/shared/threadRef'
import { PROJECT_SHELL_AGENT_ID } from '../../../../src/shared/types'
import type { RemoteComputersPort } from '../../../../src/mms/protocol/remoteComputersPort'
import type { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
import type { AppToolHost } from '../../../../src/mms/run/mcp/appTools'
import { appToolRegistry, appTurn, refusalOf } from '../../../run/appToolsFixture'
import { cleanups, cleanupAll, linked } from './routerFixture'
import { fakeShells, type Spawned } from './terminalFixture'

type Loose = Record<string, any>
const TOKEN = 'tok_owner_5b4a3210fedc'
let t: Awaited<ReturnType<typeof linked>>
let policy: SqliteNodePolicy
let shells: Spawned[]
let seq = 0

const portOf = (): RemoteComputersPort => (t.caller.orchestrator as unknown as { remoteComputers: RemoteComputersPort }).remoteComputers
const nameOf = (): string => portOf().computers()!.find((entry) => entry.node === t.node)!.name

beforeAll(async () => {
  t = await linked()
  policy = (t.insideOwner.routes as unknown as { options: { policy: SqliteNodePolicy } }).options.policy
  policy.set(t.callerNode, { work: true, terminal: true })
  shells = fakeShells(t.owner.ptyManager, cleanups)
  // The owner's own secret store hides its keys (the orchestrator's store masker); this computer knows none of them.
  ;(t.owner.orchestrator as unknown as { storeMasker: (threadId: string) => (text: string) => string }).storeMasker = () => (text) => text.split(TOKEN).join('[secret DEPLOY_TOKEN]')
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
  policy.set(t.callerNode, { work: true, terminal: true })
})

/** A thread on the caller with a live run, and its agent's `terminal_read`. */
async function caller(options: { localOnly?: boolean } = {}) {
  const thread = t.caller.threads.createThread(`Caller ${++seq}`, undefined, undefined, { permissionMode: 'auto', ...(options.localOnly ? { localOnly: true } : {}) } as never)
  const sent = await t.caller.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: `caller-send-${seq}`, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('caller run not accepted')
  t.caller.runEngine.markStarting(sent.runId)
  t.caller.runEngine.markRunning(sent.runId)
  const host = (t.caller.orchestrator as unknown as { mcpToolHost(): AppToolHost }).mcpToolHost()
  const { registry, turns, request } = appToolRegistry(t.caller.runEngine, host)
  turns.register(appTurn({ threadId: thread.id, runId: sent.runId }))
  const read = async (args: Record<string, unknown>): Promise<{ isError?: boolean; body: Loose; text: string }> => {
    const out = await registry.call('terminal_read', args, request({ threadId: thread.id, runId: sent.runId }))
    const refusal = refusalOf(out)
    if (refusal) return { isError: true, body: { ...refusal.details, message: refusal.message }, text: refusal.message }
    let body: Loose = {}
    try {
      body = JSON.parse(out.text)
    } catch {
      // A refusal in words.
    }
    return { ...(out.isError ? { isError: true } : {}), body, text: out.text }
  }
  return { thread, read }
}

/** A thread a person on the owner started, with a terminal in its panel that printed `lines`. */
function personThreadWithTerminal(lines: string[]) {
  const thread = t.owner.threads.createThread(`Person ${++seq}`, undefined, undefined, { started: true } as never)
  const ptyId = t.owner.ptyManager.create(`${PROJECT_SHELL_AGENT_ID}:tab-${seq}`, process.cwd(), undefined, { threadId: thread.id })
  shells.at(-1)!.pty.say(lines.map((line) => `${line}\r\n`).join(''))
  return { thread, ptyId, id: t.qualified(thread.id) }
}

describe('terminal_read on a thread of another computer (#2202)', () => {
  it('reads its terminals there, with that computer\'s secrets hidden there, and pages back', async () => {
    const { read } = await caller()
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const { ptyId, id } = personThreadWithTerminal([...lines, `deploying with ${TOKEN}`, 'npm ERR! build failed'])

    const out = await read({ threadId: id, lines: 5 })
    expect(out.isError, out.text).toBeUndefined()
    expect(out.body).toMatchObject({ threadId: id, computer: nameOf() })
    expect(out.body.terminals).toEqual([expect.objectContaining({ terminalId: ptyId, status: 'running' })])
    expect(out.body.output.text).toContain('npm ERR! build failed')
    expect(out.body.output.text).toContain('[secret DEPLOY_TOKEN]')
    expect(out.text).not.toContain(TOKEN)
    // Read further back: the page names the thread by the id this computer knows it by.
    expect(out.body.output.readMore).toMatchObject({ tool: 'terminal_read', args: { threadId: id, terminalId: ptyId } })
    const back = await read(out.body.output.readMore.args)
    expect(back.isError, back.text).toBeUndefined()
    expect(back.body.output.text).toContain('line 27')
    expect(back.body.output.text).not.toContain('npm ERR!')
  }, 120_000)

  it('sends nothing while that computer can\'t read its own secret store, and reads again once it can', async () => {
    const { read } = await caller()
    const { id } = personThreadWithTerminal([`exported ${TOKEN}`, 'deploy output'])
    const store = join((t.owner as unknown as { secretVault: { options: { profileRoot: string } } }).secretVault.options.profileRoot, 'secrets', 'refs.json')
    mkdirSync(dirname(store), { recursive: true })
    writeFileSync(store, '{ not json')
    try {
      const out = await read({ threadId: id })
      expect(out).toMatchObject({ isError: true, body: { code: 'secrets_unreadable', computer: nameOf() } })
      expect(out.text).toContain(`${nameOf()} can't check its saved secrets right now`)
      expect(out.text).not.toContain('deploy output')
      expect(out.text).not.toContain(TOKEN)
    } finally {
      rmSync(store, { force: true })
    }
    const again = await read({ threadId: id })
    expect(again.isError, again.text).toBeUndefined()
    expect(again.body.output.text).toContain('deploy output')
  }, 120_000)

  it('a terminal id the thread there does not have is refused with the ones it has', async () => {
    const { read } = await caller()
    const { ptyId, id } = personThreadWithTerminal(['ready'])
    const out = await read({ threadId: id, terminalId: 'pty-not-there' })
    expect(out.isError).toBe(true)
    expect(out.text).toContain(ptyId)
    expect(out.text).not.toContain('ready')
  }, 120_000)

  it('the caller\'s own thread qualified with this computer is read here, asking no computer', async () => {
    const { thread, read } = await caller()
    const self = (t.caller.net.runtime().identity.self()!.node) as string
    const calls = vi.spyOn(portOf(), 'call')
    const out = await read({ threadId: qualifyId(self, thread.id) })
    expect(out.isError, out.text).toBeUndefined()
    expect(out.body).toMatchObject({ threadId: thread.id, terminals: [] })
    expect(calls).not.toHaveBeenCalled()
  }, 120_000)

  it('a private caller and a computer that is not one of the user\'s are refused, and nothing is asked', async () => {
    const { id } = personThreadWithTerminal(['hello'])
    const calls = vi.spyOn(portOf(), 'call')
    const secret = await caller({ localOnly: true })
    expect((await secret.read({ threadId: id })).body).toMatchObject({ code: 'private_thread' })
    const { read } = await caller()
    expect((await read({ threadId: qualifyId('nod_99999999999999999999999999', 'thread-x') })).body).toMatchObject({ code: 'unknown_computer' })
    expect(calls).not.toHaveBeenCalled()
  }, 120_000)

  it('follows that computer\'s terminal switch for this device, names it offline, and asks an old one to update', async () => {
    const { read } = await caller()
    const { id } = personThreadWithTerminal(['secret build output'])
    policy.set(t.callerNode, { work: true, terminal: false })
    const denied = await read({ threadId: id })
    expect(denied).toMatchObject({ isError: true, body: { computer: nameOf() } })
    expect(denied.text).not.toContain('secret build output')
    policy.set(t.callerNode, { work: true, terminal: true })

    const status = t.statusIs('offline')
    try {
      expect((await read({ threadId: id })).body).toMatchObject({ code: 'computer_offline', computer: nameOf() })
    } finally {
      status.restore()
    }

    // An owner from before the read: it does not advertise the row.
    const client = t.client()
    const realVersions = client.versions.bind(client)
    vi.spyOn(client, 'versions').mockImplementation(async (node, session) => {
      const { 'pty.agentRead': _new, ...older } = (await realVersions(node, session)) ?? {}
      return older
    })
    const old = await read({ threadId: id })
    expect(old).toMatchObject({ isError: true, body: { code: 'computer_outdated', computer: nameOf() } })
    expect(old.text).toMatch(/^Update Mousse on /)
  }, 120_000)
})
