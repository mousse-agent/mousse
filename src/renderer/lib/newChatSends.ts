import type { ChatReference } from '../../shared/chatReferences'
import type { NodeId } from '../../shared/net'
import type { ModelOverride } from '../../shared/providerInstances'
import type { PermissionMode } from '../../shared/permissionMode'
import { qualifyId } from '../../shared/threadRef'
import { threadIdOfRequest } from '../../shared/newThreadId'
import { isDefaultThreadName, isThreadStarted } from '../../shared/threadTitle'
import { cleanTitleText, fitTitle, heuristicTitle } from '../../shared/threadTitleText'
import type { Thread } from '../../shared/types'
import { useAppStore } from '../stores/appStore'
import { composerThreadActions } from './composerThreadActions'
import { composerBaseBranch, composerCreatesThread, prepareComposerThread } from './createComposerThread'
import { discardedChats, isUnmadeChat, withNewChats, type NewChat } from './newChats'
import { newThreadWorktree, type ComposerWorkspace } from './newThread'
import { errorCodeOf } from './threadSetup'
import { stopThreadNow } from './stopThread'

/** What was typed into the composer after `sent` was sent from it: kept, not cleared. */
export function typedAfterSend(sent: string, now: string): string {
  return now.length > sent.length && now.startsWith(sent) ? now.slice(sent.length) : ''
}

const givenBack = new Map<string, Array<{ sentAt: number; words: string }>>()

/**
 * `box` with `words` back in it: ahead of what was typed since, and in the order they were sent with others that came
 * back. Without `sentAt`, `box` without them again.
 */
export function withWordsBack(threadId: string | null, sentAt: number | undefined, words: string, box: string): string {
  if (sentAt === undefined && box === words) return ''
  let back: Array<{ sentAt: number; words: string }> = []
  let rest = box
  for (const earlier of givenBack.get(threadId ?? '') ?? []) {
    if (rest !== earlier.words && !rest.startsWith(`${earlier.words}\n\n`)) break
    back.push(earlier)
    rest = rest.slice(earlier.words.length + 2)
  }
  back = sentAt === undefined ? back.filter((entry) => entry.words !== words) : [{ sentAt, words }, ...back].sort((a, b) => a.sentAt - b.sentAt)
  givenBack.set(threadId ?? '', back)
  return [...back.map((entry) => entry.words), rest].filter(Boolean).join('\n\n')
}

/**
 * What a new chat is made with that its message does not bring: sent again with the same, it is asked for as the same
 * chat, else as another. The service compares the same (`threadOfRequest`).
 */
export function newChatPlace(workspace: ComposerWorkspace): string {
  const worktree = Boolean(workspace.projectId && workspace.worktreeEnabled)
  return JSON.stringify([workspace.node, workspace.projectId, Boolean(workspace.localOnly), worktree, composerBaseBranch(workspace),
    workspace.expiryMs, Boolean(workspace.expiryStopsRun)])
}

/** `asked`: the service was asked for it before (`NewChat.asked`). */
export interface NewChatIds { id: string; requestId: string; asked?: true }

async function newIds(): Promise<NewChatIds> {
  const requestId = crypto.randomUUID()
  return { id: await threadIdOfRequest(requestId), requestId }
}

// Made ahead, so nothing else happens between a click on Send and its chat's start.
let nextIds = newIds()

/** A new create request, and the id of the thread it makes on `node` (this computer without one). */
export async function newChatIds(node?: string): Promise<NewChatIds> {
  const ids = nextIds
  nextIds = newIds()
  const { id, requestId } = await ids
  return { id: node ? qualifyId(node, id) : id, requestId }
}

/**
 * What the new chat on screen is made as: its empty thread while that is as the composer shows it, the chat not made yet
 * asked for again, or a new one (`early`: the one another computer was asked for already).
 */
export async function newChatTarget(workspace: ComposerWorkspace, early?: NewChatIds): Promise<{ reused: Thread } | NewChatIds> {
  const state = useAppStore.getState()
  const id = state.activeThreadId
  const thread = state.threads.find((entry) => entry.id === id)
  const before = id ? state.newChats[id] : undefined
  if (thread && !isUnmadeChat(state, id) && !composerCreatesThread(thread, workspace) &&
    (!workspace.projectId || (thread.worktreeEnabled ?? newThreadWorktree(state.projects, thread.projectId)) === workspace.worktreeEnabled)) return { reused: thread }
  if (id && before?.requestId && before.place === newChatPlace(workspace)) return { id, requestId: before.requestId, asked: before.asked }
  return early ?? newChatIds(workspace.node)
}

/** The chat a first message starts: the empty thread it uses (`reused`), or one still to be made. */
export function startedChat({ target, text, threads, workspace, model, permissionMode }: {
  target: { reused: Thread } | NewChatIds
  text: string
  threads: readonly Thread[]
  workspace: ComposerWorkspace
  model?: ModelOverride
  permissionMode?: PermissionMode
}): NewChat {
  const { projectId } = workspace
  const now = new Date()
  const at = now.toISOString()
  // On top of its group, as the service puts a thread on its first send; named from the message, as the service names it.
  const siblings = threads.filter((thread) => (thread.projectId ?? undefined) === projectId && !thread.archivedAt && isThreadStarted(thread))
  const order = siblings.reduce((min, thread) => Math.min(min, thread.order), 0) - 1
  const name = heuristicTitle(text) || fitTitle(cleanTitleText(text).text)
  const sending = { startedAt: at, order, permissionMode, ...(name && !isDefaultThreadName(name) ? { name, titleSource: 'provisional' as const } : {}) }
  if ('reused' in target) return { thread: target.reused, made: true, sending }
  return {
    requestId: target.requestId,
    ...(target.asked ? { asked: true } : {}),
    place: newChatPlace(workspace),
    sending,
    thread: {
      id: target.id,
      name: 'New Chat',
      createdAt: at,
      updatedAt: at,
      order,
      firstSendPending: true,
      permissionMode,
      ...(model ? { modelOverride: model } : {}),
      ...(projectId ? { projectId } : {}),
      ...(workspace.localOnly ? { localOnly: true } : workspace.node ? { node: workspace.node } : {}),
      worktreeEnabled: Boolean(projectId && workspace.worktreeEnabled),
      ...(workspace.expiryMs !== undefined ? { expiresAt: new Date(now.getTime() + workspace.expiryMs).toISOString(), ...(workspace.expiryStopsRun ? { expiryStopsRun: true } : {}) } : {})
    }
  }
}

function changeNewChat(id: string, change: (chat: NewChat) => NewChat | undefined, row?: (listed: Thread | undefined, chat: NewChat) => Thread | undefined): void {
  useAppStore.setState((state) => {
    const chat = state.newChats[id]
    if (!chat) return state
    const { [id]: _before, ...newChats } = state.newChats
    const next = change(chat)
    if (next) newChats[id] = next
    if (!row) return { newChats }
    const thread = row(state.threads.find((entry) => entry.id === id), chat)
    const threads = state.threads.filter((entry) => entry.id !== id)
    return { newChats, threads: withNewChats(thread ? [...threads, thread] : threads, newChats) }
  })
}

const making = new Map<string, Promise<unknown>>()

/** What other computers were asked to make while its first message was typed (`remoteChatPreparation.ts`), until they answer. */
const askedEarly = new Map<string, Promise<unknown>>()

export function noteAskedEarly(id: string, created: Promise<unknown>): void {
  askedEarly.set(id, created)
  void created.finally(() => askedEarly.delete(id))
}

/**
 * Makes the chat `id`, a new or a side one, on the computer that runs it. Asked again while it is being made, it is that
 * one making; after an answer that never came it is the same request, which the service answers with the same chat.
 */
export function makeOnce<T>(id: string, make: () => Promise<T>): Promise<T> {
  const underWay = making.get(id)
  if (underWay) return underWay as Promise<T>
  changeNewChat(id, (chat) => ({ ...chat, asked: true }))
  const made = make().finally(() => making.delete(id))
  making.set(id, made)
  return made
}

/**
 * Makes the chat on the workspace its composer showed, or gives the empty thread it uses what is shown there. What it
 * was made from is no longer picked in its composer then, unless that changed meanwhile.
 */
export async function makeNewChat(
  { made, requestId, thread }: NewChat,
  workspace: ComposerWorkspace,
  options: Pick<Parameters<typeof prepareComposerThread>[0], 'started' | 'shown' | 'picked' | 'rememberedChoices'> & { name?: string; early?: Promise<Thread | undefined> }
): Promise<Thread> {
  const { profileId, composerWorkspaceDrafts } = useAppStore.getState()
  const { name, early, ...rest } = options
  const actions = composerThreadActions(name)
  const prepared = await makeOnce(thread.id, () => prepareComposerThread({
    ...(made ? { thread } : { requestId }),
    workspace,
    ...actions,
    create: async (...args) => (await early) ?? actions.create(...args),
    ...rest
  })).catch((error: unknown) => {
    // Refused for good: sent again, it is asked for by another request.
    if (errorCodeOf(error) === 'create_request_used') changeNewChat(thread.id, ({ requestId: _used, ...chat }) => chat)
    throw error
  })
  const now = useAppStore.getState()
  if (now.profileId !== profileId) return prepared
  if (made) now.upsertThread(prepared)
  else newChatMade(prepared)
  if (now.composerWorkspaceDrafts[thread.id] === composerWorkspaceDrafts[thread.id]) now.setComposerWorkspaceDraft(thread.id)
  return prepared
}

/** The service has the chat, as `thread`. */
function newChatMade(thread: Thread): void {
  // A list can have brought it first, as new as this or newer.
  changeNewChat(thread.id, (chat) => chat.sending && { ...chat, thread, made: true }, (listed, chat) => chat.made ? listed : thread)
}

/** The chat's first message was taken, or is back in its box: the chat then shows again as it is without it. */
export function firstMessageOver(id: string, taken: boolean): void {
  if (taken) return changeNewChat(id, () => undefined)
  changeNewChat(id, ({ sending: _sending, ...chat }) => chat.made ? undefined : chat, (listed, { thread }) => listed && {
    ...listed, name: thread.name, titleSource: thread.titleSource, startedAt: thread.startedAt, order: thread.order, permissionMode: thread.permissionMode
  })
}

/** `first`: no message in the line was taken before this one; `after`: one was; `back`: it returned to the box. */
type Turn = 'first' | 'after' | 'back'

interface Waiting {
  /** Its words left for the service, which alone says now what became of them. */
  gone: boolean
  /** A message of the chat before it was taken. */
  after?: true
  /** Stop was pressed after it left: it is stopped once the service has it, which may be after that Stop came there. */
  stopped?: true
  settled: Promise<Turn>
  settle: (turn: Turn) => void
  giveBack: () => void
  /** Its words are no longer saved with the draft of its chat. */
  release: () => void
}

/** The messages of each chat whose first one the service does not have yet, in the order they were sent. */
const lines = new Map<string, Waiting[]>()

function endLine(threadId: string, from: number, discard?: true): void {
  const line = lines.get(threadId) ?? []
  if (from) lines.set(threadId, line.slice(0, from))
  else lines.delete(threadId)
  // The last one first: each goes in front of what the box holds.
  for (const entry of line.slice(from).reverse()) {
    if (!discard) entry.giveBack()
    entry.release()
    entry.settle('back')
  }
}

/** Runs `then` with the profile on screen, now or once the person is back in it: a box can be written only there. */
export function inProfile(profileId: string, then: () => void): void {
  if (useAppStore.getState().profileId === profileId) return then()
  const stop = useAppStore.subscribe((state) => {
    if (state.profileId !== profileId) return
    stop()
    then()
  })
}

export interface PlaceInLine {
  /** Resolves when every message before this one was taken, or when it returned to the box. */
  turn: Promise<Turn>
  /** It leaves for the service now; false when it is no longer to be sent (`over`). */
  go: () => boolean
  /** The service has it, so the next one may go. It can still refuse it (`back`): a Stop before its turn started. */
  taken: () => void
  /** It was not sent, or was refused, also after it was taken: it returns to the chat's box, with every later one that waits. */
  back: () => void
  /** It is no longer to be sent: it returned to the box, or its chat was discarded or left with the profile. */
  over: () => boolean
}

/**
 * Puts a message in its chat's line until the service has it: a service takes no other message before a chat's first.
 * Until it leaves, its words are saved with the chat's draft, where a restart puts them. `giveBack` puts them in the box;
 * after a change of profile only its files, as the words are in that saved draft.
 */
export function lineUp(profileId: string, threadId: string, words: string, references: ChatReference[], giveBack: () => void): PlaceInLine {
  const line = lines.get(threadId) ?? []
  const held = crypto.randomUUID()
  const { holdSendAwaitingReconnect, releaseSendAwaitingReconnect } = useAppStore.getState()
  holdSendAwaitingReconnect(held, profileId, threadId, words, references)
  let settle!: (turn: Turn) => void
  const settled = new Promise<Turn>((resolve) => { settle = resolve })
  const entry: Waiting = { gone: false, settled, settle, giveBack, release: () => releaseSendAwaitingReconnect(held) }
  lines.set(threadId, [...line, entry])
  let taken = false
  const place = () => lines.get(threadId)?.indexOf(entry) ?? -1
  return {
    turn: line.at(-1)?.settled ?? Promise.resolve('first'),
    go: () => {
      if (place() === -1) return false
      entry.gone = true
      entry.release()
      return true
    },
    taken: () => {
      if (place() === -1) return
      taken = true
      const rest = lines.get(threadId)!.filter((other) => other !== entry)
      if (rest.length) lines.set(threadId, rest)
      else lines.delete(threadId)
      if (rest[0]) rest[0].after = true
      settle('after')
      if (entry.stopped) void stopThreadNow(threadId).catch(() => undefined)
    },
    back: () => {
      if (place() === -1 && !taken) return
      inProfile(profileId, () => {
        if (place() !== -1) return endLine(threadId, place())
        if (taken) giveBack()
        taken = false
      })
    },
    over: () => !taken && place() === -1
  }
}

/** Whether a message of the chat still waits for the service to have it, or the one before it. */
export function isInLine(threadId: string): boolean {
  return lines.has(threadId)
}

/** Resolves once the service has every message in the chat's line; false when they returned to its box. */
export async function lineTaken(threadId: string): Promise<boolean> {
  return await lines.get(threadId)?.at(-1)?.settled !== 'back'
}

/** Returns what has not left yet to the box, and says from which place on that was (-1: all of it has left). */
function giveBackWaiting(threadId: string): number {
  const from = lines.get(threadId)?.findIndex((entry) => !entry.gone) ?? -1
  if (from !== -1) endLine(threadId, from)
  return from
}

/** Stop: what has not left yet returns to the box. Whether that is all, so that the service has nothing to stop. */
export function stopLine(threadId: string): boolean {
  const line = lines.get(threadId) ?? []
  for (const entry of line) if (entry.gone) entry.stopped = true
  return giveBackWaiting(threadId) === 0 && !line[0]!.after
}

// What waited in the profile left is a draft there (`lineUp`), and never goes by itself.
useAppStore.subscribe((state, previous) => {
  if (state.profileId !== previous.profileId) for (const threadId of [...lines.keys()]) giveBackWaiting(threadId)
})

/**
 * Discard draft on a chat the service does not have yet: the chat goes with its words, and nothing is sent. One the
 * service was asked for is deleted there, once that request is over. On screen an empty new chat takes its place.
 */
export function discardNewChat(threadId: string): void {
  const store = useAppStore.getState()
  const chat = store.newChats[threadId]
  if (!chat) return
  if (chat.asked) discardedChats.add(threadId)
  endLine(threadId, 0, true)
  if (store.activeThreadId === threadId) {
    const { projectId, worktreeEnabled, node, localOnly } = chat.thread
    store.showComposerDraft(Symbol(), store.composerWorkspaceDrafts[threadId] ??
      { projectId, worktreeEnabled: worktreeEnabled === true, ...(node ? { node: node as NodeId } : {}), ...(localOnly ? { localOnly } : {}) })
  }
  changeNewChat(threadId, () => undefined, () => undefined)
  store.setComposerWorkspaceDraft(threadId)
  if (!chat.asked) return
  // Each asked in the chat's own profile: a request goes to the one on screen.
  const itsProfile = () => new Promise<void>((resolve) => inProfile(store.profileId, resolve))
  void Promise.allSettled([making.get(threadId), askedEarly.get(threadId)])
    .then(itsProfile)
    .then(() => window.mousse.threads.archive(threadId, true, { force: true }))
    .then(itsProfile)
    .then(() => window.mousse.threads.delete(threadId))
    // It was never made, or could not be deleted: then the next list shows it.
    .catch(() => undefined)
    .then(() => { discardedChats.delete(threadId) })
}

/**
 * Resolves once the next frame has been drawn, so work that follows does not hold back that frame. A window that draws
 * no frame (hidden) goes on after `fallbackMs`.
 */
export function afterNextPaint(fallbackMs = 50): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      resolve()
      return
    }
    const timer = setTimeout(resolve, fallbackMs)
    // The frame is drawn after its animation frame callbacks run; a task queued from one runs after the drawing.
    requestAnimationFrame(() => setTimeout(() => {
      clearTimeout(timer)
      resolve()
    }, 0))
  })
}
