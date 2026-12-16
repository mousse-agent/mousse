import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  AGENT_WORKFLOW_AGENTS_KEPT,
  type AgentWorkflowAgent,
  type AgentWorkflowAgentState,
  type AgentWorkflowProgress,
  type AgentWorkflowState
} from '../../shared/agentWorkflow'

/**
 * The runs of a runtime's workflows (Claude Code's `Workflow` tool, the only runtime that has them), read from the
 * folder each run writes: `journal.jsonl`, one JSON object per line, `{"type":"launched"}` first, then
 * `{"type":"started","agentId","label","phase","key"}` when an agent starts and `{"type":"result","agentId",...}` when
 * it ends, beside each agent's own log (`agent-<id>.jsonl`). The format is the runtime's own and undocumented, so it is
 * read loosely: a line that is not JSON, a type this version does not know or an agent id that cannot be a file name
 * is skipped, and the journal never says how many agents a run will start.
 */

/** An agent id that can name a file as it is (`agent-<id>.jsonl`). */
export const WORKFLOW_AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/

/** The most a read takes from the journal at once; the rest waits for the next read. */
const READ_CHUNK_BYTES = 4 * 1024 * 1024
/** A line longer than this (an agent's whole result) is skipped unread rather than held. */
const LONGEST_LINE_CHARS = 8 * 1024 * 1024

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function text(value: unknown, max = 200): string | undefined {
  if (typeof value !== 'string') return undefined
  const line = value.replace(/\s+/g, ' ').trim()
  return line ? line.slice(0, max) : undefined
}

/** How a `result` line, or a line of another type that names an agent, says the agent ended; undefined when it does not. */
export function journalAgentEnd(line: Record<string, unknown>): Exclude<AgentWorkflowAgentState, 'running'> | undefined {
  const type = typeof line.type === 'string' ? line.type.toLowerCase() : ''
  const status = typeof line.status === 'string' ? line.status.toLowerCase() : ''
  const failedWord = /fail|error/
  const stoppedWord = /cancel|kill|stop|abort|skip/
  if (type === 'result') {
    if (line.error !== undefined && line.error !== null && line.error !== false) return 'failed'
    if (line.is_error === true || failedWord.test(status)) return 'failed'
    if (stoppedWord.test(status)) return 'stopped'
    return 'done'
  }
  if (failedWord.test(type)) return 'failed'
  if (stoppedWord.test(type)) return 'stopped'
  return undefined
}

/**
 * A run's journal, read as it grows: `read` takes what was appended since the last read, keeping a line cut off at the
 * end until the rest of it is written. A journal the runtime replaced (shorter than what was read) is read again from
 * the start.
 */
export class WorkflowJournal {
  private offset = 0
  private partial = ''
  private skipping = false
  private readonly agents = new Map<string, AgentWorkflowAgent>()
  /** The journal was read at least once. */
  private seen = false

  constructor(readonly dir: string) {}

  get path(): string {
    return join(this.dir, 'journal.jsonl')
  }

  /**
   * Reads what was appended. `now` stamps agents seen start or end on this read; on the first read (a run Mousse found
   * already going) an agent's times come from its files instead. True when an agent started or ended.
   */
  read(now: string): boolean {
    let fd: number
    try {
      fd = openSync(this.path, 'r')
    } catch {
      return false
    }
    const first = !this.seen
    this.seen = true
    let changed = false
    try {
      const size = fstatSync(fd).size
      if (size < this.offset) {
        // Replaced: read it again from the start.
        this.offset = 0
        this.partial = ''
        this.skipping = false
        this.agents.clear()
        changed = true
      }
      while (this.offset < size) {
        const length = Math.min(READ_CHUNK_BYTES, size - this.offset)
        const buffer = Buffer.alloc(length)
        const got = readSync(fd, buffer, 0, length, this.offset)
        if (got <= 0) break
        this.offset += got
        // A line may split a multi-byte character across reads: decode only whole lines.
        const chunk = this.partial + buffer.subarray(0, got).toString('latin1')
        const lines = chunk.split('\n')
        this.partial = lines.pop() ?? ''
        for (const raw of lines) {
          if (this.skipping) {
            this.skipping = false
            continue
          }
          if (this.applyLine(Buffer.from(raw, 'latin1').toString('utf8'), first ? undefined : now)) changed = true
        }
        if (this.partial.length > LONGEST_LINE_CHARS) {
          this.partial = ''
          this.skipping = true
        }
      }
    } finally {
      closeSync(fd)
    }
    if (first) this.stampFromFiles(now)
    return changed
  }

  /** One journal line. `at` stamps a start or an end seen live; undefined while reading what was already there. */
  applyLine(raw: string, at: string | undefined): boolean {
    const trimmed = raw.trim()
    if (!trimmed) return false
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return false
    }
    const line = record(parsed)
    const id = typeof line?.agentId === 'string' && WORKFLOW_AGENT_ID.test(line.agentId) ? line.agentId : undefined
    if (!line || !id) return false
    const known = this.agents.get(id)
    if (line.type === 'started') {
      const label = text(line.label) ?? known?.label ?? id
      const phase = text(line.phase, 80) ?? known?.phase
      // A resumed run starts an agent again: it runs again.
      this.agents.set(id, { id, label, ...(phase ? { phase } : {}), state: 'running', ...(at ? { startedAt: at } : known?.startedAt ? { startedAt: known.startedAt } : {}) })
      return true
    }
    const end = journalAgentEnd(line)
    if (!end) return false
    const base: AgentWorkflowAgent = known ?? { id, label: id, state: 'running' }
    this.agents.set(id, { ...base, state: end, ...(at ? { endedAt: at } : {}) })
    return true
  }

  /** Times for agents the first read found: a log's first write (its meta file) and, for one that ended, its last. */
  private stampFromFiles(fallback: string): void {
    for (const [id, agent] of this.agents) {
      const meta = mtimeOf(join(this.dir, `agent-${id}.meta.json`))
      const log = mtimeOf(join(this.dir, `agent-${id}.jsonl`))
      const startedAt = agent.startedAt ?? meta ?? log ?? fallback
      const endedAt = agent.state === 'running' ? undefined : agent.endedAt ?? log ?? fallback
      this.agents.set(id, { ...agent, startedAt, ...(endedAt ? { endedAt } : {}) })
    }
  }

  /** Every agent still running ends as `state` (the run ended under them). */
  endRunning(state: Exclude<AgentWorkflowAgentState, 'running'>, at: string): void {
    for (const [id, agent] of this.agents) if (agent.state === 'running') this.agents.set(id, { ...agent, state, endedAt: at })
  }

  /** The run as a row keeps it: at most `AGENT_WORKFLOW_AGENTS_KEPT` agents by name, the earliest finished ones counted instead. */
  progress(state: AgentWorkflowState, rev: number, endedAt?: string): AgentWorkflowProgress {
    const all = [...this.agents.values()]
    let agents = all
    let unlisted: AgentWorkflowProgress['unlisted']
    if (all.length > AGENT_WORKFLOW_AGENTS_KEPT) {
      let drop = all.length - AGENT_WORKFLOW_AGENTS_KEPT
      const dropped = new Set<string>()
      unlisted = { done: 0, failed: 0, stopped: 0 }
      // Failed agents are what a person looks for: the earliest done ones go first, then stopped, then failed.
      for (const wanted of ['done', 'stopped', 'failed'] as const) {
        for (const agent of all) {
          if (drop === 0) break
          if (agent.state !== wanted) continue
          dropped.add(agent.id)
          unlisted[wanted] += 1
          drop -= 1
        }
      }
      agents = all.filter((agent) => !dropped.has(agent.id))
    }
    return { rev, state, agents, ...(unlisted ? { unlisted } : {}), ...(endedAt ? { endedAt } : {}) }
  }
}

function mtimeOf(path: string): string | undefined {
  try {
    return statSync(path).mtime.toISOString()
  } catch {
    return undefined
  }
}

/**
 * Whether `dir` is a run folder as the runtime names it (`…/subagents/workflows/<run id>`), so a path saved on a row is
 * only ever read as one.
 */
export function isWorkflowRunDir(dir: unknown): dir is string {
  if (typeof dir !== 'string' || !dir || dir.includes('\0')) return false
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]+/)
  const run = parts.at(-1) ?? ''
  return parts.at(-2) === 'workflows' && parts.at(-3) === 'subagents' && /^wf_[A-Za-z0-9_-]{1,80}$/.test(run) && !parts.includes('..')
}

/** Where a run's agent writes its log, or undefined for a folder or an id that cannot be one. */
export function workflowAgentLogPath(dir: unknown, agentId: unknown): string | undefined {
  if (!isWorkflowRunDir(dir) || typeof agentId !== 'string' || !WORKFLOW_AGENT_ID.test(agentId)) return undefined
  return join(dir, `agent-${agentId}.jsonl`)
}

/** The run's end as a task end reports it (`completed`, `failed`, `stopped`). */
export function workflowEndState(status: string): Exclude<AgentWorkflowState, 'running'> {
  if (status === 'failed') return 'failed'
  if (status === 'stopped' || status === 'killed') return 'stopped'
  return 'done'
}

interface Watched {
  threadId: string
  callId: string
  journal: WorkflowJournal
  rev: number
  latest: AgentWorkflowProgress
  /** The run ended: its last record is put back this many more times, should the call's turn rewrite the row. */
  ending?: number
}

/** How many polls an ended run's last record is still put back on its row. */
const ENDED_POLLS = 10

export interface AgentWorkflowRunsOptions {
  /** Puts the run's record on its call's row; false when the thread or the row is gone, which ends the watch. */
  apply: (threadId: string, callId: string, progress: AgentWorkflowProgress) => boolean
  pollMs?: number
  now?: () => string
}

/**
 * The workflow runs the daemon follows, one per call. Each is read every `pollMs` while it runs; a change, or a row
 * that does not show the latest record yet (a turn rewrote it), puts the latest record on the row. The run's end comes
 * from the runtime (`end`), never from the journal, which does not say when the script is done.
 */
export class AgentWorkflowRuns {
  private readonly runs = new Map<string, Watched>()
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly pollMs: number
  private readonly now: () => string

  constructor(private readonly options: AgentWorkflowRunsOptions) {
    this.pollMs = options.pollMs ?? 1000
    this.now = options.now ?? (() => new Date().toISOString())
  }

  private key(threadId: string, callId: string): string {
    return `${threadId}\n${callId}`
  }

  has(threadId: string, callId: string): boolean {
    return this.runs.has(this.key(threadId, callId))
  }

  /** Starts following a run (once per call). Reads it at once and puts what it found on the row. */
  watch(threadId: string, callId: string, dir: string): void {
    const key = this.key(threadId, callId)
    if (this.runs.has(key) || !isWorkflowRunDir(dir)) return
    const journal = new WorkflowJournal(dir)
    journal.read(this.now())
    const watched: Watched = { threadId, callId, journal, rev: 1, latest: journal.progress('running', 1) }
    this.runs.set(key, watched)
    this.push(watched)
    this.arm()
  }

  /** Reads every run once. */
  poll(): void {
    const now = this.now()
    for (const [key, watched] of [...this.runs]) {
      if (watched.ending !== undefined) {
        this.push(watched)
        watched.ending -= 1
        if (watched.ending <= 0) this.runs.delete(key)
        continue
      }
      if (watched.journal.read(now)) {
        watched.rev += 1
        watched.latest = watched.journal.progress('running', watched.rev)
      }
      this.push(watched)
    }
  }

  /**
   * The runtime said the run ended: one last read, every agent still running ends with it, and the watch stops.
   * Returns the run's last record, or undefined for a call no run is followed for.
   */
  end(threadId: string, callId: string, status: string): AgentWorkflowProgress | undefined {
    const watched = this.runs.get(this.key(threadId, callId))
    if (!watched || watched.ending !== undefined) return undefined
    const now = this.now()
    watched.journal.read(now)
    const state = workflowEndState(status)
    watched.journal.endRunning(state === 'done' ? 'stopped' : state, now)
    watched.rev += 1
    watched.latest = watched.journal.progress(state, watched.rev, now)
    watched.ending = ENDED_POLLS
    return watched.latest
  }

  /** Stops following every run of a thread (it was deleted), or every run. */
  stop(threadId?: string): void {
    for (const [key, watched] of this.runs) if (threadId === undefined || watched.threadId === threadId) this.runs.delete(key)
    if (!this.runs.size) this.disarm()
  }

  private push(watched: Watched): void {
    let kept = false
    try {
      kept = this.options.apply(watched.threadId, watched.callId, watched.latest)
    } catch (error) {
      console.warn('a workflow run could not be shown', { dir: basename(watched.journal.dir), error: error instanceof Error ? error.message : String(error) })
      kept = true
    }
    if (!kept) this.runs.delete(this.key(watched.threadId, watched.callId))
    if (!this.runs.size) this.disarm()
  }

  private arm(): void {
    if (this.timer || !this.runs.size) return
    this.timer = setInterval(() => this.poll(), this.pollMs)
    this.timer.unref?.()
  }

  private disarm(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = undefined
  }
}
