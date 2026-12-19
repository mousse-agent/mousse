import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { UIMessage } from 'ai'
import { ArrowUpRight, Lock, X } from '../lib/icons'
import { isTurnActivePhase, type ChatMessage } from '../../shared/types'
import { isQualifiedId } from '../../shared/threadRef'
import type { SubagentCardModel } from '../chat/adapters/subagentCards'
import { chatStatusFromTurn, mousseToUIMessages } from '../chat/adapters/mousseToUI'
import { GenericTool } from '../chat/components/agent-elements/tools/generic-tool'
import { toolRegistry } from '../chat/components/agent-elements/tools/tool-registry'
import { getToolStatus } from '../chat/components/agent-elements/utils/format-tool'
import { Markdown, markdownWithPlainThreadLinks } from '../chat/components/agent-elements/markdown'
import { cardElapsedLabel, cardStatusLabel, cardTitle, isCardRunning } from '../chat/components/agent-elements/tools/subagent-card-logic'
import { useNativeSubagents } from '../hooks/useNativeSubagents'
import { threadPath, withProjectLead } from '../lib/threadPath'
import { useThreadPathInTitleBar } from '../lib/threadPathSetting'
import { useAppStore } from '../stores/appStore'
import { nativeSubagentOverChat, useNativeSubagentViewStore, type NativeSubagentView } from '../stores/nativeSubagentViewStore'
import { useAgentWorkflows } from '../hooks/useAgentWorkflows'
import { isAgentWorkflowOver } from '../chat/adapters/agentWorkflows'
import type { AgentWorkflowAgent, AgentWorkflowAgentLog } from '../../shared/agentWorkflow'
import { popOutNativeSubagent, closeSubagentSideTab } from '../lib/sideThreadActions'
import { nativeSubagentLabel } from './sideCard/lineageLogic'
import { SubagentAvatar, useThreadProviderId } from './SubagentAvatar'
import { subagentBadgeTone, subagentIconId } from './subagentStatus'
import './subagentParentBar.css'
import './nativeSubagentPage.css'

type ToolPart = { type: string; toolCallId?: string; state?: string; [key: string]: unknown }

/**
 * The saved messages of one native subagent: the call that started it and every call made under it (at any depth),
 * in transcript order. Calls name their parent (`activity.parentId`), so the subagent's own are those whose chain of
 * parents reaches it.
 */
export function nativeSubagentMessages(messages: readonly ChatMessage[], rootId: string): ChatMessage[] {
  const parentOf = new Map<string, string | undefined>()
  for (const message of messages) if (message.activity) parentOf.set(message.id, message.activity.parentId)
  const under = (id: string): boolean => {
    let current = parentOf.get(id)
    for (let depth = 0; current && depth < 32; depth += 1) {
      if (current === rootId) return true
      current = parentOf.get(current)
    }
    return false
  }
  return messages.filter((message) => message.id === rootId || (!message.hidden && under(message.id)))
}

/** The calls a native subagent made, as the chat's tool parts, in order: the parts nested under its root (`<root>:<call>`). */
export function nativeSubagentCalls(uiMessages: readonly UIMessage[], rootId: string): ToolPart[] {
  const root = uiMessages.find((message) => message.id === rootId)
  return ((root?.parts ?? []) as unknown as ToolPart[]).filter(
    (part) => typeof part.toolCallId === 'string' && part.toolCallId.startsWith(`${rootId}:`) && part.type !== 'tool-TaskOutput'
  )
}

/** The task the agent gave its subagent, when the runtime reported it. */
function assignedTask(root: ChatMessage | undefined): string | null {
  const activity = root?.activity
  const prompt = activity?.kind === 'subagent' ? activity.prompt?.trim() : undefined
  return prompt || null
}

function useNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!enabled) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [enabled])
  return now
}

const NO_MESSAGES: ChatMessage[] = []

interface NativeSubagentPageViewProps {
  card: SubagentCardModel | undefined
  task: string | null
  calls: readonly ToolPart[]
  chatStatus?: string
  inheritedProvider?: string | null
  now: number
  /**
   * Where the subagent sits, for the line above its header: its thread's project and the thread. Null while the
   * title bar's path shows it instead.
   */
  path?: { project: string; thread: string } | null
  /** The line under its name after the state; the card's kind of agent and model when absent. */
  label?: string | null
  /** The pill where the composer was: who directs it. */
  note?: string
  /** What the Activity section says while it lists no call, in place of "No calls yet". */
  emptyNote?: string
  /** What it wrote between its calls, from its own transcript; each note follows the call row it names (`after`). */
  notes?: AgentWorkflowAgentLog['notes']
  /**
   * When what the page lists may have stopped short of what the subagent did since: the time of the last thing seen. Set
   * while it runs on with nothing more reaching this page.
   */
  asOf?: number | null
  /** In the side panel beside the chat: its header closes it, or moves it over the chat. */
  panel?: { onOpenFull: () => void }
  onBack: () => void
}

/** "as of 14:32": the last moment a page that may be behind has seen. */
function asOfLabel(at: number): string {
  return `as of ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
}

/**
 * A native subagent on its own page: who it is and how it is doing, the task it was given, the calls it makes as
 * they stream in, and its report once it ends. It has no thread to write to, so where the composer was a pill says
 * only its agent directs it.
 */
export function NativeSubagentPageView({ card, task, calls, chatStatus, inheritedProvider, now, path = null, label: shownLabel, note = 'Native subagent · only its agent can direct it', emptyNote, notes, asOf = null, panel, onBack }: NativeSubagentPageViewProps) {
  const pageRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const title = card ? cardTitle(card) : 'Subagent'
  const running = card ? isCardRunning(card) : true
  const label = shownLabel !== undefined ? shownLabel : card ? nativeSubagentLabel(card.native) : null
  const status = card ? cardStatusLabel(card) : 'Starting'
  const tone = card ? subagentBadgeTone(card) : 'running'
  const elapsed = card ? cardElapsedLabel(card, now) : null
  const report = card?.error ?? card?.native?.result ?? null
  // What it wrote after its last call is its report, shown below once it ends: not again as a note.
  const shownNotes = useMemo(() => (notes ?? []).filter((entry) => !(entry.last && report?.trim() && !card?.error)), [notes, report, card?.error])
  const notesAfter = useMemo(() => {
    const byCall = new Map<string | null, string[]>()
    for (const entry of shownNotes) byCall.set(entry.after, [...(byCall.get(entry.after) ?? []), entry.text])
    return byCall
  }, [shownNotes])
  const rootId = card?.toolCallId ?? ''
  const noteRows = (after: string | null) =>
    (notesAfter.get(after) ?? []).map((text, index) => (
      <Markdown key={`note:${after ?? ''}:${index}`} className="native-subagent-note" content={text} components={markdownWithPlainThreadLinks} />
    ))
  const listed = calls.length + shownNotes.length
  // A note after a call the list does not hold (it has no row of its own) follows the last row.
  const listedRows = new Set(calls.flatMap((part) => (part.toolCallId?.startsWith(`${rootId}:`) ? [part.toolCallId.slice(rootId.length + 1)] : [])))
  const leftover = [...notesAfter.keys()].filter((after): after is string => after !== null && !listedRows.has(after))

  // Over the chat, focus is on the page, so Escape goes back to the chat; beside it, focus stays where it was.
  const inPanel = Boolean(panel)
  useEffect(() => { if (!inPanel) pageRef.current?.focus() }, [inPanel])
  // New calls keep the page at its end while the person reads there; scrolled up, it stays put.
  useLayoutEffect(() => {
    const scroller = scrollRef.current
    if (scroller && pinned.current) scroller.scrollTop = scroller.scrollHeight
  }, [calls.length, shownNotes.length, report])

  return (
    <section
      ref={pageRef}
      tabIndex={-1}
      className={`native-subagent-page${panel ? ' is-panel' : ''}`}
      aria-label={`${title}, native subagent`}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault()
          onBack()
        }
      }}
    >
      {path && !panel && (
        <nav className="subagent-breadcrumb native-subagent-breadcrumb" aria-label="Subagent location">
          <span className="subagent-breadcrumb-name">{path.project}</span>
          <span className="subagent-breadcrumb-separator" aria-hidden="true">/</span>
          <button type="button" className="subagent-breadcrumb-parent" title={`Open ${path.thread}`} onClick={onBack}>
            <span className="subagent-breadcrumb-name">{path.thread}</span>
          </button>
          <span className="subagent-breadcrumb-separator" aria-hidden="true">/</span>
          <span className="subagent-breadcrumb-current" aria-current="page" title={title}>{title}</span>
        </nav>
      )}
      <header className="native-subagent-header">
        <SubagentAvatar providerId={subagentIconId({ provider: card?.provider, native: true }, inheritedProvider)} tone={tone} size={15} chip />
        <div className="native-subagent-heading">
          <h2 className="native-subagent-title">{title}</h2>
          <span className="native-subagent-meta">
            <span className="native-subagent-status" data-tone={tone}>{running ? `${status}…` : status}</span>
            {label && <><span aria-hidden="true"> · </span>{label}</>}
          </span>
        </div>
        {elapsed && <span className="native-subagent-elapsed">{elapsed}</span>}
        {panel && (
          <div className="side-thread-actions">
            <button type="button" className="side-thread-action" aria-label="Open in main view" title="Open in main view" onClick={panel.onOpenFull}>
              <ArrowUpRight size={14} aria-hidden />
            </button>
            <button type="button" className="side-thread-action" aria-label="Close subagent panel" title="Close" onClick={onBack}>
              <X size={14} aria-hidden />
            </button>
          </div>
        )}
      </header>

      <div
        ref={scrollRef}
        className="native-subagent-scroll"
        onScroll={(event) => {
          const el = event.currentTarget
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
        }}
      >
        <div className="native-subagent-column">
          {task && (
            <section className="native-subagent-section">
              <h3 className="native-subagent-label">Task</h3>
              <Markdown className="native-subagent-task" content={task} components={markdownWithPlainThreadLinks} />
            </section>
          )}
          <section className="native-subagent-section" aria-live="polite">
            <h3 className="native-subagent-label">
              Activity{calls.length ? <span className="native-subagent-count">{calls.length}</span> : null}
              {asOf !== null && (
                <span className="native-subagent-asof" title="Nothing more has reached this page since its thread's turn ended">{asOfLabel(asOf)}</span>
              )}
            </h3>
            {listed ? (
              <div className="native-subagent-calls">
                {noteRows(null)}
                {calls.map((part, index) => {
                  const meta = toolRegistry[part.type]
                  const row = part.toolCallId?.startsWith(`${rootId}:`) ? part.toolCallId.slice(rootId.length + 1) : null
                  const status = meta ? getToolStatus(part, chatStatus) : null
                  // A call with no row of its own still keeps the notes after it in their place.
                  return (
                    <Fragment key={part.toolCallId ?? index}>
                      {meta && status && (
                        <GenericTool
                          icon={meta.icon}
                          title={meta.title(part)}
                          subtitle={meta.subtitle?.(part)}
                          isPending={status.isPending}
                          isError={status.isError}
                        />
                      )}
                      {row !== null && noteRows(row)}
                    </Fragment>
                  )
                })}
                {leftover.flatMap(noteRows)}
              </div>
            ) : (
              <p className="native-subagent-empty">{emptyNote ?? (running ? 'No calls yet' : 'It made no calls')}</p>
            )}
          </section>
          {report?.trim() && (
            <section className="native-subagent-section">
              <h3 className="native-subagent-label">{card?.error ? 'Error' : 'Report'}</h3>
              <div className="native-subagent-report" data-tone={card?.error ? 'failed' : undefined}>
                <Markdown content={report.trim()} />
              </div>
            </section>
          )}
        </div>
      </div>

      <div className="native-subagent-pill" role="note">
        <Lock size={13} aria-hidden="true" />
        <span>{note}</span>
      </div>
    </section>
  )
}

/**
 * The open native subagent's page over its thread's chat, where the side panel could not show it: a runtime workflow's
 * agent (`WorkflowAgentPage`), or a helper of the thread's own transcript. Closes when another thread is opened.
 */
export function NativeSubagentPage({ threadId }: { threadId: string | null }) {
  const open = useNativeSubagentViewStore((state) => state.open)
  const close = useNativeSubagentViewStore((state) => state.close)
  const view = nativeSubagentOverChat(open, threadId)
  const elsewhere = Boolean(open && !open.panel && open.threadId !== threadId)
  useEffect(() => {
    if (elsewhere) close()
  }, [elsewhere, close])
  return view ? <NativeSubagentFor view={view} onBack={close} /> : null
}

/** The native subagent open beside `threadId`'s chat in the side panel (`SubagentSidePanel`). */
export function NativeSubagentPanel({ threadId, view }: { threadId: string; view: NativeSubagentView }) {
  const panel = useMemo(() => ({ onOpenFull: () => popOutNativeSubagent(threadId) }), [threadId])
  return <NativeSubagentFor view={view} panel={panel} onBack={() => closeSubagentSideTab(threadId)} />
}

interface NativeSubagentForProps {
  view: NativeSubagentView
  panel?: { onOpenFull: () => void }
  onBack: () => void
}

function NativeSubagentFor({ view, panel, onBack }: NativeSubagentForProps) {
  if (view.workflowAgent) {
    const { agentId, dir } = view.workflowAgent
    // Another agent is another page: nothing read for the last one carries over.
    return <WorkflowAgentPage key={[view.threadId, view.toolCallId, dir, agentId].join('\n')} view={view as WorkflowAgentView} panel={panel} onBack={onBack} />
  }
  return <NativeHelperPage key={[view.threadId, view.toolCallId].join('\n')} view={view} panel={panel} onBack={onBack} />
}

/** How often an open running agent's own transcript is read again. */
const AGENT_LOG_POLL_MS = 1500

/**
 * An agent's own transcript, read again every moment while it runs (`read` resolves null where it cannot be read).
 * Null until the first read, and while `read` is absent.
 */
function useAgentLog(read: (() => Promise<AgentWorkflowAgentLog | null> | undefined) | null, key: string, running: boolean): { log: AgentWorkflowAgentLog | null; unreadable: boolean } {
  const [log, setLog] = useState<AgentWorkflowAgentLog | null>(null)
  const [unreadable, setUnreadable] = useState(false)
  const readRef = useRef(read)
  readRef.current = read
  const enabled = read !== null
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    const once = () => {
      void readRef.current?.()?.then(
        (next) => {
          if (cancelled) return
          setUnreadable(next === null)
          if (next) setLog((previous) => (previous && previous.updatedAt === next.updatedAt && previous.rows.length === next.rows.length && previous.notes?.length === next.notes?.length ? previous : next))
        },
        () => undefined
      )
    }
    once()
    if (!running) return () => { cancelled = true }
    const timer = window.setInterval(once, AGENT_LOG_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [enabled, key, running])
  return { log: enabled ? log : null, unreadable }
}

/** When the last thing on a subagent's rows happened: its latest call's end or start. */
function lastSeenAt(rows: readonly ChatMessage[]): number | null {
  let latest: number | null = null
  for (const row of rows) {
    const at = Date.parse(row.activity?.endedAt ?? row.activity?.startedAt ?? row.timestamp)
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at
  }
  return latest
}

/**
 * A helper of the thread's own transcript on its page, drawn from the loaded transcript, where its calls stream while
 * the turn that started it runs. A background helper's own transcript is read too (on this computer), so its notes and
 * what it does after that turn ends show as they happen; without it, a page that may be behind says as of when.
 * Closes when the subagent is no longer in the transcript.
 */
function NativeHelperPage({ view, panel, onBack }: NativeSubagentForProps) {
  const messages = useAppStore((s) => (s.activeThreadId === view.threadId ? s.messages : NO_MESSAGES))
  const turnState = useAppStore((s) => s.turnStates[view.threadId])
  const cards = useNativeSubagents(view.threadId)
  const inheritedProvider = useThreadProviderId(view.threadId)
  const pathInTitleBar = useThreadPathInTitleBar()
  const threads = useAppStore((s) => s.threads)
  const projects = useAppStore((s) => s.projects)
  const path = useMemo(() => {
    if (pathInTitleBar) return null
    const segments = withProjectLead(threadPath(view.threadId, threads, projects))
    const thread = segments.at(-1)
    return thread ? { project: segments[0]!.name, thread: thread.name } : null
  }, [pathInTitleBar, view.threadId, threads, projects])
  const rootId = view.toolCallId
  const own = useMemo(() => nativeSubagentMessages(messages, rootId), [messages, rootId])
  const card = cards.find((entry) => entry.toolCallId === rootId)
  const root = own.find((message) => message.id === rootId)
  const running = card ? isCardRunning(card) : true
  const launch = root?.activity?.kind === 'subagent' ? root.activity : undefined
  const outputFile = launch?.outputFile
  const agentId = launch?.nativeId
  // Its own transcript is on the computer that runs the thread.
  const read = outputFile && agentId && !isQualifiedId(view.threadId) ? () => window.mousse.nativeSubagents?.log(outputFile, agentId, rootId) : null
  const { log, unreadable } = useAgentLog(read, [outputFile, agentId, rootId].join('\n'), running)
  // Followed while its own transcript can be read; until the first read answers, it is taken to be.
  const followed = read !== null && !unreadable
  const fromLog = Boolean(log && log.rows.length > 1)
  const calls = useMemo(
    () => (fromLog ? nativeSubagentCalls(mousseToUIMessages(log!.rows), rootId) : own.length ? nativeSubagentCalls(mousseToUIMessages(own), rootId) : []),
    [fromLog, log, own, rootId]
  )
  const now = useNow(running)
  const gone = messages.length > 0 && !root
  // Read from the parent's transcript alone, a helper that runs on after its turn (or in the background) is not followed.
  const turnActive = isTurnActivePhase(turnState?.phase ?? 'idle')
  const asOf = running && !followed && (!turnActive || launch?.background) ? lastSeenAt(own) : null
  const ended = !running && log?.report ? log.report : null
  const shownCard = card && ended && !card.native?.result && !card.error ? { ...card, native: { ...card.native!, result: ended } } : card

  // Gone from the transcript: it closes as its close button would (in the side panel, its tab with it).
  const backRef = useRef(onBack)
  backRef.current = onBack
  useEffect(() => {
    if (gone) backRef.current()
  }, [gone])

  if (gone) return null
  return (
    <NativeSubagentPageView
      card={shownCard}
      task={assignedTask(root) ?? log?.task ?? null}
      calls={calls}
      chatStatus={fromLog ? (running ? 'streaming' : 'ready') : chatStatusFromTurn(turnState)}
      inheritedProvider={inheritedProvider}
      now={now}
      path={path}
      {...(log?.notes ? { notes: log.notes } : {})}
      asOf={asOf}
      {...(panel ? { panel } : {})}
      onBack={onBack}
    />
  )
}

type WorkflowAgentView = NativeSubagentView & { workflowAgent: NonNullable<NativeSubagentView['workflowAgent']> }

const WORKFLOW_AGENT_STATES: Record<AgentWorkflowAgent['state'], SubagentCardModel['state']> = { running: 'working', done: 'done', failed: 'failed', stopped: 'stopped' }

/**
 * A runtime workflow's agent on its own page: its task, its calls and its report, read from its log where the run
 * writes it (again every moment while it runs). Like a native subagent it has no thread: only its workflow directs
 * it. Closes when another thread opens, or when the run's row is gone.
 */
function WorkflowAgentPage({ view, panel, onBack }: NativeSubagentForProps & { view: WorkflowAgentView }) {
  const backRef = useRef(onBack)
  backRef.current = onBack
  const runs = useAgentWorkflows(view.threadId)
  const run = runs.find((entry) => entry.id === view.toolCallId)
  const listed = run?.agents.find((entry) => entry.id === view.workflowAgent.agentId)
  // A run past the agents a row keeps by name stops listing its earliest finished ones: the agent keeps how it was last seen.
  const lastSeen = useRef<AgentWorkflowAgent | undefined>(undefined)
  if (listed) lastSeen.current = listed
  const seen = listed ?? lastSeen.current
  const over = run ? isAgentWorkflowOver(run) : false
  // An agent the run's end left running was stopped with it.
  const agent = seen && over && seen.state === 'running' ? { ...seen, state: 'stopped' as const } : seen
  const inheritedProvider = useThreadProviderId(view.threadId)
  const pathInTitleBar = useThreadPathInTitleBar()
  const threads = useAppStore((s) => s.threads)
  const projects = useAppStore((s) => s.projects)
  const path = useMemo(() => {
    if (pathInTitleBar) return null
    const segments = withProjectLead(threadPath(view.threadId, threads, projects))
    const thread = segments.at(-1)
    return thread ? { project: segments[0]!.name, thread: thread.name } : null
  }, [pathInTitleBar, view.threadId, threads, projects])
  const running = agent ? agent.state === 'running' : !over
  const { agentId, dir } = view.workflowAgent
  // The run's folder is not on this computer (`elsewhere`): its log cannot be read here.
  const { log, unreadable: elsewhere } = useAgentLog(() => window.mousse.agentWorkflows?.agentLog(dir, agentId), [dir, agentId].join('\n'), running)

  const rootId = `wfagent-${agentId}`
  const calls = useMemo(() => (log ? nativeSubagentCalls(mousseToUIMessages(log.rows), rootId) : []), [log, rootId])
  const now = useNow(running)
  const gone = runs.length > 0 && !run
  useEffect(() => {
    if (gone) backRef.current()
  }, [gone])
  if (gone) return null

  const started = agent?.startedAt ? Date.parse(agent.startedAt) : NaN
  const ended = agent?.endedAt ? Date.parse(agent.endedAt) : NaN
  const card: SubagentCardModel = {
    toolCallId: rootId,
    pending: false,
    childThreadId: null,
    delegationId: null,
    title: view.workflowAgent.label,
    state: agent ? WORKFLOW_AGENT_STATES[agent.state] : 'working',
    provider: null,
    model: log?.model ?? null,
    continued: false,
    latest: true,
    waitingOn: [],
    exact: true,
    createdAt: Number.isFinite(started) ? started : null,
    completedAt: Number.isFinite(ended) ? ended : null,
    native: { agentType: null, model: log?.model ?? null, taskId: null, result: agent?.state === 'running' ? null : log?.report ?? null }
  }
  return (
    <NativeSubagentPageView
      card={card}
      task={log?.task ?? null}
      calls={calls}
      chatStatus={running ? 'streaming' : 'ready'}
      inheritedProvider={inheritedProvider}
      now={now}
      path={path}
      label={[view.workflowAgent.phase, view.workflowAgent.runTitle].filter(Boolean).join(' · ') || null}
      note="Workflow agent · only its workflow can direct it"
      {...(elsewhere ? { emptyNote: 'Its log is on the computer that runs the workflow' } : {})}
      {...(log?.notes ? { notes: log.notes } : {})}
      {...(panel ? { panel } : {})}
      onBack={onBack}
    />
  )
}
