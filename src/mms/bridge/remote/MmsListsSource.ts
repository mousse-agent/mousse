import { createHash } from 'node:crypto'
import type { ChatSummary } from '../../../shared/chats'
import type { BotChip, BotSummary } from '../../../shared/bots/personal/chat'
import { checkoutIconPath } from '../../../shared/projectCheckoutLink'
import type { Project, Thread, ThreadActivityState, TurnState } from '../../../shared/types'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { rollUpActivities, visibleThreads, isLocalOnlyThread, buildThreadLineageIndex } from '../../../shared/threadLineage'
import { otherComputersSee } from '../../data/localOnlyThreads'
import { mmsJson } from './jsonOutput'
import { phoneBotSummary } from './RemoteBots'
import { withHiddenBots } from './botReach'
import type { BotReachPort } from '../../protocol/botReachPort'
import { copyLimits } from '../copyLimits'
import { TurnMarks, type ListsMarks, type TurnMarksServices } from './turnMarks'
import type { ModelListRevisionPort } from './modelListRevision'
import { cachedProjectOrigin, refreshProjectOrigins } from '../../sourceControl/projectOrigin'

/**
 * The reserved display "thread" that carries a computer's sidebar lists. Real thread ids never
 * contain a colon, so this id cannot name a real thread.
 */
export const LISTS_STREAM_THREAD_ID = 'mousse:lists'
/**
 * The lists stream of one device (a phone), which only that device reads: `mousse:lists:<node>`. `bridge.lists.open`
 * opens it for the caller, so the bots in it are the ones that device reaches. Its records carry
 * `LISTS_STREAM_THREAD_ID` as their thread, as the shared stream's do.
 */
const READER_LISTS_PREFIX = `${LISTS_STREAM_THREAD_ID}:`
export const readerListsKey = (node: string): string => `${READER_LISTS_PREFIX}${node}`
/** The device whose own lists stream `key` is, if it is one. */
export const readerOfListsKey = (key: string): string | undefined =>
  key.startsWith(READER_LISTS_PREFIX) && key.length > READER_LISTS_PREFIX.length ? key.slice(READER_LISTS_PREFIX.length) : undefined
const LISTS_VERSION = 1
/** Coalesces bursts (a send renames, reorders and starts a turn) into one published snapshot. */
const SETTLE_MS = 40
/** Catches changes that reach no event (for example a thread another client deleted). */
const RECONCILE_MS = 15_000
/**
 * The lists without the threads' last-update times. A running turn moves its thread's time on every save, every
 * second or so; a change of these alone is published at most once per `listsTimesIntervalMs` (`copyLimits`),
 * since each publish is a whole snapshot, sent to and stored by every reader.
 */
function withoutTimes(snapshot: ListsSnapshot): string {
  return digestOf(JSON.stringify({
    ...snapshot,
    threads: snapshot.threads.map(({ updatedAt: _updatedAt, ...rest }) => rest)
  }))
}
/**
 * What a watcher keeps of the lists it last sent: a digest, not the JSON. The JSON of a computer's lists runs to
 * megabytes, and a watcher kept two copies of it (with and without times) for as long as it watched.
 */
function digestOf(text: string): string {
  return createHash('sha256').update(text).digest('base64')
}
const PREVIEW_CHARS = 280
const ERROR_CHARS = 280
/** A private snapshot above this size leaves out threads archived long ago (see `trimmed`). */
export const PRIVATE_SOFT_LIMIT_BYTES = 256 * 1024
const ARCHIVE_KEEP_MS = 30 * 24 * 60 * 60 * 1000

export type ListsStatusState =
  | 'processing'
  | 'awaiting_input'
  | 'completed'
  | 'failed'
  /** Only in a private lists stream, which carries every state a sidebar row can show. */
  | 'waiting'
  | 'paused'

export interface ListsStatus {
  state: ListsStatusState
  /** When the current turn started, for "Working 3m". */
  since?: string
  error?: string
}

export interface ListsChat {
  id: string
  kind: 'direct' | 'group'
  name: string
  /** The thread that mirrors the chat's messages; absent for Space conversations. */
  threadId?: string
  projectId?: string
  /** A conversation published to a Space; it opens only on the computer. */
  network?: true
  agents: string[]
  updatedAt: string
  preview?: string
  run?: { id: string; state: string; startedAt: string; error?: string }
}

/**
 * One of the owner's personal bots: its summary as the desktop's Bots list has it (no instance id in its error), and
 * `activity`, the live chip of the bot's working activation. Bots are the owner's, and so are the devices that read
 * the lists, so the phone's lists and another computer's both carry them.
 */
export type ListsBot = BotSummary & {
  activity?: BotChip
  /**
   * What the bot said it is doing now in its working turn (`BotEngine.liveActivity`), the words beside its typing dots.
   * Absent when it has said nothing yet, and from an older computer.
   */
  status?: string
}

/** What a phone needs to draw the Projects, Threads, Chats and Bots tabs and their status icons. */
export interface ListsSnapshot {
  kind: 'mousse.lists'
  version: number
  projects: Array<Pick<Project, 'id' | 'name' | 'path' | 'order' | 'pinnedAt' | 'repositoryOrigin' | 'checkoutOf' | 'threadDefaults' | 'quickActionsVersion' | 'repositories' | 'iconOff' | 'iconPath'>>
  threads: Array<
    Pick<
      Thread,
      | 'id'
      | 'name'
      | 'projectId'
      | 'createdAt'
      | 'updatedAt'
      | 'order'
      | 'pinnedAt'
      | 'archivedAt'
      | 'startedAt'
      | 'worktreeEnabled'
      | 'expiresAt'
      | 'expiryStopsRun'
    > & {
      /** `archivedAt` again, for the phone app, which reads only this name (`withLegacySettledAt`). */
      settledAt?: string
    } &
      /** Out of the sidebar, and the bot that started it ("a bot" for a reader that may not see that bot). */
      Partial<Pick<Thread, 'hidden' | 'muted' | 'hide' | 'startedByBot' | 'answeredAs' | 'openSecretRequests'>> &
      /**
       * Only in a private lists stream: the subagent rows' place in the tree, what the thread runs with, and who started
       * it, so another computer lists, nests and links it as this one does.
       */
      Partial<
        Pick<
          Thread,
          | 'lineage'
          | 'permissionMode'
          | 'modelOverride'
          | 'startedFrom'
          | 'sentFrom'
          | 'titleSource'
          | 'createdByThreadId'
          | 'native'
          | 'automationManager'
          | 'runsOn'
          | 'goal'
        >
      >
  >
  /** Threads that are not idle, by id. */
  status: Record<string, ListsStatus>
  /** Only in a private lists stream: how this computer announces each thread's status (`ListsMarks`), by id. */
  marks?: Record<string, ListsMarks>
  chats: ListsChat[]
  /** Oldest first; empty when the profile's bots are unavailable or this computer does not share them. */
  bots: ListsBot[]
  /**
   * Only in a private lists stream: this computer's model-list revision (`ModelListRevisionPort`), which moves when its
   * providers or their models change, so the reader reads its models again then. Absent from an older computer.
   */
  models?: string
  /**
   * Only in a private lists stream: the revision of this computer's Settings → Devices (`DevicesHost.digest`), so a
   * reader showing that page reads it again when it moves. Never the values. Absent from an older computer.
   */
  devices?: string
}

/** What the lists read and watch of the profile's personal bots (`BotEngine`). */
export interface ListsBotsPort {
  service: { list(): { bots: BotSummary[] } }
  liveActivity(botId: string): { chip?: BotChip; status?: string } | undefined
  /** `changed`, `message` and `activity`, as `bots.changed`, `bots.message` and `bots.activity`. */
  events: Emitter
}

/** The profile services the lists read and watch. */
/** `{ openSecretRequests }` for a thread with open secret cards; nothing otherwise, or when the profile cannot say. */
function openSecrets(s: Pick<ListsServices, 'secretRequests'>, threadId: string): { openSecretRequests?: number } {
  try {
    const count = s.secretRequests?.openCount?.(threadId) ?? 0
    return count > 0 ? { openSecretRequests: count } : {}
  } catch {
    return {}
  }
}

export type ListsServices = Pick<
  MmsProfileServices,
  'projects' | 'threads' | 'orchestrator' | 'questions' | 'events' | 'threadRuntimes'
> & {
  platform: {
    chats: { snapshot(): { chats: ChatSummary[] }; onChange(listener: () => void): () => void }
  }
  personalBots?: ListsBotsPort | null
  /** Which devices reach which bot: the lists of one device carry only the bots it reaches. */
  botReach?: BotReachPort
  /** Whether a thread waits on a secret, which only the owner types: such a wait is never the bot's (`ListsMarks`). */
  secretRequests?: TurnMarksServices['secretRequests']
}

interface Emitter {
  on(event: string, listener: (...args: any[]) => void): unknown
  off(event: string, listener: (...args: any[]) => void): unknown
}

function clip(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function statusOf(
  activity: ThreadActivityState | undefined,
  turn: TurnState | undefined,
  /** A private stream also reports Waiting and Paused, which a phone's row has no state for. */
  all = false
): ListsStatus | undefined {
  const since = turn?.startedAt
  if (activity === 'processing' || activity === 'awaiting_input')
    return { state: activity, ...(since ? { since } : {}) }
  if (all && (activity === 'waiting' || activity === 'paused'))
    return { state: activity, ...(since ? { since } : {}) }
  if (activity === 'completed') return { state: 'completed' }
  if (turn?.phase === 'failed')
    return {
      state: 'failed',
      ...(clip(turn.error, ERROR_CHARS) ? { error: clip(turn.error, ERROR_CHARS) } : {})
    }
  return undefined
}

function botOf(bot: BotSummary, activity: { chip?: BotChip; status?: string } | undefined): ListsBot {
  const summary = phoneBotSummary(bot)
  const last = summary.last ? { ...summary.last, text: clip(summary.last.text, PREVIEW_CHARS) ?? '' } : undefined
  return {
    ...summary,
    ...(last ? { last } : {}),
    ...(activity?.chip ? { activity: activity.chip } : {}),
    ...(activity?.status ? { status: activity.status } : {})
  }
}

function chatOf(chat: ChatSummary): ListsChat {
  const agents = chat.participants
    .filter((entry) => entry.kind === 'agent')
    .map((entry) => entry.name)
  if (chat.presentation === 'network')
    return {
      id: chat.id,
      kind: 'group',
      name: chat.name,
      network: true,
      agents,
      updatedAt: chat.updatedAt
    }
  const preview = clip(chat.lastMessage?.text, PREVIEW_CHARS)
  return {
    id: chat.id,
    kind: chat.kind,
    name: chat.name,
    threadId: chat.threadId,
    ...(chat.projectId ? { projectId: chat.projectId } : {}),
    agents,
    updatedAt: chat.updatedAt,
    ...(preview ? { preview } : {}),
    ...(chat.run
      ? {
          run: {
            id: chat.run.id,
            state: chat.run.state,
            startedAt: chat.run.startedAt,
            ...(clip(chat.run.error, ERROR_CHARS)
              ? { error: clip(chat.run.error, ERROR_CHARS) }
              : {})
          }
        }
      : {})
  }
}

/**
 * Builds the sidebar lists from the profile's own services and reports when they change. A
 * ThreadStreamAdapter publishes each changed snapshot to subscribed phones on a signed display stream.
 */
export class MmsListsSource {
  constructor(
    private readonly services: ListsServices,
    private readonly timers: {
      setTimeout(run: () => void, ms: number): unknown
      clearTimeout(handle: unknown): void
      setInterval(run: () => void, ms: number): unknown
      clearInterval(handle: unknown): void
    } = {
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      setInterval: (run, ms) => setInterval(run, ms),
      clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>)
    },
    /**
     * `private`: the lists of one computer of the user rather than of a phone. They keep the subagent
     * rows and each thread's `lineage`, say what each thread runs with and where it came from, and
     * report every state a row can show. The phone's lists stay as they were.
     */
    private readonly options: {
      private?: boolean
      /**
       * The one device that reads these lists (another computer's private lists, a phone's own lists): only the bots it
       * reaches. Absent, lists any device may read (the phones' shared stream): only the bots every device reaches.
       */
      reader?: string
      /** The model-list revision a private snapshot carries, and the signal that it may have moved. */
      models?: ModelListRevisionPort
      /** The revision of this computer's Devices page a private snapshot carries, and the signal that it may have moved. */
      devices?: ModelListRevisionPort
    } = {}
  ) {}

  private chats: ListsChat[] | undefined
  private readonly turnMarks = new TurnMarks()
  private chatsStale = true
  private bots: ListsBot[] | undefined
  private botsStale = true
  private watchers = 0
  /** Moves on every signal any watcher hears, and on each reconcile tick. */
  private generation = 0
  /**
   * The lists the watchers last built, with their digests, while `generation` has not moved: every watcher of this
   * source (each phone reading the shared lists) hears the same signals and would build, serialize and hash the same
   * lists again a moment later.
   */
  private watched: { generation: number; snapshot: ListsSnapshot; digest: string; shape?: string } | undefined
  /** Stack-scoped hook set only during `watchedSnapshot()` so `trimmed()` can hand off its digest without retaining JSON. */
  private onSerialized: ((snapshot: ListsSnapshot, json: string) => void) | undefined

  /**
   * The chats are read from disk. While a watcher runs, both `watch` and `snapshot` reuse the last read
   * until a chat signals or the reconcile tick runs; without a watcher nothing signals, so each call reads.
   */
  private currentChats(): ListsChat[] {
    if (this.watchers === 0 || this.chatsStale || !this.chats) {
      try {
        this.chats = this.services.platform.chats.snapshot().chats.map(chatOf)
      } catch {
        // A profile whose chat store cannot be read still lists its projects and threads.
        this.chats = []
      }
      this.chatsStale = false
    }
    return this.chats
  }

  /** Read like the chats: once per bot signal or reconcile tick while a watcher runs, on every call otherwise. */
  private currentBots(): ListsBot[] {
    if (this.watchers === 0 || this.botsStale || !this.bots) {
      const engine = this.services.personalBots
      try {
        const hidden = this.services.botReach?.hiddenFor(this.options.reader)
        this.bots = engine
          ? engine.service.list().bots.filter((bot) => !hidden?.(bot.id)).map((bot) => botOf(bot, engine.liveActivity(bot.id)))
          : []
      } catch {
        // A profile whose bots cannot be read still lists everything else.
        this.bots = []
      }
      this.botsStale = false
    }
    return this.bots
  }

  snapshot(): ListsSnapshot {
    return this.compose(this.currentChats(), this.currentBots())
  }

  /** The lists as of the current `generation`, built once for all watchers. */
  private watchedSnapshot(): { snapshot: ListsSnapshot; digest: string; shape: () => string } {
    let watched = this.watched
    if (!watched || watched.generation !== this.generation) {
      let serialized: { snapshot: ListsSnapshot; digest: string } | undefined
      const previous = this.onSerialized
      this.onSerialized = (value, json) => {
        serialized = { snapshot: value, digest: digestOf(json) }
      }
      let snapshot: ListsSnapshot
      try {
        snapshot = this.snapshot()
      } finally {
        this.onSerialized = previous
      }
      const digest =
        serialized && serialized.snapshot === snapshot ? serialized.digest : digestOf(JSON.stringify(snapshot))
      watched = this.watched = { generation: this.generation, snapshot, digest }
    }
    const current = watched
    return { snapshot: current.snapshot, digest: current.digest, shape: () => (current.shape ??= withoutTimes(current.snapshot)) }
  }

  private compose(chats: ListsChat[], bots: ListsBot[]): ListsSnapshot {
    const s = this.services
    const activity = s.threadRuntimes.getActivitySnapshot()
    const turns = s.orchestrator.getTurnSnapshot()
    // Private threads (`Thread.localOnly`) and everything below them never reach another device's lists,
    // nor does a personal bot's thread (`Thread.botOwned`), or its state: the bot's chat shows its work.
    const all = s.threads.listAllThreads()
    const byId = buildThreadLineageIndex(all)
    const see = otherComputersSee(s.threads)
    const inventory = all.filter((thread) => !thread.botOwned && !isLocalOnlyThread(thread, byId) && see(thread.id, thread))
    const own = this.options.private === true
    // A phone lists threads the way the CLI does: subagents sit under their parent, not beside it. Another
    // computer lists them all, with their lineage, and builds the tree itself like the desktop sidebar.
    // A thread an agent or a bot keeps out of the sidebar (`Thread.hidden`) reaches the person's other computers too,
    // marked hidden, with the subagents below it: All and search find it there as here, and so do the side panel of the
    // thread that started it and the bot's chat. A phone's list leaves it out, with the subagents below it: a phone may
    // not read the mark, and would list it with the rest.
    const hidden = new Set(own ? [] : inventory.filter((thread) => thread.hidden).map((thread) => thread.id))
    const listed = (thread: Thread) => !hidden.has(thread.id) && !(thread.lineage && hidden.has(thread.lineage.rootThreadId))
    const threads = own ? inventory : visibleThreads(inventory).filter(listed)
    const built = this.build(s, inventory, threads, own, activity, turns, chats, bots)
    if (!own) return built
    const marks = this.turnMarks.of(s, threads, activity, turns)
    return this.trimmed(Object.keys(marks).length ? { ...built, marks } : built, inventory)
  }

  /**
   * A private snapshot grows with the number of threads. Above `PRIVATE_SOFT_LIMIT_BYTES`, archived threads
   * that were archived more than 30 days ago leave it (with the subagents under them); the Archive view of
   * another computer asks for them with a read when it needs them.
   */
  private trimmed(snapshot: ListsSnapshot, inventory: readonly Thread[]): ListsSnapshot {
    const json = JSON.stringify(snapshot)
    if (Buffer.byteLength(json) <= PRIVATE_SOFT_LIMIT_BYTES) {
      this.onSerialized?.(snapshot, json)
      return snapshot
    }
    const cutoff = Date.now() - ARCHIVE_KEEP_MS
    const dropped = new Set<string>()
    for (const thread of inventory)
      if (thread.archivedAt && !thread.lineage && new Date(thread.archivedAt).getTime() < cutoff)
        dropped.add(thread.id)
    if (!dropped.size) {
      this.onSerialized?.(snapshot, json)
      return snapshot
    }
    // Whatever hangs below a dropped thread goes with it.
    for (let grew = true; grew;) {
      grew = false
      for (const thread of inventory)
        if (
          thread.lineage &&
          !dropped.has(thread.id) &&
          dropped.has(thread.lineage.parentThreadId)
        ) {
          dropped.add(thread.id)
          grew = true
        }
    }
    const status = { ...snapshot.status }
    for (const id of dropped) delete status[id]
    return {
      ...snapshot,
      threads: snapshot.threads.filter((thread) => !dropped.has(thread.id)),
      status
    }
  }

  private build(
    s: ListsServices,
    inventory: readonly Thread[],
    threads: readonly Thread[],
    own: boolean,
    activity: Record<string, ThreadActivityState>,
    turns: Record<string, TurnState>,
    chats: ListsChat[],
    bots: ListsBot[]
  ): ListsSnapshot {
    // A phone's parent row shows what its subagents are doing; another computer rolls the states up itself.
    const rolledUp = own ? {} : rollUpActivities(inventory, activity)
    const status: Record<string, ListsStatus> = {}
    for (const thread of threads) {
      const entry = statusOf(rolledUp[thread.id] ?? activity[thread.id], turns[thread.id], own)
      if (entry) status[thread.id] = entry
    }
    const models = own ? this.options.models?.revision() : undefined
    const devices = own ? this.options.devices?.revision() : undefined
    return mmsJson(
      {
        kind: 'mousse.lists',
        version: LISTS_VERSION,
        projects: s.projects.listProjects().map((project) => ({
          id: project.id,
          name: project.name,
          path: project.path,
          order: project.order,
          pinnedAt: project.pinnedAt,
          // Its folder is gone on this computer: the others mark it so, and start nothing there.
          ...(project.folderMissing ? { folderMissing: true } : {}),
          ...(own ? {
            repositoryOrigin: cachedProjectOrigin(project),
            checkoutOf: project.checkoutOf,
            threadDefaults: project.threadDefaults,
            quickActionsVersion: project.quickActionsVersion,
            repositories: project.repositories,
            iconOff: project.iconOff,
            iconPath: checkoutIconPath(project.iconPath)
          } : {})
        })),
        // A bot the reader may not see is "a bot" on its threads, with no launcher (`withHiddenBots`).
        threads: withHiddenBots(threads.map((thread) => ({
          id: thread.id,
          name: thread.name,
          projectId: thread.projectId,
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
          order: thread.order,
          pinnedAt: thread.pinnedAt,
          archivedAt: thread.archivedAt,
          // The same time for the phone app, which reads only `settledAt` (`withLegacySettledAt`).
          ...(thread.archivedAt ? { settledAt: thread.archivedAt } : {}),
          startedAt: thread.startedAt,
          worktreeEnabled: thread.worktreeEnabled,
          // When it archives itself, for the menu's Archive after (a phone keeps "stop a running turn" when it changes the time).
          ...(thread.expiresAt ? { expiresAt: thread.expiresAt } : {}),
          ...(thread.expiresAt && thread.expiryStopsRun ? { expiryStopsRun: true } : {}),
          // Out of the sidebar there as here (`Thread.hidden`): its My threads leaves it out, All lists it. A reader that
          // runs an older Mousse reads no such key and lists it with the rest.
          ...(thread.hidden ? { hidden: true } : {}),
          ...(thread.muted ? { muted: true } : {}),
          ...(thread.hide ? { hide: thread.hide } : {}),
          // The Bot threads filter, the bot's face and its Started-by bar there read the bot (`Thread.startedByBot`).
          // A bot of another computer (`node`) goes as "a bot" (`withHiddenBots`).
          ...(thread.startedByBot ? { startedByBot: { botId: thread.startedByBot.botId, name: thread.startedByBot.name, ...(thread.startedByBot.node ? { node: thread.startedByBot.node } : {}) } } : {}),
          ...(thread.answeredAs ? { answeredAs: thread.answeredAs } : {}),
          // Secret cards still open, one the agent stopped waiting on included: the thread waits for the person there.
          ...openSecrets(s, thread.id),
          ...(own
            ? {
                lineage: thread.lineage,
                permissionMode: thread.permissionMode,
                modelOverride: thread.modelOverride,
                // From the same snapshot as the mode and model, so a window conditions its changes on what it shows.
                settingsRevision: thread.settingsRevision ?? 0,
                startedFrom: thread.startedFrom,
                sentFrom: thread.sentFrom,
                // The thread whose agent (or bot) started it: its side panel's Started threads and the Started-by bar
                // there name it, qualified with this computer as the lists are read.
                ...(thread.createdByThreadId ? { createdByThreadId: thread.createdByThreadId } : {}),
                // A native helper's mirror opens watch-only there as here.
                ...(thread.native ? { native: thread.native } : {}),
                // The Automation manager's thread is listed nowhere there either.
                ...(thread.automationManager ? { automationManager: true } : {}),
                // A remote subagent's stand-in still says which computer runs it, and opens its thread there.
                ...(thread.runsOn ? { runsOn: thread.runsOn } : {}),
                // A chat made for its first message: a window binds that message (`Thread.firstSendPending`).
                ...(thread.firstSendPending ? { firstSendPending: true } : {}),
                // Its goal (`/goal`), which the composer there shows and changes as here.
                ...(thread.goal ? { goal: thread.goal } : {}),
                // A title still being named shows dimmed there as here; the other sources look the same, so only this one is sent.
                ...(thread.titleSource === 'provisional' ? { titleSource: 'provisional' as const } : {})
              }
            : {})
        })), s.botReach?.hiddenFor(this.options.reader), !s.botReach || !this.options.reader),
        status,
        chats,
        bots,
        ...(own && models ? { models } : {}),
        ...(own && devices ? { devices } : {})
      }
    ) as ListsSnapshot
  }

  /**
   * Calls `changed` shortly after anything the lists show changes. Repeated signals that leave the
   * lists as they were do not call it, and a change that only moves threads' last-update times calls it at most
   * once per `listsTimesIntervalMs`. Returns a function that stops watching.
   */
  watch(changed: (snapshot: ListsSnapshot) => void, onError?: (error: unknown) => void): () => void {
    const s = this.services
    this.watchers++
    this.chatsStale = true
    this.botsStale = true
    this.generation++
    const first = this.watchedSnapshot()
    let last = first.digest
    let lastShape = first.shape()
    let pending: unknown
    /** A change of times alone, waiting for its interval. */
    let held: unknown
    let stopped = false
    const check = (timesDue = false): void => {
      if (stopped) return
      try {
        const current = this.watchedSnapshot(),
          snapshot = current.snapshot,
          next = current.digest
        if (next === last) return
        const shape = current.shape()
        if (shape === lastShape && !timesDue) {
          held ??= this.timers.setTimeout(() => {
            held = undefined
            check(true)
          }, copyLimits().listsTimesIntervalMs)
          return
        }
        if (held !== undefined) this.timers.clearTimeout(held)
        held = undefined
        last = next
        lastShape = shape
        changed(snapshot)
      } catch (error) {
        onError?.(error)
      }
    }
    const poke = (): void => {
      if (stopped) return
      // A signal during the settle wait still means the next check reads afresh.
      this.generation++
      if (pending !== undefined) return
      pending = this.timers.setTimeout(() => {
        pending = undefined
        check()
      }, SETTLE_MS)
    }
    const disposers: Array<() => void> = []
    const on = (target: Emitter, event: string): void => {
      target.on(event, poke)
      disposers.push(() => target.off(event, poke))
    }
    on(s.threads as unknown as Emitter, 'created')
    on(s.threads as unknown as Emitter, 'updated')
    on(s.events as unknown as Emitter, 'threads:updated')
    const refreshOrigins = (): void => {
      if (!this.options.private) return
      const projects = s.projects.listProjects()
      if (!projects.length) return
      const before = projects.map((project) => cachedProjectOrigin(project))
      void refreshProjectOrigins(projects).then(() => {
        if (projects.some((project, index) => cachedProjectOrigin(project) !== before[index])) poke()
      }, onError)
    }
    const projectsChanged = (): void => {
      poke()
      refreshOrigins()
    }
    s.events.on('projects:updated', projectsChanged)
    disposers.push(() => s.events.off('projects:updated', projectsChanged))
    refreshOrigins()
    for (const event of [
      'thread-started',
      'turn-state',
      'turn-started',
      'turn-completed',
      'turn-failed',
      'turn-aborted',
      'turn-interrupted'
    ])
      on(s.orchestrator as unknown as Emitter, event)
    on(s.threadRuntimes as unknown as Emitter, 'activity')
    // Read as each status changes: whether a turn is scheduled is known only while it runs.
    const runtimes = s.threadRuntimes as unknown as Emitter
    const noteTurn = (payload: unknown): void => this.turnMarks.note(s, payload)
    runtimes.on('activity', noteTurn)
    disposers.push(() => runtimes.off('activity', noteTurn))
    on(s.questions as unknown as Emitter, 'pending')
    on(s.questions as unknown as Emitter, 'cleared')
    if (s.secretRequests && typeof (s.secretRequests as unknown as Emitter).on === 'function') on(s.secretRequests as unknown as Emitter, 'changed')
    const chatsChanged = (): void => {
      this.chatsStale = true
      poke()
    }
    disposers.push(s.platform.chats.onChange(chatsChanged))
    const botsChanged = (): void => {
      this.botsStale = true
      poke()
    }
    // A bot's state, its last message, its live chip and its status.
    const bots = s.personalBots?.events
    if (bots)
      for (const event of ['changed', 'message', 'activity']) {
        bots.on(event, botsChanged)
        disposers.push(() => bots.off(event, botsChanged))
      }
    // A bot's Devices choice, a device's switch for bots, or the devices on the account changed.
    const reach = s.botReach
    if (reach) disposers.push(reach.onChange(botsChanged))
    // A provider or its models changed: the snapshot's model-list revision may have moved.
    const models = this.options.models
    if (models) disposers.push(models.onChange(poke))
    // A device's access, a pairing or "Let my other devices work here" changed: the Devices revision may have moved.
    const devices = this.options.devices
    if (devices) disposers.push(devices.onChange(poke))
    const reconcile = this.timers.setInterval(() => {
      this.botsStale = true
      chatsChanged()
      projectsChanged()
    }, RECONCILE_MS)
    disposers.push(() => this.timers.clearInterval(reconcile))
    return () => {
      if (stopped) return
      stopped = true
      if (--this.watchers === 0) {
        this.chats = undefined
        this.bots = undefined
        this.watched = undefined
      }
      if (pending !== undefined) this.timers.clearTimeout(pending)
      if (held !== undefined) this.timers.clearTimeout(held)
      for (const dispose of disposers.splice(0)) dispose()
    }
  }
}
