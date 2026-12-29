/**
 * What another device may do on a computer, one mode for each device (`docs/plans/access-by-device.md`): the modes, what
 * a reader gets, which devices a piece of work came from, and what Settings → Devices, `mousse-cli`, pairing and the
 * phone app ask and are told.
 */
import type { AppletSubmission } from './applets'
import type { BotLook } from './bots/personal/look'
import { isId, type NodeId } from './net/ids'
import type { ChatMessage, Project, Task, Thread, ThreadSearchResult } from './types'

export type Level = 'off' | 'read' | 'full'
export const LEVELS: readonly Level[] = ['off', 'read', 'full']
/** A level that can be asked for (`netEngine.access.ask`). */
export type AskedLevel = Exclude<Level, 'off'>
/** null = all projects. A null inside the list = threads in no project. */
export type ProjectScope = readonly (string | null)[] | null
export interface Access {
  readonly level: Level
  readonly projects: ProjectScope
}
export const NO_ACCESS: Access = { level: 'off', projects: null }

/**
 * A mode that is given: `projects` goes with `read` only; left out: all of them. Pairing takes it as `access`:
 * `netEngine.approve`, `netEngine.invite` with kind `link`, `netEngine.join`, `netEngine.join.direct`,
 * `netEngine.account.answer`, `netEngine.access.answer` and `bridge.allow`. Left out: nobody has picked one, and the device is Off.
 */
export interface GivenAccess {
  level: Level
  projects?: ProjectScope
}

/** What all of `each` may do: the lowest of their levels, in the projects every one of them may read. */
export function lowestAccess(each: readonly Access[]): Access {
  let level: Level = 'full'
  let projects: ProjectScope = null
  for (const access of each) {
    if (LEVELS.indexOf(access.level) < LEVELS.indexOf(level)) level = access.level
    const own = access.projects
    if (own) projects = projects ? projects.filter((id) => own.includes(id)) : own
  }
  return { level, projects: level === 'read' ? projects : null }
}

// ---- What a reader gets, all of it. The phone app keeps a copy.

/** `order`: its place among the projects the reader sees, so it doesn't tell how many others there are. */
export type ReaderProject = Pick<Project, 'id' | 'name' | 'order'>
/** `projectId` of a subagent: that of the thread at the top of its family. */
export type ReaderThread = Pick<Thread, 'id' | 'name' | 'projectId' | 'createdAt' | 'updatedAt'> & { working: boolean }
/** `size` is 0 where it isn't known. An applet is one too, of the type `READER_APPLET_MIME`. */
export type ReaderAttachment = { id: string; name: string; mime: string; size: number }
export type ReaderMessage = Pick<ChatMessage, 'id' | 'role' | 'content' | 'timestamp'> & {
  attachments?: readonly ReaderAttachment[]
}
/** The live view `lists`. Its changes are `lists.thread` and `lists.projects`, taken in by `applyLists`. */
export interface ReaderLists {
  kind: 'reader'
  projects: readonly ReaderProject[]
  threads: readonly ReaderThread[]
}

/** `before`: the older messages are asked for with it. */
export interface ReaderMessages {
  messages: readonly ReaderMessage[]
  earlier?: { before: string }
}
/**
 * The live view `thread`. Its changes are `thread.message`, `thread.message-updated` and `thread.metadata`, and its
 * notices `subagents.updated` and `tasks.updated`, which say only that these are to be read again.
 * A piece of a reply comes once it is finished; until then only `working` says that something goes on.
 */
export interface ReaderThreadState extends ReaderMessages {
  kind: 'reader'
  thread: ReaderThread
}
export type ReaderSearchResult = Pick<ThreadSearchResult, 'threadId' | 'threadName' | 'projectId' | 'matchType' | 'snippet' | 'messageId'>
/** One that has started. */
export interface ReaderRun {
  id: string
  status: string
  requestedAt: string
  startedAt: string
  completedAt: string | null
}
export type ReaderTask = Pick<Task, 'id' | 'description' | 'status' | 'createdAt'>
export type ReaderApplet = Pick<AppletSubmission, 'title' | 'description' | 'html' | 'css' | 'js' | 'data'>
export const READER_APPLET_MIME = 'application/x-mousse-applet'

// ---- Which devices it came from.

/** Work that several devices had a part in, this computer maybe among them, the one that began it first. Read with `startersOf`. */
export type MixedStarter = `mixed:${string}`
/** The devices a piece of work came from: this computer, another one, several, or not known. */
export type Starter = 'local' | 'unknown' | NodeId | MixedStarter

/** Each one `starter` stands for; none when it isn't known. */
export function startersOf(starter: Starter): Array<'local' | NodeId> {
  if (starter === 'unknown') return []
  return (starter.startsWith('mixed:') ? starter.slice('mixed:'.length).split('+') : [starter]) as Array<'local' | NodeId>
}

/** The other computers and phones in `starter`. */
export const devicesOf = (starter: Starter): NodeId[] => startersOf(starter).filter((part): part is NodeId => part !== 'local')

/** A starter as it was saved; anything that isn't one reads as `unknown`. */
export function readStarter(value: unknown): Starter {
  if (value === 'local' || isId('node', value)) return value
  if (typeof value !== 'string' || !value.startsWith('mixed:')) return 'unknown'
  const parts = startersOf(value as MixedStarter)
  return parts.every((part) => part === 'local' || isId('node', part)) ? commonStarter(parts) : 'unknown'
}

/** The starter of work with several causes: all of theirs together, in their order, or `unknown` when one isn't known. */
export function commonStarter(starters: readonly Starter[]): Starter {
  if (!starters.length || starters.includes('unknown')) return 'unknown'
  const parts = [...new Set(starters.flatMap(startersOf))]
  return parts.length === 1 ? parts[0]! : `mixed:${parts.join('+')}`
}

// ---- What Settings → Devices and `mousse-cli` ask and are told.

/**
 * Every method answers for the computer that is asked. A window names another one with `node`, as for any routed call;
 * without it, it is this computer. From another computer all of it needs Full there.
 */
export const ACCESS_METHODS = [
  /** `{}` → `AccessView`. */
  'deviceAccess.list',
  /**
   * `{ device, level?, projects?, confirmed? }` → `AccessView`. What a lowered level ends is ended, and a device that is
   * only used so far is let in. A computer that lowers or removes itself there can't take it back, so it sends
   * `confirmed: true` once somebody said so (`NEEDS_CONFIRM`).
   */
  'deviceAccess.set',
  /** `{ device, botIds, scope }` → `AccessView`: of the bots in `scope`, a Full device can use those in `botIds`. No other bot changes. */
  'deviceAccess.setBots',
  /** `{ botId, choice }` → `AccessView`: which Full devices can reach one bot (`all` with optional `except`, or `chosen`). */
  'deviceAccess.setBot',
  /** `{ device, level?, projects?, remove? }` → `AccessEnds`: what that would end. It changes nothing. */
  'deviceAccess.ends',
  /** `{ device, confirmed? }` → `AccessView`. Ends every pairing with the device. */
  'deviceAccess.remove',
  /** `{ device }` → `DeviceActivity`: what was done there from the device lately, and the "Always" rules made on it. */
  'deviceAccess.activity',
  /** `{ device, threadId?, ruleId? }` → `DeviceRulesCleared`. One of those rules, by its thread and its id, or all of them. */
  'deviceAccess.clearRules'
] as const
export type AccessMethod = (typeof ACCESS_METHODS)[number]

/** The code a computer refuses such a change with while nobody confirmed it. */
export const NEEDS_CONFIRM = 'needs_confirm'

/**
 * What a computer says as `access` in `net.info`: from version 2 on it takes `startedFrom`, the devices a call's work
 * came from. An older one would not look at them, so such a call is never sent to it.
 */
export const ACCESS_VERSION = 2

/** `level` left out: the one it has. `projects` left out: with a new level all of them, else the ones it has. */
export type AccessChange = { device: string; level?: Level; projects?: ProjectScope } | { device: string; remove: true }

/** How much of what the device has going there would end, by kind; a kind with none is 0. */
export interface AccessEnds {
  turns: number
  messages: number
  goals: number
  schedules: number
  terminals: number
  /** Editor connections. Absent when there are none, and from a computer whose Mousse doesn't count them. */
  editors?: number
}

/** Per-bot sharing among devices that have Full on the bot's computer. */
export type BotDeviceSharing =
  | { mode: 'all'; except?: string[] }
  | { mode: 'chosen'; nodes: string[] }

/** One bot shown on Settings → Devices for a computer. */
export interface DeviceBotSummary {
  botId: string
  name: string
  look: BotLook
  /** Current sharing rule (local callers, or remote Full callers sanitized to listed devices). */
  choice?: BotDeviceSharing
}

/** One computer or phone and what it may do, however many pairings there are with it. */
export interface AccessRow extends Access {
  /** The id of one of its pairings, which every method here takes for all of them. */
  device: string
  name: string
  kind: 'computer' | 'phone'
  /** Which way the pairing works: `in`, it uses this computer; `out`, this computer uses it. */
  direction: 'both' | 'in' | 'out'
  online: boolean
  /** It is on that computer's Mousse ID. */
  onAccount?: true
  version?: string
  platform?: string
  /** Nobody has picked a mode for it yet, so it is Off. */
  fresh?: true
  /** While it isn't Read-only: the projects ticked when it last was. Left out when it had all of them, or never was. */
  ticked?: ProjectScope
  /** It is the one that asks. */
  caller?: true
  /** Its removal started and has not finished: remove it again. */
  removing?: true
  /** Which of `view.bots` this device can use (set when `level === 'full'`). */
  bots?: { on: string[] }
}

export interface AccessView {
  devices: AccessRow[]
  /** The projects that can be ticked. `null` in a `ProjectScope` is the line for threads in no project. */
  tickable: Array<{ id: string; name: string }>
  /** This computer's bots (for a remote caller, only those it reaches itself). */
  bots?: DeviceBotSummary[]
}

/** The device a message was sent from, by the name whoever asks may be shown. */
export interface MessageSender {
  device: string
}
/**
 * `threads.senders` (`{ threadId }`): the messages of a thread that came from a device other than the thread's computer and
 * the one that asks, by the run a message started (its `turnId`), or by its own id while it waits and when it joined a running turn. No id of a device is in it.
 */
export interface ThreadSenders {
  senders: Record<string, MessageSender>
}

export const isLevel = (value: unknown): value is Level => LEVELS.includes(value as Level)
export const isProjectScope = (value: unknown): value is ProjectScope =>
  value === null ||
  (Array.isArray(value) &&
    value.length <= 10_000 &&
    new Set(value).size === value.length &&
    value.every((id) => id === null || (typeof id === 'string' && !!id && id.length <= 256)))

/** `access` as pairing takes it: nothing else in it, and picked projects only with `read`. */
export function isGivenAccess(value: unknown): value is GivenAccess {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { level, projects, ...rest } = value as Record<string, unknown>
  return !Object.keys(rest).length && isLevel(level) && (projects === undefined || (isProjectScope(projects) && (projects === null || level === 'read')))
}

/** The words of a refusal, by its reason (`error.details.reason`): what stands in the way, and the way on. */
export const REFUSAL_WORDS = {
  off: 'This device is Off there. Ask for access, or change it on that computer in Settings, Devices.',
  read_only: 'This device is Read-only there. Ask for Full, or change it on that computer in Settings, Devices.',
  started_from: 'This work also came from a device that may not do that there.'
} as const
export type RefusalReason = keyof typeof REFUSAL_WORDS
