import { createHash } from 'node:crypto'
import type { ChatSummary } from '../../../shared/chats'
import type { BotChip, BotSummary } from '../../../shared/bots/personal/chat'
import type {
  ListsBot,
  ListsChange,
  ListsChat,
  ListsProject,
  ListsState,
  ListsStatus,
  ListsThread
} from '../../../shared/bridge/liveLists'
import type { NodeId } from '../../../shared/net'
import { checkoutIconPath } from '../../../shared/projectCheckoutLink'
import type { Thread, ThreadActivityState, TurnState } from '../../../shared/types'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { otherComputersSee, threadSharing } from '../../data/localOnlyThreads'
import type { BotReachPort } from '../../protocol/botReachPort'
import { cachedProjectOrigin, refreshProjectOrigins } from '../../sourceControl/projectOrigin'
import { withHiddenBots } from '../remote/botReach'
import type { ModelListRevisionPort } from '../remote/modelListRevision'
import { phoneBotSummary } from '../remote/RemoteBots'
import { TurnMarks, type TurnMarksServices } from '../remote/turnMarks'
import { ForReader, type LiveSink, type LiveSource } from './LiveView'

/** Collects a burst (a send renames, reorders and starts a turn) into one look at what changed. */
const SETTLE_MS = 40
/** Catches what reaches no event: a thread another process changed, a Git remote, an archived thread growing old. */
const LOOK_MS = 15_000
/** A running turn moves its thread's time every second or so; changes of these times alone go at most this often. */
export const TIMES_MS = 3_000
const PREVIEW_CHARS = 280
const ERROR_CHARS = 280
export const ARCHIVE_KEEP_MS = 30 * 24 * 60 * 60 * 1000

interface Emitter {
  on(event: string, listener: (...args: any[]) => void): unknown
  off(event: string, listener: (...args: any[]) => void): unknown
}

/** What the lists read and watch of the profile's personal bots (`BotEngine`). */
export interface ListsBotsPort {
  service: { list(): { bots: BotSummary[] } }
  liveActivity(botId: string): { chip?: BotChip; status?: string } | undefined
  /** `changed`, `message` and `activity`, as `bots.changed`, `bots.message` and `bots.activity`. */
  events: Emitter
}

/** The profile services the lists read and watch. */
export type ListsServices = Pick<
  MmsProfileServices,
  'projects' | 'threads' | 'orchestrator' | 'questions' | 'events' | 'threadRuntimes'
> & {
  platform: {
    chats: { snapshot(): { chats: ChatSummary[] }; onChange(listener: () => void): () => void }
  }
  personalBots?: ListsBotsPort | null
  /** Which devices reach which bot: a device's lists carry only the bots it reaches. */
  botReach?: BotReachPort
  /** Whether a thread waits on a secret, which only the owner types: such a wait is never the bot's (`ListsMarks`). */
  secretRequests?: TurnMarksServices['secretRequests']
}

function clip(text: string | undefined, max: number): string | undefined {
  const flat = text?.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function statusOf(activity: ThreadActivityState | undefined, turn: TurnState | undefined): ListsStatus | undefined {
  if (activity === 'completed') return { state: 'completed' }
  if (activity && activity !== 'idle')
    return { state: activity, ...(turn?.startedAt ? { since: turn.startedAt } : {}) }
  if (turn?.phase !== 'failed') return undefined
  const error = clip(turn.error, ERROR_CHARS)
  return { state: 'failed', ...(error ? { error } : {}) }
}

function chatOf(chat: ChatSummary): ListsChat {
  const agents = chat.participants.filter((entry) => entry.kind === 'agent').map((entry) => entry.name)
  if (chat.presentation === 'network')
    return { id: chat.id, kind: 'group', name: chat.name, network: true, agents, updatedAt: chat.updatedAt }
  const preview = clip(chat.lastMessage?.text, PREVIEW_CHARS)
  const error = clip(chat.run?.error, ERROR_CHARS)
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
            ...(error ? { error } : {})
          }
        }
      : {})
  }
}

function botOf(bot: BotSummary, live: { chip?: BotChip; status?: string } | undefined): ListsBot {
  const summary = phoneBotSummary(bot)
  return {
    ...summary,
    ...(summary.last ? { last: { ...summary.last, text: clip(summary.last.text, PREVIEW_CHARS) ?? '' } } : {}),
    ...(live?.chip ? { activity: live.chip } : {}),
    ...(live?.status ? { status: live.status } : {})
  }
}

interface Row {
  thread: ListsThread
  /** The store's own object the row was made from: the same one says the same. */
  of: Thread
  /** A digest of the row without its last-update time, to tell a change of that alone. */
  shape: string
  /** It names a bot, which a device that does not reach it is not told. */
  namesBot: boolean
}

/** A part sent whole, and its JSON to see whether it changed. */
interface Part<T> {
  value: T
  json: string
}

/**
 * This computer's lists for its user's other devices. The rows are kept as they were last sent, so the full state is
 * what the changes say, and a change costs one row however many threads there are.
 */
export class ListsSource implements LiveSource {
  private readonly rows = new Map<string, Row>()
  /** The threads below each root, listed or not, and the root of each: a root that comes or leaves takes them along. */
  private readonly below = new Map<string, Set<string>>()
  private readonly rootOf = new Map<string, string>()
  /** The threads chats are held in. */
  private chatThreads: ReadonlySet<string> = new Set()
  private readonly marks = new TurnMarks()
  private projects: Part<ListsProject[]> = { value: [], json: '' }
  private chats: Part<ListsChat[]> = { value: [], json: '' }
  private bots: Part<ListsBot[]> = { value: [], json: '' }
  private models?: string
  private devices?: string
  private sink?: LiveSink

  private readonly changed = new Set<string>()
  private lookAtAll = false
  private readonly partsChanged = new Set<'projects' | 'chats' | 'bots' | 'revisions'>()
  private settle?: ReturnType<typeof setTimeout>
  /** Threads whose last-update time alone moved, until the next time these go. */
  private readonly touched = new Set<string>()
  private times?: ReturnType<typeof setTimeout>
  private timesAt = 0

  constructor(
    private readonly services: ListsServices,
    private readonly revisions: { models?: ModelListRevisionPort; devices?: ModelListRevisionPort } = {}
  ) {}

  full(reader: NodeId): ListsState {
    // What changed a moment ago is in the state too, and is known as sent: its removal is told like any other.
    this.flush()
    return {
      projects: this.projects.value,
      threads: [...this.rows.values()].map((row) => (row.namesBot ? this.forReader(row.thread, reader) : row.thread)),
      chats: this.chats.value,
      bots: this.botsOf(this.bots.value, reader),
      ...(this.models ? { models: this.models } : {}),
      ...(this.devices ? { devices: this.devices } : {})
    }
  }

  watch(sink: LiveSink): () => void {
    this.sink = sink
    const s = this.services
    const disposers: Array<() => void> = []
    const on = (target: unknown, event: string, listener: (payload: any) => void): void => {
      const emitter = target as Emitter
      emitter.on(event, listener)
      disposers.push(() => emitter.off(event, listener))
    }
    const thread = (payload: { threadId?: string; id?: string; wholeList?: boolean } | undefined): void => {
      const id = payload?.wholeList ? undefined : (payload?.threadId ?? payload?.id)
      if (id) this.changed.add(id)
      else this.lookAtAll = true
      this.soon()
    }
    for (const event of ['created', 'updated', 'list-changed', 'touched', 'bot-owned']) on(s.threads, event, thread)
    on(s.events, 'threads:updated', () => thread(undefined))
    for (const event of [
      'thread-started',
      'turn-state',
      'turn-started',
      'turn-completed',
      'turn-failed',
      'turn-aborted',
      'turn-interrupted'
    ])
      on(s.orchestrator, event, thread)
    on(s.threadRuntimes, 'activity', (payload) => {
      // Read as the status changes: whether a turn is scheduled is known only while it runs.
      this.marks.note(s, payload)
      thread(payload)
    })
    on(s.questions, 'pending', thread)
    on(s.questions, 'cleared', thread)
    if (s.secretRequests) on(s.secretRequests, 'changed', thread)

    const part = (name: 'projects' | 'chats' | 'bots' | 'revisions') => (): void => {
      this.partsChanged.add(name)
      this.soon()
    }
    const refreshOrigins = (): void => {
      const projects = s.projects.listProjects()
      if (projects.length) void refreshProjectOrigins(projects).then(part('projects'), () => undefined)
    }
    on(s.events, 'projects:updated', () => {
      part('projects')()
      refreshOrigins()
    })
    disposers.push(s.platform.chats.onChange(part('chats')))
    // A bot's state, its last message, its live chip and its status.
    if (s.personalBots) for (const event of ['changed', 'message', 'activity']) on(s.personalBots.events, event, part('bots'))
    if (s.botReach)
      disposers.push(
        s.botReach.onChange(() => {
          // Which bots each device reaches moved: nothing here did, but what a device is told of it has.
          this.sendBots()
          for (const row of this.rows.values()) if (row.namesBot) this.sendRow(row)
        })
      )
    for (const revision of [this.revisions.models, this.revisions.devices])
      if (revision) disposers.push(revision.onChange(part('revisions')))

    const look = setInterval(() => {
      this.lookAtAll = true
      for (const name of ['projects', 'chats', 'bots'] as const) this.partsChanged.add(name)
      this.flush()
      refreshOrigins()
    }, LOOK_MS)
    look.unref?.()
    refreshOrigins()

    this.lookAtAll = true
    for (const name of ['projects', 'chats', 'bots', 'revisions'] as const) this.partsChanged.add(name)
    this.flush()
    return () => {
      this.sink = undefined
      clearInterval(look)
      if (this.settle) clearTimeout(this.settle)
      if (this.times) clearTimeout(this.times)
      for (const dispose of disposers.splice(0)) dispose()
    }
  }

  private soon(): void {
    if (this.settle || !this.sink) return
    this.settle = setTimeout(() => this.flush(), SETTLE_MS)
    this.settle.unref?.()
  }

  /** Looks at everything that said it changed, and sends what did. */
  private flush(): void {
    if (this.settle) clearTimeout(this.settle)
    this.settle = undefined
    if (!this.sink) return
    if (this.lookAtAll || this.changed.size) {
      const ids = [...this.changed]
      this.changed.clear()
      for (const id of ids) this.look(id, this.services.threads.listedThreadVersioned(id).thread)
      if (this.lookAtAll) {
        this.lookAtAll = false
        const listed = this.services.threads.listAllThreads()
        const ids = new Set(listed.map((thread) => thread.id))
        for (const id of [...this.rows.keys()]) if (!ids.has(id)) this.look(id, undefined)
        for (const thread of listed)
          if (this.rows.get(thread.id)?.of !== thread || this.longArchived(thread)) this.look(thread.id, thread)
      }
    }
    const parts = [...this.partsChanged]
    this.partsChanged.clear()
    for (const name of parts) {
      if (name === 'projects') this.lookAtProjects()
      else if (name === 'chats') this.lookAtChats()
      else if (name === 'bots') this.lookAtBots()
      else this.lookAtRevisions()
    }
  }

  // ------------------------------------------------------------------ threads

  /** Archived more than 30 days ago, or below a thread that was: the Archive page asks for these. */
  private longArchived(thread: Thread): boolean {
    const top = thread.lineage ? this.services.threads.getThread(thread.lineage.rootThreadId) : thread
    return Boolean(top?.archivedAt) && Date.parse(top!.archivedAt!) < Date.now() - ARCHIVE_KEEP_MS
  }

  /** Whether another device may list it: not private, not a bot's, not below one of these, not archived long ago. */
  private listed(thread: Thread): boolean {
    return otherComputersSee(this.services.threads)(thread.id, thread) && !this.longArchived(thread)
  }

  private look(id: string, thread: Thread | undefined, timesDue = false): void {
    const prior = this.rows.get(id)
    this.noteRoot(id, thread?.lineage?.rootThreadId)
    const listed = !!thread && this.listed(thread)
    // A chat is listed with its thread (`lookAtChats`).
    if (this.chatThreads.has(id) && listed !== !!prior) {
      this.partsChanged.add('chats')
      this.soon()
    }
    if (!listed) {
      if (!prior) return
      this.rows.delete(id)
      this.touched.delete(id)
      this.sink!.change(id, 'lists.thread' satisfies ListsChange['type'], { id }, { gone: true })
      return this.lookBelow(id)
    }
    const row = this.rowOf(thread)
    if (prior?.shape === row.shape) {
      prior.of = thread
      if (prior.thread.updatedAt === thread.updatedAt) return
      if (!timesDue) return this.touch(id)
    }
    this.rows.set(id, row)
    this.sendRow(row, !prior)
    if (!prior) this.lookBelow(id)
  }

  /** A thread that came or left takes the ones below it along, whatever said so. */
  private lookBelow(id: string): void {
    for (const child of [...(this.below.get(id) ?? [])]) {
      const thread = this.services.threads.getThread(child)
      if (this.rows.has(child) !== (!!thread && this.listed(thread))) this.look(child, thread)
    }
  }

  private noteRoot(id: string, root: string | undefined): void {
    const known = this.rootOf.get(id)
    if (known === root || root === id) return
    if (known !== undefined) {
      const siblings = this.below.get(known)
      siblings?.delete(id)
      if (!siblings?.size) this.below.delete(known)
    }
    if (root === undefined) return void this.rootOf.delete(id)
    this.rootOf.set(id, root)
    const siblings = this.below.get(root) ?? new Set()
    siblings.add(id)
    this.below.set(root, siblings)
  }

  private touch(id: string): void {
    this.touched.add(id)
    if (this.times) return
    this.times = setTimeout(
      () => {
        this.times = undefined
        this.timesAt = Date.now()
        const ids = [...this.touched]
        this.touched.clear()
        for (const id of ids) this.look(id, this.services.threads.listedThreadVersioned(id).thread, true)
      },
      Math.max(0, this.timesAt + TIMES_MS - Date.now())
    )
    this.times.unref?.()
  }

  private sendRow(row: Row, born = false): void {
    const { thread } = row
    this.sink!.change(
      thread.id,
      'lists.thread' satisfies ListsChange['type'],
      row.namesBot
        ? new ForReader((reader) => ({ id: thread.id, thread: this.forReader(thread, reader) }))
        : { id: thread.id, thread },
      { born }
    )
  }

  /** A bot the reader may not see is "a bot" on its threads, with no launcher (`withHiddenBots`). */
  private forReader(thread: ListsThread, reader: NodeId): ListsThread {
    const reach = this.services.botReach
    return withHiddenBots(thread, reach?.hiddenFor(reader), !reach)
  }

  private rowOf(thread: Thread): Row {
    const { id } = thread
    const activity = this.services.threadRuntimes.knownActivity(id) ?? 'idle'
    const turn = this.services.orchestrator.getTurnState(id)
    const status = statusOf(activity, turn)
    const marks = this.marks.of(this.services, [thread], { [id]: activity }, { [id]: turn })[id]
    const secrets = this.openSecrets(id)
    const { updatedAt, ...rest }: ListsThread = {
      id,
      name: thread.name,
      projectId: thread.projectId,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      order: thread.order,
      pinnedAt: thread.pinnedAt,
      archivedAt: thread.archivedAt,
      startedAt: thread.startedAt,
      worktreeEnabled: thread.worktreeEnabled,
      expiresAt: thread.expiresAt,
      expiryStopsRun: thread.expiresAt && thread.expiryStopsRun ? true : undefined,
      hidden: thread.hidden || undefined,
      muted: thread.muted || undefined,
      hide: thread.hide,
      startedByBot: thread.startedByBot && {
        botId: thread.startedByBot.botId,
        name: thread.startedByBot.name,
        ...(thread.startedByBot.node ? { node: thread.startedByBot.node } : {})
      },
      answeredAs: thread.answeredAs,
      openSecretRequests: secrets > 0 ? secrets : undefined,
      lineage: thread.lineage,
      permissionMode: thread.permissionMode,
      modelOverride: thread.modelOverride,
      settingsRevision: thread.settingsRevision ?? 0,
      startedFrom: thread.startedFrom,
      sentFrom: thread.sentFrom,
      createdByThreadId: thread.createdByThreadId,
      native: thread.native,
      automationManager: thread.automationManager,
      runsOn: thread.runsOn,
      firstSendPending: thread.firstSendPending || undefined,
      goal: thread.goal,
      titleSource: thread.titleSource === 'provisional' ? 'provisional' : undefined,
      status,
      marks
    }
    const json = JSON.stringify(rest)
    return {
      thread: { ...rest, updatedAt },
      of: thread,
      shape: createHash('sha1').update(json).digest('base64'),
      namesBot: json.includes('"startedByBot"') || json.includes('"answeredAs"')
    }
  }

  private openSecrets(threadId: string): number {
    try {
      return this.services.secretRequests?.openCount?.(threadId) ?? 0
    } catch {
      return 0
    }
  }

  // ------------------------------------------------------------------ the other parts

  /** Keeps `value` as the part's newest; true when it says something else than the last. */
  private takes<T>(part: Part<T>, value: T): boolean {
    const json = JSON.stringify(value)
    if (part.json === json) return false
    part.value = value
    part.json = json
    return true
  }

  private lookAtProjects(): void {
    const projects = this.services.projects.listProjects().map(
      (project): ListsProject => ({
        id: project.id,
        name: project.name,
        path: project.path,
        order: project.order,
        pinnedAt: project.pinnedAt,
        ...(project.folderMissing ? { folderMissing: true } : {}),
        repositoryOrigin: cachedProjectOrigin(project),
        checkoutOf: project.checkoutOf,
        threadDefaults: project.threadDefaults,
        quickActionsVersion: project.quickActionsVersion,
        repositories: project.repositories,
        iconOff: project.iconOff,
        iconPath: checkoutIconPath(project.iconPath)
      })
    )
    if (this.takes(this.projects, projects)) this.sink!.change('projects', 'lists.projects', projects)
  }

  private lookAtChats(): void {
    let chats: ListsChat[] = []
    try {
      // One whose thread is private is left out with it (`listed`); a thread this computer has no record of says nothing.
      const sharing = threadSharing(this.services.threads)
      const all = this.services.platform.chats.snapshot().chats
      this.chatThreads = new Set(all.flatMap((chat) => chat.threadId || []))
      chats = all.filter((chat) => !chat.threadId || sharing(chat.threadId) !== 'hidden').map(chatOf)
    } catch {
      // A profile whose chat store cannot be read still lists its projects and threads.
    }
    if (this.takes(this.chats, chats)) this.sink!.change('chats', 'lists.chats', chats)
  }

  private lookAtBots(): void {
    const engine = this.services.personalBots
    let bots: ListsBot[] = []
    try {
      if (engine) bots = engine.service.list().bots.map((bot) => botOf(bot, engine.liveActivity(bot.id)))
    } catch {
      // A profile whose bots cannot be read still lists everything else.
    }
    if (this.takes(this.bots, bots)) this.sendBots()
  }

  private sendBots(): void {
    const bots = this.bots.value
    this.sink!.change('bots', 'lists.bots', new ForReader((reader) => this.botsOf(bots, reader)))
  }

  private botsOf(bots: ListsBot[], reader: NodeId): ListsBot[] {
    const hidden = this.services.botReach?.hiddenFor(reader)
    return hidden ? bots.filter((bot) => !hidden(bot.id)) : bots
  }

  private lookAtRevisions(): void {
    const models = this.revisions.models?.revision()
    const devices = this.revisions.devices?.revision()
    if (models !== this.models) this.sink!.change('models', 'lists.models', (this.models = models) ?? null)
    if (devices !== this.devices) this.sink!.change('devices', 'lists.devices', (this.devices = devices) ?? null)
  }
}
