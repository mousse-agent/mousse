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
 * is reached again after being offline.
 * The rows and the models stay the bot's, read and saved on its computer; nothing here reads this computer's providers.
 */
export function useOwnerModels(bot: Pick<BotSummary, 'id' | 'lives'>): void {
  const node = bot.lives?.node
  const reached = Boolean(bot.lives && !bot.lives.offline)
  useEffect(() => { if (node) followComputerProjects() }, [node])
  const revision = useComputerProjectsStore((state) => (node ? state.lists[node]?.models : undefined))
  const fed = useBotsStore((state) => (node ? state.remoteComputers.find((computer) => computer.node === node)?.models : undefined))
  const online = useComputersStore((state) => (node ? state.statuses[node]?.kind === 'online' : false))
  // What the models were last read under: undefined while the bot is not reached (or is this computer's own).
  const key = node && reached ? `${fed ?? ''}\u0000${revision ?? ''}\u0000${online}` : undefined
  const seen = useRef<{ key: string | undefined } | null>(null)
  useEffect(() => {
    const before = seen.current
    seen.current = { key }
    // The view read them as it opened; only a change after that reads them again.
    if (before && key !== undefined && key !== before.key) refreshOwnerModels(bot.id)
  }, [key, bot.id])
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
