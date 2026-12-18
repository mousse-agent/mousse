/**
 * Issue #1160: `thread_create` with `computer`, over two real daemons linked by Bridge. The caller's agent calls the tool
 * through the app-tool registry over the caller orchestrator's own host, so the call goes through the tool handler, the
 * local checks, the launch record and the routed calls, marked as the agent's, to the owner. The owner's turns are stood
 * in for (no provider runs), so what is checked is what each computer records and what a turn would be handed.
 *
 * Inputs listed before the cases:
 * - outcome: launched with a first message, without one, first message refused there, a launch cut after the create;
 * - retries: the same clientRequestId again (after a launch, after a cut), the same key with other arguments;
 * - refusals: the computer offline, not sharing its threads, outdated (no agent mark), not allowed here (switch off, not
 *   ticked) or there (agent reach none), no project for the repository, several checkouts (and choosing one);
 * - no project there: the launcher's thread has none, projectId null from a thread in a project, that computer with no
 *   projects at all, and no project with a new worktree (refused).
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ROUTED_AGENT_METHODS } from '../../../../src/shared/bridge/routed'
import type { BotAuthority, BotThreads } from '../../../../src/shared/bots/personal/authority'
import { OWNER_ASK_REQUEST_PREFIX } from '../../../../src/mms/bots/ownerAsks'
import { qualifyId } from '../../../../src/shared/threadRef'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import type { RemoteComputersPort } from '../../../../src/mms/protocol/remoteComputersPort'
import type { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
import { RemoteThreadLaunches } from '../../../../src/mms/orchestrator/RemoteThreadLaunches'
import type { AppToolHost } from '../../../../src/mms/run/mcp/appTools'
import { appToolRegistry, appTurn } from '../../../run/appToolsFixture'
import { model, snapshot } from '../../../providerSnapshotFixture'
import { cleanups, cleanupAll, linked } from './routerFixture'
import { launchedThreadsOf } from '../../../../src/renderer/components/sideCard/lineageLogic'
import { threadInFilter } from '../../../../src/renderer/lib/threadFilter'
import type { Thread } from '../../../../src/shared/types'
import { computerUseAllowed } from '../../../../src/mms/run/mcp/appTools/computer'
import { withHiddenBots } from '../../../../src/mms/bridge/remote/botReach'
import { HIDDEN_BOT_NAME } from '../../../../src/shared/bots/personal/deviceAccess'
import type { PermissionMode } from '../../../../src/shared/permissionMode'

type Loose = Record<string, any>
let t: Awaited<ReturnType<typeof linked>>
let policy: SqliteNodePolicy
let startTurn: ReturnType<typeof vi.fn>
let repo: { path: string; remote: string }
let ownerProject: string
let ownerCheckout: string
let seq = 0

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim()
const folder = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'remote-create-')))
  cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return path
}
/** A repository with one commit and a remote, and a clone of it (the same repository on another computer). */
function repository(): { path: string; remote: string } {
  const path = folder()
  git(path, 'init', '-q')
  git(path, 'commit', '-q', '--allow-empty', '-m', `root ${Math.random()}`)
  const remote = `https://example.com/acme/${Math.random().toString(36).slice(2)}.git`
  git(path, 'remote', 'add', 'origin', remote)
  return { path, remote }
}
function clone(source: { path: string; remote: string }): string {
  const path = folder()
  git(path, 'clone', '-q', source.path, '.')
  git(path, 'remote', 'set-url', 'origin', source.remote)
  return path
}

const portOf = (): RemoteComputersPort => (t.caller.orchestrator as unknown as { remoteComputers: RemoteComputersPort }).remoteComputers
const launchesOf = (): RemoteThreadLaunches => (t.caller.orchestrator as unknown as { remoteLaunches: RemoteThreadLaunches }).remoteLaunches

beforeAll(async () => {
  t = await linked()
  policy = (t.insideOwner.routes as unknown as { options: { policy: SqliteNodePolicy } }).options.policy
  repo = repository()
  ownerCheckout = clone(repo)
  ownerProject = t.owner.projects.openProject(ownerCheckout).id
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
  policy.set(t.callerNode, { maxPermissionMode: 'accept_edits', agentReach: 'launched' })
  t.caller.orchestrator.setBotThreads(null)
})

/** What the owner's turns are handed is recorded; no turn runs. */
function standInForTurns(target = t.owner): void {
  startTurn = vi.fn().mockResolvedValue({ message: '', actions: [] })
  vi.spyOn(target.orchestrator as unknown as Loose, 'startTurn').mockImplementation(((_session: unknown, request: Loose) =>
    startTurn({ input: request.input, permissionMode: request.permissionMode, agent: request.agent })) as never)
  vi.spyOn(target.orchestrator as unknown as Loose, 'runTurnOnSession').mockImplementation(((_session: unknown, input: Loose, _reuse: boolean, _display: boolean, opts: Loose) =>
    startTurn({ input, permissionMode: opts.permissionMode, agent: opts.agent })) as never)
}

/**
 * A thread on the caller in the repository's project (`project`: another folder; null: no project at all), with a live
 * run in `mode`, and its agent's `thread_create`.
 */
async function caller(options: { mode?: 'auto' | 'full' | 'accept_edits'; project?: string | null } = {}) {
  const project = options.project === null ? undefined : t.caller.projects.openProject(options.project ?? repo.path)
  const thread = t.caller.threads.createThread(`Launcher ${++seq}`, project?.id, project?.path, { permissionMode: options.mode ?? 'auto' } as never)
  const sent = await t.caller.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: `launcher-send-${seq}`, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('launcher run not accepted')
  t.caller.runEngine.markStarting(sent.runId)
  t.caller.runEngine.markRunning(sent.runId)
  // The run's mode, as its turn's binding would record it (no turn runs here).
  vi.spyOn(t.caller.orchestrator, 'runPermissionMode').mockImplementation((id) => (id === sent.runId ? options.mode ?? 'auto' : 'ask'))
  const host = (t.caller.orchestrator as unknown as { mcpToolHost(): AppToolHost }).mcpToolHost()
  const { registry, turns, request } = appToolRegistry(t.caller.runEngine, host)
  turns.register(appTurn({ threadId: thread.id, runId: sent.runId }))
  const create = async (args: Record<string, unknown>): Promise<{ isError?: boolean; body: Loose }> => {
    const out = await registry.call('thread_create', args, request({ threadId: thread.id, runId: sent.runId }))
    return { ...(out.isError ? { isError: true } : {}), body: JSON.parse(out.text) }
  }
  return { thread, runId: sent.runId, create }
}

const launchedBy = (launcherThreadId: string) =>
  t.owner.threads.listAllThreads().filter((thread) => thread.startedFrom?.agent?.thread === launcherThreadId)
const noteOf = (threadId: string) =>
  t.caller.orchestrator.getMessages(threadId).filter((message) => message.role === 'system' && message.launchedThread)

describe('thread_create on another computer (issue #1160)', () => {
  it('starts a thread there, in its copy of the repository, held to the narrowed mode, with the first message as the agent\'s', async () => {
    standInForTurns()
    const { thread, runId, create } = await caller({ mode: 'auto' })
    // Named as computer_list names it.
    const name = portOf().computers()!.find((entry) => entry.node === t.node)!.name
    const out = await create({ computer: name, title: 'Run the Linux tests', firstMessage: 'Run the tests on Linux.', clientRequestId: 'launch-1' })
    expect(out.isError, JSON.stringify(out.body)).toBeUndefined()
    const [far] = launchedBy(thread.id)
    expect(far).toBeDefined()
    expect(out.body).toMatchObject({ threadId: qualifyId(t.node, far!.id), link: expect.stringContaining(qualifyId(t.node, far!.id)), firstMessage: 'sent', runId: expect.any(String), replayed: false })
    // There: in the project that is the same repository, recorded as started by this agent, and held to the launcher's
    // Auto narrowed to the limit that computer set for this one (Auto-accept edits).
    expect(far).toMatchObject({ name: 'Run the Linux tests', projectId: ownerProject, permissionMode: 'accept_edits', startedFrom: { node: t.callerNode, agent: { thread: thread.id, mode: 'accept_edits' } } })
    expect(far!.createdByThreadId).toBeUndefined()
    // A handoff (#2004): an agent's thread shows in that computer's sidebar.
    expect(far!.hidden).toBeUndefined()
    // The first message runs there as the agent's: source mcp, the sender stored, in the narrowed mode.
    const run = t.owner.runEngine.getRun(out.body.runId)!
    expect(run).toMatchObject({ threadId: far!.id, source: 'mcp', outcome: { sentByAgent: true } })
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalled())
    const handed = startTurn.mock.calls.at(-1)![0] as Loose
    expect(handed.permissionMode).toBe('accept_edits')
    expect(handed.agent).toMatchObject({ kind: 'agent', from: { node: t.callerNode, thread: thread.id, run: runId } })
    expect(String(handed.input.content)).toContain('Run the tests on Linux.')
    // Here: the launch is recorded for the tools that follow it, and the launcher's note is a chip naming the thread there.
    expect(t.caller.runEngine.remoteLaunches.listForLauncher(thread.id)).toEqual([
      expect.objectContaining({ node: t.node, remoteThreadId: far!.id, state: 'launched', firstMessageState: 'sent', remoteMode: 'accept_edits' })
    ])
    expect(noteOf(thread.id)).toEqual([expect.objectContaining({ launchedThread: expect.objectContaining({ threadId: qualifyId(t.node, far!.id) }) })])
    // Here too it reaches the window's list, shown: the launcher's side panel (Started threads), All and search find it.
    const lists = t.caller.bridge.lists
    await lists.reconcile()
    await vi.waitFor(() => expect(lists.threads().find((row) => row.id === qualifyId(t.node, far!.id))).toBeDefined(), { timeout: 20_000 })
    const rows = (await t.dispatch('threads.list', {})).threads as Thread[]
    expect(launchedThreadsOf(rows, thread.id).map((row) => row.id)).toEqual([qualifyId(t.node, far!.id)])
    const row = rows.find((entry) => entry.id === qualifyId(t.node, far!.id))!
    const filter = { query: '', projectId: null, botId: null, computerIds: [], archived: false }
    const context = { groupOf: (id: string) => id, projectName: () => undefined, botName: () => undefined }
    expect(threadInFilter(row, { ...filter, show: 'all' }, context)).toBe(true)
    expect(threadInFilter(row, { ...filter, show: 'all', query: 'Linux tests' }, context)).toBe(true)

    // A retry with the same request id returns the same thread and sends nothing again.
    const again = await create({ computer: name, title: 'Run the Linux tests', firstMessage: 'Run the tests on Linux.', clientRequestId: 'launch-1' })
    expect(again.body).toMatchObject({ threadId: out.body.threadId, firstMessage: 'sent', replayed: true })
    expect(launchedBy(thread.id)).toHaveLength(1)
    expect(t.owner.runEngine.listRuns(far!.id, { limit: 10 })).toHaveLength(1)
    expect(noteOf(thread.id)).toHaveLength(1)
    // The same key with other arguments is a different launch: refused, never a second thread.
    const other = await registryConflict(() => create({ computer: name, title: 'Something else', clientRequestId: 'launch-1' }))
    expect(other).toMatch(/already used/)
    expect(launchedBy(thread.id)).toHaveLength(1)
  }, 120_000)

  it('a launch cut off after the create is finished after a restart, on the same thread, sending its first message once', async () => {
    standInForTurns()
    const { thread, create } = await caller()
    // The link goes as the thread is set up: the create went through, nothing after it did.
    const port = portOf()
    const real = port.call.bind(port)
    vi.spyOn(port, 'call').mockImplementation(async (node, method, params, options) => {
      if (method === 'providers.snapshots') return { snapshots: [snapshot({ models: { entries: [model('opus')], source: 'live' } })] }
      if (method === 'threads.setModel') throw new DomainRpcError('computer_offline', 'The other computer is offline.')
      return real(node, method, params, options)
    })
    const selection = { instanceId: 'claude', model: 'opus', effort: 'high' }
    const request = { computer: t.node, firstMessage: 'Build it.', clientRequestId: 'cut-1', ...selection }
    const out = await create(request)
    const [far] = launchedBy(thread.id)
    expect(far).toBeDefined()
    // The thread exists there, so it is returned; its first message is not confirmed, never "failed" or "sent".
    expect(out.body).toMatchObject({ threadId: qualifyId(t.node, far!.id), firstMessage: 'uncertain', model: selection })
    expect(t.owner.runEngine.listRuns(far!.id, { limit: 5 })).toHaveLength(0)
    const key = t.caller.runEngine.remoteLaunches.listForLauncher(thread.id)[0]!.creationKey
    expect(t.caller.runEngine.remoteLaunches.get(key)).toMatchObject({ state: 'created', firstMessageState: 'pending', ...selection })
    vi.mocked(port.call).mockRestore()

    // A restart: the old service is gone, a new one reads the launch from the run database alone.
    launchesOf().close()
    const notes: string[] = []
    let allowed = false
    const fresh = new RemoteThreadLaunches({
      records: t.caller.runEngine.remoteLaunches,
      port: () => port,
      mayAdvance: () => allowed,
      launched: (record) => notes.push(record.creationKey)
    })
    fresh.start()
    fresh.pause()
    await fresh.pass()
    expect(t.caller.runEngine.remoteLaunches.get(key)).toMatchObject({ state: 'created', firstMessageState: 'pending', ...selection })
    expect(t.owner.runEngine.listRuns(far!.id, { limit: 5 })).toHaveLength(0)
    allowed = true
    await fresh.pass()
    expect(t.caller.runEngine.remoteLaunches.get(key)).toMatchObject({ state: 'launched', firstMessageState: 'sent', remoteThreadId: far!.id, remoteMode: 'accept_edits' })
    expect(t.owner.threads.getThread(far!.id)?.modelOverride).toMatchObject(selection)
    expect(notes).toEqual([key])
    expect(launchedBy(thread.id)).toHaveLength(1)
    expect(t.owner.runEngine.listRuns(far!.id, { limit: 5 })).toHaveLength(1)
    // The agent's retry learns the finished launch; another pass sends nothing again.
    await fresh.pass()
    const again = await create(request)
    expect(again.body).toMatchObject({ threadId: out.body.threadId, firstMessage: 'sent', replayed: true, model: selection })
    expect(t.owner.runEngine.listRuns(far!.id, { limit: 5 })).toHaveLength(1)
    fresh.close()
    launchesOf().start()
  }, 120_000)

  it('an agent\'s create that a computer from before #2004 sends with hidden: true starts shown there', async () => {
    const { thread, create } = await caller()
    // That computer asked to hide every agent's thread here; a handoff shows (#2004), and only a bot's is hidden.
    const records = t.caller.runEngine.remoteLaunches
    const write = records.create.bind(records)
    vi.spyOn(records, 'create').mockImplementation((input) => write({ ...input, hidden: true }))
    const port = portOf()
    const real = port.call.bind(port)
    const sent: Array<Record<string, unknown>> = []
    vi.spyOn(port, 'call').mockImplementation(async (node, method, params, options) => {
      if (method === 'threads.create') sent.push(params as Record<string, unknown>)
      return real(node, method, params, options)
    })
    const out = await create({ computer: t.node, clientRequestId: 'older-hidden' })
    expect(out.isError, JSON.stringify(out.body)).toBeUndefined()
    expect(sent[0]).toMatchObject({ hidden: true })
    const [far] = launchedBy(thread.id)
    expect(far!.hidden).toBeUndefined()
    expect(far!.startedByBot).toBeUndefined()
  }, 120_000)

  it('a launch whose first create went to a computer from before hidden sends none on its retry after that computer is updated', async () => {
    const { thread, create } = await caller()
    // That computer runs the version of threads.create before hidden: the client sends the create without it.
    const client = t.client()
    const realVersions = client.versions.bind(client)
    let older = true
    vi.spyOn(client, 'versions').mockImplementation(async (node, session) => {
      const versions = await realVersions(node, session)
      return older ? { ...versions, 'threads.create': ROUTED_AGENT_METHODS['threads.create']! } : versions
    })
    // The create goes through there, but its reply is lost; then that computer is updated.
    const port = portOf()
    const real = port.call.bind(port)
    const sent: Array<Record<string, unknown>> = []
    vi.spyOn(port, 'call').mockImplementation(async (node, method, params, options) => {
      if (method === 'threads.create') sent.push(params as Record<string, unknown>)
      const result = await real(node, method, params, options)
      if (method === 'threads.create' && older) {
        older = false
        throw new DomainRpcError('computer_offline', 'The other computer is offline.')
      }
      return result
    })
    const out = await create({ computer: t.node, clientRequestId: 'older-then-updated' })
    expect(out.body.threadId).toBeUndefined()
    const key = t.caller.runEngine.remoteLaunches.listForLauncher(thread.id)[0]!.creationKey
    // What the first attempt put on the wire is stored: no hidden.
    expect(t.caller.runEngine.remoteLaunches.get(key)!.hidden).toBeNull()
    // The retry, now to the updated computer, repeats that create: the same thread, never a key conflict.
    const again = await create({ computer: t.node, clientRequestId: 'older-then-updated' })
    expect(again.isError, JSON.stringify(again.body)).toBeUndefined()
    const [far] = launchedBy(thread.id)
    expect(again.body).toMatchObject({ threadId: qualifyId(t.node, far!.id) })
    expect(launchedBy(thread.id)).toHaveLength(1)
    expect(sent.length).toBeGreaterThanOrEqual(2)
    for (const params of sent) expect(params).not.toHaveProperty('hidden')
  }, 120_000)

  it('a new launch sends hidden: false with every attempt of its create, the same each time', async () => {
    const { thread, create } = await caller()
    const port = portOf()
    const real = port.call.bind(port)
    const sent: Array<Record<string, unknown>> = []
    let lose = true
    vi.spyOn(port, 'call').mockImplementation(async (node, method, params, options) => {
      if (method === 'threads.create') sent.push(params as Record<string, unknown>)
      const result = await real(node, method, params, options)
      if (method === 'threads.create' && lose) {
        lose = false
        throw new DomainRpcError('computer_offline', 'The other computer is offline.')
      }
      return result
    })
    await create({ computer: t.node, clientRequestId: 'new-hidden' })
    const again = await create({ computer: t.node, clientRequestId: 'new-hidden' })
    expect(again.isError, JSON.stringify(again.body)).toBeUndefined()
    expect(sent.length).toBeGreaterThanOrEqual(2)
    // An agent's thread is a handoff there too (#2004): shown.
    for (const params of sent) expect(params).toMatchObject({ hidden: false })
    expect(launchedBy(thread.id)).toHaveLength(1)
    expect(launchedBy(thread.id)[0]!.hidden).toBeUndefined()
  }, 120_000)

  describe('no project there', () => {
    it('no project with a new worktree is refused, and nothing is made there', async () => {
      const count = t.owner.threads.listAllThreads().length
      const { create } = await caller()
      expect((await create({ computer: t.node, projectId: null, workspace: 'new_worktree', clientRequestId: 'no-project-3' })).isError).toBe(true)
      const bare = await caller({ project: null })
      const out = await bare.create({ computer: t.node, workspace: 'new_worktree', clientRequestId: 'no-project-4' })
      expect(out.isError).toBe(true)
      expect(out.body.data).toMatchObject({ code: 'no_matching_project' })
      expect(t.owner.threads.listAllThreads().length).toBe(count)
    }, 120_000)
  })

  describe('refusals name which they are, with the computer, and make nothing there', () => {
    const before = () => t.owner.threads.listAllThreads().length
    const refusal = async (args: Record<string, unknown>, options: Parameters<typeof caller>[0] = {}, setup?: () => void) => {
      const { create } = await caller(options)
      setup?.()
      const count = before()
      const out = await create({ computer: t.node, firstMessage: 'Hi.', ...args })
      expect(out.isError, JSON.stringify(out.body)).toBe(true)
      expect(before()).toBe(count)
      // A refusal: the fields kept beside it, with its words and how it may be retried.
      const { refused, data } = out.body as { refused: Loose; data: Loose }
      return { ...data, message: refused.message, refused }
    }

    it('offline, or needing an update: the first call\'s own refusal, whatever the list of computers shows', async () => {
      const listedOnline = () => vi.spyOn(portOf(), 'computers').mockReturnValue([{ node: t.node, name: 'Linux box', status: 'online' }])
      const offline = await refusal({}, {}, () => {
        listedOnline()
        t.statusIs('offline')
      })
      expect(offline).toMatchObject({ ok: false, code: 'computer_offline', computer: 'Linux box', message: expect.stringContaining('is offline'), refused: { code: 'unavailable', retry: 'later' } })
      vi.restoreAllMocks()
      const update = await refusal({}, {}, () => {
        listedOnline()
        t.statusIs('update')
      })
      expect(update).toMatchObject({ ok: false, code: 'computer_needs_update', computer: 'Linux box' })
    }, 120_000)

    it('not allowed there: that computer lets no agent of this one work on it', async () => {
      const body = await refusal({}, {}, () => policy.set(t.callerNode, { agentReach: 'none' }))
      expect(body).toMatchObject({ code: 'computer_not_allowed', refused: { code: 'scope_denied', retry: 'never' } })
    }, 120_000)

    it('outdated: a computer that does not know the agent mark gets no unmarked call', async () => {
      const body = await refusal({}, {}, () => {
        const client = t.client()
        const real = client.versions.bind(client)
        vi.spyOn(client, 'versions').mockImplementation(async (node, session) => {
          const versions = await real(node, session)
          return { ...versions, 'threads.create': ROUTED_AGENT_METHODS['threads.create']! - 1 }
        })
      })
      expect(body).toMatchObject({ code: 'computer_outdated', message: expect.stringContaining('Update Mousse') })
    }, 120_000)

    it('not shared: that computer stopped sharing its threads with this one', async () => {
      await t.owner.net.request('bridge.workOnThreads', { enabled: false })
      try {
        const shared = await refusal({})
        expect(shared).toMatchObject({ code: 'computer_not_shared' })
      } finally {
        await t.owner.net.request('bridge.workOnThreads', { enabled: true })
      }
    }, 120_000)

    it('no project for the repository there', async () => {
      const elsewhere = repository()
      expect(await refusal({}, { project: elsewhere.path })).toMatchObject({ code: 'no_matching_project', message: expect.stringContaining('projectId') })
      // A thread with no project here starts one in no project there instead: see 'no project there'.
    }, 120_000)

    it('a projectId that computer does not have, or one of another computer, lists its projects', async () => {
      const missing = await refusal({ projectId: 'no-such-project' }, { project: null })
      expect(missing).toMatchObject({ code: 'no_matching_project', candidates: expect.arrayContaining([expect.objectContaining({ projectId: ownerProject })]) })
      expect(await refusal({ projectId: qualifyId('another-node', ownerProject) }, { project: null })).toMatchObject({ code: 'no_matching_project' })
    }, 120_000)

    it('a projectId of that computer still meets the checks of who may start threads there', async () => {
      const direct = { projectId: ownerProject }
      expect(await refusal(direct, { project: null }, () => policy.set(t.callerNode, { agentReach: 'none' }))).toMatchObject({ code: 'computer_not_allowed' })
      policy.set(t.callerNode, { maxPermissionMode: 'accept_edits', agentReach: 'launched' })
      const offline = await refusal(direct, { project: null }, () => {
        t.statusIs('offline')
      })
      expect(offline).toMatchObject({ code: 'computer_offline' })
    }, 120_000)
  })
})

const PIP_LOOK = { colour: 'teal', accessory: 'crown' }

/**
 * The owner's bot "Pip" on the caller, in a chat turn its owner's message started: its chat thread (no project), a live
 * run that holds the thread tools, and the tools it calls through the registry.
 */
async function botCaller(ownerLimit?: PermissionMode, savedAsk?: Pick<BotThreads, 'ownerAskLaunchAllowed' | 'ownerAskLaunchLimit' | 'ownerAskRemoteAllowed'>, configuredBotId?: string) {
  const chat = t.caller.threads.createThread(`Pip ${++seq}`, undefined, undefined, { permissionMode: 'auto' } as never)
  const sent = await t.caller.runEngine.dispatch({ kind: 'send', threadId: chat.id, clientRequestId: `bot-send-${seq}`, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('bot run not accepted')
  t.caller.runEngine.markStarting(sent.runId)
  t.caller.runEngine.markRunning(sent.runId)
  // Its grant allows the calls; what each tool checks for a bot is what runs.
  const bot = { activationId: `act-${seq}`, appTools: new Set(['thread_create', 'thread_send']), check: () => ({ ok: true }) } as unknown as BotAuthority
  t.caller.orchestrator.setBotThreads({
    roleOf: (threadId) => (threadId === chat.id ? 'activation' : undefined),
    botOf: (threadId) => (threadId === chat.id ? { botId: configuredBotId ?? 'bot-pip', name: 'Pip', look: PIP_LOOK } : undefined),
    ownerTurn: () => ({ limit: ownerLimit }),
    ...(configuredBotId ? { threadWorkModel: (id, work) => t.caller.personalBots!.threadWorkModel(id, work) } : {}),
    ...savedAsk
  })
  t.caller.orchestrator.appToolTurns.register(appTurn({ threadId: chat.id, runId: sent.runId, bot }))
  const host = (t.caller.orchestrator as unknown as { mcpToolHost(): AppToolHost }).mcpToolHost()
  const { registry, turns, request } = appToolRegistry(t.caller.runEngine, host)
  turns.register(appTurn({ threadId: chat.id, runId: sent.runId, bot }))
  const tool = async (name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; body: Loose }> => {
    const out = await registry.call(name, args, request({ threadId: chat.id, runId: sent.runId }))
    return { ...(out.isError ? { isError: true } : {}), body: JSON.parse(out.text) }
  }
  return { chat, host, runId: sent.runId, tool, create: (args: Record<string, unknown>) => tool('thread_create', { computer: t.node, projectId: ownerProject, title: 'Build', firstMessage: 'Build it.', ...args }) }
}

/** Who the turns there were handed messages from (the sender each message there is stored with), for the bot's chat. */
const sendersThere = async (chatId: string, count: number): Promise<Loose[]> => {
  const senders = () => startTurn.mock.calls.map(([handed]) => (handed as Loose).agent).filter((agent: Loose | undefined) => agent?.from?.thread === chatId)
  await vi.waitFor(() => expect(senders()).toHaveLength(count), { timeout: 20_000 })
  return senders()
}

describe('a personal bot\'s thread on another computer (issue #2003)', () => {
  it.each([
    { defaultMode: 'full', deviceLimit: 'full', ownerLimit: undefined, expected: 'full' },
    { defaultMode: 'ask', deviceLimit: 'full', ownerLimit: undefined, expected: 'full' },
    { defaultMode: 'ask', deviceLimit: 'full', ownerLimit: 'accept_edits', expected: 'accept_edits' },
    { defaultMode: 'full', deviceLimit: 'accept_edits', ownerLimit: undefined, expected: 'accept_edits' },
    { defaultMode: 'full', deviceLimit: 'full', ownerLimit: 'accept_edits', expected: 'accept_edits' }
  ] as const)('uses $expected with target default $defaultMode, target device limit $deviceLimit, and owner device limit $ownerLimit', async ({ defaultMode, deviceLimit, ownerLimit, expected }) => {
    standInForTurns()
    const permissions = t.owner.settings.get().permissions
    t.owner.settings.set({ permissions: { ...permissions, defaultMode } } as never)
    policy.set(t.callerNode, { maxPermissionMode: deviceLimit })
    try {
      const { chat, create } = await botCaller(ownerLimit)
      const out = await create({ clientRequestId: 'bot-target-default' })
      expect(out.isError, JSON.stringify(out.body)).toBeUndefined()
      expect(out.body).toMatchObject({ permissionMode: expected, firstMessage: 'sent' })
      expect(launchedBy(chat.id)[0]).toMatchObject({ permissionMode: expected })
      await sendersThere(chat.id, 1)
      const handed = startTurn.mock.calls.find(([turn]) => (turn as Loose).agent?.from?.thread === chat.id)
      expect(handed?.[0]).toMatchObject({ permissionMode: expected })
    } finally {
      t.owner.settings.set({ permissions } as never)
    }
  }, 120_000)

  it('keeps the ceiling assigned at creation if the device limit later widens and the first message is retried', async () => {
    standInForTurns()
    const permissions = t.owner.settings.get().permissions
    t.owner.settings.set({ permissions: { ...permissions, defaultMode: 'full' } } as never)
    policy.set(t.callerNode, { maxPermissionMode: 'accept_edits' })
    const port = portOf()
    const realCall = port.call.bind(port)
    let disconnected = true
    vi.spyOn(port, 'call').mockImplementation(async (node, method, params, options) => {
      if (method === 'orchestrator.send' && disconnected) throw new DomainRpcError('computer_offline')
      const result = await realCall(node, method, params, options)
      if (method === 'threads.create') policy.set(t.callerNode, { maxPermissionMode: 'full' })
      return result
    })
    try {
      const { chat, create } = await botCaller()
      const args = { clientRequestId: 'bot-device-limit-changed' }
      const out = await create(args)
      expect(out.isError, JSON.stringify(out.body)).toBeUndefined()
      expect(out.body).toMatchObject({ permissionMode: 'accept_edits', firstMessage: 'uncertain' })
      expect(launchedBy(chat.id)[0]).toMatchObject({ permissionMode: 'accept_edits' })
      disconnected = false
      const replay = await create(args)
      expect(replay.body).toMatchObject({ threadId: out.body.threadId, permissionMode: 'accept_edits', firstMessage: 'sent', replayed: true })
      expect(launchedBy(chat.id)).toHaveLength(1)
      await sendersThere(chat.id, 1)
      const handed = startTurn.mock.calls.find(([turn]) => (turn as Loose).agent?.from?.thread === chat.id)
      expect(handed?.[0]).toMatchObject({ permissionMode: 'accept_edits' })
    } finally {
      t.owner.settings.set({ permissions } as never)
    }
  }, 120_000)

  it.each(['allow', 'reject'] as const)('delivers a worker decision (%s) from a paired GUI as the owner', async (decision) => {
    standInForTurns()
    policy.set(t.callerNode, { maxPermissionMode: 'accept_edits' })
    const { chat, create } = await botCaller()
    const result = await create({ clientRequestId: 'bot-owner-decision' })
    expect(result.body).toMatchObject({ permissionMode: 'accept_edits', firstMessage: 'sent' })
    const worker = launchedBy(chat.id)[0]!
    const prompt = 'Allow Codex to run this command?\nnpm test'
    const answered = t.owner.questions.requestAnswers([{
      id: 'permission', prompt,
      options: [{ id: 'allow', label: 'Allow once' }, { id: 'reject', label: 'Reject' }]
    }], worker.id, { approval: {
      action: 'command', permissionKey: 'codex:command',
      options: [{ id: 'allow', decision: 'allow', scope: 'once' }, { id: 'reject', decision: 'reject' }]
    } })
    const threadId = result.body.threadId
    const { pending: [request] } = await t.dispatch('orchestrator.pendingQuestions', { threadId })
    expect(request).toMatchObject({ threadId, questions: [{ prompt }] })
    await expect(t.dispatch('orchestrator.answerQuestions', { threadId, requestId: request.requestId, answers: { permission: decision } })).resolves.toMatchObject({ ok: true })
    await expect(answered).resolves.toEqual({ permission: decision })
    expect(t.owner.runEngine.approvals.get(request.requestId)).toMatchObject({ answeredBy: { kind: 'user', via: 'bridge', node: t.callerNode } })
  }, 120_000)

  it('holds a remote send to the device limit of its saved ask', async () => {
    standInForTurns()
    const permissions = t.owner.settings.get().permissions
    t.owner.settings.set({ permissions: { ...permissions, defaultMode: 'full' } } as never)
    policy.set(t.callerNode, { maxPermissionMode: 'full' })
    try {
      const key = `${OWNER_ASK_REQUEST_PREFIX}remote-send:1`
      const { chat, host, runId, create } = await botCaller(undefined, {
        ownerAskLaunchAllowed: (_bot, _activation, request) => request === key,
        ownerAskLaunchLimit: () => 'ask'
      })
      const started = await create({ clientRequestId: 'send-target' })
      expect(started.body).toMatchObject({ permissionMode: 'full' })
      const target = host.remoteThreads!.reach(chat.id, started.body.threadId)
      if (!target.ok) throw new Error('Missing target')
      const actor = { kind: 'agent' as const, threadId: chat.id, runId, toolCallId: 'saved-send' }
      await expect(host.remoteThreads!.send(target, { content: 'Check the project.' }, { actor, clientRequestId: key })).resolves.toMatchObject({ status: 'sent' })
      await sendersThere(chat.id, 2)
      const modes = startTurn.mock.calls.map(([turn]) => turn as Loose)
        .filter((turn) => turn.agent?.from?.thread === chat.id)
        .map((turn) => turn.permissionMode)
      expect(modes).toEqual(['full', 'ask'])
    } finally {
      t.owner.settings.set({ permissions } as never)
    }
  }, 120_000)

  it.each([undefined, true, false])('hidden: %s controls the bot thread in that computer\'s sidebar', async (hidden) => {
    standInForTurns()
    const { chat, create } = await botCaller()
    const out = await create({ ...(hidden === undefined ? {} : { hidden }), clientRequestId: 'bot-hidden' })
    expect(out.isError, JSON.stringify(out.body)).toBeUndefined()
    const [far] = launchedBy(chat.id)
    expect(far?.hidden).toBe(hidden === false ? undefined : true)
    expect(far).toMatchObject({ startedByBot: { botId: 'bot-pip' }, startedFrom: { node: t.callerNode, agent: { thread: chat.id } } })
  }, 120_000)

  it('there, its thread is the bot\'s: in Bot threads, named by it, yet it holds nothing there and goes on as "a bot"', async () => {
    standInForTurns()
    const { chat, create } = await botCaller()
    const out = await create({ clientRequestId: 'bot-own-there' })
    expect(out.isError, JSON.stringify(out.body)).toBeUndefined()
    const [far] = launchedBy(chat.id)
    expect(far).toMatchObject({ startedByBot: { botId: 'bot-pip', name: 'Pip', node: t.callerNode } })
    expect(threadInFilter(far!, { query: '', show: 'bots', projectId: null, botId: null, computerIds: [], archived: false }, { groupOf: (id) => id, projectName: () => undefined, botName: () => undefined })).toBe(true)
    // No bot there has that id: what the thread's agents may do is any agent's.
    expect(computerUseAllowed(far!.id, (id) => t.owner.threads.getThread(id) ?? undefined, () => false)).toBe(true)
    // That computer can't tell who may know the bot: to a third it is "a bot".
    expect(withHiddenBots(far, undefined)!.startedByBot).toEqual({ botId: '', name: HIDDEN_BOT_NAME })
  }, 120_000)
})

/** The words of a call refused as a conflict (a key used for other arguments). */
async function registryConflict(work: () => Promise<{ isError?: boolean; body: Loose }>): Promise<string> {
  const out = await work()
  if (out.isError && out.body.refused?.code === 'conflict') return out.body.refused.message
  throw new Error(`the call went through: ${JSON.stringify(out.body)}`)
}
