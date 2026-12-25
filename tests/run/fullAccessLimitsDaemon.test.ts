/**
 * A call Claude Code's own check stops runs without asking only in a turn that really is in Full access. A thread set
 * to Full access whose turn is held below it (a device's limit, a scheduled job's, the thread it belongs to, the
 * user's Claude settings) asks about the same call. A real orchestrator, run engine, Claude driver and provider
 * service; only the Claude Code process is replaced.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { claudeCodeDriver } from '../../src/mms/harness/drivers/claudeCode'
import { withBuiltInAgents } from '../../src/mms/run/testkit/harness'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { jobPermissionRequest } from '../../src/mms/scheduled/jobPermission'
import type { PermissionMode } from '../../src/shared/permissionMode'
import { FakeClaudeCli } from './fakeClaudeCli'
import { CLAUDE, phase6Daemon, waitFor } from './phase6Fixture'
import { ScriptedPi } from './subagentWorld'

const COMMAND = { command: 'rm -f $S/*.png' }
const OWN_CHECK = {
  decisionReason: 'Dangerous rm operation on possibly-empty variable path: $S/*.png',
  decisionReasonType: 'safetyCheck',
  decisionReasonCode: 'wide_removal',
  suppressAlwaysAllowRule: true
}

describe('Claude Code\'s own check in a thread set to Full access', () => {
  let home: string
  const stops: Array<() => Promise<void> | void> = []
  beforeEach(() => {
    home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-full-limits-'))
    vi.stubEnv('MOUSSE_HOME', home)
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude-config'))
    mkdirSync(join(home, 'claude-config'))
  })
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await Promise.resolve(stop()).catch(() => undefined)
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })

  /** A daemon whose every Claude turn makes that one call; the cards it raises are rejected and listed. */
  function daemon() {
    const binary = join(home, 'claude')
    if (process.platform === 'win32') {
      writeFileSync(join(home, 'claude.js'), "console.log('2.1.354 (Claude Code)')\n")
      writeFileSync(binary, 'exec node "$basedir/claude.js" "$@"\n')
    } else writeFileSync(binary, "#!/bin/sh\necho '2.1.354 (Claude Code)'\n")
    chmodSync(binary, 0o755)
    mkdirSync(join(home, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(home, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
    const decisions: string[] = []
    const cards: string[] = []
    const cli = new FakeClaudeCli()
    cli.reply = (message, process) => {
      void process.options.canUseTool!('Bash', COMMAND, { signal: new AbortController().signal, toolUseID: 'use-1', ...OWN_CHECK } as never).then((decision) => {
        decisions.push(decision.behavior)
        process.answer(String(message.uuid), 'done')
      })
    }
    const questions = new UserQuestionService()
    questions.on('pending', ({ requestId, questions: asked }) => {
      cards.push(asked[0].prompt.split('\n')[0]!)
      questions.submitAnswers(requestId, { permission: 'reject' }, { kind: 'user' })
    })
    const service = new ClaudeSubscriptionProviderService(home, questions, {
      launchConfig: () => ({ binaryPath: binary }),
      baseEnv: () => ({ ...process.env, ANTHROPIC_API_KEY: 'sk-ant-api03-fake-local' }),
      query: cli.query,
      reap: async () => 'ended',
      runAuth: vi.fn(async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }))
    })
    stops.push(() => service.stop())
    const instances = withBuiltInAgents()
    instances.setEntry('claude', { driver: 'claude', enabled: true, config: { binaryPath: binary } })
    // A parent on another agent, which starts a subagent on Claude Code.
    const started: { childThreadId?: string; childRunId?: string } = {}
    const parentAdapter = new ScriptedPi(async (_input, delegation) => {
      Object.assign(started, await delegation!.delegateTask({ prompt: 'go', workspace: 'isolated', role: 'implement', instanceId: 'claude', model: 'sonnet' }, { toolCallId: 'start' }))
      return 'Started.'
    })
    const d = phase6Daemon(home, [parentAdapter], { drivers: [claudeCodeDriver({ builtIn: () => service })], instances })
    stops.push(d.stop)
    const thread = () => {
      const created = d.store.createThread('Own')
      d.orch.setThreadModelOverride(created.id, CLAUDE)
      d.store.updateThreadMeta(created.id, { permissionMode: 'full' })
      return created
    }
    /** A thread in Full access and the subagent it started, after the subagent's first turn. */
    const family = async () => {
      mkdirSync(join(home, 'project'))
      const parent = d.store.createThread('Parent', d.projects.openProject(join(home, 'project')).id)
      d.store.updateThreadMeta(parent.id, { permissionMode: 'full' })
      await d.orch.send('start', false, { threadId: parent.id, clientRequestId: 'start' })
      expect(started.childRunId, JSON.stringify(started)).toBeTruthy()
      await settled(started.childRunId!, started.childThreadId!)
      return { parent, childThreadId: started.childThreadId! }
    }
    const settled = (runId: string, threadId: string) =>
      waitFor(() => d.engine.getRun(runId)?.status === 'completed' && !d.orch.isConversationHistoryBusy(threadId), 'the turn')
    let sent = 0
    /** Runs one turn and says what mode it had, what became of the call, and which cards it raised. */
    const turn = async (threadId: string, permissionMode?: PermissionMode) => {
      decisions.length = 0
      cards.length = 0
      const { runId } = await d.orch.send('go', false, { threadId, clientRequestId: `go-${sent += 1}`, ...(permissionMode ? { permissionMode } : {}) })
      await settled(runId!, threadId)
      return { mode: d.engine.bindingForRun(runId!)?.policy.permissionMode, decisions: [...decisions], cards: [...cards] }
    }
    return { d, thread, family, turn }
  }

  const RUNS = { mode: 'full', decisions: ['allow'], cards: [] }
  const asks = (mode: PermissionMode) => ({ mode, decisions: ['deny'], cards: ['Allow Claude Code to run a command (Bash)?'] })

  it('runs with no card when nothing limits the turn, and asks at the limit of the device or the job that sent it', async () => {
    const { thread, turn } = daemon()
    const own = thread()
    expect(await turn(own.id)).toEqual(RUNS)
    // A linked device limited to Auto-accept edits, and a job whose creator held Ask.
    expect(await turn(own.id, 'accept_edits')).toEqual(asks('accept_edits'))
    expect(await turn(own.id, jobPermissionRequest({ permissionMode: 'full', permissionCeiling: 'ask' }))).toEqual(asks('ask'))
    // The limit was those turns' own.
    expect(await turn(own.id)).toEqual(RUNS)
  }, 60_000)

  it('runs a subagent in the mode it was made with, the mode of the thread that made it', async () => {
    const { d, family, turn } = daemon()
    const { parent, childThreadId } = await family()
    expect(await turn(childThreadId)).toEqual(RUNS)
    expect(d.store.getThread(childThreadId)?.permissionMode).toBe(d.store.getThread(parent.id)?.permissionMode)
  }, 60_000)

  it('refuses a turn in Full access when the user\'s Claude settings forbid it, instead of running it in another mode', async () => {
    const { d, thread } = daemon()
    const own = thread()
    writeFileSync(join(home, 'claude-config', 'settings.json'), JSON.stringify({ permissions: { disableBypassPermissionsMode: 'disable' } }))
    const answer = await d.orch.send('go', false, { threadId: own.id, clientRequestId: 'forbidden' }).catch((error: Error) => ({ message: error.message }))
    expect(JSON.stringify(answer)).toContain('Claude Code has no Full access')
    expect(d.engine.listRuns(own.id).filter((run) => run.status === 'completed')).toEqual([])
    expect(d.store.getThread(own.id)?.permissionMode).toBe('full')
  }, 60_000)
})
