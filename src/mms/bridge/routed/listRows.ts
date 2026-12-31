import { checkoutGroupId, checkoutIconPath, repositoryNames } from '../../../shared/projectCheckoutLink'
import { readProjectThreadDefaults } from '../../../shared/projectThreadDefaults'
import { normalizePermissionMode } from '../../../shared/permissionMode'
import type { Project, Thread, ThreadActivityState } from '../../../shared/types'
import type { ListsStatus } from '../../../shared/bridge/liveLists'
import type { ThreadGoal, ThreadGoalState } from '../../../shared/threadGoal'
import { projectOriginOf } from '../../../shared/projectGroups'
import { MAX_THREAD_PULL_REQUESTS, type ThreadPullRequestSummary } from '../../../shared/pullRequests'
import { parseThreadHide } from '../../../shared/threadHide'

/**
 * Pure parts of the merged lists: how another computer's snapshot becomes rows, where a new row sits
 * among the rows of its group, and when a status change may notify. The state that holds them over time
 * is `RemoteLists`.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** The activity a sidebar row shows for a status of the live lists; a failed turn leaves the row idle. */
export function activityOfStatus(status: ListsStatus | undefined): ThreadActivityState | undefined {
  switch (status?.state) {
    case 'processing':
    case 'awaiting_input':
    case 'completed':
    case 'waiting':
    case 'paused':
      return status.state
    default:
      return undefined
  }
}

// ---------------------------------------------------------------------------------------- positions

export interface Placed {
  id: string
  order: number
  updatedAt: string
}

const byOrder = (a: Placed, b: Placed): number => a.order - b.order || a.id.localeCompare(b.id)
const newestFirst = (
  a: { id: string; updatedAt: string },
  b: { id: string; updatedAt: string }
): number => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)

/**
 * Orders for `count` rows that sit between `before` and `after` (either may be missing), evenly spread, so
 * that a batch of new rows does not crowd one gap.
 */
function spread(before: number | undefined, after: number | undefined, count: number): number[] {
  const out: number[] = []
  for (let k = 1; k <= count; k += 1) {
    if (before !== undefined && after !== undefined)
      out.push(before + (k * (after - before)) / (count + 1))
    else if (after !== undefined) out.push(after - count + k - 1)
    else if (before !== undefined) out.push(before + k)
    else out.push(k - 1)
  }
  return out
}

/**
 * Where rows that have no place yet go: each takes the position its `updatedAt` gives among the rows
 * that already have one (the local rows of its group and the rows of other computers placed before),
 * that is before the first of them that was updated earlier. Rows that land in the same gap keep their
 * own order, newest first.
 */
export function placeNewRows(
  fixed: readonly Placed[],
  fresh: ReadonlyArray<{ id: string; updatedAt: string }>
): Map<string, number> {
  const sorted = [...fixed].sort(byOrder)
  const buckets = new Map<number, Array<{ id: string; updatedAt: string }>>()
  for (const row of [...fresh].sort(newestFirst)) {
    const at = sorted.findIndex((other) => other.updatedAt.localeCompare(row.updatedAt) < 0)
    const index = at < 0 ? sorted.length : at
    const bucket = buckets.get(index)
    if (bucket) bucket.push(row)
    else buckets.set(index, [row])
  }
  const out = new Map<string, number>()
  for (const [index, rows] of buckets) {
    const orders = spread(sorted[index - 1]?.order, sorted[index]?.order, rows.length)
    rows.forEach((row, at) => out.set(row.id, orders[at]!))
  }
  return out
}

/** The order that puts a row before every row of its group. */
export function frontOrder(orders: readonly number[]): number {
  return orders.length ? Math.min(...orders) - 1 : 0
}

/**
 * Orders for the rows in `sequence` that have none, so that the whole sequence is in the order given. The
 * rows that have an order keep it and must already be in ascending order.
 */
export function interleave(
  sequence: ReadonlyArray<{ id: string; order?: number }>
): Map<string, number> {
  const out = new Map<string, number>()
  let at = 0
  while (at < sequence.length) {
    if (sequence[at]!.order !== undefined) {
      at += 1
      continue
    }
    let end = at
    while (end < sequence.length && sequence[end]!.order === undefined) end += 1
    const orders = spread(sequence[at - 1]?.order, sequence[end]?.order, end - at)
    for (let k = at; k < end; k += 1) out.set(sequence[k]!.id, orders[k - at]!)
    at = end
  }
  return out
}

/** Whether a row moved to the front of its group on its own computer between two snapshots. */
export function movedToFront(
  before: number | undefined,
  now: number,
  others: readonly number[]
): boolean {
  return before !== undefined && now < before && others.every((order) => now < order)
}

// ---------------------------------------------------------------------------------------- rows

export interface RowContext {
  node: string
  /** Whether the computer is out of reach: its rows are what it last said. */
  offline: boolean
  /** Whether the computer has stopped sharing its threads with this one; its rows are what it last said. */
  notShared?: boolean
}

/** A remote subagent stand-in's computer and thread (`Thread.runsOn`), already named as this computer names them. */
export function runsOnRow(raw: unknown): Thread['runsOn'] | undefined {
  if (!isRecord(raw) || typeof raw.node !== 'string' || typeof raw.computerName !== 'string') return undefined
  return {
    node: raw.node,
    computerName: raw.computerName,
    ...(typeof raw.ref === 'string' ? { ref: raw.ref } : {}),
    ...(raw.local === true ? { local: true as const } : {}),
    ...(raw.unpaired === true ? { unpaired: true as const } : {})
  }
}

const GOAL_STATES: ReadonlySet<unknown> = new Set<ThreadGoalState>(['working', 'met', 'stuck', 'stopped'])

/** The thread's goal as the other computer keeps it; one in a state this computer does not know is left out. */
function goalRow(raw: unknown): ThreadGoal | undefined {
  if (!isRecord(raw) || typeof raw.text !== 'string' || !GOAL_STATES.has(raw.state)) return undefined
  if (typeof raw.turns !== 'number' || typeof raw.turnLimit !== 'number') return undefined
  return raw as unknown as ThreadGoal
}

export { isListedComputer } from '../../../shared/net/listedComputer'

/** The thread's pull requests as the other computer lists them; one that is not whole, or in a state unknown here, is left out. */
function pullRequestRows(raw: unknown): ThreadPullRequestSummary[] {
  return (Array.isArray(raw) ? raw.slice(0, MAX_THREAD_PULL_REQUESTS) : [])
    .filter((entry) => isRecord(entry) && typeof entry.url === 'string' && typeof entry.number === 'number' && typeof entry.nameWithOwner === 'string'
      && (entry.state === undefined || entry.state === 'open' || entry.state === 'merged' || entry.state === 'closed')) as ThreadPullRequestSummary[]
}

/** One thread row of a (qualified) lists snapshot as a row of the merged lists, with its place. */
export function threadRow(
  raw: Record<string, unknown>,
  order: number,
  context: RowContext
): Thread {
  const row: Thread = {
    id: String(raw.id),
    name: typeof raw.name === 'string' ? raw.name : '',
    createdAt: String(raw.createdAt ?? ''),
    updatedAt: String(raw.updatedAt ?? ''),
    order,
    node: context.node
  }
  if (typeof raw.projectId === 'string') row.projectId = raw.projectId
  if (typeof raw.pinnedAt === 'string') row.pinnedAt = raw.pinnedAt
  if (typeof raw.archivedAt === 'string' && raw.archivedAt) row.archivedAt = raw.archivedAt
  if (typeof raw.startedAt === 'string') row.startedAt = raw.startedAt
  // Only the dimmed state matters to another computer's sidebar.
  if (raw.titleSource === 'provisional') row.titleSource = 'provisional'
  if (typeof raw.worktreeEnabled === 'boolean') row.worktreeEnabled = raw.worktreeEnabled
  if (isRecord(raw.lineage)) row.lineage = raw.lineage as unknown as Thread['lineage']
  // A mode a newer computer added and this one does not know reads as the strictest, never a looser one.
  if (typeof raw.permissionMode === 'string')
    row.permissionMode = normalizePermissionMode(raw.permissionMode)
  if (isRecord(raw.modelOverride))
    row.modelOverride = raw.modelOverride as unknown as Thread['modelOverride']
  // Left out when the computer did not say (an older one): never guessed, so a window reads the thread first.
  if (typeof raw.settingsRevision === 'number' && Number.isSafeInteger(raw.settingsRevision) && raw.settingsRevision >= 0)
    row.settingsRevision = raw.settingsRevision
  if (isRecord(raw.startedFrom))
    row.startedFrom = raw.startedFrom as unknown as Thread['startedFrom']
  if (isRecord(raw.sentFrom)) row.sentFrom = raw.sentFrom as unknown as Thread['sentFrom']
  // An agent's thread kept out of the sidebar there stays out of it here; All, search and its launcher's side panel list it.
  if (raw.hidden === true) row.hidden = true
  if (raw.muted === true) row.muted = true
  const hide = parseThreadHide(raw.hide)
  if (hide) row.hide = hide
  // Its first message is bound by the window that sends it, as on the computer that runs it.
  if (raw.firstSendPending === true) row.firstSendPending = true
  // Who started it, so the filters, the Started-by bar and its launcher's Started threads read it as there. The
  // launcher arrives qualified with its computer, as every thread id of the lists does.
  if (isRecord(raw.startedByBot) && typeof raw.startedByBot.botId === 'string' && typeof raw.startedByBot.name === 'string')
    row.startedByBot = { botId: raw.startedByBot.botId, name: raw.startedByBot.name }
  if (isRecord(raw.answeredAs) && typeof raw.answeredAs.botId === 'string' && typeof raw.answeredAs.name === 'string' &&
    (raw.answeredAs.kind === 'quick_chat' || raw.answeredAs.kind === 'meeting_notes'))
    row.answeredAs = { botId: raw.answeredAs.botId, name: raw.answeredAs.name, kind: raw.answeredAs.kind }
  if (typeof raw.openSecretRequests === 'number' && Number.isInteger(raw.openSecretRequests) && raw.openSecretRequests > 0)
    row.openSecretRequests = Math.min(raw.openSecretRequests, 99)
  if (typeof raw.createdByThreadId === 'string') row.createdByThreadId = raw.createdByThreadId
  if (isRecord(raw.native)) row.native = raw.native as unknown as Thread['native']
  const runsOn = runsOnRow(raw.runsOn)
  if (runsOn) row.runsOn = runsOn
  // Its goal: the composer here shows it and its Stop or Continue as on that computer.
  const goal = goalRow(raw.goal)
  if (goal) row.goal = goal
  // Its last message did not start there: said here with the same Retry.
  if (isRecord(raw.setupFailure) && typeof raw.setupFailure.reason === 'string' && typeof raw.setupFailure.at === 'string')
    row.setupFailure = raw.setupFailure as unknown as Thread['setupFailure']
  const pullRequests = pullRequestRows(raw.pullRequests)
  if (pullRequests.length) row.pullRequests = pullRequests
  if (context.notShared) row.notShared = true
  else if (context.offline) row.offline = true
  return row
}

/** One project row of a (qualified) lists snapshot. `order` puts it after this computer's own projects. */
export function projectRow(
  raw: Record<string, unknown>,
  order: number,
  context: RowContext,
  sameAs?: string,
  similarTo?: string
): Project {
  const row: Project = {
    id: String(raw.id),
    name: typeof raw.name === 'string' ? raw.name : '',
    // The owner's path is only for showing; the interface never parses it with this computer's rules.
    path: typeof raw.path === 'string' ? raw.path : '',
    createdAt: '',
    order,
    node: context.node
  }
  const repositoryOrigin = projectOriginOf(raw.repositoryOrigin)
  if (repositoryOrigin !== undefined) row.repositoryOrigin = repositoryOrigin
  const link = checkoutGroupId(raw.checkoutOf)
  if (link) row.checkoutOf = link
  const repositories = repositoryNames(raw.repositories)
  if (repositories) row.repositories = repositories
  const iconPath = checkoutIconPath(raw.iconPath)
  if (raw.iconOff === true) row.iconOff = true
  else if (iconPath) row.iconPath = iconPath
  if (isRecord(raw.threadDefaults)) row.threadDefaults = readProjectThreadDefaults(raw.threadDefaults)
  if (typeof raw.quickActionsVersion === 'number' && Number.isSafeInteger(raw.quickActionsVersion) && raw.quickActionsVersion > 0) row.quickActionsVersion = raw.quickActionsVersion
  if (typeof raw.pinnedAt === 'string') row.pinnedAt = raw.pinnedAt
  if (raw.folderMissing === true) row.folderMissing = true
  if (sameAs) row.sameAs = sameAs
  else if (similarTo) row.similarTo = similarTo
  if (context.notShared) row.notShared = true
  else if (context.offline) row.offline = true
  return row
}

/**
 * Rows are the same row when everything they say is the same; an unchanged row keeps its object. "The same" is
 * `JSON.stringify(a) === JSON.stringify(b)`, compared value by value without building either string: every row of
 * every computer is compared on each snapshot, and the strings were most of the time a merge took.
 */
export function sameRow(a: object, b: object): boolean {
  return sameJson(a, b)
}

type JsonRecord = Record<string, unknown>

/** What `JSON.stringify` leaves out of an object, and writes as `null` in an array. */
function unwritten(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol'
}

/** An array or a plain object with no `toJSON`: one `JSON.stringify` writes from its own keys alone. */
function plainJson(value: object): boolean {
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return false
  if (Array.isArray(value)) return true
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** A value outside any object, as `JSON.stringify` writes it: no text, `null`, or itself. */
function jsonLeaf(value: unknown): unknown {
  if (unwritten(value)) return undefined
  return typeof value === 'number' && !Number.isFinite(value) ? null : value
}

/** The next key of `keys` from `start` that `JSON.stringify` writes for `record`, or `keys.length`. */
function nextWritten(record: JsonRecord, keys: readonly string[], start: number): number {
  let index = start
  while (index < keys.length && unwritten(record[keys[index]])) index++
  return index
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  const objectA = typeof a === 'object' && a !== null
  const objectB = typeof b === 'object' && b !== null
  // A date, a class instance or a `toJSON` writes what it chooses: compare the text, as rarely as rows hold one.
  if ((objectA && !plainJson(a)) || (objectB && !plainJson(b))) return JSON.stringify(a) === JSON.stringify(b)
  if (!objectA || !objectB) return !objectA && !objectB && jsonLeaf(a) === jsonLeaf(b)
  const arrayA = Array.isArray(a)
  if (arrayA !== Array.isArray(b)) return false
  if (arrayA) {
    const listA = a as readonly unknown[]
    const listB = b as readonly unknown[]
    if (listA.length !== listB.length) return false
    for (let index = 0; index < listA.length; index++) {
      const itemA = listA[index]
      const itemB = listB[index]
      if (!sameJson(unwritten(itemA) ? null : itemA, unwritten(itemB) ? null : itemB)) return false
    }
    return true
  }
  // Keys in the order JSON writes them, so a reordered object differs as its text does.
  const recordA = a as JsonRecord
  const recordB = b as JsonRecord
  const keysA = Object.keys(recordA)
  const keysB = Object.keys(recordB)
  let indexB = nextWritten(recordB, keysB, 0)
  for (let indexA = nextWritten(recordA, keysA, 0); indexA < keysA.length; indexA = nextWritten(recordA, keysA, indexA + 1)) {
    if (indexB >= keysB.length || keysA[indexA] !== keysB[indexB]) return false
    if (!sameJson(recordA[keysA[indexA]], recordB[keysB[indexB]])) return false
    indexB = nextWritten(recordB, keysB, indexB + 1)
  }
  return indexB >= keysB.length
}

// ---------------------------------------------------------------------------------------- the copy on disk

interface CopyThread {
  id: string
  archivedAt?: string
  updatedAt?: string
  lineage?: { parentThreadId?: string }
}

/**
 * A computer's lists cut to at most `maxBytes` as JSON, for the copy kept on disk. Threads archived longest
 * ago go first, then the ones updated longest ago; a thread takes the subagents under it with it. The
 * threads that are kept are not changed.
 */
export function fitLists<T extends { threads: CopyThread[] }>(
  lists: T,
  maxBytes: number
): T {
  const size = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))
  if (size(lists) <= maxBytes) return lists
  const roots = lists.threads
    .filter((thread) => !thread.lineage)
    .sort(
      (a, b) =>
        Number(!a.archivedAt) - Number(!b.archivedAt) ||
        (a.archivedAt ?? a.updatedAt ?? '').localeCompare(b.archivedAt ?? b.updatedAt ?? '') ||
        a.id.localeCompare(b.id)
    )
  const step = Math.max(1, Math.ceil(roots.length / 20))
  for (let dropped = step; ; dropped += step) {
    const gone = new Set(roots.slice(0, dropped).map((thread) => thread.id))
    for (let grew = true; grew;) {
      grew = false
      for (const thread of lists.threads) {
        const parent = thread.lineage?.parentThreadId
        if (parent && gone.has(parent) && !gone.has(thread.id)) {
          gone.add(thread.id)
          grew = true
        }
      }
    }
    const fitted = { ...lists, threads: lists.threads.filter((thread) => !gone.has(thread.id)) }
    if (size(fitted) <= maxBytes || dropped >= roots.length) return fitted
  }
}
