import { useEffect, useMemo, useRef, useState } from 'react'
import type { BotTaskItem } from '../../../shared/bots/personal/chat'
import type { BotItemState } from '../../../shared/bots/personal/items'
import { ChevronRight, RowTodo } from '../../lib/icons'
import { scaleMotionMs } from '../../lib/motion'
import { todoStatus, type TodoEntry } from '../../lib/todoList'
import { TodoChecklist } from '../todo/TodoChecklist'
import { useBotChecklistHidden } from './botChecklistSetting'
import './botTasks.css'

/** How long the popover takes to fade out at Normal speed; keep in step with botTasks.css. */
const CLOSE_MS = 120
/** How long hiding or showing the checklist takes at Normal speed; keep in step with botTasks.css. */
const REVEAL_MS = 200

const ITEM_STAGE_LABEL: Record<BotItemState, string> = {
  todo: 'To do',
  investigating: 'Investigating',
  building: 'Building',
  in_dev: 'In dev',
  approved: 'Approved',
  waiting: 'Waiting',
  done: 'Done',
  dropped: 'Dropped'
}

/** A bot's checklist (open items, or `task_create` from older services) as to-do rows. */
export function botTaskEntries(tasks: readonly BotTaskItem[] | undefined): TodoEntry[] {
  return (tasks ?? []).map((task) => {
    const label = task.stage && Object.prototype.hasOwnProperty.call(ITEM_STAGE_LABEL, task.stage) ? ITEM_STAGE_LABEL[task.stage] : undefined
    return {
      id: task.id,
      text: task.text,
      status: todoStatus(task.status),
      ...(label ? { label } : {}),
      ...(task.note ? { note: task.note } : {})
    }
  })
}

/** Whether a checklist row still needs work: not done, dropped or failed. */
function isOpen(entry: TodoEntry): boolean {
  return entry.status === 'pending' || entry.status === 'in_progress'
}

/** A checklist split into what is still open and what is finished (done, dropped or failed), each in its order. */
export function splitBotTasks(entries: readonly TodoEntry[]): { open: TodoEntry[]; finished: TodoEntry[] } {
  return { open: entries.filter(isOpen), finished: entries.filter((entry) => !isOpen(entry)) }
}

/** The popover's list: open items, then finished ones folded under "Done". */
export function BotTasksList({ entries }: { entries: readonly TodoEntry[] }) {
  const { open, finished } = splitBotTasks(entries)
  return (
    <>
      {open.length > 0 && <TodoChecklist entries={open} className="bot-tasks-list" />}
      {finished.length > 0 && (
        <details className="bot-tasks-done">
          <summary><ChevronRight size={12} className="bot-tasks-done-chevron" aria-hidden="true" />Done <span className="bot-tasks-done-count">{finished.length}</span></summary>
          <TodoChecklist entries={finished} className="bot-tasks-list" />
        </details>
      )}
    </>
  )
}

/**
 * The bot's checklist in its chat header: how many items are still open, and the list in a small popover. Shown only
 * while the bot has an open item and it is not hidden ("Hide checklist" in the bot's menus); hiding or showing it folds it in or out.
 * Escape or a click elsewhere closes the popover.
 */
export function BotTasksButton({ botId, tasks }: { botId: string; tasks: readonly BotTaskItem[] | undefined }) {
  const entries = useMemo(() => botTaskEntries(tasks), [tasks])
  const openCount = useMemo(() => splitBotTasks(entries).open.length, [entries])
  const hidden = useBotChecklistHidden(botId)
  const [open, setOpen] = useState(false)
  // Kept while it shows or folds away; `revealed` turns on a frame after it mounts so it unfolds.
  const [present, setPresent] = useState(!hidden)
  const [revealed, setRevealed] = useState(!hidden)
  // Mounted while it shows or fades out; `shown` turns on a frame after mounting so it fades in.
  const [mounted, setMounted] = useState(false)
  const [shown, setShown] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (open) {
      setMounted(true)
      const frame = requestAnimationFrame(() => setShown(true))
      return () => cancelAnimationFrame(frame)
    }
    setShown(false)
    const timer = setTimeout(() => setMounted(false), scaleMotionMs(CLOSE_MS))
    return () => clearTimeout(timer)
  }, [open])

  useEffect(() => {
    if (!open) return
    const away = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open])

  // Nothing left open closes the popover.
  useEffect(() => { if (!openCount) setOpen(false) }, [openCount])

  useEffect(() => {
    if (!hidden) {
      setPresent(true)
      const frame = requestAnimationFrame(() => setRevealed(true))
      return () => cancelAnimationFrame(frame)
    }
    setOpen(false)
    setRevealed(false)
    const timer = setTimeout(() => setPresent(false), scaleMotionMs(REVEAL_MS))
    return () => clearTimeout(timer)
  }, [hidden])

  if ((!openCount && !mounted) || !present) return null
  const progress = `${openCount} open`
  return (
    <div className="bot-tasks-root" ref={root} data-revealed={revealed} inert={!revealed || undefined} onKeyDown={(event) => {
      if (event.key !== 'Escape' || !open) return
      event.stopPropagation()
      setOpen(false)
      button.current?.focus()
    }}>
      <div className="bot-tasks-reveal"><button
        ref={button}
        type="button"
        className={`bot-header-tasks${open ? ' is-open' : ''}`}
        aria-label={`Checklist, ${progress}`}
        title={`Checklist · ${progress}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <RowTodo size={15} aria-hidden="true" />
        <span className="bot-header-tasks-count">{openCount}</span>
      </button></div>
      {mounted && (
        <div className="bot-tasks-popover" role="dialog" aria-label="Checklist" data-shown={shown} data-tooltip-placement="outside" inert={!open || undefined}>
          <div className="bot-tasks-popover-head">
            <span>Checklist</span>
            <span className="bot-tasks-popover-progress">{progress}</span>
          </div>
          <BotTasksList entries={entries} />
        </div>
      )}
    </div>
  )
}
