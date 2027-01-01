import { exportAppletHtml } from '../../shared/appletExport'
import { appletWebPictures } from '../../shared/appletPictures'
import type { AppletAppearance } from '../../shared/appletAppearance'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { withFileLock } from '../scheduled/fileLock'
import {
  APPLET_STATE_LIMIT,
  AppletValidationError,
  appletJsonBytes,
  validateAppletSubmission,
  type AppletBundle,
  type AppletReference
} from '../../shared/applets'

interface AppletIndex {
  heads: Record<string, AppletReference>
  receipts: Record<string, { appletId: string; revisionId: string; sourceHash: string }>
}
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
function safeId(id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id))
    throw new AppletValidationError('Invalid applet identifier.')
  return id
}
function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT')
}
/** Thread-directory resolution stays with ThreadDataStore; profile ownership stays with this service. */
export class AppletStore {
  private readonly shownPictures = new Map<string, readonly string[]>()
  constructor(
    readonly profileHome: string,
    private readonly resolveThreadDirectory: (threadId: string) => string,
    /** Something was saved in an applet, from whichever device. */
    private readonly onSaved?: (applet: { threadId: string; appletId: string; revisionId: string }) => void
  ) {}
  private directory(threadId: string): string {
    return join(this.resolveThreadDirectory(threadId), 'applets')
  }
  private index(directory: string): AppletIndex {
    const path = join(directory, 'index.json')
    return existsSync(path)
      ? (JSON.parse(readFileSync(path, 'utf8')) as AppletIndex)
      : { heads: {}, receipts: {} }
  }
  publish(input: {
    threadId: string
    messageId: string
    turnId: string
    submission: unknown
    index?: number
  }): AppletBundle {
    const source = validateAppletSubmission(input.submission)
    if (
      !input.messageId ||
      !input.turnId ||
      !Number.isSafeInteger(input.index ?? 0) ||
      (input.index ?? 0) < 0
    )
      throw new AppletValidationError('Missing applet publication ownership.')
    const directory = this.directory(input.threadId)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    return withFileLock(join(directory, '.publication.lock'), () => {
      const index = this.index(directory)
      const receiptId = digest(JSON.stringify([input.messageId, input.turnId, input.index ?? 0]))
      const sourceHash = digest(JSON.stringify(source))
      const receipt = index.receipts[receiptId]
      if (receipt) {
        if (receipt.sourceHash !== sourceHash)
          throw new AppletValidationError('Applet publication retry changed its source.')
        return this.load(input.threadId, receipt.appletId, receipt.revisionId)
      }
      const appletId = source.appletId ?? `applet_${receiptId.slice(0, 32)}`
      const head = index.heads[appletId]
      if (source.appletId && (!head || head.revisionId !== source.expectedRevision))
        throw new AppletValidationError(
          'Applet revision changed. Refresh the applet before updating it.'
        )
      const revisionId = `rev_${digest(`${receiptId}:${sourceHash}`).slice(0, 32)}`
      const bundle: AppletBundle = {
        schemaVersion: 1,
        appletId,
        revisionId,
        sourceHash,
        title: source.title,
        description: source.description,
        source,
        threadId: input.threadId,
        messageId: input.messageId,
        turnId: input.turnId,
        createdAt: new Date().toISOString(),
        runtimePolicyVersion: 1,
        ...(head ? { previousRevisionId: head.revisionId } : {})
      }
      const path = join(directory, safeId(appletId), `${safeId(revisionId)}.json`)
      // Source is durable before its reference is published. A retry recovers an orphan bundle.
      if (existsSync(path)) {
        const prior = this.load(input.threadId, appletId, revisionId)
        if (prior.sourceHash !== sourceHash)
          throw new AppletValidationError('Applet revision collision.')
        bundle.createdAt = prior.createdAt
      } else atomicWriteJsonSync(path, bundle, { mode: 0o600 })
      const reference = {
        appletId,
        revisionId,
        sourceHash,
        title: source.title,
        description: source.description
      }
      index.heads[appletId] = reference
      index.receipts[receiptId] = { appletId, revisionId, sourceHash }
      atomicWriteJsonSync(join(directory, 'index.json'), index, { mode: 0o600 })
      return bundle
    })
  }
  /** Restore references only to bytes already committed by publication, never historical fences alone. */
  recoverPublication(input: {
    threadId: string
    messageId: string
    turnId: string
    submission: unknown
    index?: number
  }): AppletBundle | undefined {
    const source = validateAppletSubmission(input.submission)
    if (
      !input.messageId ||
      !input.turnId ||
      !Number.isSafeInteger(input.index ?? 0) ||
      (input.index ?? 0) < 0
    )
      return undefined
    const directory = this.directory(input.threadId)
    if (!existsSync(directory)) return undefined
    const receiptId = digest(JSON.stringify([input.messageId, input.turnId, input.index ?? 0]))
    const sourceHash = digest(JSON.stringify(source))
    const appletId = source.appletId ?? `applet_${receiptId.slice(0, 32)}`
    const revisionId = `rev_${digest(`${receiptId}:${sourceHash}`).slice(0, 32)}`
    const path = join(directory, safeId(appletId), `${safeId(revisionId)}.json`)
    if (!existsSync(path)) return undefined
    return withFileLock(join(directory, '.publication.lock'), () => {
      const bundle = this.load(input.threadId, appletId, revisionId)
      if (
        bundle.messageId !== input.messageId ||
        bundle.turnId !== input.turnId ||
        bundle.sourceHash !== sourceHash
      )
        return undefined
      const index = this.index(directory)
      const receipt = index.receipts[receiptId]
      if (receipt) {
        if (
          receipt.appletId !== appletId ||
          receipt.revisionId !== revisionId ||
          receipt.sourceHash !== sourceHash
        )
          return undefined
        return bundle
      }
      // A bundle can survive a crash before index publication. Do not rewind a newer head.
      const head = index.heads[appletId]
      if (!head || head.revisionId === source.expectedRevision) {
        index.heads[appletId] = {
          appletId,
          revisionId,
          sourceHash,
          title: source.title,
          description: source.description
        }
      }
      index.receipts[receiptId] = { appletId, revisionId, sourceHash }
      atomicWriteJsonSync(join(directory, 'index.json'), index, { mode: 0o600 })
      return bundle
    })
  }
  load(threadId: string, appletId: string, revisionId: string): AppletBundle {
    const bundle = JSON.parse(
      readFileSync(
        join(this.directory(threadId), safeId(appletId), `${safeId(revisionId)}.json`),
        'utf8'
      )
    ) as AppletBundle
    const source = validateAppletSubmission(bundle.source)
    if (
      bundle.threadId !== threadId ||
      bundle.appletId !== appletId ||
      bundle.revisionId !== revisionId ||
      bundle.sourceHash !== digest(JSON.stringify(source))
    )
      throw new AppletValidationError('Applet source integrity check failed.')
    return { ...bundle, source }
  }
  /**
   * The addresses of the pictures from the web this revision shows (`appletWebPictures`). A revision never changes, so
   * the last few read are kept: its pictures are asked for one by one.
   */
  webPictures(threadId: string, appletId: string, revisionId: string): readonly string[] {
    const key = JSON.stringify([threadId, appletId, revisionId])
    let found = this.shownPictures.get(key)
    if (!found) {
      found = appletWebPictures(this.load(threadId, appletId, revisionId).source)
      this.shownPictures.set(key, found)
      if (this.shownPictures.size > 16) this.shownPictures.delete(this.shownPictures.keys().next().value!)
    }
    return found
  }
  /** The applet's newest committed revision in this thread, or undefined when the thread has none of that applet. */
  head(threadId: string, appletId: string): AppletReference | undefined {
    safeId(appletId)
    const heads = this.index(this.directory(threadId)).heads
    return Object.hasOwn(heads, appletId) ? heads[appletId] : undefined
  }
  list(threadId: string): AppletReference[] {
    return Object.values(this.index(this.directory(threadId)).heads).map((reference) => {
      this.load(threadId, reference.appletId, reference.revisionId)
      return reference
    })
  }
  saveState(threadId: string, appletId: string, revisionId: string, state: unknown): void {
    if (appletJsonBytes(state) > APPLET_STATE_LIMIT)
      throw new AppletValidationError('Applet state exceeds 64 KiB.')
    const directory = this.directory(threadId)
    withFileLock(join(directory, '.publication.lock'), () => {
      const bundle = this.load(threadId, appletId, revisionId)
      if (this.index(directory).heads[appletId]?.revisionId !== revisionId)
        throw new AppletValidationError('Cannot save state from a stale applet revision.')
      atomicWriteJsonSync(
        join(directory, safeId(appletId), `${safeId(revisionId)}.state.json`),
        { revisionId, stateVersion: bundle.source.stateVersion, state },
        { mode: 0o600 }
      )
    })
    this.onSaved?.({ threadId, appletId, revisionId })
  }
  loadState(threadId: string, appletId: string, revisionId: string): unknown {
    return this.savedState(threadId, appletId, revisionId)?.state ?? null
  }
  /** Whether this thread still has that revision of the applet. */
  holds(threadId: string, reference: Pick<AppletReference, 'appletId' | 'revisionId'>): boolean {
    try {
      return existsSync(join(this.directory(threadId), safeId(reference.appletId), `${safeId(reference.revisionId)}.json`))
    } catch {
      return false
    }
  }
  /** When something was last saved in the applet, in any of its revisions; undefined when nothing was. */
  lastSaved(threadId: string, appletId: string): string | undefined {
    const directory = join(this.directory(threadId), safeId(appletId))
    if (!existsSync(directory)) return undefined
    const times = readdirSync(directory).filter((name) => name.endsWith('.state.json')).map((name) => statSync(join(directory, name)).mtimeMs)
    return times.length ? new Date(Math.max(...times)).toISOString() : undefined
  }
  /** What a page of this revision starts from: what was saved in it, or else in the revision before it, and when. */
  savedState(threadId: string, appletId: string, revisionId: string): { state: unknown; at: string } | undefined {
    let bundle = this.load(threadId, appletId, revisionId)
    const stateVersion = bundle.source.stateVersion
    const visited = new Set<string>()
    while (!visited.has(bundle.revisionId)) {
      visited.add(bundle.revisionId)
      if (bundle.source.stateVersion !== stateVersion) return undefined
      const path = join(
        this.directory(threadId),
        safeId(appletId),
        `${safeId(bundle.revisionId)}.state.json`
      )
      if (existsSync(path)) {
        const saved = JSON.parse(readFileSync(path, 'utf8')) as {
          revisionId: string
          stateVersion: number
          state: unknown
        }
        if (
          saved.revisionId !== bundle.revisionId ||
          saved.stateVersion !== stateVersion ||
          appletJsonBytes(saved.state) > APPLET_STATE_LIMIT
        )
          return undefined
        return { state: saved.state, at: statSync(path).mtime.toISOString() }
      }
      if (!bundle.previousRevisionId) return undefined
      bundle = this.load(threadId, appletId, bundle.previousRevisionId)
    }
    return undefined
  }

  /**
   * Copy visible applet revisions (and their ancestor chains and saved states) from a source thread
   * into a target thread's own `applets/` directory so forks and side chats own their applets.
   */
  forkApplets(
    sourceThreadId: string,
    targetThreadId: string,
    references: ReadonlyArray<{ reference: AppletReference; messageId?: string }>,
    targetThreadDir?: string
  ): void {
    if (references.length === 0) return
    const sourceDir = this.directory(sourceThreadId)
    if (!existsSync(sourceDir)) return
    const keyOf = (appletId: string, revisionId: string): string => `${appletId}/${revisionId}`
    const bundles = new Map<string, { bundle: AppletBundle; hasDirectMessageId: boolean }>()
    const states = new Map<
      string,
      {
        appletId: string
        revisionId: string
        payload: { revisionId: string; stateVersion: number; state: unknown }
      }
    >()
    const heads: Record<string, AppletReference> = {}
    for (const { reference, messageId } of references) {
      let loaded: AppletBundle
      try {
        loaded = this.load(sourceThreadId, reference.appletId, reference.revisionId)
      } catch (error) {
        if (isEnoent(error)) continue
        throw error
      }
      heads[reference.appletId] = { ...reference }
      let current: AppletBundle | undefined = loaded
      let isDirect = true
      const visited = new Set<string>()
      while (current && !visited.has(current.revisionId)) {
        visited.add(current.revisionId)
        const key = keyOf(current.appletId, current.revisionId)
        const existing = bundles.get(key)
        if (!existing) {
          bundles.set(key, {
            bundle: {
              ...current,
              threadId: targetThreadId,
              ...(isDirect && messageId ? { messageId } : {})
            },
            hasDirectMessageId: Boolean(isDirect && messageId)
          })
          const statePath = join(
            sourceDir,
            safeId(current.appletId),
            `${safeId(current.revisionId)}.state.json`
          )
          if (existsSync(statePath)) {
            try {
              const saved = JSON.parse(readFileSync(statePath, 'utf8')) as unknown
              if (
                saved &&
                typeof saved === 'object' &&
                !Array.isArray(saved) &&
                (saved as { revisionId?: unknown }).revisionId === current.revisionId &&
                (saved as { stateVersion?: unknown }).stateVersion === current.source.stateVersion &&
                Object.hasOwn(saved, 'state') &&
                (saved as { state?: unknown }).state !== undefined &&
                appletJsonBytes((saved as { state: unknown }).state) <= APPLET_STATE_LIMIT
              ) {
                states.set(key, {
                  appletId: current.appletId,
                  revisionId: current.revisionId,
                  payload: {
                    revisionId: current.revisionId,
                    stateVersion: current.source.stateVersion,
                    state: (saved as { state: unknown }).state
                  }
                })
              }
            } catch (error) {
              if (!isEnoent(error) && !(error instanceof SyntaxError)) throw error
            }
          }
        } else {
          if (isDirect && messageId && !existing.hasDirectMessageId) {
            existing.bundle.messageId = messageId
            existing.hasDirectMessageId = true
          }
          // Ancestors of an already collected revision were walked when it was first added.
          break
        }
        if (!current.previousRevisionId || visited.has(current.previousRevisionId)) break
        try {
          current = this.load(sourceThreadId, current.appletId, current.previousRevisionId)
        } catch (error) {
          if (isEnoent(error)) {
            delete bundles.get(key)!.bundle.previousRevisionId
            break
          }
          throw error
        }
        isDirect = false
      }
    }
    if (bundles.size === 0) return
    const targetDir = targetThreadDir
      ? join(targetThreadDir, 'applets')
      : this.directory(targetThreadId)
    mkdirSync(targetDir, { recursive: true, mode: 0o700 })
    withFileLock(join(targetDir, '.publication.lock'), () => {
      for (const { bundle } of bundles.values()) {
        const appletDir = join(targetDir, safeId(bundle.appletId))
        mkdirSync(appletDir, { recursive: true, mode: 0o700 })
        atomicWriteJsonSync(
          join(appletDir, `${safeId(bundle.revisionId)}.json`),
          bundle,
          { mode: 0o600 }
        )
      }
      for (const { appletId, revisionId, payload } of states.values()) {
        const appletDir = join(targetDir, safeId(appletId))
        mkdirSync(appletDir, { recursive: true, mode: 0o700 })
        atomicWriteJsonSync(
          join(appletDir, `${safeId(revisionId)}.state.json`),
          payload,
          { mode: 0o600 }
        )
      }
      const index: AppletIndex = { heads, receipts: {} }
      atomicWriteJsonSync(join(targetDir, 'index.json'), index, { mode: 0o600 })
    })
  }

  exportSource(threadId: string, appletId: string, revisionId: string): string {
    return JSON.stringify(this.load(threadId, appletId, revisionId).source, null, 2)
  }
  exportHtml(threadId: string, appletId: string, revisionId: string, appearance?: AppletAppearance): string {
    return exportAppletHtml(this.load(threadId, appletId, revisionId).source,appearance)
  }
}
export { exportAppletHtml } from '../../shared/appletExport'
