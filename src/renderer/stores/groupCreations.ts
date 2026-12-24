import { create } from 'zustand'
import type { CreationResult, GroupCreateRequest, GroupSummary } from '../../shared/groups'
import { bounded } from '../components/groups/groupReview'
import { confirmNavigation } from '../services/navigationGuards'
import { useAppStore } from './appStore'
import { beginChoice, captureChatSelection, useChatsStore } from './chatsStore'
import { useGroupsStore } from './groupsStore'

/** A Group being set up: listed and openable from the moment Create is pressed, until the real Group takes its place. */
export type PendingGroup = Readonly<{
  request: GroupCreateRequest
  /** The account and trust it was started under. Never shown or continued under another. */
  scope: string
  at: number
  /** The private server it is made on. */
  host?: string
  /** The Groups listed when it was started: a new one of the same name can only be this one. */
  known: readonly string[]
  /** Why it was not set up. It waits for Retry or Remove. */
  error?: string
  cancelling?: true
  /** Taking longer than usual. */
  slow?: true
}>

/** The Group exists and its agents wait for a separate yes: nobody is added before that. */
export type AgentConsent = Readonly<{ opId: string; groupId: string; agentIds: readonly string[] }>

type State = {
  items: readonly PendingGroup[]
  /** The one whose viewport is open. */
  shown: string | null
  consents: readonly AgentConsent[]
}

const empty: State = { items: [], shown: null, consents: [] }
export const useGroupCreations = create<State>(() => empty)

const WAITS_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000, 60_000, 120_000, 300_000]
const SLOW_MS = 20_000
/** How often a Group that exists but cannot be read yet is asked before saying so. */
const OPEN_TRIES = 6

const state = useGroupCreations.getState
const groups = useGroupsStore.getState
const newId = () => crypto.randomUUID().replaceAll('-', '')
const find = (opId: string) => state().items.find((item) => item.request.opId === opId)
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// One entry per creation, so two windows never overwrite each other's. Kept until the Group is open or removed: a
// restart goes on with the same operation, and what was typed is not lost.
const PREFIX = 'mousse-group-creation:'
const keyOf = ({ scope, request }: PendingGroup) => `${PREFIX}${scope}:${request.opId}`
function save(item: PendingGroup) {
  const { slow: _slow, ...kept } = item
  try {
    localStorage.setItem(keyOf(item), JSON.stringify(kept))
  } catch {
    /* It still finishes in this window. */
  }
}
function forget(item: PendingGroup) {
  try {
    localStorage.removeItem(keyOf(item))
  } catch {
    /* Settled again from its receipt after a restart. */
  }
}
function saved(scope: string): PendingGroup[] {
  const found: PendingGroup[] = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key?.startsWith(`${PREFIX}${scope}:`)) continue
      try {
        const item = JSON.parse(localStorage.getItem(key) ?? '') as PendingGroup
        if (item.scope === scope && item.request?.opId && item.request.name && Array.isArray(item.known)) found.push(item)
      } catch {
        /* Not readable: left out. */
      }
    }
  } catch {
    return []
  }
  return found.sort((a, b) => a.at - b.at)
}

function patch(opId: string, change: Partial<PendingGroup>) {
  useGroupCreations.setState({
    items: state().items.map((item) => {
      if (item.request.opId !== opId) return item
      const next = { ...item, ...change }
      save(next)
      return next
    })
  })
}
function drop(opId: string) {
  const item = find(opId)
  if (!item) return
  runs.delete(opId)
  forget(item)
  useGroupCreations.setState({
    items: state().items.filter((other) => other !== item),
    ...(state().shown === opId ? { shown: null } : {})
  })
}

/** Whether a listed Group is this pending one, already made but not confirmed here yet. */
export const standsFor = (item: PendingGroup, group: GroupSummary) =>
  !item.error &&
  !item.known.includes(group.groupId) &&
  group.name === item.request.name &&
  (group.role === 'owner' || group.owned === true)

// The run that may settle each creation. A newer one, a removal or another account retires it.
const runs = new Map<string, symbol>()
// Creates still on their way to the service: a cancel must not overtake one.
const sending = new Map<string, Promise<unknown>>()
// The navigation Create started. A Group that is ready first waits for it, so it opens where the person is going.
const opening = new Map<string, Promise<void>>()

/**
 * Sends the request, or first reads what this computer saved of it. Only an answer that nothing was sent resends.
 * `old`: the answer is about an earlier attempt.
 */
async function ask(item: PendingGroup, first: boolean): Promise<CreationResult & { old?: boolean }> {
  const { port } = groups().creation!
  const { request } = item
  const status = () => bounded(port['groups.status']({ operationId: request.opId }))
  if (!first) {
    const known = await status()
    // The profile journals a hosted create before sending it: without an entry, nothing was sent.
    const unsent = request.target === 'hosted' && known.state === 'failed' && known.errorCode === 'not_found'
    if (known.state !== 'retry' && !unsent) return { ...known, old: true }
  }
  const sent = port['groups.create'](request)
  sending.set(request.opId, sent)
  try {
    const answer = await sent
    // Refused for a moment (a helper that restarts reads as signed out) while its journal still holds the operation:
    // not over. Taking it for a failure would let a retry make a second Group.
    if (answer.state === 'failed' && request.target === 'hosted' && (await status()).state === 'retry')
      return { state: 'pending' }
    return answer
  } catch {
    // The answer was lost: the Group may exist.
    return await status()
  } finally {
    if (sending.get(request.opId) === sent) sending.delete(request.opId)
  }
}

const reachable = (item: PendingGroup | undefined) => {
  const { creation } = groups()
  return !!item && !!creation && item.scope === shownScope && !(creation.away && item.request.target === 'hosted')
}

/** Follows one creation until it is a Group or cannot be. Uncertain answers are asked again, never shown as a task. */
async function follow(opId: string, first: boolean, retrying = false) {
  const run = Symbol()
  runs.set(opId, run)
  const live = () => runs.get(opId) === run && reachable(find(opId))
  const slow = setTimeout(() => {
    if (live()) patch(opId, { slow: true })
  }, SLOW_MS)
  try {
    let unopened = 0
    for (let attempt = 0; live(); attempt++) {
      const result = await ask(find(opId)!, first && !attempt).catch((): CreationResult & { old?: boolean } => ({ state: 'pending' }))
      if (!live()) return
      if (result.state === 'created') {
        if (await take(opId, result, live)) return
        if (!live()) return
        if (++unopened === OPEN_TRIES) return patch(opId, { error: 'unopened' })
      } else if (result.state === 'failed') {
        if (result.errorCode === 'cancelled') return drop(opId)
        // The failure is final and made nothing: Retry is a new operation in the same place.
        if (retrying && result.old) return renew(opId)
        return patch(opId, { error: result.errorCode ?? 'failed', cancelling: undefined })
      }
      retrying = false
      await sleep(WAITS_MS[Math.min(attempt, WAITS_MS.length - 1)])
    }
  } finally {
    clearTimeout(slow)
  }
}

/** Puts the real Group in the pending one's place: open if its viewport is, otherwise only in the list. */
async function take(
  opId: string,
  { groupId, channelId }: { groupId: string; channelId?: string },
  live: () => boolean
): Promise<boolean> {
  await opening.get(opId)
  const shown = () => state().shown === opId
  const ready = await groups()
    .openReceipt(groupId, channelId, live, undefined, shown)
    .catch(() => false)
  if (!live()) return false
  if (!ready) {
    // Listed already, but not readable right now: its own viewport says why and tries again.
    if (!groups().groups.some((group) => group.groupId === groupId)) return false
    if (shown()) void groups().open(groupId)
  }
  const { agentIds } = find(opId)!.request
  drop(opId)
  // Another one of the same name is still being set up: this Group is not that one.
  for (const { request, known } of state().items) patch(request.opId, { known: [...known, groupId] })
  if (agentIds?.length) useGroupCreations.setState({ consents: [...state().consents, { opId, groupId, agentIds }] })
  else offerInvite(groupId)
  return true
}

/** Offers the first invitation, only while the new Group is what the person looks at. */
function offerInvite(groupId: string) {
  const { target, view, invitations, show } = groups()
  if (
    target?.groupId === groupId &&
    view &&
    invitations?.allowed(view) &&
    useAppStore.getState().sidebarMode === 'chats' &&
    !useChatsStore.getState().newChatOpen
  )
    show('invite')
}

function renew(opId: string) {
  const item = find(opId)
  if (!item) return
  const next: PendingGroup = {
    request: { ...item.request, opId: newId() },
    scope: item.scope,
    at: item.at,
    ...(item.host ? { host: item.host } : {}),
    known: groups().groups.map((group) => group.groupId)
  }
  runs.delete(opId)
  forget(item)
  save(next)
  useGroupCreations.setState({
    items: state().items.map((other) => (other === item ? next : other)),
    ...(state().shown === opId ? { shown: next.request.opId } : {})
  })
  void follow(next.request.opId, true)
}

/** Lists the new Group, opens its viewport and sets it up in the background. Returns before anything is sent. */
export function startGroup(request: GroupCreateRequest, host?: string) {
  const { creation } = groups()
  if (!creation || !shownScope || find(request.opId)) return
  const item: PendingGroup = {
    request,
    scope: shownScope,
    at: Date.now(),
    ...(host ? { host } : {}),
    known: groups().groups.map((group) => group.groupId)
  }
  save(item)
  useGroupCreations.setState({ items: [...state().items, item] })
  const opened = openPendingGroup(request.opId).finally(() => opening.delete(request.opId))
  opening.set(request.opId, opened)
  void follow(request.opId, true)
}

export async function openPendingGroup(opId: string) {
  beginChoice()
  const current = captureChatSelection()
  if (!(await confirmNavigation()) || !current() || !find(opId)) return
  const app = useAppStore.getState()
  app.setChatsSidebarSectionCollapsed('groups', false)
  app.setSidebarMode('chats')
  groups().leave()
  useChatsStore.setState({ activeBotId: null, openingBotId: null, botThread: null })
  useGroupCreations.setState({ shown: opId })
}

export function retryGroup(opId: string) {
  if (!find(opId)?.error || !groups().creation) return
  patch(opId, { error: undefined, slow: undefined })
  void follow(opId, false, true)
}

/** Takes a Group that was not set up out of the list. */
export function removeGroup(opId: string) {
  if (find(opId)?.error) drop(opId)
}

export async function cancelGroup(opId: string) {
  const item = find(opId)
  const { creation } = groups()
  if (!item || item.request.target !== 'hosted' || !creation || !reachable(item)) return
  const run = Symbol()
  runs.set(opId, run)
  patch(opId, { cancelling: true })
  await sending.get(opId)?.catch(() => undefined)
  if (runs.get(opId) !== run) return
  const answer = await creation.port['groups.cancel']({ operationId: opId }).catch(() => undefined)
  if (runs.get(opId) !== run) return
  if (answer?.state === 'cancelled') return drop(opId)
  // It was made first: it opens like any other. Not confirmed: the saved cancellation is asked about until it is.
  if (answer?.state === 'active') patch(opId, { cancelling: undefined })
  void follow(opId, false)
}

export function answerConsent(consent: AgentConsent) {
  useGroupCreations.setState({ consents: state().consents.filter((other) => other !== consent) })
  offerInvite(consent.groupId)
}

// What the person asked to create before signing in: it starts once their account is here, even when that replaces the
// dialog first.
let afterSignIn: { profile: string | null; request: GroupCreateRequest } | undefined
export function createAfterSignIn(request: GroupCreateRequest | null) {
  afterSignIn = request ? { profile: groups().profile, request } : undefined
}

let shownProfile: string | null = null
let shownScope: string | undefined
function sync() {
  const { creation, profile } = groups()
  if (profile !== shownProfile) {
    shownProfile = profile
    shownScope = undefined
    runs.clear()
    useGroupCreations.setState(empty)
  }
  // The helper is away for a moment, which says nothing about the account: everything waits.
  if (!creation) return
  if (creation.scope !== shownScope && !(creation.away && shownScope)) {
    shownScope = creation.scope
    runs.clear()
    useGroupCreations.setState({ ...empty, items: saved(creation.scope) })
  }
  for (const { request, error, cancelling } of state().items)
    if (!reachable(find(request.opId))) continue
    else if (cancelling) void cancelGroup(request.opId)
    else if (!error) void follow(request.opId, false)
  const waiting = afterSignIn
  if (waiting && !creation.away && waiting.profile === profile && creation.port.signedIn !== false) {
    afterSignIn = undefined
    useChatsStore.setState({ newChatOpen: false })
    startGroup({ ...waiting.request, displayName: creation.port.displayName })
  }
}
useGroupsStore.subscribe((next, previous) => {
  if (next.creation !== previous.creation || next.profile !== previous.profile) sync()
  if (next.target && next.target !== previous.target && state().shown) useGroupCreations.setState({ shown: null })
})
useChatsStore.subscribe((next, previous) => {
  if (next.activeBotId && next.activeBotId !== previous.activeBotId && state().shown) useGroupCreations.setState({ shown: null })
})
sync()
