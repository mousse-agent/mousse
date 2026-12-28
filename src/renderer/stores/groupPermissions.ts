import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import {
  GROUP_PERMISSION_METHODS,
  type ApprovalCard,
  type GroupPermissionCalls,
  type GroupPermissionEvent,
  type GroupPermissionMethod,
  type PendingAgreement,
  type PhoneBotReview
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
type State = {
  /** What this profile's service has at all. Empty: an older one, or none is connected. */
  offered: ReadonlySet<string>
  entries: ReadonlyMap<string, Entry>
  /** Grows when something was let go that is asked again as soon as its place may ask (`useGroupRead`, `when`). */
  turn: number
  /** The open Group and channel for which one of the requests that go first failed. The other Groups wait for it no longer. */
  failed?: object
}
export const useGroupPermissions = create<State>(() => ({ offered: new Set(), entries: new Map(), turn: 0 }))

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
/** Answers to a change that came after that, or after another account or connection. They are never shown. */
const late = new WeakSet<object>()
let count = 0

/**
 * What this window can't do without: its Groups, their details and their messages. The Groups client takes few requests
 * at a time, and one it refuses has every window read again. So nothing here takes a place while one of those is on its way.
 */
let ahead: { requests: number; reading?: { key: string }; waiting: (() => void)[] } = { requests: 0, waiting: [] }
const room = (now: typeof ahead) => {
  // Each looks for itself whether it may go now.
  for (const go of now.waiting.splice(0)) go()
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
  for (const listener of listeners) listener({ account: true })
}

/** The account or the connection changed: what was read may be somebody else's, or old. */
export function resetPermissions() {
  era++
  // What was on its way for the profile, account or connection before holds nobody up, also if it never ends.
  const { waiting } = ahead
  ahead = { requests: 0, waiting: [] }
  for (const go of waiting) go()
  underway.clear()
  owed.clear()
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
  const key = keyOf('groups.features', { groupId })
  const entry = get().entries.get(key)
  if (entry) set((s) => ({ entries: new Map(s.entries).set(key, { ...entry, behind: true }) }))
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
    // One question at a time, too. A newer one does not wait for the answer it replaces.
    while (current() && (ahead.requests || (ahead.reading && ahead.reading.key !== key))) await new Promise<void>((resolve) => ahead.waiting.push(resolve))
    if (!current()) return
    // No place may ask any more: it was covered, or closed, while this waited.
    if (!asking.has(key)) return void owed.add(key)
    place = ahead
    place.reading = mine
    const value = await link(method, input as never)
    if (!current()) return
    forgetRetry(key)
    if (method === 'groups.features') notePrivate(input.groupId as string, value as Output<'groups.features'>)
    put({ value })
  } catch (error) {
    if (!current()) return
    const failed = codeOf(error) ?? 'unavailable'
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
export function useGroupRead<M extends GroupPermissionMethod>(method: M, input: Input<M> | undefined, when = true): PermissionRead<M> & { reload(): void } {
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
    tally(shown, key, 1)
    if (when) tally(asking, key, 1)
    if (when && (owed.has(key) || (!get().entries.has(key) && !underway.has(key)))) ask()
    return () => {
      tally(shown, key, -1)
      if (when) tally(asking, key, -1)
    }
  }, [key, ask, when, turn])
  return { value: entry?.value, failed: entry?.failed, behind: entry?.behind, reload: ask }
}

const never = () => () => {}
/**
 * The messages come first. True once those of the Group on screen, as it is now, are there, or where none are shown:
 * in its settings. Until then nobody asks what works there, or in another Group (`groupId`). Another one does not wait
 * where none is open, or for one that can't be read now.
 */
function useMessagesIn(groupId: string | undefined): boolean {
  const chat = useGroupsStore((s) => s.chat)
  const settings = useGroupsStore((s) => s.panel === 'group')
  const open = useGroupsStore((s) => (s.target ?? s.view?.group)?.groupId)
  const target = useGroupsStore((s) => s.target)
  const unread = useGroupsStore((s) => !!s.channelError)
  const failed = useGroupPermissions((s) => !!target && s.failed === target)
  const there = useSyncExternalStore(chat?.store.subscribe ?? never, () => {
    if (!chat) return true
    const { read, told } = chat.store.getState()
    return !!read && read.group.groupId === open && !(told?.groupId === open && BigInt(told.revision) > BigInt(read.group.revision))
  })
  return there || settings || (open !== groupId && (open === undefined || unread || failed))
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
  const now = () => era + ':' + (groupId === undefined ? '' : (ends.get(groupId) ?? 0))
  const since = now()
  /** Still the last one about this, and of this account. */
  const mine = () => unanswered.get(slot)?.opId === opId
  unanswered.set(slot, { opId, same })
  try {
    const done = await permissionCall(method, { ...input, opId } as never)
    if (mine()) unanswered.delete(slot)
    if (since !== now()) late.add(done)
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
/** The cards that wait for this person, as the owner of a bot. The service gives them to nobody else. */
export function useApprovals() {
  const { value } = useGroupRead('groups.approvals.list', ALL)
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
