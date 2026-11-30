import { useEffect, useRef } from 'react'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { followComputerProjects, useComputerProjectsStore } from '../../lib/computerProjects'
import { useComputersStore } from '../../lib/computers'
import { useBotsStore } from '../../stores/botsStore'

/**
 * A bot of another computer offers the models that computer has (`bots.model.get`, run there by its qualified id). Its
 * computer pushes its model-list revision (#2412) on its bots feed to a device at Full (`bots.remote.list`'s
 * `computers`), whatever "Work on threads" says there, and with its project list state when threads are shared
 * (stage 8 of #2287, `ComputerProjectList.models`): while a view of the bot's models shows here, they are read again when
 * either moves (an entry added, a model or level changed there), when that computer comes online again, and when the bot
 * is reached again after being offline. Its own rows there (`BotTalkRow.rows`, told on its chat stream at Full) read them
 * again too when one of them changes there, whether or not that computer's model list did.
 * The rows and the models stay the bot's, read and saved on its computer; nothing here reads this computer's providers.
 */
export function useOwnerModels(bot: Pick<BotSummary, 'id' | 'lives'>): void {
  const node = bot.lives?.node
  const reached = Boolean(bot.lives && !bot.lives.offline)
  useEffect(() => { if (node) followComputerProjects() }, [node])
  const revision = useComputerProjectsStore((state) => (node ? state.lists[node]?.models : undefined))
  const fed = useBotsStore((state) => (node ? state.remoteComputers.find((computer) => computer.node === node)?.models : undefined))
  // The bot's own rows there, told with its usage at Full: Talk, a work row, Images or a custom slot changed.
  const rows = useBotsStore((state) => state.modelRows[bot.id])
  const online = useComputersStore((state) => (node ? state.statuses[node]?.kind === 'online' : false))
  // What the models were last read under: nothing while the bot is not reached (or is this computer's own).
  const now: Seen | undefined = node && reached ? { rows, fed, revision, online } : undefined
  const seen = useRef<{ was: Seen | undefined } | null>(null)
  const key = JSON.stringify(now ?? null)
  useEffect(() => {
    const before = seen.current
    seen.current = { was: now }
    // The view read them as it opened; only a change after that reads them again. A revision heard for the first time is
    // the one the view read under, not a change.
    if (before && now && (!before.was || moved(before.was, now))) refreshOwnerModels(bot.id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, bot.id])
}

interface Seen {
  rows: string | undefined
  fed: string | undefined
  revision: string | undefined
  online: boolean
}

/** A revision that was known and is now another, or the computer coming online. */
function moved(before: Seen, now: Seen): boolean {
  const changed = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a !== b
  return changed(before.rows, now.rows) || changed(before.fed, now.fed) || changed(before.revision, now.revision) || (!before.online && now.online)
}

const queued = new Set<string>()

/** Reads a bot's models into the store once, however many of its views heard the same change at once. */
export function refreshOwnerModels(botId: string): void {
  if (queued.has(botId)) return
  queued.add(botId)
  queueMicrotask(() => {
    queued.delete(botId)
    void useBotsStore.getState().loadModelInfo(botId)
  })
}
