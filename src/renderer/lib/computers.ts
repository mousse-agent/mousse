import { useEffect } from 'react'
import { create } from 'zustand'
import type { NodeId } from '../../shared/net'
import type { NetStatus } from '../../shared/net/local'
import type { NetEngineStatus } from '../../shared/netEngine/local'
import { deviceStateOf, type ComputerStatus, type ComputerStatusChange } from '../../shared/netEngine/computerStatus'
import type { BotLaunchedThread } from '../../shared/bots/personal/chat'
import type { Thread } from '../../shared/types'
import { parseQualifiedId, qualifyId } from '../../shared/threadRef'
import { parseRef, type ComputerId } from '../../shared/ref'
import { useAppStore } from '../stores/appStore'
import { followSelfNickname } from './deviceNicknames'
import { lastSeenLabel, type Device } from './netDevices'
import { profileBound, readWhenIdleAfterBinding } from './readAfterBinding'
import { tellCutOff } from './versionNotices'

/**
 * One of the user's other computers, as a thread's row names it: the row carries `node`, and this is what
 * that node is called and whether it is connected. The view never parses ids; it looks the node up here.
 */
export interface Computer {
  node: NodeId
  name: string
  /** Connected to this computer right now. */
  online: boolean
  lastSeenAt?: number
  version?: string
  /** Its one status, for a computer of the new networking (`online` follows from it). */
  status?: ComputerStatus
  /** Since when (ms) it has been catching up after waking; undefined while it is not. */
  catchingUpSince?: number
}

export interface ComputersState {
  /** False until the first read has finished. */
  loaded: boolean
  /** The profile's own node from net.status, including when only the new networking is on. */
  selfNode?: NodeId
  /** This computer's id (`cmp_…`) from net.status: a reference to it names a thread here. */
  selfComputer?: ComputerId
  /** Threads of other computers are listed and routed. */
  routed: boolean
  byNode: Readonly<Record<string, Computer>>
  /**
   * The devices as `bridge.nodes` lists them (this computer too, with the capabilities it holds), with each computer's
   * status applied; none while not routed.
   */
  devices: readonly Device[]
  /**
   * The same devices while networking is on (v1 with this computer's key unlocked, or the new networking), whether
   * threads are routed or not: Storage and the network task picker reach the other computers without routed threads.
   */
  reachable: readonly Device[]
  /**
   * Each computer's one status (`docs/plans/online-status.md`), the newest this window has, pushed by the service or
   * carried by a row. Whether such a computer is online, and when it was last seen, come only from here.
   */
  statuses: Readonly<Record<string, ComputerStatus>>
  /** The rows as `bridge.nodes` last answered (`reachable`), before the statuses are applied. */
  listed: readonly Device[]
}

export const NO_COMPUTERS: ComputersState = {
  loaded: false,
  selfNode: undefined,
  selfComputer: undefined,
  routed: false,
  byNode: {},
  devices: [],
  reachable: [],
  statuses: {},
  listed: []
}

export const useComputersStore = create<ComputersState>(() => NO_COMPUTERS)

/**
 * Whether a device is one of the user's other computers: not this one, not revoked, not a phone, and not a device whose
 * kind was never recorded. A device from a daemon that predates `kind` counts as a computer. Run on lists each of them,
 * with why nothing can run there where that is so (`cannotRun`).
 */
export function isKnownComputer(device: Pick<Device, 'self' | 'revoked' | 'kind'>): boolean {
  return !device.self && !device.revoked && device.kind !== 'phone' && device.kind !== 'unknown'
}

/**
 * Whether a device is one of the user's other computers that this one uses, the rule of every picker of what is on them
 * (Add to machine and its Clone into, a bot's terminal, project settings): one that only uses this computer (status
 * `not_used`) has nothing to pick from here.
 */
export function isOtherComputer(device: Pick<Device, 'self' | 'revoked' | 'kind' | 'computerStatus'>): boolean {
  return isKnownComputer(device) && device.computerStatus?.kind !== 'not_used'
}

/**
 * The computers a thread row can name: not this one, not revoked, not a phone. A device whose kind was never recorded
 * is named too, so a thread it holds never shows as of an unknown computer.
 */
export function computersFrom(devices: readonly Device[]): Record<string, Computer> {
  const byNode: Record<string, Computer> = {}
  for (const device of devices) {
    if (device.self || device.revoked || device.kind === 'phone') continue
    byNode[device.node] = {
      node: device.node,
      name: device.name,
      online: device.state === 'open',
      ...(device.lastSeenAt !== undefined ? { lastSeenAt: device.lastSeenAt } : {}),
      ...(device.version ? { version: device.version } : {}),
      ...(device.computerStatus ? { status: device.computerStatus } : {})
    }
  }
  return byNode
}

/**
 * The rows with each computer's status applied: its state and last-seen time follow the status. A row that came with a
 * status whose computer has none now (its pairing went, or networking stopped) reads closed.
 */
export function withStatuses(listed: readonly Device[], statuses: Readonly<Record<string, ComputerStatus>>): Device[] {
  return listed.map((device) => {
    const status = statuses[device.node]
    if (!status) return device.computerStatus ? { ...device, state: 'closed' } : device
    return {
      ...device,
      state: deviceStateOf(status),
      computerStatus: status,
      ...(status.lastSeenAt !== undefined ? { lastSeenAt: status.lastSeenAt } : {})
    }
  })
}

function viewOf(
  listed: readonly Device[],
  statuses: Readonly<Record<string, ComputerStatus>>,
  routed: boolean
): Pick<ComputersState, 'devices' | 'reachable' | 'byNode'> {
  const reachable = withStatuses(listed.filter(row => !row.alternateRoute), statuses)
  const devices = routed ? reachable : []
  return { devices, reachable, byNode: computersFrom(devices) }
}

/** The statuses after a read: each listed computer's newest one (the row's, or one pushed since); unlisted ones go. */
function statusesAfterRead(rows: readonly Device[], before: Readonly<Record<string, ComputerStatus>>): Record<string, ComputerStatus> {
  const statuses: Record<string, ComputerStatus> = {}
  for (const row of rows) {
    const held = before[row.node]
    const carried = row.computerStatus
    const newest = held && (!carried || held.revision > carried.revision) ? held : carried
    if (newest) statuses[row.node] = newest
  }
  return statuses
}

/**
 * A status the service pushed (`netEngine:computerStatus`): kept when it is newer than the one held, dropped with its
 * pairing. Another profile's is not this window's.
 */
export function takeComputerStatus(change: ComputerStatusChange): void {
  if (change.profileId && change.profileId !== useAppStore.getState().profileId) return
  const state = useComputersStore.getState()
  const held = state.statuses[change.node]
  let statuses: Record<string, ComputerStatus>
  if (!change.status) {
    if (!held) return
    statuses = { ...state.statuses }
    delete statuses[change.node]
  } else {
    if (held && held.revision >= change.status.revision) return
    statuses = { ...state.statuses, [change.node]: change.status }
  }
  useComputersStore.setState({ statuses, ...viewOf(state.listed, statuses, state.routed) })
}

let followingStatuses = false

/** Takes every status the service pushes, for the window's lifetime. Safe to call more than once. */
function followComputerStatuses(): void {
  if (followingStatuses || typeof window === 'undefined' || !window.mousse?.netEngine?.onComputerStatus) return
  followingStatuses = true
  window.mousse.netEngine.onComputerStatus(takeComputerStatus)
}

/**
 * The computers that stopped sharing their threads with this one (they turned the switch off, or blocked this
 * computer): their rows are marked `notShared`. A new chat cannot be created there, whatever the grants say.
 */
export function notSharingNodes(rows: ReadonlyArray<{ node?: string; notShared?: true }>): Set<string> {
  const stopped = new Set<string>()
  for (const row of rows) if (row.node && row.notShared) stopped.add(row.node)
  return stopped
}

/** What a thread row says about the computer it runs on: connected, not connected, or no longer sharing. */
export type ComputerState = 'online' | 'offline' | 'not-shared'

/**
 * The state of the computer a thread runs on. The row says it first (the daemon marks rows it could not
 * refresh); the device list fills in for a row that has not been marked yet.
 */
export function threadComputerState(
  thread: Pick<Thread, 'offline' | 'notShared'>,
  computer: Pick<Computer, 'online'> | undefined
): ComputerState {
  if (thread.notShared) return 'not-shared'
  if (thread.offline || (computer && !computer.online)) return 'offline'
  return 'online'
}

/**
 * The name of the other computer `thread` is on while that computer is offline, else undefined. What such a thread last
 * said it was doing (Working) may be over by now, so nothing shows it as still going on.
 */
export function useOfflineComputerName(thread: Pick<Thread, 'node' | 'offline' | 'notShared'> | undefined): string | undefined {
  const computer = useComputer(thread?.node)
  return thread?.node && threadComputerState(thread, computer) === 'offline' ? computer?.name ?? UNKNOWN_COMPUTER_NAME : undefined
}

/** What a thread that runs on the computer the person is at says, where one on another computer names it. */
export const THIS_COMPUTER_NAME = 'This computer'

/**
 * The other computer a thread's turns run on, and what it was called: a subagent's stand-in runs where its real thread
 * is (`Thread.runsOn`), whichever computer lists it. No `node`: they run on this computer. `offline` and `notShared` are
 * the thread's marks (`threadComputerState`), which on a stand-in are about the computer that lists it, so it has none.
 */
export function computerOfTurns(
  thread: Pick<Thread, 'node' | 'runsOn' | 'offline' | 'notShared'>
): { node?: string; name?: string } & Pick<Thread, 'offline' | 'notShared'> {
  const { node, runsOn, offline, notShared } = thread
  if (!runsOn) return node ? { node, offline, notShared } : {}
  return runsOn.local ? {} : { node: runsOn.node, name: runsOn.computerName }
}

/** "Offline · last seen 5m ago"; without a last-seen time just "Offline". */
export function offlineLabel(computer: Pick<Computer, 'lastSeenAt'> | undefined, now: number): string {
  const seen = lastSeenLabel(computer?.lastSeenAt, now)
  return seen ? `Offline · ${seen}` : 'Offline'
}

/** The name this computer shows for a computer it has no record of. */
export const UNKNOWN_COMPUTER_NAME = 'Another computer'

/** What a link whose computer can't be told (`unplacedNode`) says when it is clicked. */
export const UNPLACED_THREAD_TEXT = 'Couldn’t tell which of your computers has this thread. Ask for a new link to it.'

const request = <T>(method: Parameters<typeof window.mousse.platformRequest.request>[0], params: unknown) =>
  window.mousse.platformRequest.request<T>(method, params)

let reading: Promise<void> | undefined
let readAgain = false

/** Reads the computers again; calls made while a read runs share one more read after it. */
export function refreshComputers(): Promise<void> {
  if (reading) {
    readAgain = true
    return reading
  }
  const profile = useAppStore.getState().profileId
  reading = (async () => {
    try {
      // A daemon without the new networking answers no `netEngine.status`; with it on, its computers are listed
      // whether v1 is on or not.
      const [status, engine] = await Promise.all([
        request<NetStatus>('net.status', {}),
        request<NetEngineStatus>('netEngine.status', {}).catch(() => undefined)
      ])
      if (useAppStore.getState().profileId !== profile) return
      // A roster read can fail independently of the profile's own identity.
      useComputersStore.setState({ selfNode: status.self?.node, selfComputer: status.computer })
      const engineOn = engine?.on === true
      const routed = status.enabled || engineOn
      // v1's computers need a local node and an unlocked keystore.
      const listed =
        (status.enabled && status.self && status.keystore === 'unlocked') || engineOn
      const nodes = (listed ? (await request<{ nodes: Device[] }>('bridge.nodes', {})).nodes : []).map((row) => {
        const there = engine?.devices?.find((device) => device.node === row.node)?.access?.there
        return there ? { ...row, there } : row
      })
      // A profile switch during the read: the answer is for the other profile.
      if (useAppStore.getState().profileId !== profile) return
      const statuses = statusesAfterRead(nodes, useComputersStore.getState().statuses)
      useComputersStore.setState({ loaded: true, routed, listed: nodes, statuses, ...viewOf(nodes, statuses, routed) })
      // A device found cut off for its version has its one notice, wherever the window is.
      if (engine?.on) tellCutOff(engine.devices ?? [])
    } catch {
      // Without an answer the last list stays; a window with Net off has none to begin with.
      if (useAppStore.getState().profileId === profile && !useComputersStore.getState().loaded)
        useComputersStore.setState({ loaded: true })
    } finally {
      reading = undefined
      if (readAgain) {
        readAgain = false
        void refreshComputers()
      }
    }
  })()
  return reading
}

/** The shortest time between two reads of the list on networking's changes (`followComputerChanges`). */
export const COMPUTERS_REFRESH_MS = 15_000

let subscribers = 0
let stop: (() => void) | undefined

/**
 * While a view that shows computers is mounted: the list is read once and again on networking's changes and on focus.
 * Whether each computer is online is pushed (`followComputerStatuses`), so nothing reads on a timer.
 */
function start(): () => void {
  followComputerStatuses()
  void refreshComputers()
  const refresh = () => void refreshComputers()
  window.addEventListener('focus', refresh)
  // Net reports a change whenever a device connects or drops.
  const offNet = window.mousse?.net?.onUpdated?.(refresh)
  // So does the new networking, for the profile it belongs to.
  const offEngine = window.mousse?.netEngine?.onChanged?.((change) => {
    if (!change.profileId || change.profileId === useAppStore.getState().profileId) refresh()
  })
  // The list belongs to one profile.
  const offProfile = useAppStore.subscribe((state, previous) => {
    if (state.profileId === previous.profileId) return
    useComputersStore.setState(NO_COMPUTERS)
    refresh()
  })
  return () => {
    window.removeEventListener('focus', refresh)
    offNet?.()
    offEngine?.()
    offProfile()
  }
}

let following = false

/** How long after the window opens the computers already connected are read, when the window never goes idle first. */
export const COMPUTERS_FIRST_READ_MS = 10_000

/**
 * Reads the computers again when one connects or drops, or the window gains focus while there are some, at most once per
 * `COMPUTERS_REFRESH_MS` (a later change waits for the end of that time). The computers already connected when the
 * window opened are read once, when it is idle after the profile is bound, so opening the app waits on nothing; there is no
 * timer after that. A profile switch drops the other profile's list and reads this one's. The update button follows the
 * computers behind this one with it. Safe to call more than once.
 */
export function followComputerChanges(): void {
  if (following || typeof window === 'undefined' || !window.mousse) return
  following = true
  followComputerStatuses()
  followSelfNickname()
  let last = 0
  let waiting: ReturnType<typeof setTimeout> | undefined
  // Nothing is read before the profile is bound; the first read after the binding catches up on changes before it.
  const refresh = () => {
    if (waiting || !profileBound()) return
    const wait = last + COMPUTERS_REFRESH_MS - Date.now()
    const read = () => {
      waiting = undefined
      last = Date.now()
      void refreshComputers()
    }
    if (wait <= 0) read()
    else waiting = setTimeout(read, wait)
  }
  readWhenIdleAfterBinding(refresh, COMPUTERS_FIRST_READ_MS)
  // Focus reads again only once other computers are known: networking's own changes found them.
  window.addEventListener?.('focus', () => {
    if (useComputersStore.getState().devices.some((device) => !device.self)) refresh()
  })
  window.mousse.net?.onUpdated?.(refresh)
  window.mousse.netEngine?.onChanged?.((change) => {
    if (!change.profileId || change.profileId === useAppStore.getState().profileId) refresh()
  })
  // The list belongs to one profile: the other one's is never shown under this one's name.
  useAppStore.subscribe((state, previous) => {
    if (state.profileId === previous.profileId || !previous.profileReady) return
    useComputersStore.setState(NO_COMPUTERS)
    last = 0
    refresh()
  })
}

/**
 * The user's other computers, kept current while any view that uses them is mounted. A view with nothing
 * from another computer to show passes `enabled: false`, so a window of one computer never polls. Nothing is read
 * before the window's profile is bound (a warm start can show rows of other computers before it).
 */
export function useComputers(enabled = true): ComputersState {
  useComputersKeptCurrent(enabled)
  return useComputersStore()
}

/** Keeps the user's computers current while `enabled` and the window's profile is bound (`useComputers`). */
function useComputersKeptCurrent(enabled: boolean): void {
  const bound = useAppStore((state) => state.profileReady)
  const active = enabled && bound
  useEffect(() => {
    if (!active) return
    if (subscribers++ === 0) stop = start()
    return () => {
      if (--subscribers === 0) {
        stop?.()
        stop = undefined
      }
    }
  }, [active])
}

/** The profile this window last read its own computer id for (`useSelfComputerKnown`). */
let selfComputerProfile: string | undefined

/**
 * Reads this computer's id (`net.status`) once per profile, whether networking is on or not, so a reference to it
 * (`threadIdOfHere`) names a thread here: a link copied here and pasted into the composer becomes its chip.
 */
export function useSelfComputerKnown(): void {
  const profile = useAppStore((state) => (state.profileReady ? state.profileId : undefined))
  useEffect(() => {
    if (!profile || selfComputerProfile === profile) return
    // Another profile's id never names this one's threads.
    if (selfComputerProfile !== undefined) useComputersStore.setState({ selfComputer: undefined })
    selfComputerProfile = profile
    void request<NetStatus>('net.status', {}).then(
      (status) => { if (useAppStore.getState().profileId === profile && status.computer) useComputersStore.setState({ selfComputer: status.computer }) },
      () => { if (selfComputerProfile === profile) selfComputerProfile = undefined }
    )
  }, [profile])
}

/**
 * This computer's node, read while `enabled` (a view that shows something of another computer); undefined until it is
 * read. The new networking lists no device for this computer, so it is the one `net.status` names. A view re-renders only
 * when the node changes.
 */
export function useSelfNode(enabled: boolean): string | undefined {
  useComputersKeptCurrent(enabled)
  return useComputersStore((state) => state.selfNode ?? state.devices.find((device) => device.self)?.node)
}

/**
 * A thread `id` of the computer `node`, named by its id there (`startedFrom.agent.thread`, `AgentOrigin.from.thread`), as
 * this computer names it: its own id when `node` is this computer, else qualified with that computer.
 */
export function threadIdHere(node: string, id: string, self: string | undefined): string {
  return node === self ? id : qualifyId(node, id)
}

/**
 * A thread id as this window names it: one qualified with this computer's node, or a reference to this computer
 * (`cmp_<this computer>:<id>`), as a link copied here and read back has it, is its plain id; any other id stays as it is.
 */
export function threadIdOfHere(id: string, computers = useComputersStore.getState()): string {
  const ref = parseRef(id)
  if (ref) return ref.computer === computers.selfComputer ? ref.id : id
  const qualified = parseQualifiedId(id)
  if (!qualified) return id
  const here = qualified.node === computers.selfNode || computers.devices.some((device) => device.self && device.node === qualified.node)
  return here ? qualified.id : id
}

/**
 * Whether a link's `<node>:<id>` names its computer by an id this window doesn't know, once the computers are read: not
 * this computer, none of its devices, and no thread it lists. An older link names its computer that way: written there
 * with that computer's old networking id for itself, which none of the user's other computers on the new networking
 * names it by (each names the computers it pairs with by ids of its own, `docs/plans/computer-ids.md`).
 */
export function unplacedNode(
  id: string,
  computers: Pick<ComputersState, 'loaded' | 'selfNode' | 'listed' | 'devices' | 'byNode'>,
  threads: readonly Pick<Thread, 'node'>[]
): boolean {
  const node = parseQualifiedId(id)?.node
  if (!node || !computers.loaded || node === computers.selfNode || computers.byNode[node]) return false
  return !computers.listed.some((device) => device.node === node) && !computers.devices.some((device) => device.node === node)
    && !threads.some((thread) => thread.node === node)
}

/**
 * The thread a link names, as this window reads it (`threadIdOfHere`). Two kinds of link name their computer by an id
 * this window can't place: a reference to another computer (`cmp_<computer>:<id>`, as Copy reference writes it), whose
 * id only the service matches with the one threads are listed by, and an older link (`unplacedNode`). Both are read by
 * their thread's id: the one thread this window lists with that id there, on whichever computer (or this one), since
 * thread ids are unique. With none, or more than one, it stays as written.
 */
export function linkedThreadIdHere(
  linked: string,
  computers: ComputersState,
  threads: readonly Pick<Thread, 'id' | 'node'>[]
): string {
  const threadId = threadIdOfHere(linked, computers)
  const id = parseRef(threadId)?.id ?? (unplacedNode(threadId, computers, threads) ? parseQualifiedId(threadId)!.id : undefined)
  if (id === undefined) return threadId
  const found = threads.filter((thread) => (parseQualifiedId(thread.id)?.id ?? thread.id) === id)
  return found.length === 1 ? found[0]!.id : threadId
}

/**
 * Why a thread a bot started doesn't open from here, if it doesn't: undefined when it opens; an empty string while this
 * computer has not read its computers yet, for a thread a bot of another computer started on a further computer (it
 * waits, neither opened nor read); otherwise where it runs, "on AEONIX, not reachable from here". Such a thread is one
 * the router could not name (`unreached`), or one on a computer that is not one of this one's own other computers (or
 * one it never uses). A thread here, one on the bot's own computer (reached as the bot is), and the threads of a bot
 * here, which are named by this computer, open as before while the computers are read.
 */
export function launchedThreadBlock(
  thread: Pick<BotLaunchedThread, 'threadId' | 'computer' | 'unreached'>,
  botId: string,
  computers: Pick<ComputersState, 'loaded' | 'selfNode' | 'byNode'>
): string | undefined {
  const line = (name: string | undefined) => `on ${name || 'another computer'}, not reachable from here`
  if (thread.unreached) return line(thread.computer)
  const there = parseQualifiedId(thread.threadId)?.node
  const botNode = parseQualifiedId(botId)?.node
  if (!there || there === botNode) return undefined
  if (!computers.loaded) return botNode ? '' : undefined
  if (there === computers.selfNode) return undefined
  const computer = computers.byNode[there]
  if (computer && computer.status?.kind !== 'not_used') return undefined
  return line(computer?.name ?? thread.computer)
}

/**
 * The id a thread of this computer goes by in a link copied out of this window: qualified with this computer while the
 * user has another computer (any a thread row can name, `computersFrom`, one paired one way included: it may read this
 * one's threads), so the link still finds it when pasted there; its plain id otherwise, or before the devices are read.
 */
export function homeThreadId(id: string): string {
  if (parseQualifiedId(id)) return id
  const { devices } = useComputersStore.getState()
  const self = devices.find((device) => device.self)?.node
  return self && Object.keys(computersFrom(devices)).length ? qualifyId(self, id) : id
}

/**
 * A bot of the computer `node` (undefined: this one), named by its id there (`AgentOrigin.bot.id`,
 * `Thread.startedByBot.botId`), as this computer's Bots list names it: its own id for a bot of this computer, else
 * `<node>:<botId>` (`bots.remote.list`).
 */
export function botIdHere(node: string | undefined, botId: string, self: string | undefined): string {
  return node ? threadIdHere(node, botId, self) : botId
}

/** One computer by the `node` of a row; undefined for this computer's own rows and for an unknown node. */
export function useComputer(node: string | undefined): Computer | undefined {
  const { byNode } = useComputers(Boolean(node))
  return node ? byNode[node] : undefined
}
