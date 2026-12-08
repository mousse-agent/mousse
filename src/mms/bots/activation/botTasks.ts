import { BOT_TASKS_SHOWN, type BotTaskItem } from '../../../shared/bots/personal/chat'
import { BOT_ITEM_CLOSED, BOT_ITEMS_CLOSED_SHOWN_MS, type BotItem, type BotItemState } from '../../../shared/bots/personal/items'
import type { TaskStatus } from '../../../shared/types'

const TASK_TEXT_CHARS = 300
const TASK_NOTE_CHARS = 200

function clip(text: string, chars: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > chars ? `${line.slice(0, chars - 1)}…` : line
}

const ITEM_TASK_STATUS: Record<BotItemState, TaskStatus> = {
  todo: 'pending',
  investigating: 'in_progress',
  building: 'in_progress',
  in_dev: 'in_progress',
  approved: 'in_progress',
  waiting: 'pending',
  done: 'completed',
  dropped: 'cancelled'
}

/** Maps a bot item's stage to the checklist wire status (`TaskStatus`). */
export function itemTaskStatus(state: BotItemState): TaskStatus {
  return ITEM_TASK_STATUS[state]
}

function itemOrder(a: BotItem, b: BotItem): number {
  const num = (id: string) => Number(id.slice(1)) || 0
  return a.createdAt.localeCompare(b.createdAt) || num(a.id) - num(b.id)
}

/**
 * A bot's checklist as its summary carries it: its open items (plus items marked `done` since the oldest open item was
 * created, within `BOT_ITEMS_CLOSED_SHOWN_MS`, so completed steps stay visible while the rest of the batch finishes),
 * oldest first and at most `BOT_TASKS_SHOWN`. Empty when no open item exists so the header button disappears cleanly.
 */
export function botTaskItems(items: readonly BotItem[], now: number = Date.now()): BotTaskItem[] {
  const open = items.filter((item) => !BOT_ITEM_CLOSED.has(item.state) && item.text.trim())
  if (!open.length) return []
  const oldestOpenMs = Math.min(...open.map((item) => Date.parse(item.createdAt)).filter(Number.isFinite))
  const recentDone = items.filter((item) => {
    if (item.state !== 'done' || !item.text.trim() || !item.closedAt) return false
    const closedMs = Date.parse(item.closedAt)
    if (!Number.isFinite(closedMs)) return false
    if (Number.isFinite(oldestOpenMs) && closedMs < oldestOpenMs) return false
    return now - closedMs <= BOT_ITEMS_CLOSED_SHOWN_MS
  })
  const shownOpen = [...open].sort(itemOrder).slice(-BOT_TASKS_SHOWN)
  const room = BOT_TASKS_SHOWN - shownOpen.length
  const shownDone = room > 0 ? [...recentDone].sort(itemOrder).slice(-room) : []
  return [...shownOpen, ...shownDone]
    .sort(itemOrder)
    .map((item) => {
      const note = item.note?.trim()
      return {
        id: item.id,
        text: clip(item.text, TASK_TEXT_CHARS),
        status: itemTaskStatus(item.state),
        stage: item.state,
        ...(note ? { note: clip(note, TASK_NOTE_CHARS) } : {})
      }
    })
}
