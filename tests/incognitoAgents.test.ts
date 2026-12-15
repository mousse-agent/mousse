/**
 * An incognito chat runs only on an agent whose history of it Mousse can keep off the disk or delete with it
 * (`HarnessDriver.incognito`, issue #3164): Claude Code, Codex and Pi. On OpenCode, Grok Build, ACP agents and
 * Antigravity, which keep history of their own, the service refuses it; an ordinary chat there is unaffected.
 *
 * Rows: each agent kind, an incognito chat and an ordinary one; the chat's turn, a subagent it starts, and a new
 * incognito chat named with a model; the flag a window reads (`InstanceSnapshot.incognito`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderCapabilities } from '../src/mms/harness/adapter'
import { ANTIGRAVITY_CAPABILITIES } from '../src/mms/harness/acp/presets/antigravity'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../src/mms/harness/drivers/claudeCode/adapter'
import { CODEX_CAPABILITIES } from '../src/mms/harness/drivers/codex/adapter'
import { CURSOR_CAPABILITIES } from '../src/mms/harness/drivers/cursor/adapter'
import { ProviderInstanceService } from '../src/mms/harness/instanceMap'
import { testHarness } from '../src/mms/run/testkit/harness'
import { INCOGNITO_AGENT_REFUSAL } from '../src/mms/lifecycle/IncognitoThreadReaper'
import type { ProviderDriverKind } from '../src/shared/providerInstances'
import { MousseMainService } from '../src/mms/MousseMainService'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import type { Thread } from '../src/shared/types'
import { PI_TEST_CAPABILITIES } from './support/piStub'
import { phase6Daemon, ScriptedAdapter, type Phase6Daemon } from './run/phase6Fixture'

interface Row {
  driver: ProviderDriverKind
  capabilities: ProviderCapabilities
  incognito: boolean
  /** The thread's selection; Pi keeps the profile default. */
  selection?: { instanceId: string; llmProvider: string; model: string }
}

const ROWS: Row[] = [
  { driver: 'claude', capabilities: CLAUDE_SUBSCRIPTION_CAPABILITIES, incognito: true, selection: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'vendor-model' } },
  { driver: 'codex', capabilities: CODEX_CAPABILITIES, incognito: true, selection: { instanceId: 'codex', llmProvider: 'codex', model: 'gpt-replay' } },
  { driver: 'pi', capabilities: PI_TEST_CAPABILITIES, incognito: true },
  { driver: 'antigravity', capabilities: ANTIGRAVITY_CAPABILITIES, incognito: false, selection: { instanceId: 'antigravity', llmProvider: 'antigravity', model: 'agent' } },
  { driver: 'cursor', capabilities: CURSOR_CAPABILITIES, incognito: false, selection: { instanceId: 'cursor', llmProvider: 'cursor', model: 'auto' } }
]

const homes: string[] = []
let daemon: Phase6Daemon | undefined
afterEach(async () => {
  await daemon?.stop().catch(() => undefined)
  daemon = undefined
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

function start(row: Row) {
  const home = mkdtempSync(join(tmpdir(), 'mousse-incognito-agents-'))
  homes.push(home)
  const seen: string[] = []
  const adapter = new ScriptedAdapter(row.driver, row.capabilities, (input) => {
    seen.push(input.threadId)
    return 'ok'
  })
  const instances = new ProviderInstanceService()
  if (row.driver === 'cursor') instances.setEntry('cursor', { driver: 'cursor', enabled: true, config: {} })
  const d = phase6Daemon(home, [adapter], { instances })
  daemon = d
  const thread = (incognito: boolean) => {
    const made = d.store.createThread(incognito ? 'Throwaway' : 'Ordinary', undefined, undefined, { started: true, ...(incognito ? { incognito: true } : {}) })
    if (row.selection) d.orch.setThreadModelOverride(made.id, row.selection)
    return made
  }
  /** Sends one message and waits for its run to end. */
  const turn = async (threadId: string) => {
    const sent = await d.orch.send('hello', false, { threadId, clientRequestId: `send-${threadId}`, awaitMode: 'ack' })
    await vi.waitFor(() => {
      const run = d.engine.listRuns(threadId).find((entry) => entry.runId === sent.runId)
      expect(['completed', 'failed', 'cancelled', 'interrupted']).toContain(run?.status)
    }, { timeout: 30_000 })
    return d.engine.listRuns(threadId).find((entry) => entry.runId === sent.runId)!
  }
  return { d, seen, thread, turn }
}

describe('an incognito chat\'s agent', () => {
  it.each(ROWS)('$driver: an incognito chat runs there only when the agent says it may; an ordinary one always does', async (row) => {
    const { seen, thread, turn } = start(row)
    const incognito = thread(true)
    const ran = await turn(incognito.id)
    if (row.incognito) {
      expect(ran.status).toBe('completed')
      expect(seen).toContain(incognito.id)
    } else {
      expect(ran.status).toBe('failed')
      expect(ran.outcome?.error).toContain(INCOGNITO_AGENT_REFUSAL)
      expect(seen).not.toContain(incognito.id)
    }
    // Control: an ordinary chat on the same agent is unaffected.
    const ordinary = thread(false)
    expect((await turn(ordinary.id)).status).toBe('completed')
    expect(seen).toContain(ordinary.id)
  }, 60_000)

  it.each([['subagent' as const], ['side' as const]])('a %s of an incognito chat is held to it too, on an agent that keeps its own history', async (relationship) => {
    const row = ROWS.find((entry) => entry.driver === 'antigravity')!
    const { d, seen, thread, turn } = start(row)
    const chat = thread(true)
    const below = d.store.createThread('Below it', undefined, undefined, { started: true, incognito: true, lineage: { parentThreadId: chat.id, rootThreadId: chat.id, relationship } })
    d.orch.setThreadModelOverride(below.id, row.selection!)
    const ran = await turn(below.id)
    expect(ran.status).toBe('failed')
    expect(ran.outcome?.error).toContain(INCOGNITO_AGENT_REFUSAL)
    expect(seen).not.toContain(below.id)
  }, 60_000)

  it('is said for each entry where a window reads it, so it can leave those agents out of an incognito chat\'s picker', async () => {
    const harness = testHarness({ adapters: ROWS.map((row) => new ScriptedAdapter(row.driver, row.capabilities, () => 'ok')), profileHome: mkdtempSync(join(tmpdir(), 'mousse-incognito-snapshots-')) })
    for (const row of ROWS) expect(harness.runsIncognito(row.driver), row.driver).toBe(row.incognito)
    const snapshots = await harness.instances.snapshots({ kind: 'device' })
    for (const snapshot of snapshots) {
      const row = ROWS.find((entry) => entry.driver === snapshot.driver)
      if (row) expect(snapshot.incognito, snapshot.instanceId).toBe(row.incognito)
    }
    expect(snapshots.some((snapshot) => snapshot.incognito === false)).toBe(true)
    expect(snapshots.some((snapshot) => snapshot.incognito === true)).toBe(true)
  })
})

describe('a new incognito chat named with a model', () => {
  let home: string
  let mms: MousseMainService | undefined
  afterEach(async () => {
    await mms?.stop().catch(() => undefined)
    mms = undefined
    delete process.env.MOUSSE_HOME
  })

  it('is refused on an agent that keeps its own history; an ordinary chat there, and an incognito one on Claude Code, are made', async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-incognito-create-'))
    homes.push(home)
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    // As the real drivers say it.
    for (const [driver, may] of [['claude', true], ['codex', true], ['pi', true], ['antigravity', false], ['cursor', false], ['opencode', false], ['acp', false]] as const)
      expect(mms.harness?.runsIncognito?.(driver), driver).toBe(may)
    const window = (method: string, params: Record<string, unknown>) =>
      dispatchMethod({ mms, globalSequence: () => 0, connection: { id: 'c-gui', clientType: 'gui' } } as unknown as HandlerContext, method, params)
    const antigravity = { instanceId: 'antigravity', model: 'agent' }
    await expect(window('threads.create', { name: 'Throwaway', incognito: true, model: antigravity })).rejects.toMatchObject({ code: 'incognito_agent_unsupported', message: INCOGNITO_AGENT_REFUSAL })
    expect(mms.threads.listAllThreads().filter((thread) => thread.incognito)).toEqual([])
    const ordinary = (await window('threads.create', { name: 'Ordinary', model: antigravity })) as { thread: Thread }
    expect(ordinary.thread.modelOverride?.instanceId).toBe('antigravity')
    const claude = (await window('threads.create', { name: 'Throwaway', incognito: true, model: { instanceId: 'claude', model: 'sonnet' } })) as { thread: Thread }
    expect(claude.thread.incognito).toBe(true)
  }, 60_000)
})
