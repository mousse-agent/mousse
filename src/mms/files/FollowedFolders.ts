import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import type { FileChangeKind, FilesChangedEvent, FollowedFolder } from '../../shared/types'
import { FOLDER_WATCH_TIMING, followFolder } from './folderWatch'
import { getWorkspaceIndexRegistry } from './WorkspaceIndexRegistry'

/** The folder a followed thread, project or browsed root is now, and who its events name. */
export interface FollowedPlace {
  folder: string
  /** The project whose own folder a thread works in; absent for its own worktree. */
  projectId?: string
}

interface Following {
  followed: FollowedFolder
  place?: FollowedPlace
  release?: () => void
  /** Counts the times its folder was looked up; an older lookup's late answer is dropped. */
  lookups: number
}

const scopeOf = ({ threadId, projectId, root }: Pick<FollowedFolder, 'threadId' | 'projectId' | 'root'>): string => JSON.stringify([threadId, projectId, root])

/**
 * The one place that says files changed (`files.changed`): for each folder a window shows or another computer follows,
 * whoever changed it, and for what only Mousse knows (a thread's worktree was made or rebuilt, a commit's selection).
 * Emits `changed` with a {@link FilesChangedEvent}, once per burst and scope however many windows follow it.
 */
export class FollowedFolders extends EventEmitter {
  private readonly owners = new Map<string, Following[]>()
  private readonly waiting = new Map<string, { event: Omit<FilesChangedEvent, 'changed'>; changed: Set<FileChangeKind> }>()
  private readonly stopIndex = getWorkspaceIndexRegistry().onReplaced((root) => {
    for (const following of this.all()) if (following.place && resolve(following.place.folder) === root) this.tell(following, ['search'])
  })

  constructor(private readonly locate: (followed: FollowedFolder) => Promise<FollowedPlace | undefined>) { super() }

  /** Makes these the only folders `owner` follows, until `lifetime` ends. Settles once they are watched. */
  async follow(owner: string, folders: readonly FollowedFolder[], lifetime?: AbortSignal): Promise<void> {
    if (lifetime?.aborted) return
    const before = this.owners.get(owner) ?? []
    if (!this.owners.has(owner)) lifetime?.addEventListener('abort', () => void this.follow(owner, []), { once: true })
    const next = folders.map((followed): Following => before.find((one) => JSON.stringify(one.followed) === JSON.stringify(followed)) ?? { followed, lookups: 0 })
    // Kept while its connection lasts, so that is listened for once.
    if (next.length || lifetime) this.owners.set(owner, next)
    else this.owners.delete(owner)
    // The new watches first: a folder both followed keeps its watch.
    await Promise.all(next.filter((one) => !before.includes(one)).map((one) => this.start(one)))
    for (const one of before) if (!next.includes(one)) this.stop(one)
  }

  /** Mousse changed this itself, where no watch hears it. `folder`: the thread's folder is another one now. */
  announce(event: FilesChangedEvent): void {
    this.queue(event, event.changed)
    if (!event.threadId || !event.changed.includes('folder')) return
    for (const following of this.all()) if (following.followed.threadId === event.threadId) {
      this.stop(following)
      void this.start(following).then(() => this.tell(following, ['files', 'git']))
    }
  }

  dispose(): void {
    this.stopIndex()
    for (const following of this.all()) this.stop(following)
    this.owners.clear()
    this.removeAllListeners()
  }

  private all(): Following[] {
    return [...this.owners.values()].flat()
  }

  private async start(following: Following): Promise<void> {
    const { followed } = following
    const lookup = ++following.lookups
    const place = await this.locate(followed).catch(() => undefined)
    if (following.lookups !== lookup) return
    following.place = place
    if (!place) {
      // Not there yet, or its drive did not answer: looked for again while it is followed.
      setTimeout(() => {
        if (following.lookups === lookup) void this.start(following).then(() => { if (following.place) this.tell(following, ['files', 'git']) })
      }, FOLDER_WATCH_TIMING.pollMs).unref()
      return
    }
    const release = await followFolder(place.folder, {
      want: followed.root ? 'paths' : followed.files ? 'files' : 'branch',
      paths: followed.paths ?? [],
      changed: (what) => {
        if (what.includes('files')) getWorkspaceIndexRegistry().invalidate(place.folder)
        this.tell(following, what)
      }
    })
    if (following.lookups === lookup) following.release = release
    else release()
  }

  private stop(following: Following): void {
    following.lookups++
    following.release?.()
    following.release = undefined
    following.place = undefined
  }

  private tell({ followed, place }: Following, changed: readonly FileChangeKind[]): void {
    this.queue({ threadId: followed.threadId, projectId: followed.projectId ?? place?.projectId, root: followed.root }, changed)
  }

  /** Windows that follow one folder each hear of its change: it is told once. */
  private queue(event: Omit<FilesChangedEvent, 'changed'>, changed: readonly FileChangeKind[]): void {
    const key = scopeOf(event)
    const waiting = this.waiting.get(key)
    if (waiting) return void changed.forEach((kind) => waiting.changed.add(kind))
    const entry = { event, changed: new Set(changed) }
    this.waiting.set(key, entry)
    setImmediate(() => {
      this.waiting.delete(key)
      const { threadId, projectId, root } = event
      this.emit('changed', { ...(threadId ? { threadId } : {}), ...(projectId ? { projectId } : {}), ...(root ? { root } : {}), changed: [...entry.changed] } satisfies FilesChangedEvent)
    })
  }
}
