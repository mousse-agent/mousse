/**
 * The people this computer knows, and which computers and phones are whose (`docs/plans/access-by-person.md`): what
 * Settings → Devices, `mousse-cli`, pairing and the phone app ask and are told.
 *
 * Every method answers for the computer that is asked. A window names another one with `node`, as for any routed call;
 * without it, it is this computer. All of it needs Full there, and a change is the owner's alone: from this computer, or
 * from another computer that is theirs (`OWNER_ONLY`). Another computer that places or removes itself can't take that back,
 * so it sends `confirmed: true` with it, once its person said so (`NEEDS_CONFIRM`).
 */
import type { Person, PersonId, ProjectScope } from './accessByPerson'

export type Level = Person['level']
export const LEVELS: readonly Level[] = ['off', 'read', 'full']
/** A level that can be asked for (`netEngine.access.ask`). */
export type AskedLevel = Exclude<Level, 'off'>

/** Somebody this computer doesn't know yet. `projects` goes with `read` only; left out: all of them. */
export interface NewPerson {
  name: string
  level: Level
  projects?: ProjectScope
}
/**
 * Whose a device is: mine (`ME`), somebody's this computer knows, or somebody's new. Pairing takes it as `whose`:
 * `netEngine.approve`, `netEngine.invite` with kind `link`, `netEngine.account.answer`, `netEngine.access.answer`,
 * `netEngine.access.let` and `bridge.allow`. Left out: the device is in nobody's hands (`PeopleView.unplaced`) and Off.
 */
export type Whose = PersonId | NewPerson

export const PEOPLE_METHODS = [
  /** `{}` → `PeopleView`. */
  'people.list',
  /** `{ device, whose }` → `PeopleView`. Moves the device to that person; a new one is made with it. */
  'people.place',
  /** `{ person, name?, level?, projects? }` → `PeopleView`. Not for `ME`. What a lowered level ends is ended. */
  'people.change',
  /** `{ change: PeopleChange }` → `PersonEnds`: what that change would end. It changes nothing. */
  'people.ends',
  /** `{ device }` → `PeopleView`. Ends every pairing with the device. */
  'people.remove',
  /** `{ device }` → `PeopleView`. A device that is only used from there may use that computer too, as the person it belongs to. */
  'people.let',
  /** `{ person }` → `DeviceActivity`: what they did there lately, and the "Always" rules they made. */
  'people.activity',
  /** `{ person, threadId?, ruleId? }` → `DeviceRulesCleared`. One of those rules, by its thread and its id, or all of them. */
  'people.clearRules'
] as const
export type PeopleMethod = (typeof PEOPLE_METHODS)[number]

/** The code a computer refuses such a change with while nobody confirmed it. */
export const NEEDS_CONFIRM = 'needs_confirm'

/** What `people.ends` is asked about: the params of the change itself. */
export type PeopleChange =
  | { device: string; whose: Whose }
  | { person: PersonId; name?: string; level?: Level; projects?: ProjectScope }
  | { device: string; remove: true }

/** How much of what the person has going there would end, by kind; a kind with none is 0. */
export interface PersonEnds {
  turns: number
  messages: number
  goals: number
  schedules: number
  terminals: number
  /** Editor connections. Absent when there are none, and from a computer whose Mousse doesn't count them. */
  editors?: number
}

/** One computer or phone, however many pairings there are with it. */
export interface PersonDevice {
  /** The id of one of its pairings, which every method here takes for all of them. */
  device: string
  name: string
  kind: 'computer' | 'phone'
  /** Which way the pairing works: `in`, it uses this computer; `out`, this computer uses it. */
  direction: 'both' | 'in' | 'out'
  online: boolean
  version?: string
  platform?: string
  /** It is the one that asks. */
  caller?: true
  /** Its removal started and has not finished: remove it again. */
  removing?: true
}

/** A person as the page shows them. Each has a device: somebody whose last one goes is forgotten. */
export interface PersonRow extends Person {
  devices: PersonDevice[]
}

export interface PeopleView {
  /** `ME` first (without this computer itself, and with no device maybe), the others by name. */
  people: PersonRow[]
  /**
   * "Whose are these?": devices nobody has placed. `level`: what they may do until then, which is Off but for one that
   * was paired before there were people. None of them is me.
   */
  unplaced: Array<PersonDevice & { level: Level }>
  /** The projects that can be ticked. `null` in a `ProjectScope` is the line for threads in no project. */
  tickable: Array<{ id: string; name: string }>
  /** Whether the one that asks may change any of it. */
  mayChange: boolean
}

/** One thing a person did (`people.activity`), with the name of the device they did it on. */
export interface PersonActivityEntry {
  device: string
}

/** Who sent a message, by the names whoever asks may be shown: their device, and the person when it is somebody else. */
export interface MessageSender {
  device: string
  person?: string
}
/**
 * `threads.senders` (`{ threadId }`): the messages of a thread that were not sent on the device that asks, by the run a
 * message started (its `turnId`), or by its own id while it waits and when it joined a running turn. No id of a device or a person is in it.
 */
export interface ThreadSenders {
  senders: Record<string, MessageSender>
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export const isLevel = (value: unknown): value is Level => LEVELS.includes(value as Level)
export const PERSON_NAME_MAX = 64
export const isPersonName = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= PERSON_NAME_MAX && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)
export const isPersonId = (value: unknown): value is PersonId => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
export const isProjectScope = (value: unknown): value is ProjectScope =>
  value === null ||
  (Array.isArray(value) &&
    value.length <= 10_000 &&
    new Set(value).size === value.length &&
    value.every((id) => id === null || (typeof id === 'string' && !!id && id.length <= 256)))

/** `whose` as pairing and `people.place` take it: nothing else in it, and projects only with `read`. */
export function isWhose(value: unknown): value is Whose {
  if (!isObject(value)) return isPersonId(value)
  const { name, level, projects, ...rest } = value
  return !Object.keys(rest).length && isPersonName(name) && isLevel(level) && (projects === undefined || (isProjectScope(projects) && (projects === null || level === 'read')))
}

/** The words of a refusal, by its reason (`error.details.reason`): whose choice it was, and the way on. */
export const REFUSAL_WORDS = {
  off: "The owner hasn't given you access to this computer. Ask for it, or use your own computer.",
  read_only: 'The owner lets you read on this computer. Ask for Full, or start this from your own computer.',
  owner_only: 'Only the owner of this computer changes that, from one of their own computers.'
} as const
export type RefusalReason = keyof typeof REFUSAL_WORDS
