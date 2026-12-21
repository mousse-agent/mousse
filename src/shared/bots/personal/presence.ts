import { launchedActive, type BotLaunchedThread, type BotSummary, type BotWatcherItem, type BotWorkItem } from './chat'

/**
 * A bot's presence (docs/plans/bot-one-person.md, "Presence"): what it is doing now, decided in one place by the service
 * (`decidePresence`, from `summary()`), so the chat, its header, the sidebar's row, the hover card and About only draw it.
 * Browser-safe and pure.
 */

/**
 * The named state: `free` (nothing of it runs that the owner waits on), `typing` (its chat turn answers), `working` (a
 * job, or a thread it started, runs), `needs_you` (something waits on the owner's answer), `offline` (all it runs waits
 * for the internet), `paused`, `stuck` (an error only the owner can clear).
 */
export type BotPresenceState = 'free' | 'typing' | 'working' | 'needs_you' | 'offline' | 'paused' | 'stuck'

/**
 * What the chat's one live bubble stands for: its chat turn (`chat`), whose reply is written into the bubble, or a job
 * the owner asked for (`work`), whose report takes the bubble's place. `line`: what the bubble says when the lead has no
 * words of its own yet ("Working on Vacuum comparison"; empty for a chat turn, whose dots show alone). `waiting`: the lead
 * can't go on now (it waits its turn or for the internet), so the line shows without the dots and its own words don't
 * replace it.
 */
export interface BotPresenceLead {
  activationId: string
  kind: 'chat' | 'work'
  line: string
  waiting?: true
}

export interface BotPresence {
  state: BotPresenceState
  /**
   * The one line to show now, for the sidebar's row, the hover card and About: "Typing…", "Working on Vacuum comparison",
   * "Asked: Which flat?", "Waiting for internet", "Paused until 14:00", "Waiting on Build logs". Empty when it is free
   * with nothing to say.
   */
  line: string
  /** The chat turn or job its live bubble stands for. Absent while nothing the chat waits on runs: then no bubble shows. */
  lead?: BotPresenceLead
  /**
   * How many more things run beside the one the lead or the line names (jobs, threads it started that keep it busy,
   * background commands): "+2 more". Every running thing when neither names one.
   */
  more: number
  /**
   * Something waits on the owner (a question, a permission ask, an action to send, held messages), whatever the state
   * shows: a stuck bot can also have a question open. What the Needs me count reads.
   */
  needsYou?: true
}

/** What `decidePresence` reads: the bot's own facts, each already decided by the service. */
export interface BotPresenceFacts {
  /** The line while it is paused ("Paused", "Paused until 14:00"); absent when it is not. */
  paused?: string
  /** The line while an error stops it ("Needs you: Gmail sign-in expired"); absent when none does. */
  stuck?: string
  /** What waits on the owner, in one line ("Asked: Which flat?"); absent when nothing does. */
  needsYou?: string
  /**
   * Its chat turn and jobs that wait on the owner's answer (an approval or permission card): never a lead and never
   * counted as running, whatever their status says (a job at a card is `running` in `work`).
   */
  waitsOnOwner?: readonly string[]
  /** Everything of it that runs waits for the internet (the service's internet monitor). */
  offline: boolean
  /** Its chat's turn, as the chat shows it (`BotSummary.chat`); `offline` while that turn waits for the internet. */
  chat?: { activationId: string; offline?: boolean }
  work?: readonly BotWorkItem[]
  threads?: readonly BotLaunchedThread[]
  watchers?: readonly BotWatcherItem[]
}

const WAITING_FOR_INTERNET = 'Waiting for internet'

/** Work that runs now, waits its turn or waits for the internet: what can go on by itself, unlike held work. */
const goesOn = (item: BotWorkItem) => item.status === 'running' || item.status === 'queued' || item.status === 'waiting_for_internet'

/** The line of a job that goes on: what it is about, or why it can't go on now. */
function workLine(item: BotWorkItem): { line: string; waiting?: true } {
  if (item.status === 'queued') return { line: `Starting soon · ${item.title}`, waiting: true }
  if (item.status === 'waiting_for_internet') return { line: WAITING_FOR_INTERNET, waiting: true }
  return { line: `Working on ${item.title}` }
}

/** The newest first among those that run, then those that wait their turn, then those that wait for the internet. */
function newestGoing(work: readonly BotWorkItem[]): BotWorkItem | undefined {
  const rank = (item: BotWorkItem) => (item.status === 'running' ? 0 : item.status === 'queued' ? 1 : 2)
  return [...work].filter(goesOn).sort((a, b) => rank(a) - rank(b) || b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))[0]
}

/**
 * A bot's presence from its facts. The state, by what matters most: paused, stuck, needs you, offline, typing, working,
 * free. The lead is chosen apart from the state, so a reply being written still shows while a question waits on the
 * owner. It is the chat's turn while one shows, else the newest job the owner asked for that goes on. A job a wake-up,
 * a schedule or another bot started has no bubble: its report may never come, and the chat does not wait on it. Work
 * that waits on the owner or on a time is never a lead: the question is the chat's last message, and a wait may last
 * hours.
 */
export function decidePresence(facts: BotPresenceFacts): BotPresence {
  const work = facts.work ?? []
  const atCard = new Set(facts.waitsOnOwner ?? [])
  // A paused bot asks nothing of the owner until it is resumed.
  const waitsOnYou = facts.needsYou !== undefined && facts.paused === undefined
  const going = work.filter((item) => goesOn(item) && !atCard.has(item.id))
  const threads = (facts.threads ?? []).filter(launchedActive)
  const watchers = facts.watchers ?? []
  const chat = facts.chat && !atCard.has(facts.chat.activationId) ? facts.chat : undefined
  const running = (chat ? 1 : 0) + going.length + threads.length + watchers.length
  const ownerWork = newestGoing(going.filter((item) => item.forOwner && !item.wait))
  const lead: BotPresenceLead | undefined = facts.chat && !atCard.has(facts.chat.activationId)
    ? { activationId: facts.chat.activationId, kind: 'chat', line: facts.chat.offline ? WAITING_FOR_INTERNET : '', ...(facts.chat.offline ? { waiting: true as const } : {}) }
    : ownerWork ? { activationId: ownerWork.id, kind: 'work', ...workLine(ownerWork) } : undefined
  const of = (state: BotPresenceState, line: string, names = Boolean(lead)): BotPresence =>
    ({ state, line, ...(lead ? { lead } : {}), more: Math.max(0, running - (names ? 1 : 0)), ...(waitsOnYou ? { needsYou: true as const } : {}) })
  if (facts.paused !== undefined) return of('paused', facts.paused)
  if (facts.stuck !== undefined) return of('stuck', facts.stuck)
  if (facts.needsYou !== undefined) return of('needs_you', facts.needsYou)
  if (facts.offline && running > 0) return of('offline', WAITING_FOR_INTERNET)
  if (chat && !chat.offline) return of('typing', 'Typing…')
  if (lead) return of('working', lead.line || WAITING_FOR_INTERNET)
  // Nothing the chat waits on runs: the line names the newest other job, else a thread it started.
  const job = newestGoing(going)
  if (job) return of('working', workLine(job).line, true)
  if (threads[0]) return of('working', `Managing ${threads[0].title}`, true)
  // Free to talk: it says what it waits on, a background command or a job that waits for a time or an event.
  if (watchers[0]) return of('free', `Waiting on ${watchers[0].title}`, true)
  const waits = work.find((item) => item.wait)
  return of('free', waits ? `Waiting on ${waits.title}` : '', false)
}

/**
 * The presence a bot's summary carries. A service from before `presence` sends only its older status fields, so its
 * presence is decided here from them, the one place a window still reads them.
 */
export function summaryPresence(bot: Pick<BotSummary, 'presence' | 'state' | 'stateText' | 'needsOwner' | 'waiting' | 'chat' | 'work' | 'threads' | 'watchers'>): BotPresence {
  if (bot.presence) return bot.presence
  const text = bot.stateText?.trim()
  const decided = decidePresence({
    ...(bot.state === 'paused' ? { paused: text || 'Paused' } : {}),
    ...(bot.state === 'stuck' ? { stuck: text || 'Needs you' } : {}),
    ...(bot.state === 'needs_you' ? { needsYou: text || 'Needs you' } : bot.needsOwner && bot.state !== 'paused' ? { needsYou: 'Needs you' } : {}),
    offline: bot.waiting === 'internet',
    ...(bot.chat ? { chat: { activationId: bot.chat.activationId, ...(bot.chat.offline ? { offline: true } : {}) } } : {}),
    ...(bot.work ? { work: bot.work } : {}),
    ...(bot.threads ? { threads: bot.threads } : {}),
    ...(bot.watchers ? { watchers: bot.watchers } : {})
  })
  // A service that lists none of what runs (no chat turn, work or threads) still says it works: it works, in its words.
  if (decided.state !== 'free' || bot.state !== 'working') return decided
  const offline = bot.waiting === 'internet'
  return { ...decided, state: offline ? 'offline' : 'working', line: offline ? WAITING_FOR_INTERNET : text || 'Working…' }
}

/**
 * Whether the presence's line says it waits for the internet: everything it runs does (`offline`), or its lead does. The
 * chat's live bubble says so; nothing else repeats it.
 */
export function presenceWaitsForInternet(presence: Pick<BotPresence, 'state' | 'line'>): boolean {
  return presence.state === 'offline' || presence.line === WAITING_FOR_INTERNET
}

/** Whether the bot is busy now: it answers, works, or waits for the internet to go on. */
export function presenceBusy(presence: Pick<BotPresence, 'state'>): boolean {
  return presence.state === 'typing' || presence.state === 'working' || presence.state === 'offline'
}

/**
 * `presence` once only `threads` of the threads it was decided with are kept (a phone's list drops the threads it can't
 * reach): the threads taken away are no longer counted in `more`, and a line that may name one is decided again.
 */
export function presenceWithThreads(presence: BotPresence, bot: Pick<BotSummary, 'work' | 'threads' | 'watchers'>, threads: readonly BotLaunchedThread[]): BotPresence {
  const removed = (bot.threads ?? []).filter(launchedActive).length - threads.filter(launchedActive).length
  if (removed <= 0) return presence
  // A lead, or a state threads don't decide, keeps its line: only what it counts changes.
  if (presence.lead || (presence.state !== 'working' && presence.state !== 'free')) return { ...presence, more: Math.max(0, presence.more - removed) }
  // Nothing leads: what the line names is decided again from what still runs, and no job becomes a lead here (one that
  // did not lead waits on the owner, or nobody asked for it).
  return decidePresence({
    offline: false,
    work: (bot.work ?? []).map(({ forOwner: _forOwner, ...item }) => item),
    threads,
    ...(bot.watchers ? { watchers: bot.watchers } : {})
  })
}
