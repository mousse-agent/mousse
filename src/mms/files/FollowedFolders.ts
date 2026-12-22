import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import type { FileChangeKind, FilesChangedEvent, FollowedFolder } from '../../shared/types'
import { onAgentFolders } from '../git/agentFolders'
import { followFolder } from './folderWatch'
import { getWorkspaceIndexRegistry } from './WorkspaceIndexRegistry'

/** The folder a followed thread, project or browsed root is now, and who its events name. */
export interface FollowedPlace {
  folder: string
  /** The project whose own folder a thread works in; absent for its own worktree. */
  projectId?: string
}

/** A folder someone follows, once however many windows name it. */
interface Following {
  followed: FollowedFolder
  place?: FollowedPlace
  release?: () => void
  /** Its latest start; what an older one finds is dropped. */
  started?: Promise<void>
}

/**
 * The one place that says files changed (`files.changed`): for each folder a window shows or another computer follows,
 * whoever changed it, and for what only Mousse knows (a thread's worktree was made or rebuilt, a commit's selection).
 * Emits `changed` with a {@link FilesChangedEvent}, once per burst.
 */
export class FollowedFolders extends EventEmitter {
  /** What each owner follows: keys of `folders`. */
  private readonly owners = new Map<string, Set<string>>()
  private readonly folders = new Map<string, Following>()
  private readonly stops = [
    getWorkspaceIndexRegistry().onReplaced((root) => { for (const one of this.folders.values()) if (one.place && resolve(one.place.folder) === root) this.tell(one, ['search']) }),
    // An agent entered or left a folder, which turns its Git buttons off or on.
    onAgentFolders(() => { for (const one of this.folders.values()) if (!one.followed.root) this.tell(one, ['git']) })
  ]

  constructor(private readonly locate: (followed: FollowedFolder) => Promise<FollowedPlace | undefined>) { super() }

  /**
   * Makes these the only folders `owner` follows, until `lifetime` ends. Settles once they are watched. `again`: those
   * it followed already are looked up and covered anew too, since something may have been missed.
   */
  async follow(owner: string, folders: readonly FollowedFolder[], { lifetime, again }: { lifetime?: AbortSignal; again?: boolean } = {}): Promise<void> {
    if (lifetime?.aborted) return
    if (!this.owners.has(owner)) lifetime?.addEventListener('abort', () => void this.follow(owner, []), { once: true })
    const named = new Map(folders.map((followed) => [JSON.stringify(followed), followed]))
    // Kept while its connection lasts, so that is listened for once.
    if (named.size || lifetime) this.owners.set(owner, new Set(named.keys()))
    else this.owners.delete(owner)
    // The new watches first: a folder both followed keeps its watch.
    await Promise.all([...named].map(([key, followed]) => {
      const known = this.folders.get(key)
      if (known && !again) return known.started
      const one = known ?? { followed }
      this.folders.set(key, one)
      return this.start(one)
    }))
    for (const [key, one] of this.folders) if (![...this.owners.values()].some((keys) => keys.has(key))) {
      this.folders.delete(key)
      this.stop(one)
    }
  }

  /** Mousse changed this itself, where no watch hears it. `folder`: the thread's folder is another one now. */
  announce(event: FilesChangedEvent): void {
    this.emit('changed', event)
    if (event.threadId && event.projectId) this.emit('changed', { projectId: event.projectId, changed: event.changed })
    if (!event.threadId || !event.changed.includes('folder')) return
    for (const one of this.folders.values()) if (one.followed.threadId === event.threadId) void this.start(one).then(() => this.tell(one, ['files', 'git']))
  }

  dispose(): void {
    for (const stop of this.stops) stop()
    for (const one of this.folders.values()) this.stop(one)
    this.folders.clear()
    this.owners.clear()
    this.removeAllListeners()
  }

  /** Finds the folder and follows it, then lets go of the one followed before. */
  private start(one: Following): Promise<void> {
    const { followed } = one
    const find = async (): Promise<void> => {
      const place = await this.locate(followed).catch(() => undefined)
      // Not there yet, or its drive did not answer: looked up when it is named again.
      if (!place) return
      const release = await followFolder(place.folder, {
        want: followed.root ? 'paths' : followed.files ? 'files' : 'branch',
        paths: followed.paths ?? [],
        changed: (what) => {
          if (what.includes('files')) getWorkspaceIndexRegistry().invalidate(place.folder)
          this.tell(one, what)
        }
      })
      if (one.started !== started) return release()
      // Built while nobody followed, an index may miss what changed since.
      if (followed.files) getWorkspaceIndexRegistry().invalidate(place.folder)
      one.release?.()
      Object.assign(one, { place, release })
    }
    const started = find()
    return one.started = started
  }

  private stop(one: Following): void {
    one.started = undefined
    one.release?.()
  }

  private tell({ followed: { threadId, projectId, root, files }, place }: Following, changed: FileChangeKind[]): void {
    // Followed for its branch by one and for its files by another: the latter hears all that the former does.
    if (!files && !root && [...this.folders.values()].some((other) => other.followed.files && other.followed.threadId === threadId && other.followed.projectId === projectId && other.place?.folder === place?.folder)) return
    const project = projectId ?? place?.projectId
    this.emit('changed', { ...(threadId ? { threadId } : {}), ...(project ? { projectId: project } : {}), ...(root ? { root } : {}), changed } satisfies FilesChangedEvent)
  }
}
