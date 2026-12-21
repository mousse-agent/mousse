import { botDayLabel, botGroupTime } from './messageGroups'
import { Fragment, memo, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { Activity, AppWindow, ArrowRight, Brain, Circle, CircleAlert, CircleCheck, CircleDotDashed, CircleX, Clock, Eye, EyeOff, FileText, Globe, Moon, Pencil, Search, TerminalSquare, X } from '../../lib/icons'
import type { BotChip, BotLaunchedThread, BotSummary, BotWorkItem } from '../../../shared/bots/personal/chat'
import { isQualifiedId } from '../../../shared/threadRef'
import { formatAgo } from '../../lib/formatAgo'
import { setThreadHidden } from '../../lib/threadActions'
import { openBotThread } from '../../lib/botThread'
import { showBotSideThread } from '../../lib/sideThreadActions'
import { useBotsStore } from '../../stores/botsStore'
import { useAppStore } from '../../stores/appStore'
import { botThreadCount, showBotThreads } from '../../lib/showBotThreads'
import { launchedThreadBlock, useComputersStore, useSelfNode } from '../../lib/computers'
import { ProviderIcon } from '../../lib/providerIcons'
import { ThreadModelIcon } from '../ThreadRowDetails'
import { launchedGroups, launchedLook, orderedWork, presenceHeader, stickerOf, type BotStickerKind, type LaunchedTone } from './botChatShape'
import type { BotPresence } from '../../../shared/bots/personal/presence'
import { useThreadRefMenu } from '../ThreadRefMenu'
import { FloatingPortal, usePinnedPopover } from '../../lib/floatingLayer'

/** How long work has run, in plain words: "just now", "4 min", "1 h 20 min". */
export function workElapsed(startedAt: string, now = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - Date.parse(startedAt)) / 60_000)
  if (!Number.isFinite(minutes) || minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min`
  return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`
}

/** What a piece of work is doing now, in a few words. */
function workDoing(item: BotWorkItem, chip: BotChip | undefined): string {
  if (item.status === 'queued') return 'queued'
  if (item.status === 'waiting_for_internet') return 'waiting for internet'
  if (item.wait) {
    const event = item.wait.event
    if (!event) {
      const due = item.wait.dueAt
      const day = new Date(due).toDateString() === new Date().toDateString() ? '' : `${botDayLabel(due)} `
      return `checks again at ${day}${botGroupTime(due)}`
    }
    if (event.kind === 'pr') return `waits for ${event.repo}#${event.number}${event.on === 'checks' ? ' · its checks' : event.on === 'review' ? ' · a review' : ''}`
    return `waits for ${event.kind === 'thread' ? event.title ?? `thread ${event.threadId}` : event.title}`
  }
  if (item.status === 'paused') return item.waitsFor === 'answer' ? `waiting on you${item.detail ? ` · ${item.detail}` : ''}` : 'held'
  return chip ? `${chip.text}${chip.highlight ? ` ${chip.highlight}` : ''}` : 'working'
}

/** "2 subagents": how many of the work's subagents run now. */
export function subagentsCount(n: number): string {
  return n === 1 ? '1 subagent' : `${n} subagents`
}

/** Each running subagent on a line of the tooltip: its title, its model and entry, and what it runs without there. */
export function subagentsTitle(subagents: ReadonlyArray<{ title: string; model: string; lacks?: readonly string[] }>): string {
  return subagents.map((subagent) => `${subagent.title} · ${subagent.model}${subagent.lacks?.length ? ` · can't ${subagent.lacks.join(' or ')} there` : ''}`).join('\n')
}

/**
 * One piece of work in the header's list: its title, under it what it is doing and for how long, and Stop. The time
 * moves twice a minute.
 */
const WorkLine = memo(function WorkLine({ botId, item }: { botId: string; item: BotWorkItem }) {
  const chip = useBotsStore((s) => s.activity[item.id])
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  const running = item.status === 'running'
  // What the row says after its title, each part after a dot: what it does, the model of work on a model of its own (its
  // details on hover), how long it has run. A part with more to say (such as its subagents) goes in this list, after the model.
  const details: ReactNode[] = [
    workDoing(item, chip),
    ...(item.model ? [<span className="bot-work-model" title={item.model.detail}>{item.model.name}</span>] : []),
    // Its subagents running now; on hover each one's title, model and entry (which provider does that part).
    ...(item.subagents?.length ? [<span className="bot-work-subagents" title={subagentsTitle(item.subagents)}>{subagentsCount(item.subagents.length)}</span>] : []),
    ...(item.status === 'queued' ? [] : [workElapsed(item.startedAt, now)])
  ]
  return <li className={`bot-work-line${running ? ' is-running' : ''}`}>
    <span className="bot-work-title">{item.title}</span>
    <span className="bot-work-doing">{details.map((part, index) => <Fragment key={index}>{index > 0 && ' · '}{part}</Fragment>)}</span>
    <button type="button" data-nav aria-label={`Stop ${item.title}`} title="Stop" onClick={() => void useBotsStore.getState().stopWork(botId, item.id)}><X size={13} aria-hidden /></button>
  </li>
})

const TONE_ICONS: Record<LaunchedTone, typeof Circle> = { working: CircleDotDashed, waiting: CircleAlert, idle: Circle, done: CircleCheck, failed: CircleX }

/**
 * A thread the bot started, in the header's list: its title, where it stands (an icon and a word, the row tinted to
 * match), its project and when it last changed. The whole row opens the thread. Rows
 * that no longer work are dimmed. A thread the bot keeps out of the sidebar says "Hidden", and has Show in sidebar beside it
 * (the computer that runs the thread shows it: `threads.setHidden` routes there). A thread a bot of another computer
 * started on a computer this one can't reach is listed dimmed, saying so in place of its project, and opens nothing; one
 * on a further computer opens nothing either until this computer has read its computers (`launchedThreadBlock`).
 * `tooltip: false` (the hover card): no "Open …" tooltip, which would cover the row above.
 */
export const BotThreadLine = memo(function BotThreadLine({ botId, thread, now, onOpen, tooltip = true }: { botId: string; thread: BotLaunchedThread; now: number; onOpen(): void; tooltip?: boolean }) {
  const { tone, label } = launchedLook(thread.status)
  const Icon = TONE_ICONS[tone]
  const ago = formatAgo(Date.parse(thread.updatedAt), now)
  const [showing, setShowing] = useState(false)
  const refMenu = useThreadRefMenu(thread.threadId)
  const modelThread = useAppStore((s) => s.threads.find((row) => row.id === thread.threadId))
  const blocked = useComputersStore((s) => launchedThreadBlock(thread, botId, s))
  const away = blocked || undefined
  const fallback = <span className="threads-sidebar-model-icon" role="img" aria-label="Unknown provider">
    <ProviderIcon providerId="" size={12} />
  </span>
  const meta: ReactNode[] = away ? [away, ...(ago ? [`updated ${ago}`] : [])] : [
    ...(thread.hidden ? [<span className="bot-thread-hidden" title="Not in your sidebar"><EyeOff size={11} aria-hidden />Hidden</span>] : []),
    ...(thread.project ? [thread.project] : []),
    ...(ago ? [`updated ${ago}`] : [])
  ]
  return <li className="bot-thread-item">
    <button type="button" className="bot-thread-line" data-tone={tone} data-hidden={thread.hidden || undefined} data-away={away ? true : undefined} aria-disabled={blocked !== undefined || undefined} data-nav
      title={tooltip && blocked === undefined ? `Open ${thread.title}` : undefined}
      onClick={(event) => {
        if (blocked !== undefined) return
        onOpen()
        if (!showBotSideThread(botId, thread.threadId, event)) void openBotThread(botId, thread.threadId)
      }} {...refMenu.bind}>
      <span className="bot-thread-top">
        {modelThread ? <ThreadModelIcon thread={modelThread} fallback={fallback} /> : fallback}
        <span className="bot-thread-title">{thread.title}</span>
        <span className="bot-thread-state"><Icon size={12} aria-hidden />{label}</span>
      </span>
      <span className="bot-thread-meta">{meta.map((part, index) => <Fragment key={index}>{index > 0 && ' · '}{part}</Fragment>)}</span>
    </button>
    {thread.hidden && blocked === undefined && <button type="button" className="bot-thread-show" data-nav aria-label={`Show ${thread.title} in sidebar`} title="Show in sidebar" disabled={showing}
      onClick={() => { setShowing(true); void setThreadHidden(thread.threadId, false).finally(() => setShowing(false)) }}>
      <Eye size={13} aria-hidden />
    </button>}
    {refMenu.menu}
  </li>
})

/** Moves focus among the list's rows and buttons with the arrow keys, Home and End. */
function moveFocus(event: ReactKeyboardEvent<HTMLElement>): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  // Rows folded away under Show more are skipped.
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-nav]')].filter((item) => !item.closest('[inert]'))
  if (!items.length) return
  event.preventDefault()
  const at = items.indexOf(document.activeElement as HTMLElement)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
    : event.key === 'ArrowDown' ? (at + 1) % items.length : (at <= 0 ? items.length - 1 : at - 1)
  items[next]!.focus()
}

/** What Tab can reach: enabled controls, links and tabindexed elements, not hidden and not inside something inert. */
const TABBABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
function tabbables(scope: ParentNode): HTMLElement[] {
  return [...scope.querySelectorAll<HTMLElement>(TABBABLE)].filter((item) => !item.closest('[inert], [hidden]') && (typeof item.checkVisibility !== 'function' || item.checkVisibility()))
}

/**
 * The list sits in the floating layer at the end of the page, so Tab is kept in the order it would have beside its
 * button: Tab from the button enters the list, Shift+Tab from the list's first control goes back to the button, and Tab
 * from its last control closes it and goes on to whatever follows the button.
 */
function tabAround(event: ReactKeyboardEvent<HTMLElement>, trigger: HTMLElement | null, root: HTMLElement | null, close: () => void): void {
  if (event.key !== 'Tab' || !trigger) return
  // A thread's right-click menu sits in its own floating layer, yet its keys reach here through React: Tab there is the menu's.
  if (!event.currentTarget.contains(event.target as Node)) return
  const items = tabbables(event.currentTarget)
  const at = items.indexOf(document.activeElement as HTMLElement)
  if (event.shiftKey ? at > 0 : at < items.length - 1) return
  event.preventDefault()
  if (event.shiftKey) { trigger.focus(); return }
  const after = tabbables(document).find((item) => !root?.contains(item) && !event.currentTarget.contains(item)
    && Boolean(trigger.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING))
  close()
  ;(after ?? trigger).focus()
}

const STICKER_ICONS: Record<BotStickerKind, { icon: typeof Pencil; label: string }> = {
  typing: { icon: Pencil, label: 'Typing' },
  browser: { icon: AppWindow, label: 'Using the browser' },
  web: { icon: Globe, label: 'Reading the web' },
  search: { icon: Search, label: 'Searching the web' },
  command: { icon: TerminalSquare, label: 'Running a command' },
  file: { icon: FileText, label: 'Working on files' },
  schedule: { icon: Clock, label: 'Setting a schedule' },
  memory: { icon: Brain, label: 'Remembering' },
  working: { icon: Activity, label: 'Working' },
  paused: { icon: Moon, label: 'Paused' }
}

/**
 * The small round sticker on the header's face: what the bot's presence says it does now (a pen while it types, its
 * lead job's live activity, a pause when paused). None while it is free. It never moves.
 */
export function BotActivitySticker({ presence }: { presence: BotPresence }) {
  const lead = presence.lead?.kind === 'work' ? presence.lead.activationId : undefined
  const chip = useBotsStore((s) => (lead ? s.activity[lead] : undefined))
  const kind = stickerOf(presence, chip)
  if (!kind) return null
  const { icon: Icon, label } = STICKER_ICONS[kind]
  return <span className="bot-sticker" data-kind={kind} role="img" aria-label={label} title={label}><Icon size={9} strokeWidth={2.4} aria-hidden /></span>
}

/**
 * Under the bot's name in the header: what its presence says it does now ("Working on Price check +1", "Typing…",
 * "Asked: Which flat?", "free"), the whole line on hover when it is cut short. Nothing while it is paused or waiting for
 * the internet (`presenceHeader`).
 */
export function BotPresenceLine({ presence }: { presence: BotPresence }) {
  const shown = presenceHeader(presence)
  if (!shown) return null
  return <span className="bot-presence" data-tone={shown.tone} role="status" title={shown.text}>{shown.text}</span>
}

/**
 * The header's jobs button, beside the checklist: how many jobs and threads keep the bot busy; the line under its name
 * says what it does now. It opens their list: work with Stop (running first, then held, queued last), then
 * the threads it started that keep it busy (working, then waiting on your answer), under "On hold" those waiting for you
 * to continue them, under "Recent" those that finished in the last six hours, and "See all" at the bottom with every
 * thread it started that is not archived: the sidebar's Threads tab, filtered to this bot. While something keeps it busy,
 * Recent opens folded: Show more unfolds it and Show less folds it again, and each opening of the list starts folded. A
 * row opens its thread. Arrow keys move along the list; Escape or a click away closes it.
 */
export function BotJobsButton({ bot }: { bot: BotSummary }) {
  const work = bot.work ?? []
  const [now, setNow] = useState(() => Date.now())
  const { active, held, ended } = launchedGroups(bot.threads ?? [], now)
  // Its threads not archived, listed in the sidebar by "See all": the count is of the rows that button opens. A bot of
  // another computer (`lives`), and a bot here with threads on another computer, are matched to those rows by this
  // computer's node; the computers read also tell which of its threads run on a computer this one can't reach.
  const otherComputers = useAppStore((s) => s.threads.some((thread) => thread.node !== undefined))
  const self = useSelfNode(Boolean(bot.lives) || otherComputers || Boolean(bot.threads?.some((thread) => isQualifiedId(thread.threadId))))
  const allThreads = useAppStore((s) => botThreadCount(s.threads, bot.id, self))
  const listed = work.length + active.length + held.length + ended.length + allThreads
  const [open, setOpen] = useState(false)
  // Recent unfolded by Show more; every opening starts folded.
  const [more, setMore] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  // Opened from the keyboard, focus goes to the first row.
  const focusFirst = useRef(false)
  // In the floating layer, pinned under the button, its right edge on the button's: a pane or panel around the header never crops it. The header
  // changes size when the sidebar or a panel opens beside it, which moves the line.
  const placed = usePinnedPopover({ open, anchorRef: trigger, contentRef: list, side: 'below', align: 'end', maxHeight: 720, watch: '.chat-conversation-header' })
  // Settings covers the app and makes it inert; the list sits outside it, so it closes rather than stay over Settings.
  const covered = useAppStore((s) => s.settingsOpen)
  useEffect(() => { if (!listed || covered) setOpen(false) }, [listed, covered])
  // Placed before it is shown: a hidden list cannot take focus, so the first row is focused once it is visible.
  useEffect(() => {
    if (!open || !focusFirst.current || placed.visibility === 'hidden') return
    focusFirst.current = false
    list.current?.querySelector<HTMLElement>('[data-nav]')?.focus()
  }, [open, placed])
  useEffect(() => {
    if (!open) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    // The list sits in the floating layer, outside `root`, so a press or focus there counts as inside.
    const inside = (node: Node | null) => Boolean(node && (root.current?.contains(node) || list.current?.contains(node)))
    const away = (event: PointerEvent) => { if (!inside(event.target as Node)) setOpen(false) }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      if (inside(document.activeElement)) trigger.current?.focus()
    }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', escape)
    return () => { window.clearInterval(timer); document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', escape) }
  }, [open])
  if (!listed) return null
  // What keeps it busy now: its work and the threads it started that still go.
  const busy = work.length + active.length
  const label = busy ? `Jobs, ${busy} running` : 'Jobs'
  // Running work first, then what waits, then what waits its turn, each in the order it came.
  const ordered = orderedWork(work)
  const close = () => setOpen(false)
  // Recent folds only while something keeps the bot busy (the line says so); otherwise it shows unfolded with no Show more.
  const folds = ordered.length + active.length > 0 && ended.length > 0
  const recentShown = !folds || more
  return <div className="bot-jobs-root" ref={root}>
    <button type="button" ref={trigger} className={`bot-header-jobs${open ? ' is-open' : ''}`} aria-label={label} title={label} aria-expanded={open} aria-haspopup="dialog"
      onClick={(event) => { focusFirst.current = event.detail === 0; setMore(false); setOpen((was) => !was) }}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' && !open) { event.preventDefault(); focusFirst.current = true; setMore(false); setOpen(true) }
        if (event.key === 'Tab' && !event.shiftKey && open) {
          const first = list.current && tabbables(list.current)[0]
          if (first) { event.preventDefault(); first.focus() }
        }
      }}>
      <Activity size={15} aria-hidden />
      {busy > 0 && <span className="bot-header-jobs-count">{busy}</span>}
    </button>
    {/* Its tooltips ("Open …", Stop, a model's details) show beside the list, never over the row above. */}
    {open && <FloatingPortal><div className="bot-work" ref={list} style={placed} role="dialog" aria-label={`What ${bot.name} is running`} data-tooltip-placement="outside" onKeyDown={(event) => { moveFocus(event); tabAround(event, trigger.current, root.current, close) }}>
      {ordered.length > 0 && <ul className="bot-work-list" aria-label="Work">{ordered.map((item) => <WorkLine key={item.id} botId={bot.id} item={item} />)}</ul>}
      {active.length > 0 && <ul className="bot-work-list" aria-label="Threads it started">{active.map((thread) => <BotThreadLine key={thread.threadId} botId={bot.id} thread={thread} now={now} onOpen={close} />)}</ul>}
      {held.length > 0 && <>
        <p className="bot-work-heading bot-thread-held">On hold<span className="bot-thread-count">{held.length}</span></p>
        <ul className="bot-work-list" aria-label="On hold">{held.map((thread) => <BotThreadLine key={thread.threadId} botId={bot.id} thread={thread} now={now} onOpen={close} />)}</ul>
      </>}
      {ended.length > 0 && <div className="bot-work-fold" id={`bot-recent-${bot.id}`} data-open={recentShown || undefined} inert={!recentShown}><div>
        <p className="bot-work-heading bot-thread-recent">Recent<span className="bot-thread-count">{ended.length}</span></p>
        <ul className="bot-work-list" aria-label="Recent">{ended.map((thread) => <BotThreadLine key={thread.threadId} botId={bot.id} thread={thread} now={now} onOpen={close} />)}</ul>
      </div></div>}
      {(folds || allThreads > 0) && <div className="bot-work-foot">
        {folds && <button type="button" className="bot-work-more" data-nav aria-expanded={more} aria-controls={`bot-recent-${bot.id}`}
          onClick={() => setMore((was) => !was)}>
          {more ? 'Show less' : <>Show more<span className="bot-thread-count">{ended.length}</span></>}
        </button>}
        {allThreads > 0 && <button type="button" className="bot-thread-all" data-nav
          onClick={() => { close(); showBotThreads(bot.id) }}>
          See all {allThreads === 1 ? '1 thread' : `${allThreads} threads`}<ArrowRight size={13} aria-hidden />
        </button>}
      </div>}
    </div></FloatingPortal>}
  </div>
}
