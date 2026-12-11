import { useEffect, useMemo } from 'react'
import { Bot } from '../lib/icons'
import { useSelfNode } from '../lib/computers'
import { threadBots, type ThreadBot } from '../lib/threadBots'
import { useBotsStore } from '../stores/botsStore'
import type { Thread } from '../../shared/types'
import { BotFace } from './bots/face/BotFace'

/** At most this many faces, then one "+N" for the rest. */
export const THREAD_BOT_FACES_SHOWN = 3

export type BotFacesThread = Pick<Thread, 'node'> & Partial<Pick<Thread, 'startedByBot' | 'answeredAs'>>

/** "alpha (working), beta": the bots a row's faces stand for, in its tooltip and label. */
export function threadBotsLabel(bots: readonly ThreadBot[]): string {
  return bots.map((bot) => (bot.working ? `${bot.name} (working)` : bot.name)).join(', ')
}

/** The bots engaging with a thread (`threadBots`), as this window lists them. */
export function useThreadBots(thread: BotFacesThread, threadId: string): ThreadBot[] {
  const self = useSelfNode(Boolean(thread.node || thread.startedByBot?.node))
  const bots = useBotsStore((state) => state.bots)
  const unread = useBotsStore((state) => !state.loaded)
  const named = Boolean(thread.startedByBot?.botId || thread.answeredAs)
  // A row a bot started shows that bot's face: a window that has not read its bots yet reads them (once).
  useEffect(() => {
    if (named && unread) void useBotsStore.getState().refresh()
  }, [named, unread])
  const { node, startedByBot, answeredAs } = thread
  return useMemo(() => threadBots({ id: threadId, node, startedByBot, answeredAs }, bots, self), [threadId, node, startedByBot, answeredAs, bots, self])
}

/**
 * Small overlapping faces of the bots engaging with a thread, on a sidebar row's computer line: a working bot at
 * full strength, one that took part earlier faded; each face whole (ears included), never cropped to a circle. Three at most, then "+N". Nothing without bots.
 */
export function ThreadBotFacesView({ bots }: { bots: readonly ThreadBot[] }) {
  if (bots.length === 0) return null
  const shown = bots.slice(0, THREAD_BOT_FACES_SHOWN)
  const more = bots.length - shown.length
  const label = threadBotsLabel(bots)
  return (
    <span className="thread-bot-faces" role="img" aria-label={`Bots: ${label}`} title={label}>
      {shown.map((bot) => (
        <span key={bot.key} className="thread-bot-face" data-working={bot.working || undefined}>
          {bot.look ? <BotFace look={bot.look} state="idle" size={14} view="head" still /> : <Bot size={9} strokeWidth={2} aria-hidden="true" />}
        </span>
      ))}
      {more > 0 && <span className="thread-bot-face thread-bot-more">+{more}</span>}
    </span>
  )
}
