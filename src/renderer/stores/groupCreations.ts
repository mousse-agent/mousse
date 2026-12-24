import { create } from 'zustand'
import type { CreationResult, GroupCreateRequest, GroupSummary } from '../../shared/groups'
import { bounded } from '../components/groups/groupReview'
import { showToast } from '../components/ui/Toast'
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
  /**
   * The Groups listed when it was started: a new one of the same name can only be this one. Missing when no list was
   * here yet: then nothing can be told, and nothing is hidden.
   */
  known?: readonly string[]
  /** Why it was not set up. It waits for Retry or Remove. */
  error?: string
  cancelling?: true
  /** Taking longer than usual. */
  slow?: true
}>

/** The Group exists and its agents wait for a separate yes: nobody is added before that. */
export type AgentConsent = Readonly<{
  /** The account it was asked under. */
  scope: string
  opId: string
  groupId: string
  agentIds: readonly string[]
  busy?: true
  error?: string
}>

type State = {
  items: readonly PendingGroup[]
  /** The one whose viewport is open. */
  shown: string | null
  consents: readonly AgentConsent[]
  /** Counts refusals for a used-up Group limit: what was read of the limit before is old. */
  refusals: number
}

const empty: State = { items: [], shown: null, consents: [], refusals: 0 }
export const useGroupCreations = create<State>(() => empty)

const SLOW_MS = 20_000

const state = useGroupCreations.getState
const groups = useGroupsStore.getState
const newId = () => crypto.randomUUID().replaceAll('-', '')
const find = (opId: string) => state().items.find((item) => item.request.opId === opId)

// What can settle a creation that had no clear answer: MMS says that this profile's Groups changed (Plus prepared the
// Group, or can be reached again), the Groups were read or connected again, or the window or the network came back.
// Nothing is asked again by time.
let words = 0
const listening = new Set<() => void>()
function word() {
  words++
  for (const wake of [...listening]) wake()
}
/** True at the first word after `since`, false when none came within `limit`. */
async function wordAfter(since: number, limit?: number): Promise<boolean> {
  if (words !== since) return true
  let timer: ReturnType<typeof setTimeout> | undefined
  await new Promise<void>((resolve) => {
    const wake = () => {
      listening.delete(wake)
      clearTimeout(timer)
      resolve()
    }
    listening.add(wake)
    if (limit !== undefined) timer = setTimeout(wake, limit)
  })
  return words !== since
}
/** The person asks now for a creation that takes long. */
export const checkGroup = word

// One entry per creation, so two windows never overwrite each other's. Kept until the Group is open or removed: a
// restart goes on with the same operation, and what was typed is not lost.
const PREFIX = 'mousse-group-creation:'
const keyOf = ({ scope, request }: PendingGroup) => `${PREFIX}${scope}:${request.opId}`
const CONSENT_PREFIX = 'mousse-group-consent:'
const consentKey = ({ scope, opId }: AgentConsent) => `${CONSENT_PREFIX}${scope}:${opId}`
function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* It still finishes in this window. */
  }
}
function erase(key: string) {
  try {
    localStorage.removeItem(key)
  } catch {
    /* Settled again from its receipt after a restart. */
  }
}
/** Everything kept under a prefix, so only of one account. What cannot be read is left out. */
function kept<T>(prefix: string, valid: (value: T) => unknown): T[] {
  const found: T[] = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key?.startsWith(prefix)) continue
      try {
        const value = JSON.parse(localStorage.getItem(key) ?? '') as T
        if (valid(value)) found.push(value)
      } catch {
        /* Left out. */
      }
    }
  } catch {
    return []
  }
  return found
}
function save(item: PendingGroup) {
  const { slow: _slow, ...rest } = item
  write(keyOf(item), rest)
}
const forget = (item: PendingGroup) => erase(keyOf(item))
const savedItems = (scope: string) =>
  kept<PendingGroup>(`${PREFIX}${scope}:`, (item) => item.scope === scope && item.request?.opId && item.request.name).sort(
    (a, b) => a.at - b.at
  )
const savedConsents = (scope: string) =>
  kept<AgentConsent>(
    `${CONSENT_PREFIX}${scope}:`,
    (consent) => consent.scope === scope && consent.opId && consent.groupId && Array.isArray(consent.agentIds)
  )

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
  !!item.known &&
  !item.known.includes(group.groupId) &&
  group.name === item.request.name &&
  (group.role === 'owner' || group.owned === true)

// The run that may settle each creation. A newer one, a removal or another account retires it.
const runs = new Map<string, symbol>()
// The navigation Create started. A Group that is ready first waits for it, so it opens where the person is going.
const opening = new Map<string, Promise<void>>()

/**
 * Sends the request, or first reads what this computer saved of it. Only an answer that nothing was sent resends.
 * `old`: the answer is about an earlier attempt.
 */
async function ask(item: PendingGroup, first: boolean, live: () => boolean): Promise<CreationResult & { old?: boolean }> {
  const { port } = groups().creation!
  const { request } = item
  const status = () => bounded(port['groups.status']({ operationId: request.opId }))
  // The profile journals a hosted create before sending it: without an entry, nothing was sent.
  const unsent = (answer: CreationResult) =>
    request.target === 'hosted' && answer.state === 'failed' && answer.errorCode === 'not_found'
  if (!first) {
    const known = await status()
    if (known.state !== 'retry' && !unsent(known)) return { ...known, old: true }
  }
  // Cancelled or removed while that was read: sending now would make a Group nobody wants.
  if (!live()) return { state: 'pending' }
  try {
    const answer = await port['groups.create'](request)
    // Refused for a moment (a helper that restarts reads as signed out) while its journal still holds the operation:
    // not over. Taking it for a failure would let a retry make a second Group.
    if (answer.state === 'failed' && request.target === 'hosted' && (await status()).state === 'retry')
      return { state: 'pending' }
    return answer
  } catch {
    // The answer was lost: the Group may exist, or the request never arrived and goes out again.
    const known = await status()
    return unsent(known) ? { state: 'pending' } : known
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
    for (let attempt = 0; live(); attempt++) {
      const since = words
      const result = await ask(find(opId)!, first && !attempt, live).catch((): CreationResult & { old?: boolean } => ({ state: 'pending' }))
      if (!live()) return
      if (result.state === 'created') {
        if (await take(opId, result, live)) return
        if (!live()) return
        // Plus says so once it can be opened. Said nothing for this long, the person is told and can try again.
        if (!(await wordAfter(since, SLOW_MS))) return live() ? patch(opId, { error: 'unopened' }) : undefined
        continue
      } else if (result.state === 'failed') {
        if (result.errorCode === 'cancelled') return drop(opId)
        if (result.errorCode === 'limit' || result.errorCode === 'group_limit') return refuse(opId)
        // The failure is final and made nothing: Retry is a new operation in the same place.
        if (retrying && result.old) return renew(opId)
        return patch(opId, { error: result.errorCode ?? 'failed', cancelling: undefined })
      }
      retrying = false
      await wordAfter(since)
    }
  } finally {
    clearTimeout(slow)
  }
}

/** Once no bot is about to open. */
async function botOpened() {
  if (!useChatsStore.getState().openingBotId) return
  await new Promise<void>((resolve) => {
    const off = useChatsStore.subscribe((now) => {
      if (now.openingBotId) return
      off()
      resolve()
    })
  })
}

/** Puts the real Group in the pending one's place: open if its viewport is, otherwise only in the list. */
async function take(
  opId: string,
  { groupId, channelId }: { groupId: string; channelId?: string },
  live: () => boolean
): Promise<boolean> {
  await opening.get(opId)
  // A bot is about to open in this pane: the Group must not show, or ask anything, in between.
  await botOpened()
  if (!live()) return false
  // Asked when the Group is about to show: a bot can have been clicked while it was read.
  const shown = () => state().shown === opId && !useChatsStore.getState().openingBotId
  const ready = await groups()
    .openReceipt(groupId, channelId, live, undefined, shown)
    .catch(() => false)
  if (!live()) return false
  if (!ready) {
    // Listed already, but not readable right now: its own viewport says why and tries again.
    if (!groups().groups.some((group) => group.groupId === groupId)) return false
    if (shown()) void groups().open(groupId)
  }
  const item = find(opId)!
  const { scope, request } = item
  // A discovery can have listed it as a Group of another device, under an id of its own: the list says which stays.
  const twice = groups().groups.some((group) => group.discovered && group.groupId !== groupId && standsFor(item, group))
  const agentIds = groups().creation?.port.addsAgents ? request.agentIds : undefined
  const consent: AgentConsent | undefined = agentIds?.length ? { scope, opId, groupId, agentIds } : undefined
  // Saved before the creation is forgotten: a restart in between still asks.
  if (consent) write(consentKey(consent), consent)
  drop(opId)
  // Another one of the same name is still being set up: this Group is not that one.
  for (const { request: other, known } of state().items)
    if (known) patch(other.opId, { known: [...known, groupId] })
  if (twice) void groups().relist()
  if (consent) useGroupCreations.setState({ consents: [...state().consents, consent] })
  else offerInvite(groupId)
  return true
}

/** The last place was taken meanwhile, on another device for example: nothing of the Group stays, and a toast says why. */
function refuse(opId: string) {
  const { name } = find(opId)!.request
  const back = state().shown === opId ? cameFrom : undefined
  drop(opId)
  useGroupCreations.setState({ refusals: state().refusals + 1 })
  showToast({ message: `Group limit reached. “${name}” was not created.`, tone: 'attention', key: 'group-limit' })
  if (!back || useChatsStore.getState().openingBotId) return
  if (back.botId) useChatsStore.setState({ activeBotId: back.botId })
  else if (back.target && groups().groups.some((group) => group.groupId === back.target!.groupId))
    void groups().open(back.target.groupId, back.target.channelId)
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

// Whether the Groups held now come from a list read in full. One not read yet, or read in part, can lack a Group that
// was there all along. While it is read again the last full one still tells.
let listedInFull = false
const snapshot = (): Pick<PendingGroup, 'known'> =>
  listedInFull ? { known: groups().groups.map((group) => group.groupId) } : {}

/** The operation a retry uses. The same for every window that retries this one, so together they make one Group. */
const nextId = (opId: string) =>
  BigInt.asUintN(128, BigInt('0x' + opId) + 1n).toString(16).padStart(32, '0')

function renew(opId: string) {
  const item = find(opId)
  if (!item) return
  const next: PendingGroup = {
    request: { ...item.request, opId: nextId(opId) },
    scope: item.scope,
    at: item.at,
    ...(item.host ? { host: item.host } : {}),
    ...snapshot()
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
    ...snapshot()
  }
  save(item)
  useGroupCreations.setState({ items: [...state().items, item] })
  const opened = openPendingGroup(request.opId).finally(() => opening.delete(request.opId))
  opening.set(request.opId, opened)
  void follow(request.opId, true)
}

// What a pending Group's viewport took the place of: shown again if the Group is refused.
let cameFrom: { target: { groupId: string; channelId: string } | null; botId: string | null } | undefined
export async function openPendingGroup(opId: string) {
  beginChoice()
  const current = captureChatSelection()
  if (!(await confirmNavigation()) || !current() || !find(opId)) return
  const app = useAppStore.getState()
  app.setChatsSidebarSectionCollapsed('groups', false)
  app.setSidebarMode('chats')
  if (!state().shown) cameFrom = { target: groups().target, botId: useChatsStore.getState().activeBotId }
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
  // Asked until it is answered. The create is never sent again meanwhile: it would make what was just cancelled.
  for (;;) {
    const since = words
    // Without the helper another adapter answers, and knows nothing of this one: `sync` goes on when it is back.
    if (!reachable(find(opId))) return
    const answer = await groups().creation!.port['groups.cancel']({ operationId: opId }).catch(() => undefined)
    if (runs.get(opId) !== run) return
    if (answer?.state === 'cancelled') return drop(opId)
    if (answer?.state === 'active') break
    await wordAfter(since)
    if (runs.get(opId) !== run) return
  }
  // It was made first: it opens like any other.
  patch(opId, { cancelling: undefined })
  void follow(opId, false)
}

function endConsent(consent: AgentConsent) {
  const { opId, groupId } = consent
  erase(consentKey(consent))
  useGroupCreations.setState({ consents: state().consents.filter((other) => other.opId !== opId) })
  offerInvite(groupId)
}
export function declineAgents(consent: AgentConsent) {
  if (!consent.busy) endConsent(consent)
}
export async function addAgents(consent: AgentConsent) {
  const { creation } = groups()
  const { opId } = consent
  const waiting = () => state().consents.find((other) => other.opId === opId)
  if (!creation || !waiting() || waiting()!.busy) return
  const mark = (change: Partial<AgentConsent>) =>
    useGroupCreations.setState({
      consents: state().consents.map((other) => (other.opId === opId ? { ...other, ...change } : other))
    })
  // Decided: never asked again after a restart, even one before the answer is here.
  erase(consentKey(consent))
  mark({ busy: true, error: undefined })
  const result = await bounded(
    creation.port['groups.confirm']({ operationId: opId, decision: 'add_agents' })
  ).catch(() => undefined)
  if (!waiting()) return
  if (result?.state !== 'ready')
    return mark({ busy: undefined, error: 'Your Group is ready. Could not add agents.' })
  // The agents are in. A slow refresh must not ask for them again.
  await bounded(groups().refresh()).catch(() => undefined)
  if (waiting()) endConsent(consent)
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
    useGroupCreations.setState({
      ...empty,
      items: savedItems(creation.scope),
      consents: savedConsents(creation.scope)
    })
  }
  for (const { request, error, cancelling } of state().items)
    if (!reachable(find(request.opId))) continue
    else if (cancelling) void cancelGroup(request.opId)
    else if (!error) void follow(request.opId, false)
  const waiting = afterSignIn
  if (waiting && !creation.away && waiting.profile === profile && creation.port.signedIn !== false) {
    afterSignIn = undefined
    useChatsStore.setState({ newChatOpen: false })
    // Its own operation: the dialog that closes now cancels the one it had prepared.
    startGroup({ ...waiting.request, opId: newId(), displayName: creation.port.displayName })
  }
}
useGroupsStore.subscribe((next, previous) => {
  // Connected again: its list is still to come.
  if (next.creation !== previous.creation && !next.groups.length) listedInFull = false
  else if (previous.refreshing && !next.refreshing) listedInFull = !next.listError
  if (next.creation !== previous.creation || next.profile !== previous.profile) sync()
  if (next.words !== previous.words || (previous.refreshing && !next.refreshing) || (next.connected && !previous.connected) || (next.online && !previous.online)) word()
  // The list that was being read when it was started is here.
  if (previous.refreshing && !next.refreshing && listedInFull)
    for (const { request, known } of state().items)
      if (!known) patch(request.opId, { known: next.groups.map((group) => group.groupId) })
  if (next.target && next.target !== previous.target && state().shown) useGroupCreations.setState({ shown: null })
})
useChatsStore.subscribe((next, previous) => {
  if (next.activeBotId && next.activeBotId !== previous.activeBotId && state().shown) useGroupCreations.setState({ shown: null })
})
if (typeof window !== 'undefined') {
  window.addEventListener?.('focus', word)
  window.addEventListener?.('online', word)
}
// Another window tried this failed one again, or removed it: trying it here too would make a second Group.
if (typeof window !== 'undefined') window.addEventListener?.('storage', ({ key, newValue }) => {
  if (newValue !== null) return
  const item = state().items.find((other) => keyOf(other) === key)
  if (item?.error) drop(item.request.opId)
  // Answered in the other window.
  const answered = state().consents.find((other) => consentKey(other) === key && !other.busy && !other.error)
  if (answered) useGroupCreations.setState({ consents: state().consents.filter((other) => other !== answered) })
})
sync()
