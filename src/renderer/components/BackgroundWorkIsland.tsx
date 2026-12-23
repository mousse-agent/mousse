import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react'
import { Activity, Bell, Check, ChevronDown, ChevronRight, ChevronUp, Clock, Pause, Repeat, Stop, Terminal, Workflow, X } from '../lib/icons'
import { ProviderIcon } from '../lib/providerIcons'
import { scaleMotionMs, useMotionScale } from '../lib/motion'
import { Turning } from '../lib/turning'
import { formatElapsed } from '../chat/components/agent-elements/tools/subagent-card-logic'
import { CopyIconButton } from '../chat/components/agent-elements/tools/copy-icon-button'
import { reportPillRoom, usePillRoom } from '../chat/components/agent-elements/composer-pill-room'
import type { BackgroundLine, BackgroundMarkKind } from './BackgroundWorkRow'
import { BackgroundCommandBlock } from './BackgroundCommand'
import type { IslandNotice } from '../stores/islandNoticeStore'
import './backgroundWorkIsland.css'

/** How long the closed island shows one line before the next. */
export const ISLAND_TURN_MS = 4000

/**
 * What a line's ring is coloured by: a subagent (or one that needs you), a command, a monitor or hold, a wake-up, a
 * scheduled job.
 */
export type RingTone = 'agent' | 'attention' | 'command' | 'monitor' | 'wake' | 'schedule' | 'workflow'

/**
 * How a line's ring draws: an arc going round while it works, the share of a timed wake-up's wait still to go, or a
 * still ring (a subagent that needs you, a wake-up that waits for an event, a scheduled job: nothing of it runs now).
 */
export function lineRing(line: BackgroundLine, now: number): { tone: RingTone; spin: boolean; left?: number } {
  const { mark } = line
  if (mark.kind === 'avatar') return mark.tone === 'running' ? { tone: 'agent', spin: true } : { tone: 'attention', spin: false }
  if (mark.kind === 'wake') {
    if (!line.due) return { tone: 'wake', spin: false }
    const left = (line.due.at - now) / (line.due.at - line.due.from)
    return { tone: 'wake', spin: false, left: Math.min(1, Math.max(0, left)) }
  }
  if (mark.kind === 'schedule') return { tone: 'schedule', spin: false }
  // A workflow never says how many agents it will run: its ring turns while it runs, with no share to fill.
  if (mark.kind === 'workflow') return { tone: 'workflow', spin: !line.finished }
  // Nothing of it runs any more: a still, full ring.
  if (line.finished) return { tone: mark.kind === 'command' ? 'command' : 'monitor', spin: false }
  return { tone: mark.kind === 'command' ? 'command' : 'monitor', spin: true }
}

/** "in 38m", "in 2h 05m": how long until a wake-up is due. */
export function dueIn(ms: number): string {
  const minutes = Math.max(0, Math.ceil(ms / 60_000))
  if (minutes < 60) return `in ${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `in ${hours}h ${String(minutes % 60).padStart(2, '0')}m` : `in ${Math.round(hours / 24)}d`
}

/** The time a line shows on its right: how long it has run, or how long until it wakes. */
export function lineTime(line: BackgroundLine, now: number | undefined): string | null {
  if (now === undefined) return null
  if (line.since !== undefined) return formatElapsed(Math.max(0, now - line.since))
  if (line.due) return dueIn(line.due.at - now)
  return null
}

/**
 * The words after a line's title on the closed island: a subagent's state, a wake-up's or a job's time, that a task
 * finished, else its kind.
 */
export function islandNote(line: BackgroundLine): string {
  return (line.mark.kind === 'avatar' || line.mark.kind === 'wake' || line.mark.kind === 'schedule' || line.mark.kind === 'workflow' || line.finished) && line.note ? line.note : line.kind
}

/**
 * What a command, a monitor or a hold is doing, beside its time in the open list: a command runs, a monitor watches, a
 * hold waits. None for a subagent, a wake-up or a job (their note says it), or for a task that finished.
 */
export function lineStatus(line: BackgroundLine): string | null {
  if (line.finished) return null
  switch (line.mark.kind) {
    case 'command': return 'Running'
    case 'monitor': return 'Watching'
    case 'waiting': return 'Waiting'
    default: return null
  }
}

/** Most subagents the open list shows before a "N more subagents" line that shows the rest. */
export const ISLAND_AGENTS_SHOWN = 3
/** Most dots on the closed island; past them, "+N". */
const MOST_DOTS = 5
/** The key of the closed island's one turn for all the subagents. */
export const SUBAGENTS_TURN = 'subagents'
/** The key of the closed island's turn for the subagents that ask a question: while there is one, it stays on it. */
export const ASKING_TURN = 'asking'
/** The key of the closed island's turn for the subagents its notice is about: while there is one, it stays on it. */
export const NOTICE_TURN = 'notice'

const isAgent = (line: BackgroundLine): boolean => line.mark.kind === 'avatar'
const needsYou = (line: BackgroundLine): boolean => line.asks === true

/** Subagents that ask a question first, then the rest in their order. */
export function agentsNeedingYouFirst(agents: readonly BackgroundLine[]): BackgroundLine[] {
  return [...agents].sort((a, b) => Number(needsYou(b)) - Number(needsYou(a)))
}

/** One turn of the closed island: a line, all the subagents together, those that ask a question, or the notice's. */
export interface IslandTurn {
  key: string
  lines: BackgroundLine[]
}

/**
 * What the closed island turns through: a turn per line, except two or more subagents, which take one turn together,
 * so twenty subagents add one turn and one dot, not twenty. Subagents that ask a question come first, in a turn of
 * their own.
 */
export function islandTurns(lines: readonly BackgroundLine[], notice = false): IslandTurn[] {
  const noticed = notice ? lines.filter((line) => line.noticed) : []
  // A notice about subagents that are not listed (none should be) still holds the island: it is said about them all.
  if (notice) return [{ key: NOTICE_TURN, lines: noticed.length ? noticed : lines.filter(isAgent) }, ...islandTurns(lines.filter((line) => !line.noticed))]
  const asking = lines.filter(needsYou)
  const agents = lines.filter(isAgent)
  const rest = agents.length < 2
    ? lines.filter((line) => !needsYou(line)).map((line) => ({ key: line.key, lines: [line] }))
    : [{ key: SUBAGENTS_TURN, lines: agents }, ...lines.filter((line) => !isAgent(line)).map((line) => ({ key: line.key, lines: [line] }))]
  return asking.length ? [{ key: ASKING_TURN, lines: asking }, ...rest] : rest
}

/** "1 has a question", "2 have questions". */
const questionsText = (count: number): string => (count === 1 ? '1 has a question' : `${count} have questions`)

const KIND_ICONS: Record<BackgroundMarkKind, ComponentType<{ size?: number; 'aria-hidden'?: boolean | 'true' }>> = {
  command: Terminal,
  monitor: Activity,
  waiting: Clock,
  wake: Bell,
  schedule: Repeat,
  workflow: Workflow
}

/**
 * A runtime workflow's phases under its line in the open list: a ring per phase (a check once it is done, empty while
 * it waits) and what it has done. The journal never says how many agents a phase will run, so no share is drawn.
 */
function WorkflowPhases({ phases }: { phases: NonNullable<BackgroundLine['phases']> }) {
  return (
    <ul className="bgi-phases" aria-label="Phases">
      {phases.map((phase) => {
        const words = phase.state === 'waiting'
          ? 'Waiting'
          : [phase.running ? `${phase.running} running` : '', `${phase.done} done`, phase.failed ? `${phase.failed} failed` : '', phase.stopped ? `${phase.stopped} stopped` : ''].filter(Boolean).join(' · ')
        return (
          <li key={phase.name} className="bgi-phase" data-state={phase.state}>
            <span className="bgi-phase-mark" aria-hidden="true">
              {phase.state === 'done' ? <Check size={11} strokeWidth={2.4} /> : null}
            </span>
            <span className="bgi-phase-title">{phase.name}</span>
            <span className="bgi-phase-note">{words}</span>
          </li>
        )
      })}
    </ul>
  )
}

/**
 * A line's mark in its ring: the subagent's provider logo, or an icon for its kind. `still` draws no turning arc, for
 * the closed island just above where you type: work going on shows only in the open list.
 */
function WorkRing({ line, size, now, still = false }: { line: BackgroundLine; size: number; now: number; still?: boolean }) {
  const ring = lineRing(line, now)
  const icon = Math.round(size * 0.46)
  const Icon = line.mark.kind === 'avatar' ? null : KIND_ICONS[line.mark.kind]
  const svg = (
    <svg viewBox="0 0 100 100">
      <circle className="bgi-ring-track" cx="50" cy="50" r="44" />
      {ring.spin ? (!still && (
        <circle className="bgi-ring-arc" cx="50" cy="50" r="44" pathLength={100} strokeDasharray="26 74" />
      )) : (
        <circle
          className="bgi-ring-arc"
          cx="50"
          cy="50"
          r="44"
          pathLength={100}
          strokeDasharray={`${((ring.left ?? 1) * 100).toFixed(1)} 100`}
          transform="rotate(-90 50 50)"
        />
      )}
    </svg>
  )
  return (
    <span className="bgi-ring" data-tone={ring.tone} style={{ width: size, height: size }} aria-hidden="true">
      {/* A spinning ring turns whole (its track is a plain circle) through Turning (lib/turning.tsx), which keeps it
          turning with motion off, as the app's other spinners do: the work is still going. */}
      {ring.spin && !still ? <Turning className="bgi-ring-spin">{svg}</Turning> : svg}
      <span className="bgi-ring-mark">
        {line.mark.kind === 'avatar' ? <ProviderIcon providerId={line.mark.providerId} size={icon} /> : Icon && <Icon size={icon} aria-hidden="true" />}
      </span>
    </span>
  )
}

/**
 * The closed island's turn for several subagents: a few of their logos, how many, and how many ask a question; for
 * those that ask, "Have questions".
 */
function SubagentsShown({ agents, asking, now }: { agents: readonly BackgroundLine[]; asking: boolean; now: number }) {
  const waiting = agents.filter(needsYou).length
  return (
    <>
      <span className="bgi-stack" aria-hidden="true">
        {agentsNeedingYouFirst(agents).slice(0, 3).map((line) => <WorkRing key={line.key} line={line} size={22} now={now} still />)}
      </span>
      <span className="bgi-shown-title">{agents.length} subagents</span>
      <span className="bgi-shown-note">{asking ? 'Have questions' : waiting ? questionsText(waiting) : 'Working'}</span>
    </>
  )
}

/** "QUIC consultant", "2 subagents": who the island's notice is about. */
function noticedName(agents: readonly BackgroundLine[]): string {
  return agents.length === 1 ? agents[0]!.title : agents.length ? `${agents.length} subagents` : 'Subagents'
}

/**
 * The closed island's turn for its notice: the subagents it is about (a logo and name, or a few logos and how many),
 * then the notice in its colour, with a pause glyph while it waits.
 */
function NoticeShown({ agents, notice, now }: { agents: readonly BackgroundLine[]; notice: IslandNotice; now: number }) {
  return (
    <>
      {agents.length === 1
        ? <WorkRing line={agents[0]!} size={26} now={now} still />
        : agents.length > 1 && (
          <span className="bgi-stack" aria-hidden="true">
            {agents.slice(0, 3).map((line) => <WorkRing key={line.key} line={line} size={22} now={now} still />)}
          </span>
        )}
      <span className="bgi-shown-title">{noticedName(agents)}</span>
      <span className="bgi-shown-note bgi-notice-text">
        {notice.tone === 'warning' && <Pause size={12} strokeWidth={2.2} aria-hidden="true" />}
        <span>{notice.text}</span>
      </span>
    </>
  )
}

/**
 * One line of the open island: its ring, title, what it runs (or does), what it is doing and for how long, and on hover
 * Copy and Stop. A subagent's line opens it; a command's line opens in place to its whole command, wrapped and coloured.
 */
function IslandLine({ line, now, expanded, onExpand }: { line: BackgroundLine; now: number; expanded: boolean; onExpand: () => void }) {
  const time = lineTime(line, now)
  const status = lineStatus(line)
  const expands = !line.open && !!line.command
  const commandId = `bgi-command-${line.key}`
  // The whole command is built (and coloured) only once it is first opened; it then stays, so it can fold shut.
  const [opened, setOpened] = useState(expanded)
  if (expanded && !opened) setOpened(true)
  const body = (
    <>
      <WorkRing line={line} size={30} now={now} />
      <span className="bgi-line-text">
        <span className="bgi-line-heading">
          <span className="bgi-line-title" title={line.title}>{line.title}</span>
          {line.detail && <span className="bgi-line-detail">{line.detail}</span>}
        </span>
        {line.command && !expanded
          ? <span className="bgi-line-command">{line.command}</span>
          : <span className="bgi-line-note">{line.note ?? line.kind}</span>}
      </span>
      {(status || time) && (
        <span className="bgi-state">
          {status && <span className="bgi-status">{status}</span>}
          {time && <span className="bgi-time">{time}</span>}
        </span>
      )}
    </>
  )
  return (
    <li className="bgi-line" title={line.tooltip} data-expanded={expanded || undefined}>
      <div className="bgi-line-row" data-actions={(line.command ? 1 : 0) + (line.stop ? 1 : 0) || undefined}>
        {line.open ? (
          <button type="button" className="bgi-line-main" aria-label={line.tooltip} onClick={line.open}>
            {body}
            <ChevronRight size={14} className="bgi-line-go" aria-hidden="true" />
          </button>
        ) : expands ? (
          <button
            type="button"
            className="bgi-line-main"
            aria-expanded={expanded}
            aria-controls={commandId}
            title={expanded ? 'Hide the command' : 'Show the whole command'}
            onClick={onExpand}
          >
            {body}
          </button>
        ) : (
          <span className="bgi-line-main">{body}</span>
        )}
        {(line.command || line.stop) && (
          <span className="bgi-line-actions">
            {line.command && <CopyIconButton text={line.command} label="Copy command" />}
            {line.stop && (
              <button type="button" className="bgi-icon-btn is-stop" aria-label={`Stop ${line.title}`} title={line.mark.kind === 'wake' ? 'Cancel' : 'Stop'} onClick={line.stop}>
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </span>
        )}
      </div>
      {line.phases && line.phases.length > 0 && <WorkflowPhases phases={line.phases} />}
      {/* Kept in place while folded, so it grows open and folds shut rather than appearing at once. */}
      {expands && (
        <div className="bgi-line-full" id={commandId} data-open={expanded || undefined}>
          <div className="bgi-line-full-inner">
            {opened && <BackgroundCommandBlock command={line.command!} copy={false} />}
          </div>
        </div>
      )}
    </li>
  )
}

interface BackgroundWorkIslandProps {
  /** "Waiting on 2 subagents and 1 command": what the closed island says to a screen reader and in its tooltip. */
  headline: string
  /** "3 running, 1 wake-up", heading the open list. */
  count: string
  lines: readonly BackgroundLine[]
  /** The line shown first: the work that reported last. */
  firstKey?: string
  open: boolean
  onToggle: () => void
  onClose: () => void
  /** Stops all of it, as the thread's Stop; absent when nothing listed would stop (only scheduled jobs). */
  onStopAll?: () => void
  /** Current time, for running times and countdowns. */
  now: number
  /**
   * A notice about some of its subagents (a usage limit paused them): the closed island holds on them, says the
   * notice in its warning colour, and offers its action (Try now), in place of a row of its own above the composer.
   */
  notice?: IslandNotice
}

/**
 * A capsule just above the composer while the thread waits on background work. Closed, it shows one line at a time
 * (its mark, its name and what it does), several subagents as one, and moves on to the next every few seconds, with a
 * dot per turn; held still while pointed at or focused, or when motion is off. Nothing spins while it is closed. A
 * subagent's question takes the closed island over: it shows only that, and one click opens where it is answered.
 * Clicked, it grows into the list: a few subagents (those that need you first) and the rest behind "N more", then the
 * other work; each line opens its subagent, copies its command or stops it, and Stop all stops everything, as the
 * thread's Stop.
 */
export function BackgroundWorkIsland({ headline, count, lines, firstKey, open, onToggle, onClose, onStopAll, now, notice }: BackgroundWorkIslandProps) {
  const islandRef = useRef<HTMLDivElement>(null)
  const size = useRef<{ open: boolean; width: number; height: number } | null>(null)
  const resize = useRef<Animation | null>(null)
  const pillRoom = usePillRoom()
  const [turn, setTurn] = useState(0)
  const [held, setHeld] = useState(false)
  const [allAgents, setAllAgents] = useState(false)
  // The one line showing its whole command, if any.
  const [expanded, setExpanded] = useState<string | null>(null)
  const moving = useMotionScale() > 0
  const turns = islandTurns(lines, Boolean(notice))
  // A notice holds the closed island on it until it resolves, and a question until it is answered.
  const noticed = turns[0]?.key === NOTICE_TURN ? turns[0] : null
  const asking = noticed !== null || turns[0]?.key === ASKING_TURN
  const turning = !open && !held && moving && !asking && turns.length > 1

  // A new report shows first again.
  useEffect(() => setTurn(0), [firstKey])

  useEffect(() => {
    if (!turning) return
    const timer = window.setInterval(() => setTurn((value) => value + 1), ISLAND_TURN_MS)
    return () => window.clearInterval(timer)
  }, [turning])

  // Opening or closing releases the bar. Closing also folds the subagents and any command shown in full away again.
  useEffect(() => {
    setHeld(false)
    if (!open) {
      setAllAgents(false)
      setExpanded(null)
    }
  }, [open])

  // On a quick reversal, start where the capsule is on screen. Cancel the old animation before measuring the new
  // layout so the old animation's size cannot become the new target.
  useLayoutEffect(() => {
    const island = islandRef.current
    if (!island) return
    const before = size.current
    const changed = before && before.open !== open
    const animation = resize.current
    const resizing = animation && animation.playState !== 'finished' && animation.playState !== 'idle'
    if (resizing && !changed && moving) return

    const from = resizing ? { width: island.offsetWidth, height: island.offsetHeight } : before
    animation?.cancel()
    resize.current = null
    const next = { open, width: island.offsetWidth, height: island.offsetHeight }
    size.current = next
    // At its settled size, before it animates there: the transcript's end makes room for it once.
    reportPillRoom(pillRoom, island)
    if (!from || !changed || !moving || typeof island.animate !== 'function') return

    const nextAnimation = island.animate(
      [{ width: `${from.width}px`, height: `${from.height}px` }, { width: `${next.width}px`, height: `${next.height}px` }],
      { duration: scaleMotionMs(480), easing: 'cubic-bezier(0.3, 1.25, 0.5, 1)' }
    )
    resize.current = nextAnimation
    nextAnimation.onfinish = () => {
      if (resize.current !== nextAnimation) return
      resize.current = null
      size.current = { open, width: island.offsetWidth, height: island.offsetHeight }
      reportPillRoom(pillRoom, island)
    }
    if (open && !resizing) island.firstElementChild?.animate(
      [{ opacity: 0, filter: 'blur(4px)' }, { opacity: 1, filter: 'blur(0)' }],
      { duration: scaleMotionMs(300), delay: scaleMotionMs(90), easing: 'ease-out', fill: 'backwards' }
    )
  })

  // The open list wraps again as the pane changes width, and what stands above or below the pill in the composer's stack
  // (a notice, a card) comes and goes without a render here.
  useEffect(() => {
    const island = islandRef.current
    const stack = island?.closest('.chat-composer-stack')
    if (!pillRoom || !island || !stack || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => {
      if (!resize.current) reportPillRoom(pillRoom, island)
    })
    observer.observe(island)
    observer.observe(stack)
    return () => {
      observer.disconnect()
      pillRoom.set(0)
    }
  }, [pillRoom])

  // Focus follows the swap of bar and list. Opening removes the bar focus was on, so it moves to Hide details in the
  // list (and Escape still closes it); closing with Hide or Escape moves it back to what opens the list. A click outside
  // leaves focus where that click put it.
  const refocus = useRef(false)
  const wasOpen = useRef(open)
  useLayoutEffect(() => {
    if (wasOpen.current === open) return
    wasOpen.current = open
    const island = islandRef.current
    const active = document.activeElement
    if (open && island && (!active || active === document.body || island.contains(active))) {
      island.querySelector<HTMLElement>('.bgi-head [aria-expanded="true"]')?.focus()
    } else if (!open && refocus.current) {
      island?.querySelector<HTMLElement>('[aria-expanded="false"]')?.focus()
    }
    refocus.current = false
  }, [open])

  // Open, a click outside or Escape closes it.
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (!islandRef.current?.contains(event.target as Node)) onClose()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !islandRef.current?.contains(document.activeElement)) return
      refocus.current = true
      onClose()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape)
    }
  }, [open, onClose])

  const start = Math.max(0, turns.findIndex((entry) => entry.lines.some((line) => line.key === firstKey)))
  const shown = asking ? turns[0]! : turns[(start + turn) % turns.length]!
  const single = shown.lines.length === 1 ? shown.lines[0]! : null
  // Something waits on you: the pill is about that alone. One question opens where it is answered in one click; the
  // arrow beside it still opens the list. Several open the list, those first. A notice's pill opens the list, and its
  // action is a button of its own.
  const answer = !noticed && asking && single?.open ? single : null
  const time = turns.length === 1 && single ? lineTime(single, now) : null
  const agents = agentsNeedingYouFirst(lines.filter(isAgent))
  const listedAgents = allAgents ? agents : agents.slice(0, ISLAND_AGENTS_SHOWN)
  const moreAgents = agents.length - listedAgents.length
  const askers = lines.filter(needsYou)
  const announced = noticed && notice ? `${noticedName(noticed.lines)}: ${notice.text}` : askers.length === 1 ? `${askers[0]!.title} has a question` : askers.length > 1 ? `${askers.length} subagents have questions` : ''

  return (
    <div className="bgi-slot">
      {/* Says a notice or a new question to a screen reader, politely; the closed island's turns stay out of it, or every turn would be read. */}
      <span className="sr-only" role="status">{announced}</span>
      <div ref={islandRef} className="bgi" role="group" aria-label="Background work" data-open={open || undefined} data-notice={(noticed && notice?.tone) || undefined}>
        {open && (
          <div className="bgi-panel">
            <div className="bgi-head">
              <span className="bgi-count">{count}</span>
              {onStopAll && (
                <button type="button" className="bgi-stop-all" title="Stop all background work" onClick={onStopAll}>
                  <Stop size={12} aria-hidden="true" />
                  Stop all
                </button>
              )}
              <button type="button" className="bgi-icon-btn" aria-label="Hide details" aria-expanded="true" title="Hide details" onClick={() => { refocus.current = true; onToggle() }}>
                <ChevronDown size={16} aria-hidden="true" />
              </button>
            </div>
            <ul className="bgi-list" aria-label="What runs in the background">
              {listedAgents.map((line) => <IslandLine key={line.key} line={line} now={now} expanded={false} onExpand={() => undefined} />)}
              {moreAgents > 0 && (
                <li className="bgi-line">
                  <button type="button" className="bgi-line-main" onClick={() => setAllAgents(true)}>
                    <span className="bgi-more-mark" aria-hidden="true">+{moreAgents}</span>
                    <span className="bgi-line-text">
                      <span className="bgi-line-title">{moreAgents} more {moreAgents === 1 ? 'subagent' : 'subagents'}</span>
                    </span>
                    <ChevronDown size={14} className="bgi-line-go" aria-hidden="true" />
                  </button>
                </li>
              )}
              {lines.filter((line) => !isAgent(line)).map((line) => (
                <IslandLine
                  key={line.key}
                  line={line}
                  now={now}
                  expanded={expanded === line.key}
                  onExpand={() => setExpanded((key) => (key === line.key ? null : line.key))}
                />
              ))}
            </ul>
          </div>
        )}
        <div className="bgi-closed" inert={open}>
          <button
            type="button"
            className="bgi-bar"
            {...(answer
              ? { 'aria-label': `${answer.title}: ${islandNote(answer)}. Open it to answer` }
              : { 'aria-expanded': false, 'aria-label': `${noticed && notice ? `${noticedName(noticed.lines)}: ${notice.text}. ` : `${headline}. `}Show details` })}
            title={answer ? answer.tooltip : noticed && notice ? notice.tooltip : headline}
            onClick={answer ? answer.open : onToggle}
            onPointerEnter={() => setHeld(true)}
            onPointerLeave={() => setHeld(false)}
            onFocus={() => setHeld(true)}
            onBlur={() => setHeld(false)}
          >
            <span key={shown.key} className="bgi-shown">
              {noticed && notice ? <NoticeShown agents={noticed.lines} notice={notice} now={now} /> : single ? (
                <>
                  <WorkRing line={single} size={26} now={now} still />
                  <span className="bgi-shown-title">{single.title}</span>
                  <span className="bgi-shown-note">{islandNote(single)}</span>
                </>
              ) : <SubagentsShown agents={shown.lines} asking={shown.key === ASKING_TURN} now={now} />}
            </span>
            {answer ? <ChevronRight size={14} className="bgi-answer-go" aria-hidden="true" /> : asking ? null : turns.length > 1 ? (
              <span className="bgi-dots" aria-hidden="true">
                {turns.slice(0, MOST_DOTS).map((entry) => (
                  <i
                    key={entry.key}
                    data-tone={entry.lines.length > 1 ? (entry.lines.some(needsYou) ? 'attention' : 'agent') : lineRing(entry.lines[0]!, now).tone}
                    data-on={entry.key === shown.key || undefined}
                  />
                ))}
                {turns.length > MOST_DOTS && <span className="bgi-dots-more">+{turns.length - MOST_DOTS}</span>}
              </span>
            ) : time && <span className="bgi-time">{time}</span>}
          </button>
          {noticed && notice && (
            <span className="bgi-notice-actions">
              <button
                type="button"
                className="bgi-notice-btn"
                title={notice.action.title}
                aria-disabled={notice.action.blocked || undefined}
                aria-busy={notice.action.busy || undefined}
                onClick={() => { if (!notice.action.blocked) notice.action.onClick() }}
              >
                {notice.action.label}
              </button>
              {notice.onDismiss && (
                <button type="button" className="bgi-icon-btn" aria-label="Dismiss" title="Dismiss" onClick={notice.onDismiss}>
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </span>
          )}
          {answer && (
            <button type="button" className="bgi-expand" aria-expanded="false" aria-label={`${headline}. Show details`} title="Show all background work" onClick={onToggle}>
              <ChevronUp size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
