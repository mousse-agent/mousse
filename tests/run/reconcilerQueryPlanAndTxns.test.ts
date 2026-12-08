import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { EffectOutbox } from '../../src/mms/run/EffectOutbox'
import { Inbox } from '../../src/mms/run/Inbox'
import { McpCredentials } from '../../src/mms/run/mcp/McpCredentials'
import { Reconciler } from '../../src/mms/run/Reconciler'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { ToolInvocations } from '../../src/mms/run/ToolInvocations'
import { deliverBotResults } from '../../src/mms/run/delegation/botPort'
import { TERMINAL_RUN_STATUSES } from '../../src/mms/run/types'

const T0 = Date.parse('2026-12-08T19:00:00.000Z')

function explain(db: ProfileDatabase, sql: string, ...params: unknown[]): string[] {
  return db.database
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(params as never[]))
    .map((row) => String((row as { detail?: unknown }).detail ?? ''))
}

function spyBeginImmediate(db: ProfileDatabase): { count: () => number; reset: () => void } {
  let count = 0
  const rawExec = db.database.exec.bind(db.database)
  db.database.exec = ((sql: string) => {
    if (sql.trim().toUpperCase().startsWith('BEGIN IMMEDIATE')) count++
    return rawExec(sql)
  }) as typeof db.database.exec
  return {
    count: () => count,
    reset: () => {
      count = 0
    }
  }
}

describe('Reconciler query plans and idle write transactions', () => {
  let profileHome: string | undefined
  let db: ProfileDatabase | undefined

  afterEach(() => {
    db?.close()
    db = undefined
    if (profileHome) rmSync(profileHome, { recursive: true, force: true })
    profileHome = undefined
  })

  const setup = () => {
    profileHome = mkdtempSync(join(tmpdir(), 'mousse-reconciler-perf-'))
    let clock = T0
    db = new ProfileDatabase({ profileHome, clock: () => clock })
    const store = new RunStore(db)
    const now = () => new Date(clock).toISOString()
    const outbox = new EffectOutbox(store, { now })
    const tools = new ToolInvocations(store)
    const credentials = new McpCredentials(store)
    const engine = new RunEngine({ store, outbox, tools, now, pid: 1 })
    const botPort = { onSubagentSettled: () => false }
    const reconciler = new Reconciler({
      store,
      outbox,
      tools,
      now,
      credentials,
      botResults: () => deliverBotResults(store, botPort, () => undefined)
    })
    return {
      db,
      store,
      outbox,
      tools,
      credentials,
      engine,
      reconciler,
      now,
      advance: (ms: number) => {
        clock += ms
      }
    }
  }

  it('uses partial indexes instead of full-table scans for all 5-second reconciler queries', async () => {
    const { db, store, outbox, tools, engine, reconciler, now } = setup()

    // Seed realistic history: many terminal runs, acknowledged inbox rows, committed tools, plus a few active rows.
    for (let i = 0; i < 60; i++) {
      const sent = await engine.dispatch({
        kind: 'send',
        threadId: `hist-${i}`,
        clientRequestId: `req-hist-${i}`,
        source: 'gui'
      })
      if (sent.status !== 'accepted') throw new Error('expected accepted')
      engine.markStarting(sent.runId)
      const running = engine.markRunning(sent.runId)
      tools.start({
        invocationId: `call-${i}`,
        runId: running.runId,
        attemptId: running.activeAttemptId!,
        tool: 'read_file',
        argsDigest: 'd',
        now: now()
      })
      tools.commit(`call-${i}`, now())
      engine.markTerminal(running.runId, 'completed', {})
    }

    const inbox = new Inbox(store)
    for (let i = 0; i < 40; i++) {
      const row = inbox.append({
        threadId: `hist-${i}`,
        kind: 'reconcile_notice',
        payload: { kind: 'note', n: i }
      })
      inbox.markAcknowledged([row.inboxId])
    }
    inbox.append({ threadId: 'active-thread', kind: 'reconcile_notice', payload: { kind: 'note' } })
    const active = await engine.dispatch({
      kind: 'send',
      threadId: 'active-thread',
      clientRequestId: 'req-active',
      source: 'gui'
    })
    if (active.status !== 'accepted') throw new Error('expected accepted')
    engine.markStarting(active.runId)
    engine.markRunning(active.runId)
    expect(outbox.listForRun(active.runId).length).toBeGreaterThanOrEqual(0)

    // Capture the exact SQL each production reconciler path executes and verify its query plan.
    const captured: string[] = []
    const origStatement = db.statement.bind(db)
    db.statement = ((sql: string) => {
      captured.push(sql)
      return origStatement(sql)
    }) as typeof db.statement

    const planFor = (label: string, run: () => void, params: unknown[] = []): string => {
      captured.length = 0
      run()
      const sql = captured.find((q) => q.trim().toUpperCase().startsWith('SELECT'))
      if (!sql) throw new Error(`no SELECT captured for ${label}`)
      return explain(db, sql, ...params).join(' | ')
    }

    const nonTerminalPlan = planFor('listNonTerminalRuns', () => {
      expect(store.listNonTerminalRuns()).toHaveLength(1)
    })
    expect(nonTerminalPlan).toContain('runs_non_terminal')

    const botResultsPlan = planFor('deliverBotResults', () => {
      deliverBotResults(store, { onSubagentSettled: () => false }, () => undefined)
    })
    expect(botResultsPlan).toContain('inbox_pending')
    expect(botResultsPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY')

    const deliveredPlan = planFor('listDeliveredWithEffect', () => {
      inbox.listDeliveredWithEffect()
    })
    expect(deliveredPlan).toContain('inbox_delivered_effect')
    expect(deliveredPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY')

    const terminal = [...TERMINAL_RUN_STATUSES]
    const toolsPlan = planFor(
      'toolsOnTerminalRuns',
      () => {
        reconciler.runOnce()
        // Keep only the tool_invocations query from the pass.
        const toolSql = captured.find((q) => q.includes('FROM tool_invocations'))
        captured.length = 0
        if (toolSql) captured.push(toolSql)
      },
      terminal
    )
    expect(toolsPlan).toContain('tool_invocations_started')
  })

  it('opens zero write transactions and reads non-terminal runs once during an idle reconciler pass', async () => {
    const { db, store, credentials, engine, reconciler } = setup()
    const sent = await engine.dispatch({
      kind: 'send',
      threadId: 't-idle',
      clientRequestId: 'req-idle',
      source: 'gui'
    })
    if (sent.status !== 'accepted') throw new Error('expected accepted')
    engine.markStarting(sent.runId)
    engine.markRunning(sent.runId)
    credentials.mint({ threadId: 't-idle', runId: sent.runId, provider: 'codex' })
    // Include pending quiet notes on idle threads (common in real profiles) to prove wakeThreads skips write txns.
    const inbox = new Inbox(store)
    for (let i = 0; i < 5; i++) {
      inbox.append({
        threadId: `quiet-${i}`,
        kind: 'reconcile_notice',
        payload: { kind: 'agent_note', attention: 'none', text: `quiet ${i}` }
      })
    }

    const txns = spyBeginImmediate(db)
    let nonTerminalCalls = 0
    const origListNonTerminal = store.listNonTerminalRuns.bind(store)
    store.listNonTerminalRuns = () => {
      nonTerminalCalls++
      return origListNonTerminal()
    }

    txns.reset()
    const report = reconciler.runOnce()

    expect(report.expiredLeases).toEqual([])
    expect(report.staleRuns).toEqual([])
    expect(report.forcedInterrupts).toEqual([])
    expect(report.queuedStarts).toEqual([])
    expect(report.strandedCancelled).toEqual([])
    expect(report.outcomeUnknownTools).toEqual([])
    expect(report.prunedCredentials).toBe(0)
    // Idle pass must not open any BEGIN IMMEDIATE write transactions on run.db.
    expect(txns.count()).toBe(0)
    // Reconciler rules share the non-terminal snapshot instead of scanning runs 3 times.
    expect(nonTerminalCalls).toBe(1)
  })
})
