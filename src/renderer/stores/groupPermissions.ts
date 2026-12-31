import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import {
  GROUP_PERMISSION_METHODS,
  type ApprovalCard,
  type BotRights,
  type BotRightsChange,
  type GroupPermissionCalls,
  type GroupPermissionEvent,
  type GroupPermissionMethod,
  type GroupRoles,
  type PendingAgreement,
  type PhoneBotReview,
  type PrivateConversation,
  type RightHolder
} from '../../shared/groupPermissions'
import { settled, useGroupsStore } from './groupsStore'
import type { GroupSummary } from '../../shared/groups'

/**
 * What the service says of who can ask and who can read, for the windows. It is asked for what is on screen, kept until
 * word that it changed, and dropped with the access or the account it was read under. Nothing here is worked out.
 */

type Input<M extends GroupPermissionMethod> = GroupPermissionCalls[M][0]
type Output<M extends GroupPermissionMethod> = GroupPermissionCalls[M][1]
export type PermissionCall = <M extends GroupPermissionMethod>(method: M, input: Input<M>) => Promise<Output<M>>

/**
 * `failed`: the last read did, by its code. What was read before then no longer counts as current. `behind`: who can read,
 * or what works, may have changed since, and the newer answer is not here yet.
 */
export type PermissionRead<M extends GroupPermissionMethod> = { value?: Output<M>; failed?: string; behind?: true }

type Entry = PermissionRead<GroupPermissionMethod> & { method: GroupPermissionMethod; input: Record<string, unknown> }
export type PendingRightsStatus = 'saving' | 'failed' | 'conflict' | 'unknown' | 'refused'
export type RightsConflictKind = 'rights' | 'roles' | 'tool'
/**
 * Display-only state for a bot rights save syncing in the background. Nothing here is written to `entries` or grants any
 * access locally; authoritative state comes only from a server answer or read.
 */
export type PendingRightsSave = {
  groupId: string
  botId: string
  seq: number
  status: PendingRightsStatus
  base?: BotRights
  change?: Omit<BotRightsChange, 'groupId'>
  sent?: Omit<BotRightsChange, 'groupId'> & { expectedVersion: number }
  optimistic?: BotRights
  server?: BotRights
  code?: string
  conflictKind?: RightsConflictKind
  changedRoleNames?: string[]
  reconciled?: boolean
}

type State = {
  /** What this profile's service has at all. Empty: an older one, or none is connected. */
  offered: ReadonlySet<string>
  entries: ReadonlyMap<string, Entry>
  /** Pending optimistic bot-rights saves by `[groupId, botId]`. Display only. */
  pendingRights: ReadonlyMap<string, PendingRightsSave>
  /** Grows when something was let go that is asked again as soon as its place may ask (`useGroupRead`, `when`). */
  turn: number
  /** The open Group and channel for which one of the requests that go first failed. The other Groups wait for it no longer. */
  failed?: object
}
export const useGroupPermissions = create<State>(() => ({ offered: new Set(), entries: new Map(), pendingRights: new Map(), turn: 0 }))

const get = useGroupPermissions.getState
const set = useGroupPermissions.setState
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code
const keyOf = (method: string, input: object) => JSON.stringify([method, Object.entries(input).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))])

let link: PermissionCall | undefined
/** Changes when nothing read before counts any more: another account, connection or service. */
let era = 0
/** How many places on screen show an entry. The others are read again when they are next needed. */
const shown = new Map<string, number>()
/** How many of those places may ask now (`useGroupRead`, `when`). While none may, what is to be asked is owed. */
const asking = new Map<string, number>()
const owed = new Set<string>()
const tally = (places: Map<string, number>, key: string, by: 1 | -1) => {
  const now = (places.get(key) ?? 0) + by
  if (now) places.set(key, now)
  else places.delete(key)
}
/** The newest question for each entry: an older answer is not shown over a newer one. */
const asks = new Map<string, number>()
/** Being asked now, by its question. The Groups client takes few requests at a time: one is enough for all places. */
const underway = new Map<string, number>()
/** What failed in a way that passes is asked again by itself, with growing pauses: how often it did in a row, and the wait. */
const retries = new Map<string, { failures: number; timer: ReturnType<typeof setTimeout> }>()
const RETRY_MS = [2000, 5000, 15_000, 30_000, 60_000]
const forgetRetry = (key: string) => {
  clearTimeout(retries.get(key)?.timer)
  retries.delete(key)
}
/**
 * Changes whose answer never came, by what they change. The same change sent again keeps its `opId`, also over another
 * connection: a lost one is how most answers get lost. Only another account ends them.
 */
const unanswered = new Map<string, { opId: string; same: string }>()
/** Grows, by Group, when what this person may see there may have ended. */
const ends = new Map<string, number>()
const ended = (groupId: string) => ends.set(groupId, (ends.get(groupId) ?? 0) + 1)
/** Asked again later: whether the account, the connection and the access to this Group are still those of now. */
export function sameAccess(groupId?: string): () => boolean {
  const now = () => era + ':' + (groupId === undefined ? '' : (ends.get(groupId) ?? 0))
  const since = now()
  return () => since === now()
}
/** Answers to a change that came after that, or after another account or connection. They are never shown. */
const late = new WeakSet<object>()
let count = 0

/**
 * What this window can't do without: its Groups, their details and their messages. The Groups client takes few requests
 * at a time, and one it refuses has every window read again. So nothing here takes a place while one of those is on its way.
 */
let ahead: { requests: number; reading?: { key: string }; audience: (() => void)[]; waiting: (() => void)[] } = { requests: 0, audience: [], waiting: [] }
const room = (now: typeof ahead) => {
  // Each looks for itself whether it may go now.
  for (const go of [...now.audience.splice(0), ...now.waiting.splice(0)]) go()
}
export function goesFirst<T>(request: Promise<T>): Promise<T> {
  const now = ahead
  now.requests++
  const over = () => {
    now.requests--
    room(now)
  }
  request.then(over, () => {
    const { target } = useGroupsStore.getState()
    if (now === ahead && target && get().failed !== target) set({ failed: target })
    over()
  })
  return request
}

export const permissionCall: PermissionCall = (method, input) => {
  if (!link || !get().offered.has(method)) return Promise.reject(unavailable())
  return link(method, input)
}
const unavailable = () => Object.assign(new Error(), { code: 'unavailable' })

/** Connects this window to a profile's service, or to none. Everything read through another one is gone. */
export function linkPermissions(call: PermissionCall | undefined, offered: readonly string[] = []) {
  if (!call) forgetAccount()
  link = call
  const known = new Set<string>(GROUP_PERMISSION_METHODS)
  set({ offered: new Set(call ? offered.filter((m) => known.has(m)) : []) })
  resetPermissions()
}

/** The Groups that offered private conversations to this person since they signed in here. */
const hadPrivate = new Set<string>()

/** Somebody else is signed in, or this profile was left: nothing the person before wrote or opened is anybody's now. */
export function forgetAccount() {
  hadPrivate.clear()
  unanswered.clear()
  offices.clear()
  clearPendingRights(() => true)
  for (const listener of listeners) listener({ account: true })
}

/** The account or the connection changed: what was read may be somebody else's, or old. */
export function resetPermissions() {
  era++
  // What was on its way for the profile, account or connection before holds nobody up, also if it never ends.
  const before = ahead
  ahead = { requests: 0, audience: [], waiting: [] }
  room(before)
  underway.clear()
  owed.clear()
  clearPendingRights(() => true)
  for (const key of [...retries.keys()]) forgetRetry(key)
  for (const listener of listeners) listener({})
  set({ entries: new Map(), failed: undefined })
  // What is on screen asks as whoever this is now.
  readShown(() => true)
}

/** Access to a Group or a channel was lost: nothing of it stays, and an answer on its way does not come back in. */
export function forgetPermissions(groupId?: string, channelId?: string) {
  if (groupId === undefined) return resetPermissions()
  const gone = (e: Pick<Entry, 'input'>) => e.input.groupId === groupId && (channelId === undefined || e.input.channelId === undefined || e.input.channelId === channelId)
  ended(groupId)
  if (channelId === undefined) clearPendingRights((g) => g === groupId)
  for (const listener of listeners) listener({ groupId })
  // Cards are of every Group: what is left of them is read again.
  letGo((e) => gone(e) || e.method === 'groups.approvals.list' || e.method === FROM_PHONE)
  // If it was only for a moment, the answer says so. If not, it is a refusal.
  readShown((e) => gone(e) || e.method === 'groups.approvals.list' || e.method === FROM_PHONE)
}

const ABOUT: Record<GroupPermissionEvent['what'], readonly GroupPermissionMethod[]> = {
  audience: ['groups.audience', 'groups.private.preview', 'groups.private.list', 'groups.approvals.list'],
  private: ['groups.private.list', 'groups.private.open', 'groups.private.drafts.list'],
  requests: ['groups.requests.list'],
  roles: ['groups.roles.list', 'groups.rights.read', 'groups.personal.list', 'groups.private.preview', 'groups.approvals.list'],
  rights: ['groups.rights.read', 'groups.personal.list', 'groups.tools.list', 'groups.features', 'groups.requests.list', 'groups.approvals.list'],
  approvals: ['groups.approvals.list', 'groups.requests.list'],
  phone: ['groups.phone.review.list', 'groups.features']
}
/**
 * What waits for this person from their phone is of every Group. It goes with access to any of them, or with a lost watch:
 * a yes is given only to what the service hands over again.
 */
const FROM_PHONE = 'groups.phone.review.list'
const PHONE_REVIEW = [FROM_PHONE, 'groups.phone.review.confirm', 'groups.phone.review.end'] as const
/** Words that were read stay while the service can't be reached. Who may read them does not: that is asked again. */
const KEPT = new Set<GroupPermissionMethod>(['groups.private.list', 'groups.private.open', 'groups.approvals.list'])

type Forgotten = { groupId?: string; account?: true }
const listeners = new Set<(what: Forgotten) => void>()
/** What was read of a Group (of all without one) may not be shown any more. `account`: the person before is gone too. */
export function onPermissionsForgotten(listener: (what: Forgotten) => void) {
  listeners.add(listener)
}

/** The service says that something changed: it is read again where it is on screen, and forgotten elsewhere. */
export function permissionsChanged({ groupId, what }: Pick<GroupPermissionEvent, 'groupId' | 'what'>) {
  const methods = new Set<string>(ABOUT[what])
  if (what === 'audience') readersChanged(groupId)
  if (what === 'rights') accessChanged(groupId)
  // The service offers these only while something from a phone waits, which is mostly after this window connected. Its word
  // that there is something is the offer. What it doesn't have after all, it refuses.
  if (what === 'phone' && link && !get().offered.has(FROM_PHONE)) set((s) => ({ offered: new Set([...s.offered, ...PHONE_REVIEW]) }))
  refreshPermissions((e) => methods.has(e.method) && (e.input.groupId === undefined || e.input.groupId === groupId))
}
/**
 * The people and bots changed. `away`: the watch was gone, so nobody told what came meanwhile, and what was read before
 * is not shown until it was read again.
 */
export function permissionsMissed(groupId: string, away = false) {
  const about = (e: Pick<Entry, 'input'>) => e.input.groupId === undefined || e.input.groupId === groupId
  // Who can read is not said again before it was asked again. What works in a Group does not change with its people.
  const old = (e: Pick<Entry, 'method' | 'input'>) => about(e) && (away ? !KEPT.has(e.method) : e.method === 'groups.audience')
  if (away) ended(groupId)
  letGo(old)
  readersChanged(groupId)
  set((s) => ({ turn: s.turn + 1 }))
  refreshPermissions((e) => about(e) && !old(e) && e.method !== 'groups.features')
}
/** The private conversations stay on screen while they are read again. The readers named with them don't count until then. */
function readersChanged(groupId: string) {
  const key = keyOf('groups.private.list', { groupId })
  const entry = get().entries.get(key)
  if (entry) set((s) => ({ entries: new Map(s.entries).set(key, { ...entry, behind: true }) }))
}
/**
 * What this person may do or read in a Group may have ended. Everything private that was read there goes at once, also
 * what is on its way, and comes back only with a newer answer. What works there is not offered on the old word either.
 */
function accessChanged(groupId: string) {
  const inside = (e: Pick<Entry, 'method' | 'input'>) => (e.input.groupId === groupId && e.method.startsWith('groups.private.')) || e.method === FROM_PHONE
  ended(groupId)
  letGo(inside)
  const entries = new Map(get().entries)
  let marked = false
  for (const [key, entry] of entries) {
    if (entry.input.groupId !== groupId) continue
    if (key === keyOf('groups.features', { groupId }) || entry.method === 'groups.rights.read') {
      entries.set(key, { ...entry, behind: true })
      marked = true
    }
  }
  if (marked) set({ entries })
  readShown(inside)
}
/** Who this person was in each Group when it was last on screen. */
const offices = new Map<string, Pick<GroupSummary, 'myMemberId' | 'role'>>()
/**
 * No longer its owner or an admin, or here anew: who can use its bots is not theirs to see. It goes before the window draws
 * again, and doesn't wait for the answer that says so.
 */
useGroupsStore.subscribe(({ view }) => {
  if (!view) return
  const { groupId, myMemberId, role } = view.group
  const before = offices.get(groupId)
  if (before?.myMemberId === myMemberId && before.role === role) return
  offices.set(groupId, { myMemberId, role })
  if (!before || (before.myMemberId === myMemberId && (before.role === 'member' || role === 'owner'))) return
  ended(groupId)
  clearPendingRights((g) => g === groupId)
  const theirs = (e: Pick<Entry, 'method' | 'input'>) => e.input.groupId === groupId && (e.method === 'groups.rights.read' || e.method === 'groups.receipts.list') || e.method === FROM_PHONE
  letGo(theirs)
  readShown(theirs)
})
function refreshPermissions(about: (entry: Pick<Entry, 'method' | 'input'>) => boolean) {
  letGo((entry, key) => about(entry) && !shown.has(key))
  readShown(about)
}
/** Forgets what was read, and what is being read: that answer is from before too, and nobody waits for it any more. */
function letGo(about: (entry: Pick<Entry, 'method' | 'input'>, key: string) => boolean) {
  const entries = new Map(get().entries)
  for (const key of new Set([...entries.keys(), ...underway.keys()])) {
    if (!about(asked(key), key)) continue
    entries.delete(key)
    underway.delete(key)
    forgetRetry(key)
    asks.set(key, ++count)
  }
  set({ entries })
}
const asked = (key: string): Pick<Entry, 'method' | 'input'> => {
  const [method, pairs] = JSON.parse(key) as [GroupPermissionMethod, [string, unknown][]]
  return { method, input: Object.fromEntries(pairs) }
}
function readShown(about: (entry: Pick<Entry, 'method' | 'input'>) => boolean) {
  for (const key of shown.keys()) {
    const entry = asked(key)
    if (about(entry)) void read(key, entry)
  }
}

async function read(key: string, { method, input }: Pick<Entry, 'method' | 'input'>) {
  if (!link || !get().offered.has(method)) return
  if (!asking.has(key)) return void owed.add(key)
  owed.delete(key)
  const ask = ++count
  const since = era
  asks.set(key, ask)
  underway.set(key, ask)
  clearTimeout(retries.get(key)?.timer)
  const current = () => since === era && asks.get(key) === ask
  const put = (next: PermissionRead<GroupPermissionMethod>) => set((s) => ({ entries: new Map(s.entries).set(key, { method, input, ...next }) }))
  const mine = { key }
  let place: typeof ahead | undefined
  try {
    // Who can read the channel is asked before what else its messages were waited for with, whichever place asks first.
    const line = method === 'groups.audience' ? 'audience' : 'waiting'
    if (line === 'waiting') await Promise.resolve()
    const free = () => !ahead.reading || ahead.reading.key === key
    // One question at a time, too, and who can read beside it. A newer one does not wait for the answer it replaces.
    while (current() && (ahead.requests || (line === 'waiting' && !free()))) await new Promise<void>((resolve) => ahead[line].push(resolve))
    if (!current()) return
    // No place may ask any more: it was covered, or closed, while this waited.
    if (!asking.has(key)) {
      if (method === 'groups.rights.read') letGo((_, one) => one === key)
      return void owed.add(key)
    }
    if (free()) {
      place = ahead
      place.reading = mine
    }
    const value = await link(method, input as never)
    if (!current()) return
    forgetRetry(key)
    if (method === 'groups.features') notePrivate(input.groupId as string, value as Output<'groups.features'>)
    if (method === 'groups.rights.read' && !(value as BotRights).canEdit) {
      dropPendingOnLoss(input.groupId as string, input.botId as string, 'access_denied')
    }
    put({ value })
  } catch (error) {
    if (!current()) return
    const failed = codeOf(error) ?? 'unavailable'
    if (method === 'groups.rights.read' && ACCESS_REFUSALS.has(failed)) {
      dropPendingOnLoss(input.groupId as string, input.botId as string, failed)
    }
    // What was read before is not shown as if it still held: who can read may just have changed.
    const value = KEPT.has(method) && !isRefusal(failed) ? get().entries.get(key)?.value : undefined
    put({ value, failed })
    if (isRefusal(failed)) return forgetRetry(key)
    const failures = (retries.get(key)?.failures ?? 0) + 1
    // What nobody sees by then is let go, and asked for when it is shown again.
    const again = () => (shown.has(key) ? void read(key, { method, input }) : letGo((_, one) => one === key))
    retries.set(key, { failures, timer: setTimeout(again, RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]) })
  } finally {
    if (place?.reading === mine) {
      place.reading = undefined
      room(place)
    }
    if (underway.get(key) === ask) underway.delete(key)
  }
}

/**
 * A read that stays current while it is shown. Without an `input`, or where it is not offered, it is empty. `when`: asked
 * for only while this is true. What was read before stays, and what changed meanwhile is asked once, then.
 */
export function useGroupRead<M extends GroupPermissionMethod>(method: M, input: Input<M> | undefined, when = true, fresh = false): PermissionRead<M> & { reload(): void } {
  const offered = useGroupPermissions((s) => s.offered.has(method))
  const key = input && offered ? keyOf(method, input) : ''
  const entry = useGroupPermissions((s) => (key ? s.entries.get(key) : undefined)) as PermissionRead<M> | undefined
  const turn = useGroupPermissions((s) => s.turn)
  const ask = useCallback(() => {
    if (!key) return
    const [, pairs] = JSON.parse(key) as [string, [string, unknown][]]
    void read(key, { method, input: Object.fromEntries(pairs) })
  }, [key, method])
  useEffect(() => {
    if (!key) return
    const wasShown = shown.has(key)
    tally(shown, key, 1)
    if (when) tally(asking, key, 1)
    if (when && (owed.has(key) || (!underway.has(key) && (!get().entries.has(key) || (fresh && !wasShown))))) ask()
    return () => {
      tally(shown, key, -1)
      if (when) tally(asking, key, -1)
    }
  }, [key, ask, when, turn, fresh])
  return { value: entry?.value, failed: entry?.failed, behind: entry?.behind, reload: ask }
}

const never = () => () => {}
/**
 * The messages come first. True once those of the channel on screen, as its Group is now, are there, or where none are shown:
 * in its settings. Until then nobody asks what works there, or in another Group (`groupId`, none for what is of all).
 * Nobody waits where none is open, and the others not for one that can't be read now.
 */
export function useMessagesIn(groupId: string | undefined): boolean {
  const chat = useGroupsStore((s) => s.chat)
  const settings = useGroupsStore((s) => s.panel === 'group')
  const open = useGroupsStore((s) => (s.target ?? s.view?.group)?.groupId)
  const target = useGroupsStore((s) => s.target)
  const unread = useGroupsStore((s) => !!s.channelError)
  const failed = useGroupPermissions((s) => !!target && s.failed === target)
  const channel = useGroupsStore((s) => (s.target ? s.target.channelId : s.view?.channel.channelId))
  const there = useSyncExternalStore(chat?.store.subscribe ?? never, () => {
    if (!chat) return true
    const { read, told } = chat.store.getState()
    // Those of the channel before it do for one whose own can't be read.
    return !!read && read.group.groupId === open && (read.channel.channelId === channel || unread || failed) && !(told?.groupId === open && BigInt(told.revision) > BigInt(read.group.revision))
  })
  return there || settings || open === undefined || (open !== groupId && (unread || failed))
}

/** Reads that show nothing private and keep an open dialog, with what is being written in it, while the word on it is renewed. */
const STILL = new Set<GroupPermissionMethod>(['groups.audience', 'groups.roles.list', 'groups.rights.read'])
/**
 * What works in this Group now. A service that does not say it for each Group is trusted only with telling who can read
 * a channel: nothing private is ever offered on a guess.
 */
export function useOffered(groupId: string | undefined, when = true): (method: GroupPermissionMethod) => boolean {
  const offered = useGroupPermissions((s) => s.offered)
  const { value, behind } = useGroupRead('groups.features', groupId === undefined ? undefined : { groupId }, useMessagesIn(groupId) && when)
  return useCallback(
    (method) => {
      if (!offered.has(method) || (behind && !STILL.has(method))) return false
      return offered.has('groups.features') ? !!value?.methods.includes(method) : method === 'groups.audience'
    },
    [offered, value, behind]
  )
}

/**
 * It worked here, and with every change of the Group it is asked whether it still does. Meanwhile it is not offered
 * (`useOffered`), but its button keeps its place, so that none blinks because somebody has a new picture.
 */
export function useAskedAgain(groupId: string, method: GroupPermissionMethod): boolean {
  const { value, behind } = useGroupRead('groups.features', { groupId }, useMessagesIn(groupId))
  return !!behind && !!value?.methods.includes(method)
}

const PRIVATE: GroupPermissionMethod = 'groups.private.list'
function notePrivate(groupId: string, features: Output<'groups.features'>) {
  if (features.private ?? features.methods.includes(PRIVATE)) hadPrivate.add(groupId)
  else if (features.private === false) hadPrivate.delete(groupId)
}
/**
 * Whether this Group has private conversations at all, which is not whether they work now (`useOffered`): one whose
 * connection is lost still has them. What can't be known is said as such, never as a no.
 */
export function usePrivateHere(groupId: string): 'yes' | 'no' | 'unknown' {
  const { value } = useGroupRead('groups.features', { groupId }, useMessagesIn(groupId))
  if (value?.private !== undefined) return value.private ? 'yes' : 'no'
  if (value?.methods.includes(PRIVATE) || hadPrivate.has(groupId)) return 'yes'
  return 'unknown'
}

/** `unknown`: no clear answer came. The same change sent again finishes it, and never does it twice. */
export type Changed<M extends GroupPermissionMethod> = { done: Output<M> } | { refused: string } | { unknown: true }

/**
 * Sends one change. `about` names what it changes: until that change is answered, the same one sent again keeps its ID,
 * and a different one gets its own.
 */
export async function changePermissions<M extends GroupPermissionMethod>(
  method: M,
  about: string,
  input: Omit<Input<M>, 'opId'>
): Promise<Changed<M>> {
  const slot = JSON.stringify([method, about])
  const same = JSON.stringify(input)
  const before = unanswered.get(slot)
  const opId = before?.same === same ? before.opId : crypto.randomUUID().replaceAll('-', '')
  const { groupId } = input as { groupId?: string }
  const still = sameAccess(groupId)
  /** Still the last one about this, and of this account. */
  const mine = () => unanswered.get(slot)?.opId === opId
  unanswered.set(slot, { opId, same })
  try {
    const done = await permissionCall(method, { ...input, opId } as never)
    if (mine()) unanswered.delete(slot)
    if (!still()) late.add(done)
    return { done }
  } catch (error) {
    const code = codeOf(error)
    // This time nothing was sent. A try before it may have been, and is still finished under its own ID.
    if (code === 'not_confirmed') {
      if (mine()) {
        if (before) unanswered.set(slot, before)
        else unanswered.delete(slot)
      }
      return { refused: code }
    }
    if (!isRefusal(code)) return { unknown: true }
    if (mine()) unanswered.delete(slot)
    return { refused: code! }
  }
}
/** What was sent `about` this and never answered, exactly as it was sent: the place to finish it may have been closed meanwhile. */
export function leftOpen<M extends GroupPermissionMethod>(method: M, about: Partial<Input<M>>): Omit<Input<M>, 'opId'> | undefined {
  if (method === 'groups.rights.save') {
    const { groupId, botId } = about as { groupId?: string; botId?: string }
    if (groupId !== undefined && botId !== undefined && get().pendingRights.get(rightsKey(groupId, botId))?.status === 'saving') {
      return undefined
    }
  }
  for (const [slot, { same }] of unanswered) {
    if (JSON.parse(slot)[0] !== method) continue
    const input = JSON.parse(same) as Input<M>
    if (Object.entries(about).every(([key, value]) => input[key as keyof Input<M>] === value)) return input
  }
  return undefined
}
const SETTLED = new Set(['readers_changed', 'readers_not_ready', 'not_available', 'approval_void', 'expired', 'not_found', 'update_required'])
/**
 * The service said what became of it. Anything else (a timeout, a lost connection) leaves it unknown, and so does
 * `cannot_check`: the service also says it of a change that went through and could then not be confirmed.
 */
export const isRefusal = (code: string | undefined) => settled(code) || SETTLED.has(code ?? '')

/**
 * Shows what a change answered with, at once: the word that it changed may come later. False: it came too late to be shown
 * (`late`), and is asked for again where it is on screen.
 */
export function showPermission<M extends GroupPermissionMethod>(method: M, input: Input<M>, value: Output<M>): boolean {
  const key = keyOf(method, input)
  if (late.has(value)) {
    letGo((_, one) => one === key)
    readShown((e) => keyOf(e.method, e.input) === key)
    return false
  }
  asks.set(key, ++count)
  set((s) => ({ entries: new Map(s.entries).set(key, { method, input, value }) }))
  return true
}

/**
 * The private conversations of one channel, or of all of a Group's. One read serves every place that shows some of them.
 * `on`: where they are offered.
 */
export function usePrivateList(groupId: string | undefined, channelId: string | undefined, on: boolean) {
  const { value, failed, behind } = useGroupRead('groups.private.list', on && groupId !== undefined ? { groupId } : undefined)
  const conversations = useMemo(
    () => (channelId === undefined ? value?.conversations : value?.conversations.filter((c) => c.channelId === channelId)),
    [value, channelId]
  )
  return { conversations, failed, behind }
}

const NO_CARDS: ApprovalCard[] = []
const NO_AGREEMENTS: PendingAgreement[] = []
const ALL = {}
/**
 * The cards that wait for this person, as the owner of a bot. The service gives them to nobody else. They are of every
 * Group and take long to read, so the messages of the one being opened come first.
 */
export function useApprovals() {
  const { value } = useGroupRead('groups.approvals.list', ALL, useMessagesIn(undefined))
  return { cards: value?.cards ?? NO_CARDS, agreements: value?.agreements ?? NO_AGREEMENTS }
}
const NO_REVIEWS: PhoneBotReview[] = []
/** The bots this person asked for on their phone that still wait for a yes on this computer. */
export function useFromPhone() {
  const { value } = useGroupRead(FROM_PHONE, ALL)
  return useMemo(() => value?.requests.filter((r) => r.now.state === 'confirm_on_computer') ?? NO_REVIEWS, [value])
}
/** `replaces`: the card this one was made from. A revised card has an ID of its own, and the one before it is void. */
export function showCard(card: ApprovalCard, replaces?: string) {
  if (late.has(card)) return readShown((e) => e.method === 'groups.approvals.list')
  const now = get().entries.get(keyOf('groups.approvals.list', ALL))?.value as Output<'groups.approvals.list'> | undefined
  if (!now) return
  const others = now.cards.filter((c) => c.approvalId !== card.approvalId && c.approvalId !== replaces)
  showPermission('groups.approvals.list', ALL, { ...now, cards: [...others, card] })
}
/** One that was just started, in the list that is held: it is there before the list was read again. */
export function showConversation(conversation: PrivateConversation) {
  const key = keyOf('groups.private.list', { groupId: conversation.groupId })
  const entry = get().entries.get(key)
  const now = entry?.value as Output<'groups.private.list'> | undefined
  if (!entry || !now) return
  const others = now.conversations.filter((c) => c.conversationId !== conversation.conversationId)
  asks.set(key, ++count)
  // Whether the names in it still hold is not known any better than before.
  set((s) => ({ entries: new Map(s.entries).set(key, { ...entry, value: { ...now, conversations: [...others, conversation] } }) }))
}

// ——— Optimistic bot-rights saves ———

const ACCESS_REFUSALS = new Set(['access_denied', 'forbidden', 'not_available', 'not_found', 'update_required'])
const isStaleError = (code: string | undefined) => code === 'stale_revision' || code === 'revision_conflict'
const rightsKey = (groupId: string, botId: string) => JSON.stringify([groupId, botId])
const rightsSeq = new Map<string, number>()
const rightsDrains = new Map<string, { token: number; job: RightsSaveJob }>()
let drainToken = 0
type RightsSaveJob = {
  groupId: string
  botId: string
  seq: number
  era: number
  base: BotRights
  change: Omit<BotRightsChange, 'groupId'>
  optimistic: BotRights
  sent?: Omit<BotRightsChange, 'groupId'> & { expectedVersion: number }
  knownOwn?: BotRights[]
  reconciled?: boolean
}

/** Whether two BotRights snapshots say the same thing, ignoring Group revision and tool metadata. */
export function alikeBotRights(a: BotRights, b: BotRights): boolean {
  const said = ({ about, skills, abilities, privateAnswers }: BotRights) =>
    JSON.stringify([
      { about, skills, ...(privateAnswers ? { privateAnswers } : {}) },
      abilities.map(({ abilityId, version, to, alone, paused, scope }) => [
        abilityId, version, to, alone, paused, scope?.filter((s) => s.on).map((s) => s.id)
      ])
    ])
  return said(a) === said(b)
}

function toolsStillMatch(change: Omit<BotRightsChange, 'groupId'>, fresh: BotRights): boolean {
  for (const ab of change.abilities) {
    if (!ab.tools?.length) continue
    const scope = fresh.abilities.find((a) => a.abilityId === ab.abilityId)?.scope
    for (const tool of ab.tools) {
      const cur = scope?.find((s) => s.id === tool.id)?.tool
      if (!cur || cur.digest !== tool.digest || cur.changed) return false
    }
  }
  return true
}

const sameHolders = (a: readonly RightHolder[], b: readonly RightHolder[]) => {
  const norm = (list: readonly RightHolder[]) =>
    list.map((h) => (h.kind === 'everyone' ? 'everyone' : h.kind === 'role' ? 'role:' + h.roleId : 'person:' + h.memberId)).sort()
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b))
}

function rightsMatchesChange(fresh: BotRights, change: Omit<BotRightsChange, 'groupId'>): boolean {
  if (!fresh.canEdit || fresh.set === false) return false
  if ((fresh.personal ? fresh.about.trim() : fresh.about) !== (fresh.personal ? change.about.trim() : change.about)) return false
  const onSkills = fresh.skills.filter((s) => s.on).map((s) => s.id).sort()
  if (JSON.stringify(onSkills) !== JSON.stringify([...change.skills].sort())) return false
  if (change.privateAnswers !== undefined || fresh.privateAnswers !== undefined) {
    if (!sameHolders(fresh.privateAnswers ?? [], change.privateAnswers ?? [])) return false
  }
  if (fresh.abilities.length !== change.abilities.length) return false
  for (const target of change.abilities) {
    const cur = fresh.abilities.find((a) => a.abilityId === target.abilityId)
    if (!cur || cur.version !== target.version || cur.paused) return false
    if (!sameHolders(cur.to, target.to)) return false
    if (target.alone !== undefined && cur.alone !== target.alone) return false
    if (target.scope !== undefined) {
      const curScope = (cur.scope ?? []).filter((s) => s.on).map((s) => s.id).sort()
      if (JSON.stringify(curScope) !== JSON.stringify([...target.scope].sort())) return false
    }
    if (target.tools?.length) {
      for (const tool of target.tools) {
        const curTool = cur.scope?.find((s) => s.id === tool.id)?.tool
        if (!curTool || curTool.digest !== tool.digest || curTool.changed) return false
      }
    }
  }
  return true
}

const chosenRoleIds = (change: Omit<BotRightsChange, 'groupId'>): string[] => [
  ...new Set(
    [...change.abilities.flatMap((a) => a.to), ...(change.privateAnswers ?? [])].flatMap((h) => (h.kind === 'role' ? [h.roleId] : []))
  )
]

function setPendingRights(botKey: string, next: PendingRightsSave | undefined) {
  const pendingRights = new Map(get().pendingRights)
  if (next) pendingRights.set(botKey, next)
  else pendingRights.delete(botKey)
  set({ pendingRights })
}

function clearPendingRights(match: (groupId: string, botId: string) => boolean) {
  const pendingRights = new Map(get().pendingRights)
  let changed = false
  for (const key of [...new Set([...pendingRights.keys(), ...rightsDrains.keys()])]) {
    const [groupId, botId] = JSON.parse(key) as [string, string]
    if (!match(groupId, botId)) continue
    rightsDrains.delete(key)
    rightsSeq.set(key, (rightsSeq.get(key) ?? 0) + 1)
    if (pendingRights.delete(key)) changed = true
  }
  if (changed) set({ pendingRights })
}

function dropPendingOnLoss(groupId: string, botId: string, code: string) {
  const botKey = rightsKey(groupId, botId)
  const existing = get().pendingRights.get(botKey)
  rightsDrains.delete(botKey)
  rightsSeq.set(botKey, (rightsSeq.get(botKey) ?? 0) + 1)
  if (!existing || existing.status === 'refused') {
    if (existing) setPendingRights(botKey, undefined)
    return
  }
  // Drop all chosen holders/optimistic state immediately; keep only the notice code.
  setPendingRights(botKey, { groupId, botId, seq: rightsSeq.get(botKey)!, status: 'refused', code })
}

/** Pending optimistic save state for one bot in a Group (display only). */
export function usePendingBotRights(groupId: string, botId: string): PendingRightsSave | undefined {
  const botKey = rightsKey(groupId, botId)
  return useGroupPermissions((s) => s.pendingRights.get(botKey))
}

/** Drops any pending save or refusal notice for a bot and shows server state. */
export function discardPendingBotRights(groupId: string, botId: string) {
  const botKey = rightsKey(groupId, botId)
  rightsDrains.delete(botKey)
  rightsSeq.set(botKey, (rightsSeq.get(botKey) ?? 0) + 1)
  setPendingRights(botKey, undefined)
}

/** Caches a rights snapshot only when it is not marked late and not older than the cached version. */
function cacheRightsIfNewer(groupId: string, botId: string, value: BotRights, checkLate = true): boolean {
  const entryKey = keyOf('groups.rights.read', { groupId, botId })
  const cached = get().entries.get(entryKey)?.value as BotRights | undefined
  if (cached && value.version < cached.version) return false
  if (checkLate) return showPermission('groups.rights.read', { groupId, botId }, value)
  asks.set(entryKey, ++count)
  set((s) => ({ entries: new Map(s.entries).set(entryKey, { method: 'groups.rights.read', input: { groupId, botId }, value }) }))
  return true
}

/**
 * Starts an optimistic bot-rights save in the background. Callers close/settle immediately; this store reconciles
 * stale revisions, ignores late superseded answers, rolls back refusals, and keeps same-opId state for unknown answers.
 */
export function saveBotRights(input: {
  groupId: string
  botId: string
  base: BotRights
  change: Omit<BotRightsChange, 'groupId'>
  optimistic: BotRights
  sent?: Omit<BotRightsChange, 'groupId'> & { expectedVersion: number }
}) {
  const { groupId, botId, base, change, optimistic, sent } = input
  const botKey = rightsKey(groupId, botId)
  const jobEra = era
  const prior = rightsDrains.get(botKey)?.job
  const knownOwn = prior && prior.era === jobEra ? [...(prior.knownOwn ?? []), prior.optimistic] : undefined
  const seq = (rightsSeq.get(botKey) ?? 0) + 1
  rightsSeq.set(botKey, seq)
  setPendingRights(botKey, { groupId, botId, seq, status: 'saving', base, change, optimistic, ...(sent ? { sent } : {}) })
  const job: RightsSaveJob = {
    groupId, botId, seq, era: jobEra, base, change, optimistic,
    ...(sent ? { sent } : {}),
    ...(knownOwn ? { knownOwn } : {})
  }
  // Supersede any in-flight/stuck drain immediately so a hung call never blocks a newer edit.
  void drainRightsQueue(botKey, job)
}

async function drainRightsQueue(botKey: string, job: RightsSaveJob) {
  const mine = ++drainToken
  rightsDrains.set(botKey, { token: mine, job })
  const active = () => era === job.era && rightsDrains.get(botKey)?.token === mine
  try {
    await executeRightsSave(botKey, job, active)
  } finally {
    if (rightsDrains.get(botKey)?.token === mine) rightsDrains.delete(botKey)
  }
}

async function readFreshRights(groupId: string, botId: string): Promise<{ ok: BotRights } | { failed: string }> {
  try {
    return { ok: await permissionCall('groups.rights.read', { groupId, botId }) }
  } catch (error) {
    return { failed: codeOf(error) ?? 'unavailable' }
  }
}

async function readFreshRoles(groupId: string): Promise<{ ok: GroupRoles } | { failed: string }> {
  try {
    return { ok: await permissionCall('groups.roles.list', { groupId }) }
  } catch (error) {
    return { failed: codeOf(error) ?? 'unavailable' }
  }
}

async function executeRightsSave(botKey: string, job: RightsSaveJob, active: () => boolean): Promise<void> {
  const { groupId, botId, seq, era: jobEra } = job
  if (!active() || era !== jobEra) return
  const isLatest = () => active() && era === jobEra && rightsSeq.get(botKey) === seq
  const compareBase = job.base
  const matchesOwnBase = (fresh: BotRights) =>
    alikeBotRights(compareBase, fresh) || (job.knownOwn?.some((own) => alikeBotRights(own, fresh)) ?? false)
  const entryKey = keyOf('groups.rights.read', { groupId, botId })
  const cachedEntry = get().entries.get(entryKey)
  const cached = cachedEntry && !cachedEntry.behind ? (cachedEntry.value as BotRights | undefined) : undefined
  const newest = !job.sent && cached && cached.version >= compareBase.version ? cached : compareBase

  // Guard before sending if we already have a newer cached server state that really conflicts or lost canEdit.
  if (!job.sent && newest.version > compareBase.version) {
    if (!newest.canEdit) {
      if (isLatest()) dropPendingOnLoss(groupId, botId, 'access_denied')
      return
    }
    if (!toolsStillMatch(job.change, newest)) {
      if (isLatest()) setPendingRights(botKey, { groupId, botId, seq, status: 'conflict', conflictKind: 'tool', base: newest, change: job.change, optimistic: job.optimistic, server: newest, code: 'stale_revision' })
      return
    }
    if (rightsMatchesChange(newest, job.change)) {
      permissionsChanged({ groupId, what: 'approvals' })
      if (isLatest()) setPendingRights(botKey, undefined)
      return
    }
    if (!matchesOwnBase(newest)) {
      if (isLatest()) setPendingRights(botKey, { groupId, botId, seq, status: 'conflict', conflictKind: 'rights', base: compareBase, change: job.change, optimistic: job.optimistic, server: newest, code: 'stale_revision' })
      return
    }
  }

  const payload: Omit<BotRightsChange, 'groupId'> & { expectedVersion: number } = job.sent ?? {
    ...job.change,
    expectedVersion: newest.version
  }
  const answer = await changePermissions('groups.rights.save', botId, { groupId, ...payload })
  if (!active() || era !== jobEra) return

  if ('unknown' in answer) {
    if (isLatest()) {
      setPendingRights(botKey, { groupId, botId, seq, status: 'unknown', base: job.base, change: job.change, sent: payload, optimistic: job.optimistic })
    }
    return
  }

  if ('refused' in answer) {
    const code = answer.refused
    if (ACCESS_REFUSALS.has(code)) {
      letGo((_, one) => one === entryKey)
      readShown((e) => keyOf(e.method, e.input) === entryKey)
      dropPendingOnLoss(groupId, botId, code)
      return
    }
    if (isStaleError(code)) {
      const readSince = era + ':' + (ends.get(groupId) ?? 0)
      const freshRead = await readFreshRights(groupId, botId)
      if (!active() || era !== jobEra) return
      if ('failed' in freshRead) {
        if (ACCESS_REFUSALS.has(freshRead.failed)) {
          letGo((_, one) => one === entryKey)
          dropPendingOnLoss(groupId, botId, freshRead.failed)
          return
        }
        if (isLatest()) {
          setPendingRights(botKey, { groupId, botId, seq, status: 'failed', base: job.base, change: job.change, optimistic: job.optimistic, code: freshRead.failed })
        }
        return
      }
      const fresh = freshRead.ok
      const freshUnchanged = readSince === era + ':' + (ends.get(groupId) ?? 0)
      if (!fresh.canEdit) {
        if (freshUnchanged) cacheRightsIfNewer(groupId, botId, fresh, false)
        dropPendingOnLoss(groupId, botId, 'access_denied')
        return
      }
      if (freshUnchanged) cacheRightsIfNewer(groupId, botId, fresh, false)
      if (!isLatest()) return
      if (!toolsStillMatch(job.change, fresh)) {
        setPendingRights(botKey, { groupId, botId, seq, status: 'conflict', conflictKind: 'tool', base: fresh, change: job.change, optimistic: job.optimistic, server: fresh, code })
        return
      }
      if (rightsMatchesChange(fresh, job.change)) {
        permissionsChanged({ groupId, what: 'approvals' })
        setPendingRights(botKey, undefined)
        return
      }
      if (!matchesOwnBase(fresh)) {
        setPendingRights(botKey, { groupId, botId, seq, status: 'conflict', conflictKind: 'rights', base: compareBase, change: job.change, optimistic: job.optimistic, server: fresh, code })
        return
      }
      if (job.reconciled) {
        setPendingRights(botKey, { groupId, botId, seq, status: 'conflict', conflictKind: 'rights', base: compareBase, change: job.change, optimistic: job.optimistic, server: fresh, code })
        return
      }
      let nextChange = job.change
      if (job.change.rolesVersion !== undefined) {
        const rolesRead = await readFreshRoles(groupId)
        if (!active() || era !== jobEra) return
        if ('failed' in rolesRead) {
          if (ACCESS_REFUSALS.has(rolesRead.failed)) {
            dropPendingOnLoss(groupId, botId, rolesRead.failed)
            return
          }
          setPendingRights(botKey, { groupId, botId, seq, status: 'failed', base: fresh, change: job.change, optimistic: job.optimistic, code: rolesRead.failed })
          return
        }
        const roles = rolesRead.ok
        const rolesUnchanged = readSince === era + ':' + (ends.get(groupId) ?? 0)
        if (rolesUnchanged) showPermission('groups.roles.list', { groupId }, roles)
        if (!isLatest()) return
        if (roles.version !== job.change.rolesVersion) {
          const roleIds = chosenRoleIds(job.change)
          if (roleIds.length) {
            const changedRoleNames = roles.roles.filter((r) => roleIds.includes(r.roleId)).map((r) => r.name)
            setPendingRights(botKey, { groupId, botId, seq, status: 'conflict', conflictKind: 'roles', base: fresh, change: job.change, optimistic: job.optimistic, server: fresh, code, changedRoleNames })
            return
          }
          nextChange = { ...job.change, rolesVersion: roles.version }
        }
      }
      return executeRightsSave(botKey, { ...job, base: fresh, change: nextChange, sent: undefined, reconciled: true }, active)
    }
    if (isLatest()) {
      const keepSent = code === 'not_confirmed' && job.sent ? job.sent : undefined
      setPendingRights(botKey, {
        groupId, botId, seq,
        status: keepSent ? 'unknown' : 'failed',
        base: job.base, change: job.change, optimistic: job.optimistic,
        ...(keepSent ? { sent: keepSent } : {}),
        code
      })
    }
    readShown((e) => keyOf(e.method, e.input) === entryKey)
    return
  }

  // Confirmed save answer.
  const done = answer.done
  if (!done.canEdit) {
    letGo((_, one) => one === entryKey)
    dropPendingOnLoss(groupId, botId, 'access_denied')
    return
  }
  const shown = cacheRightsIfNewer(groupId, botId, done, true)
  if (shown) {
    permissionsChanged({ groupId, what: 'approvals' })
    if (isLatest()) setPendingRights(botKey, undefined)
    return
  }
  if (!isLatest()) return
  // Answer was marked late (e.g. a rights change event fired during the save). Re-read from server before treating anything as confirmed.
  const readSince = era + ':' + (ends.get(groupId) ?? 0)
  const freshRead = await readFreshRights(groupId, botId)
  if (!active() || era !== jobEra) return
  if ('failed' in freshRead) {
    if (ACCESS_REFUSALS.has(freshRead.failed)) {
      dropPendingOnLoss(groupId, botId, freshRead.failed)
      return
    }
    // The server confirmed the save: only what it left can't be read now. What shows it asks again by itself.
    if (isLatest()) setPendingRights(botKey, undefined)
    return
  }
  const fresh = freshRead.ok
  if (!fresh.canEdit) {
    if (readSince === era + ':' + (ends.get(groupId) ?? 0)) cacheRightsIfNewer(groupId, botId, fresh, false)
    dropPendingOnLoss(groupId, botId, 'access_denied')
    return
  }
  if (readSince === era + ':' + (ends.get(groupId) ?? 0)) cacheRightsIfNewer(groupId, botId, fresh, false)
  permissionsChanged({ groupId, what: 'approvals' })
  if (isLatest()) setPendingRights(botKey, undefined)
}
