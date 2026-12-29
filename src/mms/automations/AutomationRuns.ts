import { randomUUID } from 'node:crypto'
import { ProfileDatabase, type Migration } from '../run/db/ProfileDatabase'
import {
  isRunLevel,
  RUN_STEP_STATES,
  runReportNotice,
  tuningText,
  TUNING_IN_PROMPT,
  type AutomationInbox,
  type InboxAssignee,
  type InboxCounts,
  type InboxItem,
  type InboxItemKind,
  type InboxRun,
  type InboxRunState,
  type RunLevel,
  type RunModelUsage,
  type RunStep,
  type RunStepState,
  type TuningNote
} from '../../shared/automationInbox'

/**
 * The Automations inbox in the daemon (`automations/automations.db`): one row per run of an automation, from the
 * moment the scheduler claims it until it ends, with the steps and the report its agent gave (`run_report`), whether the
 * person opened it, the tokens and known cost of its turn, and the Needs you queue: unresolved items (a `needs_you`
 * report, a failed run, an open approval or question on the run's thread), each assigned to the person or to the
 * automation's bot. Opening a run closes its failure; a question closes when it is answered, there or in the thread, and
 * the run goes on with the turn that answer starts (`goingOn`). Resolve closes either. What a run said and made is not kept here: it is its thread's (`runAnswer.ts`). Tuning notes
 * (calibration given on a run) and what an automation was made from live here too.
 */

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE runs(
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        job_name TEXT NOT NULL,
        number INTEGER NOT NULL,
        occurrence_key TEXT NOT NULL,
        project_id TEXT,
        bot_id TEXT,
        activation_id TEXT,
        thread_id TEXT,
        engine_run_id TEXT,
        assignee TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        state TEXT NOT NULL,
        until TEXT,
        level TEXT,
        summary TEXT,
        reported_at TEXT,
        error TEXT,
        usage TEXT NOT NULL DEFAULT '[]',
        UNIQUE(job_id, occurrence_key)
      ) STRICT;
      CREATE INDEX runs_thread ON runs(thread_id);
      CREATE INDEX runs_engine ON runs(engine_run_id);
      CREATE INDEX runs_activation ON runs(activation_id);
      CREATE INDEX runs_started ON runs(started_at);
      CREATE TABLE items(
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL DEFAULT '',
        assignee TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by TEXT,
        resolve_batch INTEGER,
        UNIQUE(run_id, kind, ref)
      ) STRICT;
      CREATE INDEX items_open ON items(resolved_at);
      CREATE TABLE tuning(
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        run_id TEXT,
        run_number INTEGER,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX tuning_job ON tuning(job_id, created_at);
      CREATE TABLE meta(
        job_id TEXT PRIMARY KEY,
        origin_thread_id TEXT,
        context TEXT
      ) STRICT;
    `
  },
  {
    // A run's checklist, suggested answers, its reply's files, when the person opened it, and the turns that are no
    // engine run of its own: a workflow's, a saved agent's and those their answers started. What ended before this was on the page all along, so none of it is new.
    version: 2,
    sql: `
      ALTER TABLE runs ADD COLUMN steps TEXT;
      ALTER TABLE runs ADD COLUMN options TEXT;
      ALTER TABLE runs ADD COLUMN files INTEGER;
      ALTER TABLE runs ADD COLUMN seen_at TEXT;
      ALTER TABLE runs ADD COLUMN turns TEXT;
      CREATE INDEX runs_ended ON runs(ended_at);
      UPDATE runs SET seen_at = ended_at WHERE ended_at IS NOT NULL;
    `
  }
]

/** How long an ended run is kept (`prune`, at profile open). */
const KEEP_RUNS_DAYS = 180

/** How many ended runs the inbox lists, the last to end first; a run still going or with an open item is always listed. */
const LIST_LIMIT = 400
const MAX_SUMMARY = 300
const MAX_STEPS = 20
const MAX_STEP = 140
const MAX_OPTIONS = 3
const MAX_OPTION = 60
/** How long the page offers Undo for the last Resolve under the list (`u` undoes it later too). */
const UNDO_OFFER_MS = 15 * 60_000

type Row = Record<string, unknown>

/** The `turns` of a run with one more. */
const withTurn = (turns: unknown, turnId: string): string => JSON.stringify([...new Set([...listOf<string>(turns), turnId])])

const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)

function assigneeKey(assignee: InboxAssignee): string {
  return assignee.kind === 'bot' ? `bot:${assignee.botId}` : 'person'
}

function assigneeOf(key: string): InboxAssignee {
  return key.startsWith('bot:') ? { kind: 'bot', botId: key.slice('bot:'.length) } : { kind: 'person' }
}

/** A bot activation's end reason in words: `bot_no_provider` → "No provider". */
function reasonText(reason: string): string {
  const text = reason.replace(/^bot_/, '').replace(/_/g, ' ').trim()
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Failed'
}

/** A stored list (usage, steps, options); one that can't be read is empty. */
function listOf<T>(raw: unknown): T[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]')) as unknown
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

const usageOf = (raw: unknown): RunModelUsage[] => listOf<RunModelUsage>(raw)

/** The first line with words, at most `max` characters. */
const lineOf = (text: string, max: number): string => (text.trim().split(/\r?\n/).find((part) => part.trim()) ?? '').trim().slice(0, max)

export interface RunBegin {
  jobId: string
  jobName: string
  occurrenceKey: string
  projectId?: string
  /** The automation's Who is this bot: its runs' items are the bot's to resolve. */
  botId?: string
  activationId?: string
  threadId?: string
  state?: Extract<InboxRunState, 'queued' | 'running'>
}

export interface RunFinish {
  jobId: string
  occurrenceKey: string
  jobName?: string
  failed: boolean
  /** The agent said `[SILENT]`: with no report, the run is quiet. */
  silent?: boolean
  error?: string
  threadId?: string
}

/** Why `run_report` was refused, in the words the agent reads. */
export class RunReportError extends Error {}

/** What a `run_report` call says: the steps so far, or how the run ended (`level` with `summary`), or both. */
export interface RunReport {
  level?: unknown
  summary?: unknown
  steps?: unknown
  options?: unknown
}

/** The steps a report names, each with the time it came to its state: its place in the list says which step it is. */
function stepsOf(value: unknown, before: readonly RunStep[], now: string): RunStep[] {
  if (!Array.isArray(value) || value.length > MAX_STEPS) throw new RunReportError(`steps is a list of at most ${MAX_STEPS} { text, state }`)
  return value.map((entry: { text?: unknown; state?: unknown } | null, index) => {
    const text = typeof entry?.text === 'string' ? lineOf(entry.text, MAX_STEP) : ''
    const state = entry?.state as RunStepState
    if (!text || !RUN_STEP_STATES.includes(state)) throw new RunReportError('each step is { text, state }, with state todo, doing, done or failed')
    if (state === 'todo') return { text, state }
    const held = before[index]
    return { text, state, at: held?.state === state && held.at ? held.at : now }
  })
}

/** The stored steps of a run that ended: the one it was on ends with it. */
function endedSteps(raw: unknown, now: string, failed: boolean): string | null {
  const steps = listOf<RunStep>(raw).map((step): RunStep => (step.state === 'doing' ? { ...step, state: failed ? 'failed' : 'done', at: now } : step))
  return steps.length ? JSON.stringify(steps) : null
}

function optionsOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_OPTIONS || value.some((entry) => typeof entry !== 'string')) throw new RunReportError(`options is a list of at most ${MAX_OPTIONS} short answers`)
  return (value as string[]).map((entry) => lineOf(entry, MAX_OPTION)).filter(Boolean)
}

export interface AutomationRunsOptions {
  profileHome: string
  clock?: () => number
  botReportLevel?(activationId: string, level: RunLevel): RunLevel
}

export class AutomationRuns {
  readonly db: ProfileDatabase
  private readonly listeners = new Set<() => void>()
  /**
   * Ended runs that go on because the person answered what they asked, by the turn that answer started: they are live
   * until it ends (`turnEnded`). Kept in memory only: after a restart such a run is ended, as its row says.
   */
  private readonly goingOn = new Map<string, { runId: string; threadId: string; files: number; reported?: true }>()
  private readonly clock: () => number

  constructor(private readonly options: AutomationRunsOptions) {
    this.clock = options.clock ?? Date.now
    this.db = new ProfileDatabase({ profileHome: options.profileHome, name: 'automations', clock: this.clock })
    try {
      this.db.migrate(MIGRATIONS)
    } catch (error) {
      // A database it cannot use is closed at once: an open file keeps the profile's folder from being removed.
      this.db.close()
      throw error
    }
    try {
      this.prune()
    } catch (error) {
      console.warn('automations: old runs could not be pruned', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Old runs go, so the database does not grow without end: a run that ended more than `KEEP_RUNS_DAYS` ago, unless it
   * is its automation's newest (its number goes on from it) or still has an open item. Its items go with it.
   */
  prune(): number {
    const before = new Date(this.clock() - KEEP_RUNS_DAYS * 24 * 60 * 60_000).toISOString()
    return this.db.statement(
      `DELETE FROM runs WHERE ended_at IS NOT NULL AND ended_at < ?
         AND id NOT IN (SELECT run_id FROM items WHERE resolved_at IS NULL)
         AND id NOT IN (SELECT id FROM runs AS newest WHERE newest.number = (SELECT MAX(number) FROM runs AS other WHERE other.job_id = newest.job_id))`
    ).run(before).changes as number
  }

  close(): void {
    this.db.close()
  }

  /** Called after every change (the page and the project dots read again). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // A listener never breaks the ledger.
      }
    }
  }

  private now(): string {
    return new Date(this.clock()).toISOString()
  }

  private row(sql: string, ...params: Array<string | number | null>): Row | undefined {
    return this.db.statement(sql).get(...params) as Row | undefined
  }

  private rows(sql: string, ...params: Array<string | number | null>): Row[] {
    return this.db.statement(sql).all(...params) as Row[]
  }

  private run(sql: string, ...params: Array<string | number | null>): void {
    this.db.statement(sql).run(...params)
  }

  // ── A run's life ────────────────────────────────────────────────────────────────────────────────

  /**
   * A claimed occurrence: its row, made once per occurrence (a retry of the same claim finds it). A run held by a
   * usage limit that starts again is that same run, not a new one.
   */
  begin(input: RunBegin): InboxRun {
    const id = this.db.transaction(() => {
      const existing = this.row('SELECT id FROM runs WHERE job_id = ? AND occurrence_key = ?', input.jobId, input.occurrenceKey)
      if (existing) {
        this.run(
          `UPDATE runs SET state = CASE WHEN ended_at IS NULL THEN ? ELSE state END, until = NULL,
             thread_id = COALESCE(?, thread_id), activation_id = COALESCE(?, activation_id) WHERE id = ?`,
          input.state ?? 'running', input.threadId ?? null, input.activationId ?? null, String(existing.id)
        )
        return String(existing.id)
      }
      const held = this.row(`SELECT id, activation_id FROM runs WHERE job_id = ? AND state = 'paused_usage' AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`, input.jobId)
      if (held) {
        // A bot's held run that starts again under another activation reports anew: the old one's report is not its.
        const another = Boolean(input.activationId && held.activation_id && held.activation_id !== input.activationId)
        this.run(
          `UPDATE runs SET occurrence_key = ?, state = ?, until = NULL, thread_id = COALESCE(?, thread_id), activation_id = COALESCE(?, activation_id) WHERE id = ?`,
          input.occurrenceKey, input.state ?? 'running', input.threadId ?? null, input.activationId ?? null, String(held.id)
        )
        if (another) this.run('UPDATE runs SET level = NULL, summary = NULL, reported_at = NULL, steps = NULL, options = NULL, files = NULL WHERE id = ?', String(held.id))
        return String(held.id)
      }
      const number = Number(this.row('SELECT COALESCE(MAX(number), 0) + 1 AS next FROM runs WHERE job_id = ?', input.jobId)?.next ?? 1)
      const runId = `run_${randomUUID()}`
      this.run(
        `INSERT INTO runs(id, job_id, job_name, number, occurrence_key, project_id, bot_id, activation_id, thread_id, assignee, started_at, state)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        runId, input.jobId, input.jobName, number, input.occurrenceKey, input.projectId ?? null, input.botId ?? null,
        input.activationId ?? null, input.threadId ?? null, assigneeKey(input.botId ? { kind: 'bot', botId: input.botId } : { kind: 'person' }),
        this.now(), input.state ?? 'running'
      )
      return runId
    })
    this.changed()
    return this.get(id)!
  }

  /**
   * What became known about a live run: its thread, its engine run (or, with none, what names its messages: `turnId`),
   * that it waits (behind a thread, or a usage limit).
   */
  update(jobId: string, occurrenceKey: string, patch: { threadId?: string; engineRunId?: string; turnId?: string; state?: InboxRunState; until?: string }): void {
    const row = this.row('SELECT id, turns FROM runs WHERE job_id = ? AND occurrence_key = ?', jobId, occurrenceKey)
    if (!row) return
    this.run(
      `UPDATE runs SET thread_id = COALESCE(?, thread_id), engine_run_id = COALESCE(?, engine_run_id), turns = COALESCE(?, turns),
         state = CASE WHEN ended_at IS NULL AND ? IS NOT NULL THEN ? ELSE state END,
         until = CASE WHEN ? IS NOT NULL THEN ? ELSE until END WHERE id = ?`,
      patch.threadId ?? null, patch.engineRunId ?? null, patch.turnId ? withTurn(row.turns, patch.turnId) : null, patch.state ?? null, patch.state ?? null, patch.until ?? null, patch.until ?? null, String(row.id)
    )
    this.changed()
  }

  /**
   * The run ended: done or failed. With no report, a `[SILENT]` reply is quiet and anything else is No report. A
   * failed run is a Needs you item; a `needs_you` report is one too. The step it was on ends with it. Made when it was
   * never begun (a run refused before its turn).
   */
  finish(input: RunFinish & { projectId?: string; botId?: string }): InboxRun {
    const id = this.db.transaction(() => {
      let row = this.row('SELECT * FROM runs WHERE job_id = ? AND occurrence_key = ?', input.jobId, input.occurrenceKey)
      if (!row) {
        this.begin({ jobId: input.jobId, jobName: input.jobName ?? input.jobId, occurrenceKey: input.occurrenceKey, ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.botId ? { botId: input.botId } : {}), ...(input.threadId ? { threadId: input.threadId } : {}) })
        row = this.row('SELECT * FROM runs WHERE job_id = ? AND occurrence_key = ?', input.jobId, input.occurrenceKey)!
      }
      const runId = String(row.id)
      const rawLevel = str(row.level) ?? (input.silent && !input.failed ? 'quiet' : null)
      const level = row.activation_id && isRunLevel(rawLevel) ? this.options.botReportLevel?.(String(row.activation_id), rawLevel) ?? rawLevel : rawLevel
      const now = this.now()
      this.run(
        `UPDATE runs SET state = ?, ended_at = COALESCE(ended_at, ?), until = NULL, level = ?, error = ?, thread_id = COALESCE(?, thread_id), steps = ? WHERE id = ?`,
        input.failed ? 'failed' : 'done', now, level, input.failed ? (input.error ?? 'Failed') : null, input.threadId ?? null, endedSteps(row.steps, now, input.failed), runId
      )
      if (input.failed) this.ensureItem(runId, 'failed', '', assigneeOf(String(row.assignee)))
      this.syncReportItem(runId)
      return runId
    })
    this.changed()
    return this.get(id)!
  }

  /** Open bot runs still need settlement even after their automation has been removed. */
  openBotRuns(): Array<{ jobId: string; botId: string; activationId: string }> {
    return this.rows('SELECT job_id, bot_id, activation_id FROM runs WHERE ended_at IS NULL AND bot_id IS NOT NULL AND activation_id IS NOT NULL')
      .map(row => ({ jobId: String(row.job_id), botId: String(row.bot_id), activationId: String(row.activation_id) }))
  }

  /** A bot's activations, as the bot engine reports them: a run's state follows its activation, and its end finishes it. */
  syncBotRuns(jobId: string, runs: ReadonlyArray<{ id: string; status: string; at: string; endedAt?: string; endReason?: string; threadId?: string }>): void {
    let touched = false
    for (const activation of runs) {
      const row = this.row('SELECT id, occurrence_key, state, ended_at, thread_id FROM runs WHERE job_id = ? AND activation_id = ?', jobId, activation.id)
      if (!row) continue
      if (activation.threadId && activation.threadId !== str(row.thread_id)) {
        this.run('UPDATE runs SET thread_id = ? WHERE id = ?', activation.threadId, String(row.id))
        touched = true
      }
      if (row.ended_at) continue
      const status = activation.status
      if (status === 'done' || status === 'failed' || status === 'cancelled' || status === 'blocked') {
        const removed = status === 'cancelled' && (activation.endReason === 'schedule_removed' || activation.endReason === 'bot_deleted')
        if (removed) this.run("UPDATE runs SET level = 'quiet' WHERE id = ?", String(row.id))
        const failed = status !== 'done' && !removed
        this.finish({ jobId, occurrenceKey: String(row.occurrence_key), failed, ...(removed ? { silent: true } : {}), ...(failed ? { error: activation.endReason ? reasonText(activation.endReason) : status === 'blocked' ? 'Stopped at a missing permission' : 'Failed' } : {}), ...(activation.threadId ? { threadId: activation.threadId } : {}) })
        continue
      }
      const state: InboxRunState = status === 'queued' ? 'queued' : status === 'paused' ? 'paused_usage' : 'running'
      if (state !== row.state) {
        this.run('UPDATE runs SET state = ? WHERE id = ?', state, String(row.id))
        touched = true
      }
    }
    if (touched) this.changed()
  }

  // ── run_report ──────────────────────────────────────────────────────────────────────────────────

  /**
   * The live run a caller's turn belongs to: the run its engine run is, else the bot activation's. On its thread alone
   * only a run that is running now counts, and only for a turn that is not another engine run: a person's turn on a
   * reused thread while a run waits (a usage limit, a deferral) is not the run's, unless it answers what a run asked
   * (`answered`). Undefined otherwise.
   */
  liveRunFor(caller: { threadId: string; runId?: string; activationId?: string }): InboxRun | undefined {
    const goesOn = this.goesOnFor(caller)
    if (goesOn) return this.get(goesOn.runId)
    const row = (caller.runId ? this.row('SELECT id FROM runs WHERE engine_run_id = ? AND ended_at IS NULL', caller.runId) : undefined)
      ?? (caller.activationId ? this.row('SELECT id FROM runs WHERE activation_id = ? AND ended_at IS NULL', caller.activationId) : undefined)
      ?? this.runningOnThread(caller)
    return row ? this.get(String(row.id)) : undefined
  }

  /** The answered run a caller's turn goes on with; by its thread alone when the caller names no turn. */
  private goesOnFor(caller: { threadId: string; runId?: string }) {
    return caller.runId ? this.goingOn.get(caller.runId) : [...this.goingOn.values()].find((run) => run.threadId === caller.threadId)
  }

  /** The run going now on the caller's thread, unless the caller is an engine run that is not that run's. */
  private runningOnThread(caller: { threadId: string; runId?: string }): Record<string, unknown> | undefined {
    return this.row(
      `SELECT id, usage FROM runs WHERE thread_id = ? AND ended_at IS NULL AND state = 'running' AND (? IS NULL OR engine_run_id IS NULL) ORDER BY started_at DESC LIMIT 1`,
      caller.threadId, caller.runId ?? null
    )
  }

  /** The level a bot activation's run reported (`run_report`, or quiet from a `[SILENT]` end); undefined with none. */
  levelOfActivation(activationId: string): RunLevel | undefined {
    const row = this.row('SELECT level FROM runs WHERE activation_id = ? ORDER BY started_at DESC LIMIT 1', activationId)
    return isRunLevel(row?.level) ? (row!.level as RunLevel) : undefined
  }

  /**
   * `run_report`: the steps so far, as often as they change, and how the run ended: its level, one line and the answers
   * a question suggests. Each call replaces what it names; the rest stays.
   */
  report(caller: { threadId: string; runId?: string; activationId?: string }, report: RunReport): InboxRun {
    const ends = report.level !== undefined || report.summary !== undefined
    if (!ends && report.steps === undefined) throw new RunReportError('Pass steps while you work, or level and summary when you are done.')
    if (ends && !isRunLevel(report.level)) throw new RunReportError('level is quiet, fyi, look or needs_you')
    const summary = typeof report.summary === 'string' ? lineOf(report.summary, MAX_SUMMARY) : ''
    if (ends && !summary) throw new RunReportError('summary is the result in a few words')
    const run = this.liveRunFor(caller)
    if (!run) throw new RunReportError('This thread has no automation run going now; run_report is for an automation\'s own run.')
    const steps = report.steps === undefined ? undefined : stepsOf(report.steps, run.steps ?? [], this.now())
    const options = report.options === undefined ? [] : optionsOf(report.options)
    this.db.transaction(() => {
      if (steps) this.run('UPDATE runs SET steps = ? WHERE id = ?', steps.length ? JSON.stringify(steps) : null, run.id)
      if (!ends) return
      const activationId = str(this.row('SELECT activation_id FROM runs WHERE id = ?', run.id)?.activation_id)
      const level = activationId ? this.options.botReportLevel?.(activationId, report.level as RunLevel) ?? report.level as RunLevel : report.level as RunLevel
      this.run('UPDATE runs SET level = ?, summary = ?, options = ?, reported_at = ? WHERE id = ?', level, summary, level === 'needs_you' && options.length ? JSON.stringify(options) : null, this.now(), run.id)
      this.syncReportItem(run.id)
    })
    const goesOn = this.goesOnFor(caller)
    if (goesOn && ends) goesOn.reported = true
    this.changed()
    return this.get(run.id)!
  }

  /** How many files the reply of the run going on this turn hands over. A turn that is no run's changes nothing. */
  addFiles(caller: { threadId: string; runId?: string }, count: number): void {
    const goesOn = this.goesOnFor(caller)
    if (goesOn) return void (goesOn.files += count)
    const run = this.liveRunFor(caller)
    if (!run) return
    this.run('UPDATE runs SET files = COALESCE(files, 0) + ? WHERE id = ?', count, run.id)
    this.changed()
  }

  /**
   * A `needs_you` report is an open item; a later report of another level takes back the item it made, unless the
   * person already resolved it. Only an ended run's report counts: a live run joins the queue when it ends.
   */
  private syncReportItem(runId: string): void {
    const row = this.row('SELECT level, ended_at, assignee FROM runs WHERE id = ?', runId)
    if (!row?.ended_at || this.goesOn(runId)) return
    if (row.level === 'needs_you') this.ensureItem(runId, 'needs_you', '', assigneeOf(String(row.assignee)))
    else this.run(`DELETE FROM items WHERE run_id = ? AND kind = 'needs_you' AND resolved_at IS NULL`, runId)
  }

  // ── Usage ───────────────────────────────────────────────────────────────────────────────────────

  /** One request's usage on a run's turn, added to its model's line. A thread with no live run is not counted. */
  addUsage(caller: { threadId: string; runId?: string }, usage: RunModelUsage): boolean {
    const goesOn = this.goesOnFor(caller)
    const row = (caller.runId ? this.row('SELECT id, usage FROM runs WHERE id = ? OR engine_run_id = ?', goesOn?.runId ?? null, caller.runId) : undefined)
      ?? this.runningOnThread(caller)
    if (!row) return false
    const lines = usageOf(row.usage)
    const line = lines.find((entry) => entry.model === usage.model && entry.provider === usage.provider)
    if (line) {
      line.input += usage.input
      line.output += usage.output
      line.cacheRead += usage.cacheRead
      line.cacheWrite += usage.cacheWrite
      if (usage.costUsd !== undefined) line.costUsd = (line.costUsd ?? 0) + usage.costUsd
    } else {
      lines.push({ model: usage.model, ...(usage.provider ? { provider: usage.provider } : {}), input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}) })
    }
    this.run('UPDATE runs SET usage = ? WHERE id = ?', JSON.stringify(lines), String(row.id))
    return true
  }

  // ── The Needs you queue ─────────────────────────────────────────────────────────────────────────

  private ensureItem(runId: string, kind: InboxItemKind, ref: string, assignee: InboxAssignee): void {
    this.run(
      `INSERT INTO items(id, run_id, kind, ref, assignee, created_at) VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(run_id, kind, ref) DO NOTHING`,
      `item_${randomUUID()}`, runId, kind, ref, assigneeKey(assignee), this.now()
    )
  }

  /** Its item is open, again if it was resolved: a run that went on asks once more, or failed. */
  private openItem(runId: string, kind: InboxItemKind): void {
    const assignee = assigneeOf(String(this.row('SELECT assignee FROM runs WHERE id = ?', runId)?.assignee))
    this.ensureItem(runId, kind, '', assignee)
    this.run(`UPDATE items SET resolved_at = NULL, resolved_by = NULL, resolve_batch = NULL WHERE run_id = ? AND kind = ? AND ref = ''`, runId, kind)
  }

  /**
   * An approval or a question opened on a thread: an item of the run going on it, assigned to the person (they answer
   * it). Nothing when the thread has no live automation run.
   */
  openAsk(threadId: string, requestId: string, kind: 'approval' | 'ask'): boolean {
    const runId = this.goesOnFor({ threadId })?.runId
      ?? str(this.row('SELECT id FROM runs WHERE thread_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', threadId)?.id)
    if (!runId) return false
    this.ensureItem(runId, kind, requestId, { kind: 'person' })
    this.changed()
    return true
  }

  /** It was answered where it was asked (or it closed): its item is resolved. */
  closeAsk(requestId: string): boolean {
    const open = this.rows(`SELECT id FROM items WHERE ref = ? AND kind IN ('approval', 'ask') AND resolved_at IS NULL`, requestId)
    if (!open.length) return false
    this.run(`UPDATE items SET resolved_at = ?, resolved_by = 'answered' WHERE ref = ? AND kind IN ('approval', 'ask') AND resolved_at IS NULL`, this.now(), requestId)
    this.changed()
    return true
  }

  /**
   * The person opened an ended run: it, and what its automation ran before it, is no longer new, and a failure they have
   * now seen no longer waits for them. A question does, until it is answered (`answered`, `closeAsk`, `resolve`).
   * `only`: the runs another computer may see; those before it that it may not stay new.
   */
  seen(runId: string, only: (runId: string) => boolean = () => true): boolean {
    const run = this.get(runId)
    if (!run?.endedAt) return false
    const now = this.now()
    const touched = this.db.transaction(() => {
      const opened = this.rows(`SELECT id FROM runs WHERE job_id = ? AND number <= ? AND ended_at IS NOT NULL AND (seen_at IS NULL
        OR id IN (SELECT run_id FROM items WHERE resolved_at IS NULL AND kind = 'failed' AND assignee = 'person'))`, run.jobId, run.number).map((row) => String(row.id)).filter(only)
      for (const id of opened) {
        this.run('UPDATE runs SET seen_at = COALESCE(seen_at, ?) WHERE id = ?', now, id)
        this.run(`UPDATE items SET resolved_at = ?, resolved_by = 'person' WHERE run_id = ? AND resolved_at IS NULL AND kind = 'failed' AND assignee = 'person'`, now, id)
      }
      return opened.length
    })
    if (touched) this.changed()
    return touched > 0
  }

  /**
   * The person wrote in this thread: what its ended runs asked them is answered, and the newest that asked goes on with
   * the turn that reads their message, unless that turn is a run of its own.
   */
  answered(threadId: string, turnId: string): void {
    const asked = this.rows(`SELECT items.id AS id, runs.id AS run_id FROM items JOIN runs ON runs.id = items.run_id WHERE items.resolved_at IS NULL AND items.kind = 'needs_you'
      AND items.assignee = 'person' AND runs.thread_id = ? AND runs.ended_at IS NOT NULL ORDER BY runs.started_at DESC, runs.number DESC`, threadId)
    if (!asked.length) return
    const now = this.now()
    this.db.transaction(() => { for (const item of asked) this.run(`UPDATE items SET resolved_at = ?, resolved_by = 'answered' WHERE id = ?`, now, String(item.id)) })
    if (!this.row('SELECT id FROM runs WHERE engine_run_id = ? AND ended_at IS NULL', turnId)) this.goingOn.set(turnId, { runId: String(asked[0]!.run_id), threadId, files: 0 })
    this.changed()
  }

  /** Whether an answer has this ended run going on now. */
  private goesOn(runId: string): boolean {
    return [...this.goingOn.values()].some((run) => run.runId === runId)
  }

  /**
   * A turn ended. One that an answer started ends its run again, as new to the person as any other: with what it reported
   * since, or failed. Any other turn changes nothing.
   */
  turnEnded(turnId: string, error?: string): void {
    const run = this.goingOn.get(turnId)
    if (!run) return
    this.goingOn.delete(turnId)
    this.db.transaction(() => {
      const row = this.row('SELECT steps, level, turns, files FROM runs WHERE id = ?', run.runId)
      if (!row) return
      const now = this.now()
      const steps = endedSteps(row.steps, now, error !== undefined)
      this.run('UPDATE runs SET state = ?, error = ?, ended_at = ?, seen_at = NULL, steps = ?, files = ?, turns = ? WHERE id = ?', error === undefined ? 'done' : 'failed', error ?? null, now, steps, run.files || (error === undefined ? null : row.files as number | null), withTurn(row.turns, turnId), run.runId)
      if (error !== undefined) this.openItem(run.runId, 'failed')
      if (run.reported && row.level === 'needs_you') this.openItem(run.runId, 'needs_you')
    })
    this.changed()
  }

  /** Resolve: every open item of the run, or clear an ended Worth a look / No report run into FYI. One Undo takes it back. Opening a run never calls this. */
  resolve(runId: string): number {
    const count = this.db.transaction(() => {
      const open = this.rows('SELECT id FROM items WHERE run_id = ? AND resolved_at IS NULL', runId)
      if (open.length) {
        const batch = Number(this.row('SELECT COALESCE(MAX(resolve_batch), 0) + 1 AS next FROM items')?.next ?? 1)
        this.run(`UPDATE items SET resolved_at = ?, resolved_by = 'person', resolve_batch = ? WHERE run_id = ? AND resolved_at IS NULL`, this.now(), batch, runId)
        return open.length
      }
      const run = this.row('SELECT state, level FROM runs WHERE id = ?', runId)
      if (!run || run.state !== 'done') return 0
      const level = str(run.level)
      if (level && level !== 'look') return 0
      const existing = this.row('SELECT id FROM items WHERE run_id = ? LIMIT 1', runId)
      if (existing) return 0
      const batch = Number(this.row('SELECT COALESCE(MAX(resolve_batch), 0) + 1 AS next FROM items')?.next ?? 1)
      const now = this.now()
      this.run(
        `INSERT INTO items(id, run_id, kind, ref, assignee, created_at, resolved_at, resolved_by, resolve_batch)
         VALUES(?, ?, 'look', '', 'person', ?, ?, 'person', ?)`,
        `item_${randomUUID()}`, runId, now, now, batch
      )
      return 1
    })
    if (count) this.changed()
    return count
  }

  /**
   * Undo: the person's last Resolve is taken back; its items are open again (a cleared Worth a look / No report item is
   * removed so it returns to Worth a look). Returns the run, or undefined. `only` (another computer's Undo) decides on
   * that last Resolve's run, in the same transaction: a run it may not see is left resolved, and nothing older is undone
   * in its place. `runId` is the Resolve the page offered: when a newer one came since, nothing is undone (the page then
   * offers that one).
   */
  undo(options: { only?: (runId: string) => boolean; runId?: string } = {}): string | undefined {
    const runId = this.db.transaction(() => {
      const last = this.row(`SELECT resolve_batch, run_id FROM items WHERE resolved_by = 'person' AND resolve_batch IS NOT NULL ORDER BY resolve_batch DESC LIMIT 1`)
      if (!last) return undefined
      if (options.runId && String(last.run_id) !== options.runId) return undefined
      if (options.only && !options.only(String(last.run_id))) return undefined
      const batch = Number(last.resolve_batch)
      this.run(`DELETE FROM items WHERE resolve_batch = ? AND kind = 'look'`, batch)
      this.run('UPDATE items SET resolved_at = NULL, resolved_by = NULL, resolve_batch = NULL WHERE resolve_batch = ?', batch)
      return String(last.run_id)
    })
    if (runId) this.changed()
    return runId
  }

  /** The person's last Resolve, while it is recent enough for the page to offer Undo under the list. */
  private lastResolved(): { runId: string; jobName: string; at: string } | undefined {
    const since = new Date(this.clock() - UNDO_OFFER_MS).toISOString()
    const row = this.row(`SELECT items.run_id AS run_id, runs.job_name AS job_name, items.resolved_at AS resolved_at FROM items JOIN runs ON runs.id = items.run_id WHERE items.resolved_by = 'person' AND items.resolve_batch IS NOT NULL ORDER BY items.resolve_batch DESC LIMIT 1`)
    if (row && String(row.resolved_at) < since) return undefined
    return row ? { runId: String(row.run_id), jobName: String(row.job_name), at: String(row.resolved_at) } : undefined
  }

  // ── Tuning ──────────────────────────────────────────────────────────────────────────────────────

  /**
   * Too noisy / Should have told me on a run: a dated note on its automation, which the next runs' first message
   * carries. Given again on the same run, it is taken back. Returns the note, or undefined when it was taken back.
   */
  calibrate(runId: string, kind: TuningNote['kind']): TuningNote | undefined {
    const run = this.get(runId)
    if (!run) throw new RunReportError(`No run ${runId}.`)
    const existing = this.row('SELECT id FROM tuning WHERE run_id = ? AND kind = ?', runId, kind)
    if (existing) {
      this.run('DELETE FROM tuning WHERE id = ?', String(existing.id))
      this.changed()
      return undefined
    }
    const note: TuningNote = { id: `tune_${randomUUID()}`, jobId: run.jobId, kind, runId, runNumber: run.number, text: tuningText(kind, run), createdAt: this.now() }
    this.run('INSERT INTO tuning(id, job_id, kind, run_id, run_number, text, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)', note.id, note.jobId, note.kind, runId, run.number, note.text, note.createdAt)
    this.changed()
    return note
  }

  /** Remove in Manage: the next run's first message no longer has it. */
  removeTuning(noteId: string): boolean {
    const row = this.row('SELECT id FROM tuning WHERE id = ?', noteId)
    if (!row) return false
    this.run('DELETE FROM tuning WHERE id = ?', noteId)
    this.changed()
    return true
  }

  tuning(jobId?: string): TuningNote[] {
    const rows = jobId ? this.rows('SELECT * FROM tuning WHERE job_id = ? ORDER BY created_at DESC', jobId) : this.rows('SELECT * FROM tuning ORDER BY created_at DESC')
    return rows.map((row) => ({
      id: String(row.id),
      jobId: String(row.job_id),
      kind: row.kind === 'missed' ? 'missed' : 'noisy',
      ...(str(row.run_id) ? { runId: String(row.run_id) } : {}),
      ...(typeof row.run_number === 'number' ? { runNumber: row.run_number } : {}),
      text: String(row.text),
      createdAt: String(row.created_at)
    }))
  }

  /** The hidden first message of a run of this automation: the levels, its context, its newest Tuning notes. */
  notice(jobId: string, name?: string): string {
    let context: string | undefined
    let tuning: TuningNote[] = []
    try {
      context = this.meta(jobId)?.context
      tuning = this.tuning(jobId).slice(0, TUNING_IN_PROMPT)
    } catch {
      // Without them the run still knows the levels.
    }
    return runReportNotice({ ...(name ? { name } : {}), ...(context ? { context } : {}), tuning })
  }

  // ── What an automation was made from ────────────────────────────────────────────────────────────

  meta(jobId: string): { originThreadId?: string; context?: string } | undefined {
    const row = this.row('SELECT * FROM meta WHERE job_id = ?', jobId)
    if (!row) return undefined
    return { ...(str(row.origin_thread_id) ? { originThreadId: String(row.origin_thread_id) } : {}), ...(str(row.context) ? { context: String(row.context) } : {}) }
  }

  setMeta(jobId: string, meta: { originThreadId?: string; context?: string }): void {
    this.run(
      'INSERT INTO meta(job_id, origin_thread_id, context) VALUES(?, ?, ?) ON CONFLICT(job_id) DO UPDATE SET origin_thread_id = excluded.origin_thread_id, context = excluded.context',
      jobId, meta.originThreadId ?? null, meta.context ?? null
    )
    this.changed()
  }

  moveMeta(fromJobId: string, toJobId: string): void {
    const meta = this.meta(fromJobId)
    if (!meta) return
    this.db.transaction(() => {
      this.run('DELETE FROM meta WHERE job_id = ?', fromJobId)
      this.setMeta(toJobId, meta)
    })
  }

  /**
   * A deleted automation: its notes and meta go; its runs (and their threads) stay in the inbox's history. `spent`: it
   * ran as often as it was made to, and what it asked the person still waits for them.
   */
  forgetAutomation(jobId: string, { spent = false }: { spent?: boolean } = {}): void {
    this.db.transaction(() => {
      this.run('DELETE FROM tuning WHERE job_id = ?', jobId)
      this.run('DELETE FROM meta WHERE job_id = ?', jobId)
      // Nothing of a deleted automation waits for anyone.
      if (!spent) this.run(`UPDATE items SET resolved_at = ?, resolved_by = 'answered' WHERE resolved_at IS NULL AND run_id IN (SELECT id FROM runs WHERE job_id = ?)`, this.now(), jobId)
    })
    this.changed()
  }

  // ── Reads ───────────────────────────────────────────────────────────────────────────────────────

  /** What a run's messages are named by (`ChatMessage.turnId`): its own turn, then those its answers started. None for a bot's. */
  turnsOf(runId: string): string[] {
    const row = this.row('SELECT engine_run_id, turns FROM runs WHERE id = ?', runId)
    return [...(str(row?.engine_run_id) ? [String(row!.engine_run_id)] : []), ...listOf<string>(row?.turns)]
  }

  get(runId: string): InboxRun | undefined {
    const row = this.row('SELECT * FROM runs WHERE id = ?', runId)
    return row ? this.runOf(row, this.itemsOf([runId]).get(runId) ?? []) : undefined
  }

  private itemsOf(runIds: readonly string[]): Map<string, InboxItem[]> {
    const map = new Map<string, InboxItem[]>()
    if (!runIds.length) return map
    const wanted = new Set(runIds)
    // Read all items of the listed runs: few per run.
    const rows = runIds.length > 200 ? this.rows('SELECT * FROM items ORDER BY created_at') : this.rows(`SELECT * FROM items WHERE run_id IN (${runIds.map(() => '?').join(',')}) ORDER BY created_at`, ...runIds)
    for (const row of rows) {
      const runId = String(row.run_id)
      if (!wanted.has(runId)) continue
      const item: InboxItem = {
        id: String(row.id),
        runId,
        kind: String(row.kind) as InboxItemKind,
        assignee: assigneeOf(String(row.assignee)),
        createdAt: String(row.created_at),
        ...(str(row.resolved_at) ? { resolvedAt: String(row.resolved_at) } : {}),
        ...(row.resolved_by === 'person' || row.resolved_by === 'answered' ? { resolvedBy: row.resolved_by } : {})
      }
      map.set(runId, [...(map.get(runId) ?? []), item])
    }
    return map
  }

  private runOf(row: Row, items: InboxItem[]): InboxRun {
    const level = isRunLevel(row.level) ? (row.level as RunLevel) : undefined
    const steps = listOf<RunStep>(row.steps)
    const options = listOf<string>(row.options)
    const goesOn = this.goesOn(String(row.id))
    return {
      id: String(row.id),
      jobId: String(row.job_id),
      jobName: String(row.job_name),
      number: Number(row.number),
      ...(str(row.project_id) ? { projectId: String(row.project_id) } : {}),
      ...(str(row.thread_id) ? { threadId: String(row.thread_id) } : {}),
      ...(str(row.bot_id) ? { botId: String(row.bot_id) } : {}),
      startedAt: String(row.started_at),
      ...(str(row.ended_at) && !goesOn ? { endedAt: String(row.ended_at) } : {}),
      state: goesOn ? 'running' : String(row.state) as InboxRunState,
      ...(str(row.until) ? { until: String(row.until) } : {}),
      ...(level ? { level } : {}),
      ...(str(row.summary) ? { summary: String(row.summary) } : {}),
      ...(str(row.error) ? { error: String(row.error) } : {}),
      ...(steps.length ? { steps } : {}),
      ...(options.length ? { options } : {}),
      ...(typeof row.files === 'number' && row.files > 0 ? { files: row.files } : {}),
      ...(str(row.seen_at) ? { seenAt: String(row.seen_at) } : {}),
      usage: usageOf(row.usage),
      items
    }
  }

  /** The month key and the first instant of this month, in this computer's clock. */
  private month(): { key: string; since: string; label: string } {
    const now = new Date(this.clock())
    const start = new Date(now.getFullYear(), now.getMonth(), 1)
    const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    return { key, since: start.toISOString(), label: `API keys · ${now.toLocaleDateString('en-GB', { month: 'short' })}` }
  }

  /** The inbox: the runs that ended last, every run still going or with an open item, the Tuning notes, meta and this month's usage. */
  list(options: { limit?: number } = {}): AutomationInbox {
    const limit = Math.max(1, Math.min(options.limit ?? LIST_LIMIT, 2_000))
    const newest = this.rows('SELECT * FROM runs WHERE ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT ?', limit)
    const seen = new Set(newest.map((row) => String(row.id)))
    const goingOn = JSON.stringify([...this.goingOn.values()].map((run) => run.runId))
    const open = this.rows(`SELECT * FROM runs WHERE ended_at IS NULL OR id IN (SELECT run_id FROM items WHERE resolved_at IS NULL) OR id IN (SELECT value FROM json_each(?))`, goingOn)
    const rows = [...newest, ...open.filter((row) => !seen.has(String(row.id)))]
    const items = this.itemsOf(rows.map((row) => String(row.id)))
    const runs = rows.map((row) => this.runOf(row, items.get(String(row.id)) ?? [])).sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    const month = this.month()
    const byJob = this.monthUsage()
    const meta = this.rows('SELECT * FROM meta').map((row) => ({
      jobId: String(row.job_id),
      ...(str(row.origin_thread_id) ? { originThreadId: String(row.origin_thread_id) } : {}),
      ...(str(row.context) ? { context: String(row.context) } : {})
    }))
    const undo = this.lastResolved()
    return { runs, tuning: this.tuning(), meta, month: { key: month.key, label: month.label, byJob }, ...(undo ? { undo } : {}), generatedAt: this.now() }
  }

  /**
   * This month's usage by automation, in this computer's clock. `include` (another computer's view) counts only the runs
   * it may see.
   */
  monthUsage(include?: (run: { jobId: string; threadId?: string }) => boolean): AutomationInbox['month']['byJob'] {
    const byJob: AutomationInbox['month']['byJob'] = {}
    for (const row of this.rows('SELECT job_id, thread_id, usage FROM runs WHERE started_at >= ?', this.month().since)) {
      const jobId = String(row.job_id)
      if (include && !include({ jobId, ...(str(row.thread_id) ? { threadId: String(row.thread_id) } : {}) })) continue
      const entry = (byJob[jobId] ??= { tokens: 0, costUsd: 0 })
      for (const line of usageOf(row.usage)) {
        entry.tokens += line.input + line.output
        entry.costUsd += line.costUsd ?? 0
      }
    }
    return byJob
  }

  /** The project dots: unresolved items assigned to the person, by the project of their run. */
  counts(): InboxCounts {
    const rows = this.rows(`SELECT runs.project_id AS project_id, COUNT(DISTINCT runs.id) AS n FROM items JOIN runs ON runs.id = items.run_id
      WHERE items.resolved_at IS NULL AND items.assignee = 'person' GROUP BY runs.project_id`)
    const byProject: Record<string, number> = {}
    let total = 0
    for (const row of rows) {
      const n = Number(row.n)
      total += n
      if (str(row.project_id)) byProject[String(row.project_id)] = n
    }
    return { byProject, total }
  }
}
