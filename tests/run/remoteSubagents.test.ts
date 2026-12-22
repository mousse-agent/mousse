/**
 * Issue #469: an agent starts and manages a subagent on another of the user's computers. A real
 * `OrchestratorService`, Run Engine and effect worker (`useSubagentWorld`); the other computer is a fake
 * Bridge port that answers the routed calls the way an owner does. The service's background passes are
 * stopped, so each test moves the tasks along with `pass()`.
 */
import { describe, expect, it } from 'vitest'
import { ROUTED_AGENT_KEY } from '../../src/shared/bridge/routed'
import { DomainRpcError } from '../../src/mms/protocol/domainRegistry'
import type { PermissionMode } from '../../src/shared/permissionMode'
import type { RemoteComputer, RemoteComputersPort } from '../../src/mms/protocol/remoteComputersPort'
import { type RemoteSubagents } from '../../src/mms/orchestrator/RemoteSubagents'
import { useSubagentWorld, type Json } from './subagentWorld'
import { model, snapshot } from '../providerSnapshotFixture'

const MAC = 'node-mac'

/** One computer that runs threads, scripted per test. */
class FakeComputer implements RemoteComputersPort {
  readonly calls: Array<{ method: string; params: Record<string, unknown>; idem?: string }> = []
  online = true
  allowed: RemoteComputer[] = [{ node: MAC, name: 'Studio Mac', status: 'online' }]
  farRun: Json = { status: 'running', userMessageId: 'far-user-1' }
  /** What the thread there still runs (`threads.backgroundWork`), and its runs newest first (`runs.list`). */
  farWork: Json = { items: [], providerWork: false, busy: false }
  farRuns: Json[] = []
  pending: unknown[] = []
  finalText = 'All 40 tests pass on macOS.'
  match: { projectId: string; weak: boolean } | null = { projectId: 'far-project', weak: false }
  /** Refuses the method with this code. */
  refuse: Record<string, string> = {}
  /** The most this computer lets the caller's device set. */
  limit = 'accept_edits'
  /** What its model picker offers (`providers.snapshots`). */
  snapshots: Json[] = []
  /** Whether it takes calls marked as an agent's; false is a computer from before the mark. */
  marks = true
  /** How often it was asked. */
  asked = 0
  /** The routed versions it reports; undefined is a computer that reports none. */
  routedVersions: Record<string, number> | undefined
  private threads = 0
  private runs = 0

  computers(): RemoteComputer[] {
    return this.allowed.map((computer) => ({ ...computer, status: this.online ? computer.status : 'offline' }))
  }

  async matchProject(): Promise<{ projectId: string; weak: boolean } | null> {
    if (!this.online) throw new DomainRpcError('computer_offline', 'Studio Mac is offline.')
    return this.match
  }

  async takesAgentMark(node: string): Promise<boolean> {
    expect(node).toBe(MAC)
    this.asked += 1
    if (!this.online) throw new DomainRpcError('computer_offline', 'Studio Mac is offline.')
    return this.marks
  }

  async versions(node: string): Promise<Record<string, number> | undefined> {
    expect(node).toBe(MAC)
    // As the routed client: a computer it cannot reach is refused, never answered from a guess.
    if (!this.online) throw new DomainRpcError('computer_offline', 'Studio Mac is offline.')
    return this.routedVersions
  }

  async call(node: string, method: string, params: Record<string, unknown>, options?: { idem?: string }): Promise<unknown> {
    expect(node).toBe(MAC)
    this.calls.push({ method, params, ...(options?.idem ? { idem: options.idem } : {}) })
    if (!this.online) throw new DomainRpcError('computer_offline', 'Studio Mac is offline.')
    if (this.refuse[method]) throw new DomainRpcError(this.refuse[method], `Studio Mac refused ${method}.`)
    switch (method) {
      case 'threads.create':
        return { thread: { id: `far-thread-${++this.threads}` } }
      case 'composer.options':
        return { providers: [], defaultModel: null, permission: { defaultMode: 'accept_edits', limit: this.limit } }
      case 'threads.setPermissionMode':
      case 'threads.setModel':
      case 'threads.archive':
      case 'threads.setExpiry':
        return {}
      case 'orchestrator.send':
        // A computer that takes a running-time limit says so in its answer.
        return { runId: `far-run-${++this.runs}`, accepted: true, ...(params.deadlineMinutes !== undefined ? { deadlineMinutes: params.deadlineMinutes } : {}) }
      case 'runs.get':
        return { run: { runId: params.runId, ...this.farRun } }
      case 'orchestrator.pendingQuestions':
        return { pending: this.pending }
      case 'threads.backgroundWork':
        return { threadId: params.threadId, ...this.farWork }
      case 'runs.list':
        return { runs: this.farRuns.slice(0, Number(params.limit ?? 50)) }
      case 'thread.snapshot':
        return {
          messages: [
            { id: 'far-user-1', role: 'user', content: 'Run the macOS tests' },
            { id: 'far-assistant-1', role: 'assistant', content: this.finalText }
          ]
        }
      case 'workspace.getStatus':
        return { metadata: { branch: 'mousse/thread/far-thread-1', headSha: '0123456789abcdef0123' } }
      case 'orchestrator.abort':
        return { ok: true }
      case 'providers.snapshots':
        return { scope: params.scope, snapshots: this.snapshots }
      default:
        throw new Error(`unexpected call ${method}`)
    }
  }

  methods(): string[] {
    return this.calls.map((call) => call.method)
  }
}

describe('remote subagents (issue #469)', () => {
  const world = useSubagentWorld()

  /** A world whose parent starts subagents on the fake Mac. */
  const remoteWorld = () => {
    const w = world()
    const mac = new FakeComputer()
    w.d.orch.setRemoteComputers(mac)
    const service = (w.d.orch as unknown as { remoteSubagents: RemoteSubagents }).remoteSubagents
    // The tests move the tasks along themselves.
    service.pause()
    const startOnMac = (tools: Parameters<typeof w.start>[0], title: string, extra: Json = {}, id = `start:${title}`) =>
      w.start(tools, title, { computer: 'studio mac', workspace: 'isolated', role: 'implement', ...extra }, id)
    return { ...w, mac, service, startOnMac }
  }

  // Issue #1160: the mode there is the narrowest of the parent thread's mode, its run and the limit that computer set
  // for this one, with no fixed cap. The task runs there as an ordinary agent turn.
  const MODE_ROWS: Array<{ name: string; parent: PermissionMode; limit: PermissionMode; workspace?: 'shared'; mode: PermissionMode }> = [
    { name: 'Full access when both sides allow it', parent: 'full', limit: 'full', mode: 'full' },
    { name: 'the default device limit narrows a Full access parent', parent: 'full', limit: 'accept_edits', mode: 'accept_edits' },
    { name: 'a lower device limit narrows it', parent: 'full', limit: 'ask', mode: 'ask' },
    { name: 'a stricter parent narrows a Full access limit', parent: 'accept_edits', limit: 'full', mode: 'accept_edits' },
    { name: 'a shared task not asked read-only', parent: 'full', limit: 'full', workspace: 'shared', mode: 'full' }
  ]
  it.each(MODE_ROWS)('the mode there: $name', async ({ parent: parentMode, limit, workspace, mode }) => {
    const { d, parent, steps, out, say, mac, startOnMac } = remoteWorld()
    d.orch.setThreadPermissionMode(parent.id, parentMode)
    mac.limit = limit
    steps['go'] = async (tools) => {
      out.started = await startOnMac(tools, 'Mac tester', workspace ? { workspace, role: 'research' } : {})
    }
    await say('go')
    expect(out.started).toMatchObject({ title: 'Mac tester', computer: 'Studio Mac' })
    expect(mac.calls.find((call) => call.method === 'threads.setPermissionMode')!.params.mode).toBe(mode)
    expect(mac.calls.find((call) => call.method === 'orchestrator.send')!.params).not.toHaveProperty('mode')
    expect(mac.calls[0]!.params.worktreeEnabled).toBe(true)
    // Only a mode that computer's limit made stricter is told, with whose limit it is and where it is changed.
    if (mode === parentMode) {
      expect(out.started).not.toHaveProperty('modeLimit')
      expect(out.started.note).not.toContain('Settings → Devices')
    } else {
      expect(out.started).toMatchObject({ permissionMode: mode, modeLimit: { asked: parentMode, got: mode, by: 'Studio Mac', change: expect.stringContaining('Settings → Devices') } })
      expect(out.started.note).toMatch(/not Full access: the most Studio Mac lets this computer use\. Tell the user.*on Studio Mac in Settings → Devices/)
    }
  })

  it('a stricter mode shows on the subagent and once in the chat that started it, and again after the limit was raised and lowered', async () => {
    const { d, parent, steps, out, say, mac, service, startOnMac } = remoteWorld()
    d.orch.setThreadPermissionMode(parent.id, 'full')
    let n = 0
    const start = async () => {
      const title = `Tester ${++n}`
      steps[title] = async (tools) => { out[title] = await startOnMac(tools, title) }
      await say(title)
      return d.orch['threadStore']!.getThread(out[title].childThreadId)!.runsOn!
    }
    const told = () => d.orch.getMessages(parent.id).filter((message) => message.role === 'system' && message.kind === 'warning').map((message) => message.content)
    expect((await start()).modeLimit).toEqual({ asked: 'full', mode: 'accept_edits' })
    await start()
    expect(told()).toEqual(['What this thread starts on Studio Mac runs in Auto-accept edits, not Full access: the most Studio Mac lets this computer use. You can change that on Studio Mac, in Settings → Devices.'])
    mac.limit = 'full'
    expect(await start()).not.toHaveProperty('modeLimit')
    expect(told()).toHaveLength(1)
    mac.limit = 'accept_edits'
    await start()
    expect(told()).toHaveLength(2)

    // A follow-up is held to the limit as it is then, and says so too.
    mac.limit = 'ask'
    mac.farRun = { status: 'completed', userMessageId: 'far-user-1' }
    await service.pass()
    steps['follow'] = async (tools) => { out.follow = await tools.continueSubagent({ subagent: 'Tester 1', prompt: 'Once more' }, { toolCallId: 'follow' }) as Json }
    await say('follow')
    expect(out.follow).toMatchObject({ status: 'started', permissionMode: 'ask', modeLimit: { asked: 'full', got: 'ask', by: 'Studio Mac' } })
  })

  it('keeps the selected model and effort when remote setup is retried', async () => {
    const { d, parent, steps, out, say, mac, service, startOnMac } = remoteWorld()
    mac.snapshots = [snapshot({ models: { entries: [model('opus', { capabilities: { efforts: ['high'], images: false } })], source: 'live' } })]
    mac.refuse['threads.setModel'] = 'computer_offline'
    steps['go'] = async (tools) => {
      out.started = await startOnMac(tools, 'Mac reviewer', { instanceId: 'claude', model: 'opus', effort: 'high' })
    }
    await say('go')
    const mark = mac.calls.find((call) => call.method === 'threads.create')?.params[ROUTED_AGENT_KEY]
    expect(mark).toMatchObject({ thread: parent.id })
    const params = { threadId: 'far-thread-1', model: { instanceId: 'claude', model: 'opus', effort: 'high' }, [ROUTED_AGENT_KEY]: mark }
    expect(mac.calls.filter((call) => call.method === 'threads.setModel').map((call) => call.params)).toEqual([params])
    expect(mac.methods()).not.toContain('orchestrator.send')
    const { delegationId } = out.started
    expect(d.engine.remoteSubagents.get(delegationId)).toMatchObject({ model: 'opus', effort: 'high' })
    expect(d.engine.delegations.get(delegationId)).toMatchObject({ model: 'opus', effort: 'high' })

    delete mac.refuse['threads.setModel']
    await service.launch(delegationId)
    expect(mac.calls.filter((call) => call.method === 'threads.setModel').map((call) => call.params)).toEqual([params, params])
    expect(mac.methods().filter((method) => method === 'threads.create')).toHaveLength(1)
    expect(mac.methods()).toContain('orchestrator.send')
  })

  it('a read-only task from a thread with no project is refused before anything is made there', async () => {
    const { steps, out, say, mac, startOnMac } = remoteWorld()
    mac.marks = true
    mac.routedVersions = { 'threads.create': 7, 'orchestrator.send': 8 }
    steps['go'] = async (tools) => { out.started = await startOnMac(tools, 'Mac reader', { readOnly: true }) }
    await say('go')
    expect(out.started).toMatchObject({ started: false, code: 'read_only_needs_folder' })
    expect(mac.methods()).not.toContain('threads.create')
  })
})
