import type { BotLaunchedThread, BotSummary } from '../../shared/bots/personal/chat'
import type { BotLook } from '../../shared/bots/personal/look'
import type { Thread } from '../../shared/types'
import { qualifyId } from '../../shared/threadRef'
import { answeredBotIdHere, startedBotIdHere } from './threadFilter'

/** A bot a sidebar row shows: its face (when this window lists it), its name, and whether it works in the thread now. */
export interface ThreadBot {
  key: string
  name: string
  look?: BotLook
  working: boolean
}

type BotThreadRow = Pick<Thread, 'id' | 'node' | 'startedByBot' | 'answeredAs'>
type ListedBot = Pick<BotSummary, 'id' | 'name' | 'look' | 'lives'> & { threads?: readonly Pick<BotLaunchedThread, 'threadId' | 'status'>[] }

/** A launched thread's run works now: it runs, waits its turn, or waits on its subagents. */
function workingNow(status: BotLaunchedThread['status']): boolean {
  return status === 'running' || status === 'queued' || status === 'subagents'
}

/** Each bot's launched threads, by the id this window gives them (another computer's are qualified with it). */
function launchedIndex(bots: readonly ListedBot[], self: string | undefined): Map<string, Array<{ bot: ListedBot; working: boolean }>> {
  const index = new Map<string, Array<{ bot: ListedBot; working: boolean }>>()
  for (const bot of bots) {
    const node = bot.lives?.node
    for (const launched of bot.threads ?? []) {
      const id = node && node !== self ? qualifyId(node, launched.threadId) : launched.threadId
      const list = index.get(id) ?? []
      list.push({ bot, working: workingNow(launched.status) })
      index.set(id, list)
    }
  }
  return index
}

let cached: { bots: readonly ListedBot[]; self: string | undefined; index: ReturnType<typeof launchedIndex> } | undefined

/**
 * The bots engaging with a thread, from what the sidebar already has: the bot that started it (`startedByBot`), the bot
 * it is answered as (`answeredAs`), and every listed bot whose launched threads name it (`BotSummary.threads`, which
 * also says whether its run works now). Working bots first; a bot this window does not list keeps its name, no face.
 */
export function threadBots(thread: BotThreadRow, bots: readonly ListedBot[], self: string | undefined): ThreadBot[] {
  if (!cached || cached.bots !== bots || cached.self !== self) cached = { bots, self, index: launchedIndex(bots, self) }
  const out = new Map<string, ThreadBot>()
  for (const { bot, working } of cached.index.get(thread.id) ?? []) {
    const prior = out.get(bot.id)
    out.set(bot.id, { key: bot.id, name: bot.name, look: bot.look, working: working || prior?.working === true })
  }
  const add = (id: string | undefined, name: string | undefined) => {
    if (!name || out.has(id ?? `name:${name}`)) return
    const bot = id ? bots.find((entry) => entry.id === id) : undefined
    out.set(id ?? `name:${name}`, bot ? { key: bot.id, name: bot.name, look: bot.look, working: false } : { key: id ?? `name:${name}`, name, working: false })
  }
  add(startedBotIdHere(thread, self) || undefined, thread.startedByBot?.name)
  add(answeredBotIdHere(thread, self), thread.answeredAs?.name)
  return [...out.values()].sort((a, b) => Number(b.working) - Number(a.working))
}
