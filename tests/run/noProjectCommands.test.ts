/**
 * A thread with no project runs `background_run` and command monitors in the folder its agent works in (the one its
 * runtime keeps for it, `ProviderAdapter.standaloneWorkspace`), instead of refusing for want of a project folder.
 * A real `OrchestratorService` and Run Engine over a temporary profile; the provider is scripted and calls the real
 * tools' handlers over the orchestrator's tool host during its turn, the way an agent's MCP call reaches them.
 */
import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TurnInput } from '../../src/mms/harness/types'
import { ThreadMonitors } from '../../src/mms/monitors/ThreadMonitors'
import type { ToolCallContext, ToolOutcome } from '../../src/mms/run/mcp/appTools'
import { monitorTools } from '../../src/mms/run/mcp/appTools/monitors'
import { PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 30_000 })

class FakeChild extends EventEmitter {
  readonly stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined })
  readonly stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined })
  pid = 4242
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
}

describe('commands in a thread with no project', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined

  afterEach(async () => {
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /** A profile whose agent, in its turn, starts `background_run` and a command monitor; each spawn's folder is kept. */
  const world = () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-no-project-')))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const own = join(home, 'own-folders')
    const results: Record<string, ToolOutcome> = {}
    const call = (input: TurnInput, name: string, args: Record<string, unknown>) => {
      const tool = monitorTools(d.orch.mcpToolHost()).find((candidate) => candidate.name === name)!
      // The turn the orchestrator registered for the run, as the MCP server finds it for a call.
      const turn = (d.orch as unknown as { appToolTurns: { get(runId: string): unknown } }).appToolTurns.get(input.runId)
      const ctx = { caller: { threadId: input.threadId, runId: input.runId, provider: 'test', accessLevel: 'manage' }, turn, toolCallId: `${name}-${input.runId}`, transport: 'mcp' } as unknown as ToolCallContext
      return tool.handler(args, ctx) as ToolOutcome
    }
    const adapter = piAdapter(async (input) => {
      results[`${input.threadId}:background_run`] = call(input, 'background_run', { description: 'build', command: 'make' })
      results[`${input.threadId}:monitor_start`] = call(input, 'monitor_start', { description: 'watch', command: 'tail -f log' })
      return 'started'
    })
    // The folder the runtime keeps for a thread with no project, as each real runtime does.
    Object.assign(adapter, { standaloneWorkspace: (threadId: string) => join(own, threadId) })
    const d = phase6Daemon(home, [adapter])
    daemon = d
    const spawned: Array<string | undefined> = []
    d.orch.setMonitors(new ThreadMonitors({
      env: () => ({ PATH: '/usr/bin' }),
      post: () => undefined,
      changed: () => undefined,
      spawn: (_command: string, options: SpawnOptions) => {
        spawned.push(options.cwd === undefined ? undefined : String(options.cwd))
        return new FakeChild() as unknown as ChildProcess
      },
      kill: () => undefined,
      platform: 'linux'
    }))
    const run = async (projectId?: string) => {
      const thread = d.store.createThread('Work', projectId)
      d.orch.setThreadModelOverride(thread.id, PI)
      await d.orch.send('Build it', false, { threadId: thread.id, clientRequestId: `send-${thread.id}` })
      await waitFor(() => Boolean(results[`${thread.id}:monitor_start`]), 'the agent called both tools')
      return { thread, background: results[`${thread.id}:background_run`]!, monitor: results[`${thread.id}:monitor_start`]! }
    }
    return { d, home, own, spawned, run }
  }

  it('runs them in the folder its agent works in', async () => {
    const w = world()
    const { thread, background, monitor } = await w.run()
    expect(background.isError).toBeFalsy()
    expect(monitor.isError).toBeFalsy()
    expect(w.spawned).toEqual([join(w.own, thread.id), join(w.own, thread.id)])
  })

  it('a thread in a project still runs them in the project folder, never its runtime\'s own folder', async () => {
    const w = world()
    mkdirSync(join(w.home, 'project'))
    const project = w.d.projects.openProject(join(w.home, 'project'))
    const { background, monitor } = await w.run(project.id)
    expect(background.isError).toBeFalsy()
    expect(monitor.isError).toBeFalsy()
    expect(w.spawned).toHaveLength(2)
    for (const cwd of w.spawned) expect(cwd).not.toContain(w.own)
  })
})
