/**
 * Thread runtimes over the protocol: multi-tenant isolation, PTY replay, questions and daemon restart.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'

describe('ThreadRuntime over the protocol', () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let ownerToken: string
  let endpoint: string

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-rt4-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({
      homeDir: home,
      headless: true,
      ownerKind: 'test'
    })
    await mms.start()
    ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
  })

  afterEach(async () => {
    await server.stop()
    await mms.stop()
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      /* Windows EPERM when handles linger — best-effort */
    }
    delete process.env.MOUSSE_HOME
  })

  async function client(): Promise<LocalMmsClient> {
    const c = new LocalMmsClient({
      homeDir: home,
      ownerToken,
      endpoint,
      clientType: 'test'
    })
    await c.connect()
    return c
  }

  it('a terminal on a chat with no project opens while a turn runs and leaves the turn its lease', async () => {
    const thread = mms.threads.createThread('NoProjectTurn')
    const directory = mms.threads.getThreadDir(thread.id)
    const lease = join(directory, 'execution.lease')
    // A running turn holds the thread's writer lease.
    const turn = tryAcquireExecutionLease(directory, { source: 'orchestrator' })!
    expect(turn).toBeTruthy()
    const c = await client()
    const script = join(home, 'echo.cjs')
    writeFileSync(script, 'process.stdin.on("data",(d)=>process.stdout.write("echo:"+d));setInterval(()=>{},1000)')
    const quote = (value: string) => process.platform === 'win32' ? `'${value.replace(/'/g, "''")}'` : `'${value.replace(/'/g, `'"'"'`)}'`
    const created = await c.request<{ ptyId: string }>('pty.create', {
      threadId: thread.id, agentId: '__project-shell__:tab-1'
    })
    await c.request('pty.write', { ptyId: created.ptyId, data: `${process.platform === 'win32' ? '& ' : ''}${quote(process.execPath)} ${quote(script)}\r` })
    expect(mms.ptyManager.isAlive(created.ptyId)).toBe(true)
    await c.request('pty.write', { ptyId: created.ptyId, data: 'typed\r' })
    await vi.waitFor(async () => {
      const { chunks } = await c.request<{ chunks: Array<{ data: string }> }>('pty.outputSince', { ptyId: created.ptyId, afterSequence: 0 })
      expect(chunks.map((chunk) => chunk.data).join('')).toContain('echo:typed')
    }, { timeout: 10_000 })
    // The lease is still the turn's.
    expect(JSON.parse(readFileSync(lease, 'utf8')).token).toBe(turn.owner.token)
    releaseExecutionLeaseHandle(turn)

    // With the turn over and the terminal still open, the next turn takes the lease at once.
    const next = tryAcquireExecutionLease(directory, { source: 'orchestrator' })
    expect(next).toBeTruthy()
    releaseExecutionLeaseHandle(next!)
    await c.request('pty.kill', { ptyId: created.ptyId })
    await c.close()
  })

  it('a terminal in a project without Git opens in its folder while a turn runs, though the thread asks for a worktree', async () => {
    const folder = join(home, 'plain'); mkdirSync(folder)
    const thread = mms.threads.createThread('Plain folder', mms.projects.openProject(folder).id)
    vi.spyOn(mms.orchestrator, 'isTurnActive').mockReturnValue(true)
    const turn = tryAcquireExecutionLease(mms.threads.getThreadDir(thread.id), { source: 'orchestrator' })!
    const c = await client()
    const { ptyId } = await c.request<{ ptyId: string }>('pty.create', { threadId: thread.id, agentId: '__project-shell__:tab-1' })
    expect(realpathSync(mms.ptyManager.runningTerminals().find((terminal) => terminal.ptyId === ptyId)!.cwd)).toBe(realpathSync(folder))
    releaseExecutionLeaseHandle(turn)
    await c.request('pty.kill', { ptyId })
    await c.close()
  })

  it.each(['interactive', 'gui', 'headless'] as const)('daemon restart marks running and starting %s agents interrupted and leaves ready ones', async (executionMode) => {
    const thread = mms.threads.createThread('Restart')
    const agents = mms.threadRuntimes.getOrHydrate(thread.id).agents
    // Interactive agents are only interrupted when their recorded PTY died with the daemon.
    const base = { cliType: 'codex' as const, worktreePath: home, branch: 'restart-test', executionMode, ...(executionMode === 'interactive' ? { ptyId: 'stale-pty-id' } : {}) }
    const running = agents.create({ ...base, status: 'running', task: 'running work' })
    const starting = agents.create({ ...base, status: 'starting', task: 'starting work' })
    const ready = agents.create({ ...base, status: 'ready', task: 'ready work' })
    mms.threadRuntimes.restoreOnStartup()
    const statusOf = (id: string) => mms.threadRuntimes.listAgents(thread.id).find((x) => x.id === id)?.status
    expect(statusOf(running.id)).toBe('interrupted')
    expect(statusOf(starting.id)).toBe('interrupted')
    expect(statusOf(ready.id)).toBe('ready')
  })

  describe('saved approval requests (SPEC §17)', () => {
    const approvalQuestion = [{ id: 'permission', prompt: 'Allow Claude Code to run a command (Bash)?\nnpm test', options: [{ id: 'allow', label: 'Allow once' }, { id: 'reject', label: 'Reject' }] }]
    const approvalTag = {
      action: 'command' as const,
      permissionKey: 'claude:command',
      options: [{ id: 'allow', decision: 'allow' as const, scope: 'once' as const }, { id: 'reject', decision: 'reject' as const }],
      tool: { name: 'Bash', input: { command: 'npm test' }, cwd: '/work/app' }
    }
    const startRun = async (threadId: string, key = 'approval-run') => {
      const sent = await mms.runEngine.dispatch({ kind: 'send', threadId, clientRequestId: key, source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('send rejected')
      mms.runEngine.markStarting(sent.runId)
      const run = mms.runEngine.markRunning(sent.runId)
      // The binding a real turn records: it says which mode the run asks under and who started it.
      mms.runEngine.recordExecutionBinding(run.runId, {
        instanceId: 'claude-subscription', driver: 'claude-code', accountGeneration: 0, homeId: 'default', configRevision: 0, model: 'sonnet',
        policy: { mode: 'default', origin: 'interactive', approvals: 'ask', permissionMode: 'ask' }
      } as never)
      return run
    }
    const clientAs = async (clientType: 'gui' | 'cli'): Promise<LocalMmsClient> => {
      const c = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType })
      await c.connect()
      return c
    }
    type Answer = { ok: boolean; reason?: string; decision?: string; answeredBy?: { kind: string; via?: string }; cancelReason?: string }

    it('orchestrator.send takes no approval or answerer fields: they are the daemon\'s own', async () => {
      const thread = mms.threads.createThread('NoInternals')
      const c = await clientAs('cli')
      for (const field of [{ permissionDecisions: [] }, { bindDelivery: { requestIds: ['r'] } }, { deliverApprovals: true }, { actor: { kind: 'user' } }])
        await expect(c.request('orchestrator.send', { threadId: thread.id, content: 'hi', ...field })).rejects.toBeTruthy()
      expect(mms.orchestrator.getMessagesForPersistence(thread.id)).toEqual([])
      await c.close()
    })
  })
})
