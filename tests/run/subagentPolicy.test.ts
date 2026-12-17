/**
 * Issue #142: what a delegated child may do. `delegate_task` refuses a target that cannot keep a
 * child to its policy (as a value, with no thread created), every turn of a child carries its
 * policy (first and resumed), and a read-only child's Mousse tools cannot write threads.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DelegateTaskInput, DelegationToolHost } from '../../src/mms/run/mcp/appTools/delegation'
import type { PermissionLimits } from '../../src/shared/permissionMode'
import { adapterDriver } from '../../src/mms/run/testkit/harness'
import { ANTIGRAVITY_CAPABILITIES } from '../../src/mms/harness/acp/presets/antigravity'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { CODEX_CAPABILITIES } from '../../src/mms/harness/drivers/codex/adapter'
import { PI_TEST_CAPABILITIES } from '../support/piStub'
import type { AdapterHost, ProviderAdapter, ProviderCapabilities, TurnControl, TurnInput, TurnResult, TurnSink } from '../../src/mms/harness/adapter'
import { READ_ONLY_MOUSSE_TOOLS } from '../../src/mms/run/mcp/attachment'
import { AppToolTurns, ToolRegistry } from '../../src/mms/run/mcp/appTools'
import { appTurn, denied } from './appToolsFixture'
import { subagentTargetRefusal } from '../../src/mms/run/policy/featureGates'
import type { ProviderDriverKind } from '../../src/shared/providerInstances'
import { phase6Daemon, waitFor } from './phase6Fixture'

type Script = (input: TurnInput, host: AdapterHost) => Promise<string>

class ScriptedAdapter implements ProviderAdapter {
  readonly turns: Array<{ input: TurnInput; delegation: DelegationToolHost | undefined; toolAccess: AdapterHost['tools']['toolAccess'] }> = []
  constructor(readonly driver: ProviderDriverKind, readonly capabilities: ProviderCapabilities, private readonly script: Script) {}

  configured(): boolean {
    return true
  }

  async startTurn(input: TurnInput, sink: TurnSink, _ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.turns.push({ input, delegation: host.tools.delegation, toolAccess: host.tools.toolAccess })
    const providerRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    const text = await this.script(input, host)
    sink.text({ phase: 'complete', content: text, contentIndex: 0 })
    const native = this.capabilities.historyInjection === 'native'
    if (!native) host.context.nativeHistoryAfterTurn(text)
    return {
      text,
      aborted: false,
      modelName: 'Scripted',
      totalResponseTimeMs: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextSignature: 'scripted',
      nativeMessages: native ? [...input.messages, { role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.now() } as never] : [],
      providerRef
    }
  }

  async interrupt(): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }
}

describe('subagent target preflight table', () => {
  it.each([
    ['pi', PI_TEST_CAPABILITIES, true, null],
    ['pi', PI_TEST_CAPABILITIES, false, null],
    ['claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, true, null],
    ['claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, false, null],
    ['codex', CODEX_CAPABILITIES, true, null],
    ['codex', CODEX_CAPABILITIES, false, null],
    // Antigravity cannot hold a child read-only; any other child can be.
    ['antigravity', ANTIGRAVITY_CAPABILITIES, true, 'shared_unsupported_for_provider'],
    ['antigravity', ANTIGRAVITY_CAPABILITIES, false, null]
  ] as const)('%s, read-only %s', (driver, capabilities, readOnly, code) => {
    expect(subagentTargetRefusal(capabilities, driver, readOnly)?.code ?? null).toBe(code)
  })
})

describe('delegated child policy', () => {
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

  /** A pi parent in a project; `onParent` runs inside its first turn with the delegation tools. */
  const daemon = (onParent: (delegation: DelegationToolHost, threadId: string) => Promise<void>, onChild: Script = async () => 'Looked.', onPiChild?: Script, parentLimits?: PermissionLimits) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-subagent-policy-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const projectDir = join(home, 'project')
    mkdirSync(projectDir)
    const parent = new ScriptedAdapter('pi', PI_TEST_CAPABILITIES, async (input, host) => {
      if (input.prompt !== 'Delegate it') return onPiChild ? onPiChild(input, host) : 'unexpected pi turn'
      await onParent(host.tools.delegation!, input.threadId)
      return 'Delegated.'
    })
    const claude = new ScriptedAdapter('claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, onChild)
    const antigravity = new ScriptedAdapter('antigravity', ANTIGRAVITY_CAPABILITIES, async () => 'Looked.')
    // `parentLimits` makes the parent's provider unable to enforce some mode, so its runs are bound to a stricter one.
    const d = parentLimits
      ? phase6Daemon(home, [claude, antigravity], { drivers: [adapterDriver(parent, { runtime: { permissionLimits: () => parentLimits } })] })
      : phase6Daemon(home, [parent, claude, antigravity])
    stops.push(d.stop)
    const project = d.projects.openProject(projectDir)
    const thread = d.store.createThread('Parent', project.id)
    return { d, parent, claude, antigravity, thread, projectDir }
  }

  const delegate = (delegation: DelegationToolHost, patch: Partial<DelegateTaskInput>, id: string) =>
    delegation.delegateTask({ prompt: 'Look at it', workspace: 'shared', role: 'research', instanceId: 'claude', ...patch }, { toolCallId: id }) as Promise<Record<string, unknown>>

  it('refuses a child that would inherit an Antigravity parent selection', async () => {
    const { d, thread } = daemon(async () => undefined)
    const refusalFor = (instanceId?: string, readOnly = true) =>
      (d.orch as unknown as { delegationRefusal(parent: string, instanceId: string | undefined, readOnly: boolean): Promise<unknown> }).delegationRefusal(thread.id, instanceId, readOnly)
    d.orch.setThreadModelOverride(thread.id, { instanceId: 'antigravity', llmProvider: 'antigravity', model: 'agent' })
    expect(await refusalFor()).toMatchObject({ started: false, code: 'shared_unsupported_for_provider' })
    expect(await refusalFor(undefined, false)).toBeNull()
    // An explicit instance wins over the parent's selection, in both directions.
    expect(await refusalFor('claude')).toBeNull()
    d.orch.setThreadModelOverride(thread.id, { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' })
    expect(await refusalFor()).toBeNull()
    expect(await refusalFor('antigravity')).toMatchObject({ code: 'shared_unsupported_for_provider' })
    expect(await refusalFor('antigravity', false)).toBeNull()
  })

  it('the read-only Mousse tool list runtimes use matches what the registry lets a read-only child call', () => {
    const { d } = daemon(async () => undefined)
    const registry = d.orch.mcpToolRegistry()
    // The old tools a thread tool runs as its variant (`toolVariant`) are callable as they always were.
    const callable = [...registry.list(), ...registry.variantTools()].filter((tool) => tool.callable !== 'in_process' && (tool.access === 'reads' || tool.access === 'readsOthers' || tool.readOnlySafe)).map((tool) => tool.name)
    expect(new Set(callable)).toEqual(READ_ONLY_MOUSSE_TOOLS)
  })

  it('a child starts at its lineage ceiling, cannot be set above it, and follows a tightened ancestor on its next turn (depth 2)', async () => {
    const started: Record<string, { childThreadId: string; childRunId: string }> = {}
    const { d, claude, thread } = daemon(
      async (delegation) => {
        started.child = await delegate(delegation, { workspace: 'isolated', role: 'implement' }, 'child') as never
      },
      async (input, host) => {
        if (input.prompt === 'Nest') started.grandchild = await delegate(host.tools.delegation!, { workspace: 'isolated', role: 'implement' }, 'grandchild') as never
        return 'Looked.'
      }
    )
    const modeOf = (threadId: string) => d.store.getThread(threadId)?.permissionMode
    const turnsOf = (threadId: string) => claude.turns.filter((turn) => turn.input.threadId === threadId)
    // The turn is over once its checkpoint is recorded, which is after its run completes: a send before that queues.
    const done = (run: { childRunId: string; childThreadId: string }) => waitFor(() => d.engine.getRun(run.childRunId)?.status === 'completed' && !d.orch.isConversationHistoryBusy(run.childThreadId), 'a child run')

    d.orch.setThreadPermissionMode(thread.id, 'accept_edits')
    expect(d.engine.store.listEvents(thread.id).filter((event) => event.type === 'thread.permission_mode')).toHaveLength(1)
    await d.orch.send('Delegate it', false, { threadId: thread.id, clientRequestId: 'parent' })
    await done(started.child)
    // The child is stored at the parent's mode and runs in it.
    expect(modeOf(started.child.childThreadId)).toBe('accept_edits')
    expect(turnsOf(started.child.childThreadId)[0].input.permissionMode).toBe('accept_edits')
    expect(() => d.orch.setThreadPermissionMode(started.child.childThreadId, 'full')).toThrowError(expect.objectContaining({ code: 'permission_mode_above_ceiling' }))
    expect(modeOf(started.child.childThreadId)).toBe('accept_edits')

    await d.orch.send('Nest', false, { threadId: started.child.childThreadId, clientRequestId: 'nest' })
    await done(started.grandchild)
    expect(modeOf(started.grandchild.childThreadId)).toBe('accept_edits')

    // Tightening the root narrows the grandchild on its next turn; its stored mode is untouched.
    d.orch.setThreadPermissionMode(thread.id, 'ask')
    await d.orch.send('Look again', false, { threadId: started.grandchild.childThreadId, clientRequestId: 'again-ask' })
    expect(turnsOf(started.grandchild.childThreadId).at(-1)?.input.permissionMode).toBe('ask')
    expect(modeOf(started.grandchild.childThreadId)).toBe('accept_edits')

    // Loosening it restores the grandchild's own mode, which never exceeds the child's.
    d.orch.setThreadPermissionMode(thread.id, 'full')
    await d.orch.send('Look again', false, { threadId: started.grandchild.childThreadId, clientRequestId: 'again-full' })
    expect(turnsOf(started.grandchild.childThreadId).at(-1)?.input.permissionMode).toBe('accept_edits')
  }, 60_000)

  it('a shared child switched to Antigravity is refused on its next turn, and an isolated one is not', async () => {
    const started: Record<string, { childThreadId: string; childRunId: string }> = {}
    const { d, claude, antigravity, thread } = daemon(async (delegation) => {
      started.shared = await delegate(delegation, { workspace: 'shared', role: 'research', readOnly: true }, 'shared') as never
      started.isolated = await delegate(delegation, { workspace: 'isolated', role: 'implement' }, 'isolated') as never
    })
    await d.orch.send('Delegate it', false, { threadId: thread.id, clientRequestId: 'parent' })
    for (const child of Object.values(started)) await waitFor(() => d.engine.getRun(child.childRunId)?.status === 'completed', 'a child run')
    for (const child of Object.values(started))
      d.orch.setThreadModelOverride(child.childThreadId, { instanceId: 'antigravity', llmProvider: 'antigravity', model: 'agent' })

    const shared = await d.orch.send('Look again', false, { threadId: started.shared.childThreadId, clientRequestId: 'again-shared' }).catch((error: Error) => error)
    // Nothing ran on Antigravity (it would have had write access), and the reason is on the thread.
    expect(antigravity.turns.filter((turn) => turn.input.threadId === started.shared.childThreadId)).toEqual([])
    expect(JSON.stringify(shared) + d.orch.getMessagesForPersistence(started.shared.childThreadId).map((message) => message.content).join('\n')).toContain('cannot run a read-only subagent')
    expect(claude.turns.filter((turn) => turn.input.threadId === started.shared.childThreadId)).toHaveLength(1)

    await d.orch.send('Look again', false, { threadId: started.isolated.childThreadId, clientRequestId: 'again-isolated' })
    expect(antigravity.turns.filter((turn) => turn.input.threadId === started.isolated.childThreadId)).toHaveLength(1)
  }, 30_000)

  it('a read-only subagent may start only read-only subagents, through the delegation host and a nested start', async () => {
    let child: { childThreadId: string; childRunId: string } | undefined
    const nested: Record<string, Record<string, unknown>> = {}
    const { d, thread } = daemon(
      async (delegation) => {
        child = await delegate(delegation, { workspace: 'shared', role: 'research', readOnly: true, instanceId: 'pi:openai' }, 'pi-child') as never
      },
      async () => 'Looked.',
      async (input, host) => {
        if (input.prompt !== 'Nest') return 'Looked.'
        const delegation = host.tools.delegation!
        nested.shared = await delegate(delegation, { workspace: 'shared', role: 'review', readOnly: true, instanceId: 'claude' }, 'nest-shared')
        nested.isolated = await delegate(delegation, { workspace: 'isolated', role: 'implement', instanceId: 'claude' }, 'nest-isolated')
        nested.named = await delegation.named.create({ name: 'writer', task: 'edit it', access: 'write' }, { toolCallId: 'nest-named' }) as Record<string, unknown>
        nested.result = await delegation.reportResult({ delegationId: 'delegation:any' }) as Record<string, unknown>
        return 'Nested.'
      }
    )
    await d.orch.send('Delegate it', false, { threadId: thread.id, clientRequestId: 'parent' })
    await waitFor(() => d.engine.getRun(child!.childRunId)?.status === 'completed', 'the child run')
    await d.orch.send('Nest', false, { threadId: child!.childThreadId, clientRequestId: 'nest' })
    expect(nested.shared.started).not.toBe(false)
    expect(d.engine.delegations.get(nested.shared.delegationId as string)).toMatchObject({ parentThreadId: child!.childThreadId, workspace: 'shared' })
    for (const key of ['isolated', 'named'])
      expect(nested[key], key).toMatchObject({ started: false, code: 'read_only_caller_requires_shared', message: expect.stringContaining('readOnly true') })
    // Asking for a result changes no workspace, so a read-only child may: an unknown task is a refusal value, not an error.
    expect(nested.result).not.toMatchObject({ code: 'mousse_read_only' })
    // Only the read-only grandchild exists.
    expect(d.engine.delegations.listForParentThread(child!.childThreadId)).toHaveLength(1)
  }, 30_000)
})

describe('ToolRegistry read-only gate', () => {
  const tool = (name: string, access: 'reads' | 'readsOthers' | 'actsAsCaller' | 'writesThreads' | 'startsThreads', readOnlySafe = false) => ({
    name, description: name, inputSchema: {}, access, class: 'read' as const, ...(readOnlySafe ? { readOnlySafe } : {}), handler: () => ({ text: 'ok' })
  })
  const turns = new AppToolTurns()
  for (const threadId of ['child', 'parent']) turns.register(appTurn({ threadId, runId: `run-${threadId}` }))
  const registry = new ToolRegistry({ activeRunId: (threadId) => `run-${threadId}`, readOnlyThread: (threadId) => threadId === 'child', turns })
    .register(tool('reads', 'reads'))
    .register(tool('readsOthers', 'readsOthers'))
    .register(tool('safe', 'actsAsCaller', true))
    .register(tool('acts', 'actsAsCaller'))
    .register(tool('writes', 'writesThreads'))
    .register(tool('starts', 'startsThreads'))
  const call = (name: string, threadId: string) =>
    registry.call(name, {}, {
      credential: { threadId, runId: `run-${threadId}`, provider: 'codex', accessLevel: 'lineage', binding: 'drained_turn', current: () => true },
      toolCallId: 'c',
      signal: new AbortController().signal
    })

  it.each([
    ['reads', true], ['readsOthers', true], ['safe', true], ['acts', false], ['writes', false], ['starts', false]
  ])('%s is %s for a read-only caller', async (name, allowed) => {
    if (allowed) await expect(call(name, 'child')).resolves.toMatchObject({ text: 'ok' })
    else expect(await denied(call(name, 'child'))).toMatchObject({ code: 'mousse_read_only', refused: { code: 'lacks_capability', retry: 'after_change', lacks: name === 'starts' ? 'threads.start' : name === 'writes' ? 'threads.write' : 'edit' } })
  })

  it.each(['reads', 'readsOthers', 'safe', 'acts', 'writes', 'starts'])('%s works for any other caller', async (name) => {
    await expect(call(name, 'parent')).resolves.toMatchObject({ text: 'ok' })
  })
})
