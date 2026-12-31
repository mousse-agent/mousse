import { promises as fsp } from 'node:fs'
import type { ProfilePublicDto } from '../shared/profiles/types'
import type { ProjectIconImage } from '../shared/projectIcon'
import { shownPlusAccount, type NetEngineStatus, type ShownPlusAccount } from '../shared/netEngine/local'
import { withHeldOrigins } from '../shared/projectGroups'
import { isSubagentThread, remoteSubagentParentId, visibleThreads } from '../shared/threadLineage'
import { isOlderThreadList, threadRowAction, withThreadRow } from '../shared/types'
import type { Project, Thread, ThreadActivitySnapshot, ThreadActivityState, ThreadListVersion, ThreadRowPayload } from '../shared/types'
import type { WarmStartAppInfo, WarmStartView } from '../shared/warmStart'

/**
 * The warm start: what each profile's window last showed (its thread list, projects, the open thread and that thread's
 * newest messages, the threads' settled states and the projects' icons), so the next launch shows it before the
 * background service answers, looking as it did.
 *
 * Everything here is noted from what main already sends to a window; nothing asks the service. The file is read once
 * at startup and written in the background: a write waits for updates to settle (`WARM_START_WRITE_DELAY_MS`, at most
 * `WARM_START_MAX_WRITE_DELAY_MS` while they keep coming; a change to the threads' settled states at most
 * `WARM_START_WRITE_DELAY_MS`) and goes to a temporary file that then replaces the old one. Of the thread list only
 * what the sidebar draws at a start is kept (`rowsAtStart`), so the file stays small however many threads there are.
 */

const FILE_VERSION = 1
/** Messages kept of the open thread: enough to fill a window. */
export const WARM_START_MAX_MESSAGES = 40
/** The file never grows past this; messages, then other profiles, then the threads used longest ago, go first. */
export const WARM_START_MAX_BYTES = 2 * 1024 * 1024
/** Profiles kept, the most recently shown first. */
export const WARM_START_MAX_PROFILES = 4
export const WARM_START_WRITE_DELAY_MS = 2_000
export const WARM_START_MAX_WRITE_DELAY_MS = 20_000
/** A profile picture larger than this is left out; the button shows the initial instead. */
const MAX_AVATAR_CHARS = 64 * 1024
/** A project icon larger than this is left out (its folder shows until the service answers), and at most this many. */
const MAX_ICON_CHARS = 64 * 1024
const MAX_ICONS = 64
/** The states kept for the next launch: what a row shows of a finished or waiting thread. Working never is. */
const SETTLED: ReadonlySet<ThreadActivityState> = new Set(['completed', 'awaiting_input'])

interface ProfileEntry {
  profile?: ProfilePublicDto
  account?: ShownPlusAccount | null
  threads?: Thread[]
  projects?: Project[]
  activeThreadId?: string | null
  transcript?: { threadId: string; messages: Array<{ id?: unknown }> } | null
  activity?: ThreadActivitySnapshot
  projectIcons?: Record<string, ProjectIconImage | null>
  appInfo?: WarmStartAppInfo
}

interface WarmStartFile {
  version: number
  lastProfileId: string | null
  /** Most recently shown first. */
  profiles: Array<[string, ProfileEntry]>
}

export interface WarmStartFs {
  readFile: (path: string, encoding: 'utf8') => Promise<string>
  writeFile: (path: string, data: string, encoding: 'utf8') => Promise<void>
  rename: (from: string, to: string) => Promise<void>
  rm: (path: string, options: { force: boolean }) => Promise<void>
}

export interface WarmStartCacheOptions {
  fs?: WarmStartFs
  writeDelayMs?: number
  maxWriteDelayMs?: number
  maxBytes?: number
  maxMessages?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  log?: (message: string) => void
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The settled states of a snapshot (`SETTLED`); a thread still working shows no state. */
function settledActivity(data: unknown): ThreadActivitySnapshot | undefined {
  if (!isRecord(data)) return undefined
  const settled: ThreadActivitySnapshot = {}
  for (const [threadId, state] of Object.entries(data)) {
    if (SETTLED.has(state as ThreadActivityState)) settled[threadId] = state as ThreadActivityState
  }
  return settled
}

/** Whether two snapshots of settled states name the same threads in the same states. */
function sameSettled(a: ThreadActivitySnapshot | undefined, b: ThreadActivitySnapshot): boolean {
  if (!a) return false
  const ids = Object.keys(b)
  return ids.length === Object.keys(a).length && ids.every((id) => a[id] === b[id])
}

/** The rows of a list as a channel carries it: a bare array, or `{ threads }` / `{ projects }` (a versioned list). */
function rowsOf(data: unknown, key: 'threads' | 'projects'): unknown[] | undefined {
  if (Array.isArray(data)) return data
  if (isRecord(data) && Array.isArray(data[key])) return data[key] as unknown[]
  return undefined
}

/** What an archived thread's row is counted by in the Archived footer, which is closed at a start. */
const ARCHIVED_FIELDS = ['id', 'name', 'projectId', 'createdAt', 'updatedAt', 'startedAt', 'archivedAt', 'order', 'node', 'startedByBot', 'answeredAs'] as const satisfies ReadonlyArray<keyof Thread>

const archivedRow = (thread: Thread): Thread =>
  Object.fromEntries(ARCHIVED_FIELDS.flatMap((field) => (thread[field] === undefined ? [] : [[field, thread[field]]]))) as unknown as Thread

/** What only an open thread shows, or only the service reads. */
const NOT_LISTED: ReadonlySet<string> = new Set(['lastReply', 'goal', 'unlinkedPullRequests', 'workspaceBinding', 'permissionMode', 'settingsRevision', 'accessCeiling'] satisfies Array<keyof Thread>)

const listedRow = (thread: Thread): Thread =>
  Object.fromEntries(Object.entries(thread).filter(([field]) => !NOT_LISTED.has(field))) as unknown as Thread

/**
 * The rows of `threads` that the sidebar draws at a start, in the list's order: each listed thread, an archived one only
 * as the Archived count needs it, and a subagent only while it waits on the person, since its parent's row then says so.
 * `open` names the threads the conversation shows (the open one, and those its messages name): their rows are kept whole.
 * Whatever is kept keeps its parents, which it lists under.
 */
export function rowsAtStart(threads: readonly Thread[], activity: ThreadActivitySnapshot, open: ReadonlySet<string>): Thread[] {
  const listed = new Set(visibleThreads(threads).map((thread) => thread.id))
  const whole = new Set<string>()
  const byId = new Map(threads.map((thread) => [thread.id, thread]))
  for (const thread of threads) {
    const waits = isSubagentThread(thread) && (activity[thread.id] === 'awaiting_input' || Boolean(thread.openSecretRequests))
    if (!waits && !open.has(thread.id)) continue
    for (let kept: Thread | undefined = thread; kept && !whole.has(kept.id);) {
      whole.add(kept.id)
      kept = byId.get(kept.lineage?.parentThreadId ?? remoteSubagentParentId(kept, (id) => byId.has(id)) ?? '')
    }
  }
  return threads.flatMap((thread) => {
    if (whole.has(thread.id)) return [thread]
    if (!listed.has(thread.id)) return []
    return [thread.archivedAt ? archivedRow(thread) : listedRow(thread)]
  })
}

/** The newer half of `rows`: the open thread and pinned ones first, then by last use, archived ones last. */
function newerHalf(rows: readonly Thread[], activeThreadId: string | null | undefined): Thread[] {
  const rank = (thread: Thread): number => (thread.id === activeThreadId ? 3 : thread.archivedAt ? 0 : thread.pinnedAt ? 2 : 1)
  const kept = new Set([...rows]
    .sort((a, b) => rank(b) - rank(a) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, Math.floor(rows.length / 2)))
  return rows.filter((thread) => kept.has(thread))
}

/**
 * An entry as the next start needs it: the rows it draws (`rowsAtStart`), and the settled states of those rows only.
 * Every word of the kept messages that is a thread's id names a thread: its link or subagent card shows that thread's row.
 */
function atStart(entry: ProfileEntry): ProfileEntry {
  if (!entry.threads) return entry
  const open = new Set(JSON.stringify(entry.transcript?.messages ?? []).match(/[\w:-]+/g) ?? [])
  if (entry.activeThreadId) open.add(entry.activeThreadId)
  const activity = isRecord(entry.activity) ? entry.activity : {}
  const threads = rowsAtStart(entry.threads, activity, open)
  return {
    ...entry,
    threads,
    ...(entry.activity ? { activity: Object.fromEntries(threads.flatMap((thread) => (activity[thread.id] ? [[thread.id, activity[thread.id]!]] : []))) } : {})
  }
}

export class WarmStartCache {
  private readonly fs: WarmStartFs
  private readonly writeDelayMs: number
  private readonly maxWriteDelayMs: number
  private readonly maxBytes: number
  private readonly maxMessages: number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private readonly log: (message: string) => void
  private readonly entries = new Map<string, ProfileEntry>()
  /** The version of the thread list each profile's entry holds, to put single rows in (`threads:row`). */
  private readonly listVersions = new Map<string, ThreadListVersion | undefined>()
  /** Profiles forgotten before the file was read: the file's copy is not taken back. */
  private readonly forgotten = new Set<string>()
  private lastProfileId: string | null = null
  private loading: Promise<void> | null = null
  private timer: unknown = null
  private firstPendingAt: number | null = null
  /** When a pending change to the settled states is written at the latest (`schedule(true)`). */
  private settledDueAt: number | null = null
  private writing: Promise<void> | null = null
  private dirtyWhileWriting = false

  constructor(private readonly file: string, options: WarmStartCacheOptions = {}) {
    this.fs = options.fs ?? {
      readFile: (path, encoding) => fsp.readFile(path, encoding),
      writeFile: (path, data, encoding) => fsp.writeFile(path, data, encoding),
      rename: (from, to) => fsp.rename(from, to),
      rm: (path, opts) => fsp.rm(path, opts)
    }
    this.writeDelayMs = options.writeDelayMs ?? WARM_START_WRITE_DELAY_MS
    this.maxWriteDelayMs = options.maxWriteDelayMs ?? WARM_START_MAX_WRITE_DELAY_MS
    this.maxBytes = options.maxBytes ?? WARM_START_MAX_BYTES
    this.maxMessages = options.maxMessages ?? WARM_START_MAX_MESSAGES
    this.setTimer = options.setTimer ?? ((fn, ms) => { const handle = setTimeout(fn, ms); handle.unref?.(); return handle })
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
    this.log = options.log ?? ((message) => console.warn(message))
  }

  /** Reads the file once; later calls share that read. A missing or unreadable file starts empty. */
  load(): Promise<void> {
    this.loading ??= this.fs.readFile(this.file, 'utf8').then((text) => {
      const parsed = JSON.parse(text) as Partial<WarmStartFile>
      if (!isRecord(parsed) || parsed.version !== FILE_VERSION || !Array.isArray(parsed.profiles)) return
      // What was noted while the file was being read is newer than the file.
      for (const item of parsed.profiles) {
        if (!Array.isArray(item) || typeof item[0] !== 'string' || !isRecord(item[1]) || this.forgotten.has(item[0])) continue
        const noted = this.entries.get(item[0])
        this.entries.set(item[0], noted ? { ...(item[1] as ProfileEntry), ...noted } : item[1] as ProfileEntry)
      }
      if (this.lastProfileId === null && typeof parsed.lastProfileId === 'string' && !this.forgotten.has(parsed.lastProfileId)) this.lastProfileId = parsed.lastProfileId
    }).catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code !== 'ENOENT') this.log(`Warm start cache could not be read: ${error instanceof Error ? error.message : String(error)}`)
    })
    return this.loading
  }

  /** What the last bound window showed, for a new window to show until its own profile is known. */
  async view(): Promise<WarmStartView | null> {
    await this.load()
    const profileId = this.lastProfileId
    const held = profileId ? this.entries.get(profileId) : undefined
    if (!profileId || !held?.threads) return null
    const entry = atStart(held)
    const activeThreadId = typeof entry.activeThreadId === 'string' ? entry.activeThreadId : null
    const transcript = entry.transcript && entry.transcript.threadId === activeThreadId ? entry.transcript.messages : []
    return {
      profileId,
      ...(entry.profile ? { profile: entry.profile } : {}),
      ...(entry.account !== undefined ? { account: entry.account } : {}),
      threads: entry.threads ?? [],
      projects: entry.projects ?? [],
      activeThreadId,
      messages: transcript as WarmStartView['messages'],
      ...(isRecord(entry.activity) ? { activity: entry.activity } : {}),
      ...(isRecord(entry.projectIcons) ? { projectIcons: entry.projectIcons } : {}),
      ...(isRecord(entry.appInfo) ? { appInfo: entry.appInfo } : {})
    }
  }

  /** A project's icon as main read it for a window bound to `profileId` (`projects:icon`); null when it has none. */
  noteProjectIcon(profileId: string | undefined, projectId: string, icon: ProjectIconImage | null): void {
    if (!profileId || this.forgotten.has(profileId) || typeof projectId !== 'string') return
    const entry = this.entry(profileId)
    const icons = { ...entry.projectIcons }
    const fits = icon === null || (typeof icon?.dataUrl === 'string' && icon.dataUrl.length <= MAX_ICON_CHARS)
    if (fits) icons[projectId] = icon
    else delete icons[projectId]
    const ids = Object.keys(icons)
    // The most recently read are kept.
    if (ids.length > MAX_ICONS) for (const id of ids.slice(0, ids.length - MAX_ICONS)) delete icons[id]
    entry.projectIcons = icons
    this.schedule()
  }

  /**
   * What the service said of the account a window bound to `profileId` is signed in with (`netEngine.status`). While it
   * does not know (its networking helper is starting), what is held stays.
   */
  noteAccount(profileId: string | undefined, status: unknown): void {
    if (!profileId || this.forgotten.has(profileId) || !isRecord(status)) return
    const account = shownPlusAccount(status as unknown as NetEngineStatus)
    if (account === undefined) return
    const entry = this.entry(profileId)
    if (JSON.stringify(entry.account) === JSON.stringify(account)) return
    entry.account = account
    this.schedule()
  }

  /** What `app:getInfo` answered a window bound to `profileId`. */
  noteAppInfo(profileId: string | undefined, info: WarmStartAppInfo): void {
    if (!profileId || this.forgotten.has(profileId) || !isRecord(info)) return
    this.entry(profileId).appInfo = { platform: info.platform, repoRoot: info.repoRoot, llmProvider: info.llmProvider, ...(info.deviceName ? { deviceName: info.deviceName } : {}) }
    this.schedule()
  }

  /** The thread a profile's window showed last, to open again at launch. */
  lastActiveThread(profileId: string): string | null {
    const id = this.entries.get(profileId)?.activeThreadId
    return typeof id === 'string' ? id : null
  }

  /** A window was bound to `profileId`; `profile` is its public entry when known. */
  noteProfile(profileId: string, profile?: ProfilePublicDto): void {
    this.forgotten.delete(profileId)
    const entry = this.entry(profileId)
    if (profile && profile.id === profileId) {
      entry.profile = typeof profile.avatar === 'string' && profile.avatar.length > MAX_AVATAR_CHARS
        ? { ...profile, avatar: undefined }
        : profile
    }
    this.lastProfileId = profileId
    this.schedule()
  }

  /**
   * Something main sent to a window bound to `profileId`. Lists, the threads' settled states and the open thread's
   * transcript are noted; the rest is ignored. Cheap: no copying beyond the open thread's newest messages and the
   * settled states, and no write until updates settle.
   */
  observe(profileId: string | undefined, channel: string, data: unknown): void {
    if (!profileId || this.forgotten.has(profileId)) return
    switch (channel) {
      case 'threads:updated': {
        const rows = rowsOf(data, 'threads')
        const version = isRecord(data) ? data.version as ThreadListVersion | undefined : undefined
        // A list read before a change the window already has is dropped, as the window drops it.
        if (!rows || isOlderThreadList(version, this.listVersions.get(profileId))) return
        this.entry(profileId).threads = rows as Thread[]
        this.listVersions.set(profileId, version)
        break
      }
      case 'threads:row': {
        // One thread's change, as the window puts it in its list. A row of another list waits for that whole list.
        const row = data as ThreadRowPayload
        const threads = this.entries.get(profileId)?.threads
        if (!threads || threadRowAction(row.version, this.listVersions.get(profileId)) !== 'apply') return
        this.entry(profileId).threads = withThreadRow(threads, row)
        this.listVersions.set(profileId, row.version)
        break
      }
      case 'threads:touched': {
        const threads = this.entries.get(profileId)?.threads
        if (!threads || !Array.isArray(data)) return
        const times = new Map((data as Array<{ id: string; updatedAt: string }>).map((touch) => [touch.id, touch.updatedAt]))
        this.entry(profileId).threads = threads.map((thread) => {
          const at = times.get(thread.id)
          return at && Date.parse(at) > Date.parse(thread.updatedAt) ? { ...thread, updatedAt: at } : thread
        })
        break
      }
      case 'projects:updated': {
        const rows = rowsOf(data, 'projects')
        if (!rows) return
        const entry = this.entry(profileId)
        entry.projects = withHeldOrigins(rows as Project[], entry.projects)
        break
      }
      case 'threads:activity': {
        const settled = settledActivity(data)
        if (!settled) return
        const entry = this.entry(profileId)
        // Pushes that repeat the states held (most of them: a thread working, then waiting) change nothing here.
        if (sameSettled(entry.activity, settled)) return
        entry.activity = settled
        // A thread's Done or Input reaches the file soon, however long a reply keeps streaming: a window that closes,
        // or an app that ends without quitting, a few seconds later still shows it at the next launch.
        this.schedule(true)
        return
      }
      case 'thread:selected': {
        const id = isRecord(data) ? data.id : undefined
        if (typeof id !== 'string' && id !== null) return
        const entry = this.entry(profileId)
        entry.activeThreadId = id
        if (entry.transcript?.threadId !== id) entry.transcript = null
        break
      }
      case 'thread:view':
      case 'orchestrator:thread-messages': {
        if (!isRecord(data) || !Array.isArray(data.messages)) return
        const entry = this.entries.get(profileId)
        if (!entry || typeof data.threadId !== 'string' || data.threadId !== entry.activeThreadId) return
        // The rows a turn changed (`partial`) go into the transcript kept; anything else is the transcript's newest part.
        if (data.partial === true) {
          if (entry.transcript?.threadId !== data.threadId) return
          for (const message of data.messages) if (isRecord(message)) this.keepMessage(entry.transcript.messages, message)
          break
        }
        entry.transcript = { threadId: data.threadId, messages: (data.messages as Array<{ id?: unknown }>).slice(-this.maxMessages) }
        break
      }
      case 'orchestrator:thread-message':
      case 'orchestrator:thread-message-updated': {
        if (!isRecord(data) || !isRecord(data.message)) return
        const transcript = this.entries.get(profileId)?.transcript
        if (!transcript || transcript.threadId !== data.threadId) return
        this.keepMessage(transcript.messages, data.message as { id?: unknown })
        break
      }
      default:
        return
    }
    this.schedule()
  }

  /** A profile that was archived or removed: what its windows showed is not kept. */
  forget(profileId: string): void {
    this.forgotten.add(profileId)
    this.entries.delete(profileId)
    if (this.lastProfileId === profileId) this.lastProfileId = null
    this.schedule()
  }

  /** Writes now what is pending (the app is quitting, a window closed). */
  flush(): Promise<void> {
    if (this.timer !== null) {
      this.clearTimer(this.timer)
      this.timer = null
      this.firstPendingAt = null
      this.settledDueAt = null
      return this.write()
    }
    return this.writing ?? Promise.resolve()
  }

  /** Puts a message in a kept transcript: over its earlier copy, else as the newest (the oldest leave past the limit). */
  private keepMessage(messages: Array<{ id?: unknown }>, message: { id?: unknown }): void {
    let index = -1
    for (let at = messages.length - 1; at >= 0; at -= 1) {
      if (messages[at]?.id === message.id) { index = at; break }
    }
    if (index >= 0) messages[index] = message
    else {
      messages.push(message)
      if (messages.length > this.maxMessages) messages.splice(0, messages.length - this.maxMessages)
    }
  }

  private entry(profileId: string): ProfileEntry {
    let entry = this.entries.get(profileId)
    if (!entry) {
      entry = {}
      this.entries.set(profileId, entry)
    }
    return entry
  }

  /** `settled`: the change is to the settled states, written within `writeDelayMs` whatever follows it. */
  private schedule(settled = false): void {
    const now = Date.now()
    this.firstPendingAt ??= now
    if (settled) this.settledDueAt ??= now + this.writeDelayMs
    if (this.timer !== null) this.clearTimer(this.timer)
    const due = Math.min(now + this.writeDelayMs, this.firstPendingAt + this.maxWriteDelayMs, this.settledDueAt ?? Infinity)
    this.timer = this.setTimer(() => {
      this.timer = null
      this.firstPendingAt = null
      this.settledDueAt = null
      void this.write()
    }, Math.max(0, due - now))
  }

  private write(): Promise<void> {
    if (this.writing) {
      this.dirtyWhileWriting = true
      return this.writing
    }
    this.writing = (async () => {
      // A write never replaces a file not read yet: what it held is merged in first.
      await this.load()
      const text = this.serialize()
      const temp = `${this.file}.${process.pid}.tmp`
      try {
        await this.fs.writeFile(temp, text, 'utf8')
        await this.fs.rename(temp, this.file)
      } catch (error) {
        this.log(`Warm start cache could not be written: ${error instanceof Error ? error.message : String(error)}`)
        await this.fs.rm(temp, { force: true }).catch(() => undefined)
      }
    })().finally(() => {
      this.writing = null
      if (this.dirtyWhileWriting) {
        this.dirtyWhileWriting = false
        void this.write()
      }
    })
    return this.writing
  }

  /** The file's text within `maxBytes`. Always something: a file left as it was would show an old list at every start. */
  private serialize(): string {
    const ordered = [...this.entries].sort(([a], [b]) => (a === this.lastProfileId ? -1 : b === this.lastProfileId ? 1 : 0))
    let profiles = ordered.slice(0, WARM_START_MAX_PROFILES).map(([id, entry]) => [id, atStart(entry)] as [string, ProfileEntry])
    const text = (): string => JSON.stringify({ version: FILE_VERSION, lastProfileId: this.lastProfileId, profiles } satisfies WarmStartFile)
    let out = text()
    // Too large: fewer messages first (halving), then fewer profiles, the least recent first.
    let keep = this.maxMessages
    while (Buffer.byteLength(out, 'utf8') > this.maxBytes && keep > 0) {
      keep = Math.floor(keep / 2)
      profiles = profiles.map(([id, entry]) => [id, entry.transcript
        ? { ...entry, transcript: { threadId: entry.transcript.threadId, messages: keep > 0 ? entry.transcript.messages.slice(-keep) : [] } }
        : entry])
      out = text()
    }
    while (Buffer.byteLength(out, 'utf8') > this.maxBytes && profiles.length > 1) {
      profiles = profiles.slice(0, -1)
      out = text()
    }
    while (Buffer.byteLength(out, 'utf8') > this.maxBytes && profiles[0]?.[1].threads?.length) {
      profiles = profiles.map(([id, entry]) => [id, { ...entry, threads: newerHalf(entry.threads ?? [], entry.activeThreadId) }])
      out = text()
    }
    return out
  }
}
