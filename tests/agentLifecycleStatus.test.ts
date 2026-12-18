import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentRegistry } from '../src/mms/agents/AgentRegistry'
import { shouldFinalizeAgent, type OrchestratorService } from '../src/mms/orchestrator/OrchestratorService'
import { testOrchestrator } from './run/testOrchestrator'
import { TaskQueue } from '../src/mms/tasks/TaskQueue'
import { PtyManager } from '../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../src/mms/worktree/WorktreeManager'
import { type Agent, type Task } from '../src/shared/types'
import { getDefaultSettings } from '../src/shared/settings'

const tempRoots: string[] = []
const originalMousseHome = process.env.MOUSSE_HOME

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  if (originalMousseHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = originalMousseHome
})

function makeTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'mousse-lifecycle-'))
  process.env.MOUSSE_HOME = join(root, '.home')
  execFileSync('git', ['init'], { cwd: root })
  execFileSync('git', ['config', 'user.email', 'tests@mousse.local'], { cwd: root })
  execFileSync('git', ['config', 'user.name', 'Mousse Tests'], { cwd: root })
  writeFileSync(join(root, 'README.md'), '# Test repository\n')
  execFileSync('git', ['add', 'README.md'], { cwd: root })
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: root })
  tempRoots.push(root)
  return root
}

function createOrchestrator(root: string): {
  orchestrator: OrchestratorService
  agents: AgentRegistry
  tasks: TaskQueue
  worktrees: WorktreeManager
} {
  const agents = new AgentRegistry()
  const tasks = new TaskQueue()
  const worktrees = new WorktreeManager(root)
  const ptyManager = new PtyManager()
  const settingsStore = {
    get: () => getDefaultSettings()
  }
  const providerAuth = {
    getConnectedProviders: () => []
  }

  const { orchestrator } = testOrchestrator(
    agents,
    tasks,
    worktrees,
    ptyManager,
    settingsStore as never,
    providerAuth as never
  )
  return { orchestrator, agents, tasks, worktrees }
}

function seedRunningGuiAgent(
  agents: AgentRegistry,
  tasks: TaskQueue,
  overrides: Partial<Agent> = {}
): { agent: Agent; task: Task } {
  const agent = agents.create({
    cliType: 'mousse',
    worktreePath: overrides.worktreePath ?? '/tmp/wt',
    branch: overrides.branch ?? 'mousse/agent-abcd1234',
    executionMode: 'gui',
    status: 'running',
    task: 'Implement the feature',
    ...overrides
  })
  const task = tasks.createTask({ description: agent.task, agentId: agent.id, status: 'in_progress' })
  return { agent, task }
}

describe('status normalization and terminal helpers', () => {
  it('loads agents and tasks with normalized statuses', () => {
    const agents = new AgentRegistry()
    const tasks = new TaskQueue()
    agents.load([
      {
        id: 'a1',
        cliType: 'mousse',
        worktreePath: '/wt',
        branch: 'b',
        executionMode: 'gui',
        status: 'running' as Agent['status'],
        task: 't',
        createdAt: new Date().toISOString()
      },
      {
        id: 'a2',
        cliType: 'mousse',
        worktreePath: '/wt2',
        branch: 'b2',
        executionMode: 'gui',
        status: 'bogus' as Agent['status'],
        task: 't2',
        createdAt: new Date().toISOString()
      }
    ])
    tasks.load([
      {
        id: 't1',
        status: 'completed',
        description: 'done',
        createdAt: new Date().toISOString()
      },
      {
        id: 't2',
        status: 'nope' as Task['status'],
        description: 'bad',
        createdAt: new Date().toISOString()
      }
    ])

    expect(agents.get('a1')?.status).toBe('running')
    expect(agents.get('a2')?.status).toBe('failed')
    expect(tasks.get('t1')?.status).toBe('completed')
    expect(tasks.get('t2')?.status).toBe('failed')
  })
})

describe('cancellation vs completed', () => {
  it('marks stop-without-merge as cancelled and keeps the worktree', async () => {
    const root = makeTempRoot()
    const { orchestrator, agents, tasks, worktrees } = createOrchestrator(root)
    await worktrees.init()
    const wt = await worktrees.createWorktree('11111111-1111-1111-1111-111111111111')
    const { agent } = seedRunningGuiAgent(agents, tasks, {
      worktreePath: wt.path,
      branch: wt.branch
    })

    const logs = await orchestrator.stopAgent(agent.id, false)

    expect(agents.get(agent.id)?.status).toBe('cancelled')
    expect(tasks.findByAgentId(agent.id)?.status).toBe('cancelled')
    expect(logs.some((line) => line.includes('cancelled'))).toBe(true)
    expect(existsSync(wt.path)).toBe(true)
    expect(shouldFinalizeAgent('cancelled', false)).toBe(false)
  })
})

describe('legacy agent settlement', () => {
  it('never resumes a cancelled agent', () => {
    const root = makeTempRoot()
    const { orchestrator, agents, tasks } = createOrchestrator(root)
    const { agent } = seedRunningGuiAgent(agents, tasks)
    agents.updateStatus(agent.id, 'cancelled')
    expect(agents.updateStatus(agent.id, 'running')?.status ?? agents.get(agent.id)?.status).toBe('cancelled')
    expect(orchestrator.getActiveAgents()).toEqual([])
  })
})

describe('orphan worktree detection', () => {
  it('reports ghost non-git directories without deleting them', async () => {
    const root = makeTempRoot()
    const manager = new WorktreeManager(root)
    await manager.init()

    const ghostPath = join(root, '.mousse-worktrees', 'agent-deadbeef')
    mkdirSync(ghostPath, { recursive: true })
    writeFileSync(join(ghostPath, 'notes.txt'), 'progress only')

    const typoPath = join(root, '.mousse-worktrees', 'progres-only-typo')
    mkdirSync(typoPath, { recursive: true })

    const report = await manager.scanOrphanWorktrees([])

    expect(report.ghostDirectories.some((entry) => entry.path === ghostPath)).toBe(true)
    expect(report.ghostDirectories.some((entry) => entry.path === typoPath)).toBe(true)
    expect(existsSync(ghostPath)).toBe(true)
    expect(existsSync(typoPath)).toBe(true)

    const refused = await manager.cleanupValidatedAgentWorktree({
      path: join(root, 'src'),
      branch: 'main'
    })
    expect(refused.success).toBe(false)
    expect(refused.error).toMatch(/not a validated agent worktree/i)
  })

  it('removes only validated agent worktrees on explicit cleanup', async () => {
    const root = makeTempRoot()
    const manager = new WorktreeManager(root)
    await manager.init()

    // A validated agent worktree can be explicitly cleaned up.
    const wt = await manager.createWorktree('33333333-3333-3333-3333-333333333333')
    expect(existsSync(wt.path)).toBe(true)
    expect(manager.isValidatedAgentWorktreePath(wt.path)).toBe(true)

    const ghost = join(root, '.mousse-worktrees', 'random-folder')
    mkdirSync(ghost, { recursive: true })

    const results = await manager.cleanupValidatedAgentWorktrees([wt], { keepIgnored: { owner: mkdtempSync(join(tmpdir(), 'mousse-cleanup-owner-')) } })
    expect(results[0]?.success).toBe(true)
    expect(existsSync(wt.path)).toBe(false)
    expect(existsSync(ghost)).toBe(true)
  })
})
