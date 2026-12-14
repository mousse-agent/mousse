import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { folderRecheckKey, resolveActiveProject, type ActiveProject, type ActiveProjectInput } from '../lib/activeProject'
import { isNewEmptyThread, localWorkspaceFor } from '../lib/newThread'
import { useAppStore } from '../stores/appStore'
import type { BotFilesScope } from '../../shared/botFilesScope'
import { isQualifiedId } from '../../shared/threadRef'
import { useComputer } from '../lib/computers'
import { errorText } from '../lib/errorText'

interface ResolvedWorkspace {
  path: string | null
  pending?: boolean
  /** The thread whose ready worktree `path` is, when it is one. */
  workspaceThreadId: string | null
  /** That worktree's generation. */
  workspaceGeneration?: number
  /** Why the thread's own worktree cannot be read now; `path` is then null. */
  unavailable?: string
  /**
   * For a thread of another computer whose worktree is not made yet: the project folder that computer reads the
   * thread's files in meanwhile (`files.list` there). The Files panel shows it; `path` stays null for the Git section.
   */
  filesFolder?: string
  /** For a thread of another computer whose worktree a storage rule retired there: the folder it comes back at. */
  retiredFolder?: string
}

/** Said when a storage rule retired the thread's worktree: it comes back when the thread runs or its files are opened. */
export const WORKTREE_NOT_ON_DISK = 'Worktree not on disk'
/** Said for a worktree Mousse records as ready that the service did not name a folder for (an older service). */
const WORKTREE_NOT_READY = 'Worktree not ready'

/** Reads a remote thread's placement and generation from the computer that owns its checkout. */
async function resolveRoutedWorkspace(threadId: string, fresh: boolean): Promise<ResolvedWorkspace> {
  try {
    const status = await window.mousse.workspace.getStatus(threadId, fresh) as {
      metadata?: { kind?: string; generation?: number; lifecycle?: string } | null
      execution?: { projectPath?: string; primaryPath?: string; generation?: number; lifecycle?: string; placement?: 'project-folder' }
      retiredByCleanup?: unknown
    }
    const { execution, metadata } = status
    if (execution?.placement === 'project-folder' || metadata?.kind === 'project-folder') {
      return { path: execution?.projectPath || await window.mousse.app.getActiveProjectPath(threadId), workspaceThreadId: null }
    }
    const lifecycle = execution?.lifecycle ?? metadata?.lifecycle
    if (!metadata || lifecycle === 'unprovisioned' || lifecycle === 'provisioning') {
      // Named only while that computer reads the project folder itself (no worktree record yet, or one only prepared).
      const filesFolder = execution?.lifecycle === 'unprovisioned' && execution.projectPath === execution.primaryPath ? execution.projectPath : undefined
      return { path: null, workspaceThreadId: threadId, pending: true, ...(filesFolder ? { filesFolder } : {}) }
    }
    if (execution?.projectPath && lifecycle === 'ready') {
      return { path: execution.projectPath, workspaceThreadId: threadId, workspaceGeneration: execution.generation ?? metadata.generation }
    }
    const retired = Boolean(status.retiredByCleanup) || lifecycle === 'missing'
    return {
      path: null,
      workspaceThreadId: threadId,
      unavailable: retired ? WORKTREE_NOT_ON_DISK : WORKTREE_NOT_READY,
      ...(retired && execution?.projectPath ? { retiredFolder: execution.projectPath } : {})
    }
  } catch (error) {
    return { path: null, workspaceThreadId: threadId, unavailable: failureText(error) }
  }
}

const failureText = (error: unknown): string => errorText(error)

/**
 * The folder the thread works in, from Mousse's record and Git's files (`git.heads`): no Git process, and nothing set up
 * or brought back to answer it. Git waits for a worktree that is still being made.
 * `attempt` makes a Retry's request its own.
 */
async function resolveWorkspaceProjectPath(threadId: string | null, attempt?: number): Promise<ResolvedWorkspace> {
  if (!threadId) return { path: await window.mousse.app.getActiveProjectPath(threadId), workspaceThreadId: null }
  if (isQualifiedId(threadId)) return resolveRoutedWorkspace(threadId, attempt !== undefined)
  let head
  try {
    head = (await window.mousse.git.heads({ threadIds: [threadId], ...(attempt ? { attempt } : {}) })).threads[threadId]
  } catch (error) {
    return { path: null, workspaceThreadId: null, unavailable: failureText(error) }
  }
  if (!head) return { path: null, workspaceThreadId: null, unavailable: 'No answer for this thread' }
  if ('error' in head) return { path: null, workspaceThreadId: null, unavailable: head.error }
  if ('own' in head) {
    const generation = { workspaceGeneration: head.generation }
    if (head.folder) return { path: head.folder, workspaceThreadId: threadId, ...generation }
    if (head.unavailable) return { path: null, workspaceThreadId: threadId, ...generation, unavailable: head.unavailable }
    if (head.missing) return { path: null, workspaceThreadId: threadId, ...generation, unavailable: WORKTREE_NOT_ON_DISK }
    if (head.lifecycle === 'unprovisioned' || head.lifecycle === 'provisioning') {
      return { path: null, workspaceThreadId: threadId, ...generation, pending: true }
    }
    return { path: null, workspaceThreadId: threadId, ...generation, unavailable: WORKTREE_NOT_READY }
  }
  return { path: await window.mousse.app.getActiveProjectPath(threadId), workspaceThreadId: null }
}

/** Lookups still running, by profile and thread: the side card, the panels and the toolbar ask at the same moment. */
const resolving = new Map<string, { lookup: Promise<ResolvedWorkspace>; at: number; fresh: number; dropped: number }>()
/** A lookup older than this is not joined: one that hung (a drive, a busy service) never holds a later look. */
const SHARE_MS = 2_000

/**
 * {@link resolveWorkspaceProjectPath}, with every caller that asks while one recent lookup runs sharing it. A lookup
 * asked as fresh (`fresh`, a number from {@link nextFresh}: Retry, or Mousse saying the worktree changed) joins only one
 * started for that number or a later one; callers that ask with the same number share it. Each answer is kept in the
 * thread location cache.
 */
function resolveShared(scope: string, threadId: string | null, fresh = 0): Promise<ResolvedWorkspace> {
  const running = resolving.get(scope)
  // Never one started before the window's link to its service changed.
  if (running && running.fresh >= fresh && running.dropped === locationsDropped && Date.now() - running.at < SHARE_MS) return running.lookup
  listenForChanges()
  const since = threadId ? locationToken(threadId) : null
  const entry = { lookup: resolveWorkspaceProjectPath(threadId, fresh || undefined), at: Date.now(), fresh, dropped: locationsDropped }
  entry.lookup = entry.lookup.then((workspace) => {
    if (threadId && since !== null) rememberLocation(scope, threadId, since, workspace)
    return workspace
  }).finally(() => { if (resolving.get(scope) === entry) resolving.delete(scope) })
  resolving.set(scope, entry)
  return entry.lookup
}

/** Numbers fresh lookups (Retry, a worktree change), so their request is never answered by one already in flight. */
let freshLookups = 0
const nextFresh = (): number => ++freshLookups

/**
 * The fresh-lookup number of each thread's last worktree change (`git.headsChanged`): every surface showing the thread
 * looks it up again with the same number, so they share one lookup.
 */
const changedAt = new Map<string, number>()
const changeListeners = new Set<() => void>()
function subscribeChanges(listener: () => void): () => void {
  listenForChanges()
  changeListeners.add(listener)
  return () => { changeListeners.delete(listener) }
}

/**
 * The thread location cache: the folder each thread's own lookup last found in this window, by profile and thread,
 * with its worktree's generation. On a revisit, or while a thread is being opened, the Git section draws that
 * folder's Git state on the first paint until the thread's own lookup answers; nothing that sends a request uses it
 * (`useActiveProjectLocation` gives only the live lookup). A thread's entry is dropped when Mousse says its
 * worktree changed (`git.headsChanged`: made, rebuilt, restored, renamed), and every entry when the window's link to
 * its service changes (the app's connection, or the window's own event connection reopening: a reconnect may have
 * missed those), so a rebuilt worktree's older generation is never shown.
 * A stopgap until the service sends each thread's placement: local threads stop using it then, and it is deleted once
 * no supported service or computer needs it.
 */
const knownLocations = new Map<string, { threadId: string; location: ResolvedWorkspace }>()
const locationListeners = new Set<() => void>()
/** Counts the times every entry was dropped: a lookup started before one keeps nothing. */
let locationsDropped = 0
let stopListening: Array<(() => void) | undefined> | null = null

/** What a lookup must still match when it answers for its answer to be kept: nothing dropped the thread's entry since. */
function locationToken(threadId: string): string {
  return `${locationsDropped}:${changedAt.get(threadId) ?? 0}`
}

function notifyLocations(): void {
  for (const notify of locationListeners) notify()
}

/**
 * Keeps a lookup's answer for its thread: the folder it found, or nothing when it found none (not on disk, not
 * answering, still being made). Never an older generation of the same worktree over the one kept.
 */
function rememberLocation(scope: string, threadId: string, since: string, workspace: ResolvedWorkspace): void {
  if (since !== locationToken(threadId)) return
  const known = knownLocations.get(scope)?.location
  if (!workspace.path) {
    if (known && knownLocations.delete(scope)) notifyLocations()
    return
  }
  if (known?.workspaceThreadId && known.workspaceThreadId === workspace.workspaceThreadId &&
    (known.workspaceGeneration ?? 0) > (workspace.workspaceGeneration ?? 0)) return
  const { path, workspaceThreadId, workspaceGeneration } = workspace
  if (known && known.path === path && known.workspaceThreadId === workspaceThreadId && known.workspaceGeneration === workspaceGeneration) return
  knownLocations.set(scope, { threadId, location: { path, workspaceThreadId, ...(workspaceGeneration !== undefined ? { workspaceGeneration } : {}) } })
  notifyLocations()
}

/**
 * The window's link to its service changed: the app's own connection, or this window's event connection opened again.
 * Changes sent meanwhile may be missing, so nothing kept stands, and every selected thread is looked up again.
 */
function dropAllLocations(): void {
  locationsDropped++
  knownLocations.clear()
  notifyLocations()
}

/**
 * Listens, for the window's whole life, to Mousse saying a thread's worktree changed and to the window's links to its
 * service: the location cache must hear them even while nothing that shows a thread's folder is mounted.
 */
function listenForChanges(): void {
  if (stopListening || typeof window === 'undefined') return
  stopListening = [
    window.mousse?.git?.onHeadsChanged?.((event) => {
      for (const threadId of event?.threadIds ?? []) {
        changedAt.set(threadId, nextFresh())
        for (const [scope, known] of knownLocations) if (known.threadId === threadId) knownLocations.delete(scope)
      }
      notifyLocations()
      for (const notify of changeListeners) notify()
    }),
    window.mousse?.app?.onServiceConnectionChanged?.(dropAllLocations),
    window.mousse?.app?.onWindowReconnected?.(dropAllLocations)
  ]
}

function subscribeLocations(listener: () => void): () => void {
  listenForChanges()
  locationListeners.add(listener)
  return () => { locationListeners.delete(listener) }
}

/** A test's fresh start: stops listening and forgets every kept location, running lookup and worktree change. */
export function forgetThreadLocations(): void {
  for (const stop of stopListening ?? []) stop?.()
  stopListening = null
  knownLocations.clear()
  resolving.clear()
  changedAt.clear()
  locationsDropped = 0
}

const noLocation = (): undefined => undefined

/** A kept location as `resolveActiveProject` takes it. */
function cachedResolved(location: ResolvedWorkspace): ActiveProjectInput['resolved'] {
  return { path: location.path, loading: false, workspaceThreadId: location.workspaceThreadId, workspaceGeneration: location.workspaceGeneration }
}

/**
 * The folder the thread worked in when this window last looked it up (the thread location cache), or null when it has
 * not since the cache was last dropped. Only for drawing what the window already read of that folder (the Git
 * section, until the thread's own lookup answers): never for a request.
 */
export function useCachedThreadLocation(threadId: string | null): ActiveProject | null {
  const profileId = useAppStore((s) => s.profileId)
  const projects = useAppStore((s) => s.projects)
  const threadProjectId = useAppStore((s) => (threadId ? s.threads.find((thread) => thread.id === threadId)?.projectId ?? null : null))
  const scope = `${profileId}:${threadId ?? '__blank__'}`
  const known = useSyncExternalStore(subscribeLocations, () => (threadId ? knownLocations.get(scope)?.location : undefined), noLocation)
  if (!threadId || !known) return null
  return resolveActiveProject({ isNewChat: false, draftProjectId: undefined, threadProjectId, projects, resolved: cachedResolved(known) })
}

// No worktree change has been heard before the window is live (a server render).
const noChange = (): number => 0

/**
 * The project and folder the selected thread works on. A new, empty thread
 * follows the composer's project pick, so every surface agrees with the card.
 * Keeps unresolved lookups distinct from a confirmed standalone thread.
 */
export function useActiveProjectLocation(threadId?: string | null): ActiveProject {
  const activeThreadId = useAppStore((s) => threadId ?? s.activeThreadId)
  const profileId = useAppStore((s) => s.profileId)
  const projects = useAppStore((s) => s.projects)
  const threadProjectId = useAppStore((s) => s.threads.find((thread) => thread.id === activeThreadId)?.projectId ?? null)
  const isNewChat = useAppStore((s) => s.activeThreadId === activeThreadId && isNewEmptyThread(
    s.activeThreadId,
    s.threads.find((thread) => thread.id === s.activeThreadId),
    s.messages.length
  ))
  const { projectId: draftProjectId, worktreeEnabled: draftWorktree, baseBranch: draftBaseBranch } = useAppStore(useShallow((s) => {
    const { projectId, worktreeEnabled, baseBranch } = localWorkspaceFor(
      s.composerWorkspaceDrafts[activeThreadId ?? '__blank__'],
      s.threads.find((thread) => thread.id === activeThreadId),
      s.projects
    )
    return { projectId, worktreeEnabled, baseBranch }
  }))
  const scope = `${profileId}:${activeThreadId ?? '__blank__'}`
  const [resolved, setResolved] = useState<({ scope: string; changed: number } & ResolvedWorkspace) | null>(null)
  // A lookup's answer belongs to one selection of the thread: going back to it, or the window's link to its service
  // changing (Mousse's worktree changes may have been missed meanwhile), looks it up again before anything uses it.
  const dropped = useSyncExternalStore(subscribeLocations, () => locationsDropped, noChange)
  const selection = `${scope}#${dropped}`
  const [selected, setSelected] = useState(selection)
  if (selected !== selection) {
    setSelected(selection)
    setResolved(null)
  }
  // Retry (the Git section's), and Mousse saying the thread's worktree changed (made, rebuilt, restored, its branch
  // renamed), look the folder up again: fresh, never answered by a lookup already running.
  const changed = useSyncExternalStore(subscribeChanges, () => (activeThreadId ? changedAt.get(activeThreadId) ?? 0 : 0), noChange)
  const [retried, setRetried] = useState<{ scope: string; fresh: number } | null>(null)
  const fresh = Math.max(changed, retried?.scope === scope ? retried.fresh : 0)
  const retry = useCallback(() => setRetried({ scope, fresh: nextFresh() }), [scope])
  // A thread of another computer whose lookup failed (that computer was offline, or did not answer) is looked up again
  // when the computers are read again and list it online: at most once per read, never in a loop.
  const node = useAppStore((s) => (activeThreadId && isQualifiedId(activeThreadId) ? s.threads.find((thread) => thread.id === activeThreadId)?.node : undefined))
  const computer = useComputer(node)
  const lookupFailed = Boolean(node) && resolved?.scope === scope && Boolean(resolved.unavailable) && !resolved.path
  useEffect(() => {
    if (lookupFailed && computer?.online) retry()
    // `computer` is a new object each time the computers are read.
  }, [computer, lookupFailed, retry])
  const turnPhase = useAppStore((s) => (activeThreadId ? s.turnStates[activeThreadId]?.phase ?? null : null))
  // The warm start's thread is not looked up until the window knows its profile (showWarmView).
  const warmOnly = useAppStore((s) => !s.profileReady && s.warmView !== null)
  // A new worktree thread's worktree is made when its first turn starts: look again as that turn moves on.
  const recheck = folderRecheckKey({
    threadId: activeThreadId,
    threadProjectId,
    resolvedWorkspaceThreadId: resolved?.scope === scope && resolved.path ? resolved.workspaceThreadId : null,
    turnPhase
  })

  useEffect(() => {
    if (warmOnly) return
    let cancelled = false
    void resolveShared(scope, activeThreadId, fresh).then((workspace) => {
      if (!cancelled) setResolved({ scope, changed, ...workspace })
    }).catch((error: unknown) => { if (!cancelled) setResolved({ scope, changed, path: null, workspaceThreadId: null, unavailable: failureText(error) }) })
    return () => { cancelled = true }
  }, [activeThreadId, scope, recheck, warmOnly, changed, fresh, dropped])

  // Only this selection's own lookup: what the window remembers of the thread (`useCachedThreadLocation`) is drawn by
  // the Git section alone, and never reaches what sends a request (pull requests, the upstream check, Files).
  const live = resolved?.scope === scope && resolved.changed === changed ? resolved : null
  const location = resolveActiveProject({
    isNewChat,
    draftProjectId,
    draftWorktree,
    ...(draftBaseBranch ? { draftBaseBranch } : {}),
    threadProjectId,
    projects,
    resolved: live
      ? { path: live.path, loading: live.pending === true, provisioning: live.pending, workspaceThreadId: live.workspaceThreadId, workspaceGeneration: live.workspaceGeneration, unavailable: live.unavailable }
      : { path: null, loading: true, workspaceThreadId: null }
  })
  return { ...location, retry }
}

export function useActiveProjectPath(threadId?: string | null): string | null {
  return useActiveProjectLocation(threadId).path
}

/** Said when a thread of another computer has no folder there (no project). */
const NO_THREAD_FOLDER = 'This thread has no folder'

/**
 * The folder the Files panel names for a thread of another computer, from that computer's workspace lookup: its ready
 * worktree, or the project folder it reads the thread's files in until the worktree is made. `pending` while a
 * worktree is still being made.
 */
function routedFilesRoot(workspace: ResolvedWorkspace): { root: string; pending?: boolean; unavailable?: string } {
  if (workspace.path) return { root: workspace.path }
  if (workspace.filesFolder) return { root: workspace.filesFolder }
  if (workspace.pending) return { root: '', pending: true, unavailable: WORKTREE_NOT_READY }
  return { root: '', unavailable: workspace.unavailable ?? NO_THREAD_FOLDER }
}

type RoutedFilesRoot = ReturnType<typeof routedFilesRoot>

/** Restores still running, by profile and thread: the Files panel and the terminal open the folder at the same moment. */
const restoring = new Map<string, Promise<RoutedFilesRoot>>()

/**
 * {@link routedFilesRoot}, first bringing back a worktree a storage rule retired on that computer, as `files.root` does
 * for a thread of this one. The workspace lookup there only reads; listing the thread's folder there (`files.list`)
 * restores the worktree, and a fresh lookup then names it. A restore that fails says why.
 *
 * Only on demand: a restore undoes the retirement and counts as use there, so a surface nobody looks at only reads.
 * `accept` says whether the caller wants the folder at all (a file link outside it is refused anyway): a folder it
 * does not want is named without being brought back.
 */
async function openRoutedFilesRoot(scope: string, threadId: string, fresh = 0, accept?: (folder: string) => boolean): Promise<RoutedFilesRoot> {
  const workspace = await resolveShared(scope, threadId, fresh)
  const found = routedFilesRoot(workspace)
  if (found.unavailable !== WORKTREE_NOT_ON_DISK) return found
  if (accept && workspace.retiredFolder && !accept(workspace.retiredFolder)) return { root: workspace.retiredFolder }
  const running = restoring.get(scope)
  if (running) return running
  const restore = (async (): Promise<RoutedFilesRoot> => {
    try {
      await window.mousse.fs.listDir('', undefined, threadId)
    } catch (error) {
      return { root: '', unavailable: failureText(error) }
    }
    return routedFilesRoot(await resolveShared(scope, threadId, nextFresh()))
  })().finally(() => { if (restoring.get(scope) === restore) restoring.delete(scope) })
  restoring.set(scope, restore)
  return restore
}

/**
 * {@link openRoutedFilesRoot} for `threadId`, outside a component (a file link the person opened). `files.root` answers
 * a window of the thread's own computer only. Shares a lookup already running for the thread. With `accept`, a retired
 * worktree whose folder the caller would refuse is named, not brought back.
 */
export async function remoteFilesRoot(profileId: string | null, threadId: string, accept?: (folder: string) => boolean): Promise<RoutedFilesRoot> {
  return openRoutedFilesRoot(`${profileId}:${threadId}`, threadId, 0, accept)
}

/**
 * The folder the Files panel and the terminal name for the selected thread. Empty with `unavailable` when the
 * lookup finished without one, so a panel says why instead of loading forever.
 *
 * `restore`: the person is looking at the folder (Files shown). Only then does a worktree that another computer
 * retired come back there; a hidden or warming panel only reads. A thread of this computer is unaffected.
 */
export function useFilesRoot(restore = false, bot: BotFilesScope | null = null): { root: string; label: string; loading: boolean; unavailable?: string } {
  const selectedThreadId = useAppStore((s) => s.activeThreadId)
  // A local bot's files folder is named by the bot and its home thread (`BotFilesScope`), never by the thread on screen.
  const activeThreadId = bot ? null : selectedThreadId
  const botId = bot?.botId ?? null
  const homeThreadId = bot?.threadId ?? null
  const profileId = useAppStore((s) => s.profileId)
  const remote = Boolean(activeThreadId && isQualifiedId(activeThreadId))
  const demand = remote && restore
  const scope = botId ? `${profileId}:bot:${botId}:${homeThreadId}` : `${profileId}:${activeThreadId ?? '__blank__'}`
  // Per demand for a thread of another computer, so a panel that is shown loads until its restore answers.
  const answerKey = `${scope}:${demand}`
  const [resolved, setResolved] = useState<{ scope: string; root: string; unavailable?: string } | null>(null)
  // Follow the daemon's Files root when a turn makes the first checkout or a later workspace change replaces it.
  const changed = useSyncExternalStore(subscribeChanges, () => activeThreadId ? changedAt.get(activeThreadId) ?? 0 : 0, noChange)
  const hasProject = useAppStore((s) => Boolean(activeThreadId && s.threads.find((thread) => thread.id === activeThreadId)?.projectId))
  const turnPhase = useAppStore((s) => activeThreadId && hasProject ? s.turnStates[activeThreadId]?.phase ?? null : null)

  useEffect(() => {
    let cancelled = false
    const settle = (root: string, unavailable?: string): void => {
      if (!cancelled) setResolved({ scope: answerKey, root, ...(root ? {} : { unavailable: unavailable || 'No folder' }) })
    }
    if (botId && homeThreadId) {
      // Shown only on the service's answer for this very bot (main checks `bot.botId`); a refusal (an older service, a
      // bot of another computer, a deleted bot) leaves no folder at all, never the thread's or the home folder.
      void window.mousse.app.getFilesRoot({ threadId: homeThreadId, botId }).then(
        (root) => settle(root),
        (error: unknown) => settle('', failureText(error))
      )
      return () => { cancelled = true }
    }
    if (activeThreadId && remote) {
      // `files.root` answers a window of the thread's own computer only. A thread of another computer names its folder
      // through the routed workspace lookup the side card shares; listing and reading go to that computer by thread.
      // A worktree retired there comes back first when the folder is shown, as it does for a thread of this computer.
      const lookup = demand
        ? openRoutedFilesRoot(scope, activeThreadId, changed)
        : resolveShared(scope, activeThreadId, changed).then(routedFilesRoot)
      void lookup.then((found) => {
        if (found.root) settle(found.root)
        // A worktree still being made: the next turn phase or worktree change looks again.
        else if (found.pending && hasProject) return
        else settle('', found.pending ? NO_THREAD_FOLDER : found.unavailable)
      }, (error: unknown) => settle('', failureText(error)))
      return () => { cancelled = true }
    }
    void window.mousse.app.getFilesRoot(activeThreadId, changed > 0 || turnPhase !== null).then(
      (root) => settle(root),
      (error: unknown) => settle('', failureText(error))
    )
    return () => { cancelled = true }
  }, [activeThreadId, botId, homeThreadId, scope, answerKey, remote, demand, changed, turnPhase, hasProject])

  const loading = resolved?.scope !== answerKey
  const root = loading ? '' : resolved.root
  return { root, label: root || '~', loading, ...(!loading && resolved.unavailable ? { unavailable: resolved.unavailable } : {}) }
}

/**
 * A local bot's files folder as the service names it for that bot (`files.root` with its `BotFilesScope`), or null:
 * while it is asked, when the service refuses (an older one, a bot it does not keep) and for no scope. Never a folder
 * guessed from the chat, nor another bot's or profile's answer that arrives late.
 */
export function useBotFilesRoot(scope: BotFilesScope | null): string | null {
  const profileId = useAppStore((s) => s.profileId)
  const botId = scope?.botId ?? null
  const homeThreadId = scope?.threadId ?? null
  const key = botId && homeThreadId ? `${profileId}\n${botId}\n${homeThreadId}` : null
  const [answer, setAnswer] = useState<{ key: string; root: string | null } | null>(null)
  useEffect(() => {
    if (!key || !botId || !homeThreadId) return
    let live = true
    void window.mousse.app.getFilesRoot({ threadId: homeThreadId, botId }).then(
      (root) => { if (live) setAnswer({ key, root: root || null }) },
      () => { if (live) setAnswer({ key, root: null }) }
    )
    return () => { live = false }
  }, [key, botId, homeThreadId])
  return key && answer?.key === key ? answer.root : null
}
