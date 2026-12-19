import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { UIMessage } from 'ai'
import { Lock } from '../lib/icons'
import type { ChatMessage } from '../../shared/types'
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
import { useNativeSubagentViewStore, type NativeSubagentView } from '../stores/nativeSubagentViewStore'
import { useAgentWorkflows } from '../hooks/useAgentWorkflows'
import { isAgentWorkflowOver } from '../chat/adapters/agentWorkflows'
import type { AgentWorkflowAgent, AgentWorkflowAgentLog } from '../../shared/agentWorkflow'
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
  onBack: () => void
}

/**
 * A native subagent on its own page: who it is and how it is doing, the task it was given, the calls it makes as
 * they stream in, and its report once it ends. It has no thread to write to, so where the composer was a pill says
 * only its agent directs it.
 */
export function NativeSubagentPageView({ card, task, calls, chatStatus, inheritedProvider, now, path = null, label: shownLabel, note = 'Native subagent · only its agent can direct it', emptyNote, onBack }: NativeSubagentPageViewProps) {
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

  // Focus on the page, so Escape goes back to the chat.
  useEffect(() => { pageRef.current?.focus() }, [])
  // New calls keep the page at its end while the person reads there; scrolled up, it stays put.
  useLayoutEffect(() => {
    const scroller = scrollRef.current
    if (scroller && pinned.current) scroller.scrollTop = scroller.scrollHeight
  }, [calls.length, report])

  return (
    <section
      ref={pageRef}
      tabIndex={-1}
      className="native-subagent-page"
      aria-label={`${title}, native subagent`}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault()
          onBack()
        }
      }}
    >
      {path && (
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
            <h3 className="native-subagent-label">Activity{calls.length ? <span className="native-subagent-count">{calls.length}</span> : null}</h3>
            {calls.length ? (
              <div className="native-subagent-calls">
                {calls.map((part, index) => {
                  const meta = toolRegistry[part.type]
                  if (!meta) return null
                  const { isPending, isError } = getToolStatus(part, chatStatus)
                  return (
                    <GenericTool
                      key={part.toolCallId ?? index}
                      icon={meta.icon}
                      title={meta.title(part)}
                      subtitle={meta.subtitle?.(part)}
                      isPending={isPending}
                      isError={isError}
                    />
                  )
                })}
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
 * The open native subagent's page over its thread's chat: a runtime workflow's agent (`WorkflowAgentPage`), or a
 * helper of the thread's own transcript.
 */
export function NativeSubagentPage({ threadId }: { threadId: string | null }) {
  const view = useNativeSubagentViewStore((state) => state.open)
  if (view?.workflowAgent && view.threadId === threadId) {
    const { agentId, dir } = view.workflowAgent
    // Another agent is another page: nothing read for the last one carries over.
    return <WorkflowAgentPage key={[view.threadId, view.toolCallId, dir, agentId].join('\n')} view={view as WorkflowAgentView} />
  }
  return <NativeHelperPage threadId={threadId} />
}

/**
 * The open native subagent's page over its thread's chat, drawn from the loaded transcript; it streams as the
 * transcript does. Closes when another thread is opened, or when the subagent is no longer in the transcript.
 */
function NativeHelperPage({ threadId }: { threadId: string | null }) {
  const view = useNativeSubagentViewStore((state) => state.open)
  const close = useNativeSubagentViewStore((state) => state.close)
  const shown = view && view.threadId === threadId ? view : null
  const messages = useAppStore((s) => (shown && s.activeThreadId === shown.threadId ? s.messages : NO_MESSAGES))
  const turnState = useAppStore((s) => (shown ? s.turnStates[shown.threadId] : undefined))
  const cards = useNativeSubagents(shown?.threadId)
  const inheritedProvider = useThreadProviderId(shown?.threadId)
  const pathInTitleBar = useThreadPathInTitleBar()
  const threads = useAppStore((s) => s.threads)
  const projects = useAppStore((s) => s.projects)
  const path = useMemo(() => {
    if (pathInTitleBar || !shown) return null
    const segments = withProjectLead(threadPath(shown.threadId, threads, projects))
    const thread = segments.at(-1)
    return thread ? { project: segments[0]!.name, thread: thread.name } : null
  }, [pathInTitleBar, shown, threads, projects])
  const rootId = shown?.toolCallId ?? ''
  const own = useMemo(() => (rootId ? nativeSubagentMessages(messages, rootId) : NO_MESSAGES), [messages, rootId])
  const calls = useMemo(() => (own.length ? nativeSubagentCalls(mousseToUIMessages(own), rootId) : []), [own, rootId])
  const card = cards.find((entry) => entry.toolCallId === rootId)
  const root = own.find((message) => message.id === rootId)
  const now = useNow(Boolean(card && isCardRunning(card)))
  const gone = Boolean(shown) && messages.length > 0 && !root

  useEffect(() => {
    if (view && (view.threadId !== threadId || gone)) close()
  }, [view, threadId, gone, close])

  if (!shown || gone) return null
  return (
    <NativeSubagentPageView
      card={card}
      task={assignedTask(root)}
      calls={calls}
      chatStatus={chatStatusFromTurn(turnState)}
      inheritedProvider={inheritedProvider}
      now={now}
      path={path}
      onBack={close}
    />
  )
}

type WorkflowAgentView = NativeSubagentView & { workflowAgent: NonNullable<NativeSubagentView['workflowAgent']> }

/** How often an open running agent's log is read again. */
const WORKFLOW_LOG_POLL_MS = 1500

const WORKFLOW_AGENT_STATES: Record<AgentWorkflowAgent['state'], SubagentCardModel['state']> = { running: 'working', done: 'done', failed: 'failed', stopped: 'stopped' }

/**
 * A runtime workflow's agent on its own page: its task, its calls and its report, read from its log where the run
 * writes it (again every moment while it runs). Like a native subagent it has no thread: only its workflow directs
 * it. Closes when another thread opens, or when the run's row is gone.
 */
function WorkflowAgentPage({ view }: { view: WorkflowAgentView }) {
  const close = useNativeSubagentViewStore((state) => state.close)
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
  const [log, setLog] = useState<AgentWorkflowAgentLog | null>(null)
  // The run's folder is not on this computer: its log cannot be read here.
  const [elsewhere, setElsewhere] = useState(false)
  const running = agent ? agent.state === 'running' : !over
  const { agentId, dir } = view.workflowAgent

  useEffect(() => {
    let cancelled = false
    const read = () => {
      void window.mousse.agentWorkflows?.agentLog(dir, agentId).then(
        (next) => {
          if (cancelled) return
          setElsewhere(next === null)
          if (next) setLog((previous) => (previous && previous.updatedAt === next.updatedAt && previous.rows.length === next.rows.length ? previous : next))
        },
        () => undefined
      )
    }
    read()
    if (!running) return () => { cancelled = true }
    const timer = window.setInterval(read, WORKFLOW_LOG_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [dir, agentId, running])

  const rootId = `wfagent-${agentId}`
  const calls = useMemo(() => (log ? nativeSubagentCalls(mousseToUIMessages(log.rows), rootId) : []), [log, rootId])
  const now = useNow(running)
  const gone = runs.length > 0 && !run
  useEffect(() => {
    if (gone) close()
  }, [gone, close])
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
      onBack={close}
    />
  )
}
