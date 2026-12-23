import { ACCESS_PRESETS, accessPreset, accessPresetOf, type AccessPresetFields, type AccessPresetId } from '../net/accessPresets'
import { AGENT_REACHES, type BridgeAccessThere } from '../net/local'
import { PERMISSION_MODES } from '../permissionMode'
import type { LinkKind } from './deviceState'

/**
 * What one computer may do on another, for one device and each way on its own (`docs/plans/device-access.md`). Every
 * case has a name here: a page never works one out from several fields.
 */

/** A level that can be asked for (`AccessPresetId`), or no access at all. */
export type AccessLevel = 'none' | AccessPresetId
/** A level as it is now: `custom` when its settings are none of the three. */
export type AccessLevelNow = AccessLevel | 'custom'

/** What this computer asked the other one's owner for. The level is the one asked for. */
export type AccessAsk =
  | { state: 'none' }
  /** Its owner has not answered yet. */
  | { state: 'waiting'; level: AccessPresetId }
  /** Its owner pressed Not now. */
  | { state: 'declined'; level: AccessPresetId }
  /** Nobody answered in time (`accessAskMs`). */
  | { state: 'expired'; level: AccessPresetId }

type AccessThereNow =
  /** It is connected and has not said yet. `last`: what it was before. */
  | { kind: 'reading'; last?: AccessLevelNow }
  /** It can't be asked now. `last`: what it was, when this computer heard so since it started. */
  | { kind: 'offline'; last?: AccessLevelNow }
  | {
      kind: 'level'
      level: AccessLevelNow
      /** The levels this computer may lower itself to (`netEngine.access.lower`). */
      lower: AccessLevel[]
      /** The levels it can ask for (`netEngine.access.ask`): none while nothing is open to ask over. */
      raise: AccessPresetId[]
      /** With `custom`: what it may do there leaves out starting and working on threads. */
      noWork?: true
    }
  /** "Let my other devices work here" is off there: no computer does anything there, whatever its level. */
  | { kind: 'off' }
  /** `link`: the pairing itself needs something first (`linkState`). `one_way`: added over SSH from there, which never lets this one in. */
  | { kind: 'unavailable'; why: 'link' | 'one_way' }

/** What this computer may do on the other one, which only the other one decides, and what this computer asked it for. */
export type AccessThere = AccessThereNow & { ask: AccessAsk }

/** What the other computer (or a phone) may do on this one. This computer's owner decides it. */
export interface AccessHere {
  level: AccessLevelNow
  /** With `none`: the level it gets back when its access is turned on again. */
  kept?: AccessLevelNow
  /**
   * `now`: it can be changed. The others say what stands in the way: `offline`, it was never let in and that takes a
   * connection; `link`, the pairing itself needs something first; `one_way`, this computer added it over SSH.
   */
  change: 'now' | 'offline' | 'link' | 'one_way'
  /**
   * It may do things here and says it doesn't use this computer, for a while already: one let in starts by itself
   * within moments, but an older Mousse waited for its owner to ask for that there.
   */
  unused?: true
}

export interface DeviceAccess {
  /** Absent for a phone, which nothing runs on. */
  there?: AccessThere
  here: AccessHere
}

/** What the other computer's own answer says (`bridge.access.there`), as last heard, and whether it still counts. */
export interface AccessHeard {
  answer: Extract<BridgeAccessThere, { state: 'known' | 'refused' }>
  /** Heard over the connection that is up, and it has not said since that something changed. */
  fresh: boolean
}

export interface AccessFacts {
  link: LinkKind
  /** Added over SSH: only the computer that added the other one ever uses it. */
  ssh: boolean
  /** This computer uses it. */
  uses: boolean
  /** This computer's calls get there now. */
  online: boolean
  /** Something is open to ask over (the exchange `access.ts` keeps), in either direction. */
  open: boolean
  heard?: AccessHeard
  ask?: Exclude<AccessAsk, { state: 'none' }>
  /** It holds a grant of this computer. */
  granted: boolean
  /** It said it doesn't use this computer, long enough that it isn't just about to (`AccessHere.unused`). */
  unused?: boolean
  /** Its settings here, and whether they are switched off (`blocked`). */
  policy: AccessPresetFields & { blocked: boolean }
  phone: boolean
}

/** Nothing about a link in one of these can be used or asked for: the link itself comes first. */
const LINK_FIRST: ReadonlySet<LinkKind> = new Set(['removing', 'pair_again', 'pairing', 'update'])

const rank = (fields: AccessPresetFields): number[] => [
  Number(fields.work),
  Number(fields.terminal),
  Number(fields.editor),
  PERMISSION_MODES.indexOf(fields.maxPermissionMode),
  AGENT_REACHES.indexOf(fields.agentReach)
]

/** Whether `has` allows everything `wanted` does, setting by setting. */
export function covers(has: AccessPresetFields, wanted: AccessPresetFields): boolean {
  const mine = rank(has)
  return rank(wanted).every((value, at) => value <= mine[at]!)
}

/** Whether `wanted` takes something from `has` and gives nothing: the only change a computer may make for itself. */
export const narrower = (has: AccessPresetFields, wanted: AccessPresetFields): boolean => covers(has, wanted) && !covers(wanted, has)

const PRESET_IDS = ACCESS_PRESETS.map((preset) => preset.id)

/** The levels under and over the settings `has`; undefined for no access. */
function levelsFrom(has: AccessPresetFields | undefined): { lower: AccessLevel[]; raise: AccessPresetId[] } {
  if (!has) return { lower: [], raise: PRESET_IDS }
  return {
    lower: ['none', ...PRESET_IDS.filter((id) => narrower(has, accessPreset(id).fields))],
    raise: PRESET_IDS.filter((id) => narrower(accessPreset(id).fields, has))
  }
}

const levelOf = (fields: AccessPresetFields): AccessLevelNow => accessPresetOf(fields) ?? 'custom'

/** The level an answer gives: undefined when no computer may do anything there ("Let my other devices work here"). */
function levelHeard({ answer }: AccessHeard): AccessLevelNow | undefined {
  if (answer.state === 'refused') return 'none'
  if (answer.access.off) return undefined
  return answer.access.threads ? levelOf(answer.access) : 'none'
}

/** Whether the level `ask` is for is there already, by what the other computer said. */
export const heardCovers = ({ answer }: AccessHeard, level: AccessPresetId): boolean =>
  answer.state === 'known' && answer.access.threads && covers(answer.access, accessPreset(level).fields)

function thereOf(facts: AccessFacts): AccessThereNow {
  const { heard } = facts
  if (LINK_FIRST.has(facts.link)) return { kind: 'unavailable', why: 'link' }
  if (!facts.uses) {
    if (facts.ssh) return { kind: 'unavailable', why: 'one_way' }
    return facts.open ? { kind: 'level', level: 'none', ...levelsFrom(undefined) } : { kind: 'offline', last: 'none' }
  }
  const level = heard && levelHeard(heard)
  const last = level ? { last: level } : {}
  if (!facts.online) return { kind: 'offline', ...last }
  if (!heard?.fresh) return { kind: 'reading', ...last }
  if (!level) return { kind: 'off' }
  const { lower, raise } = levelsFrom(level === 'none' || heard.answer.state === 'refused' ? undefined : heard.answer.access)
  const noWork = level === 'custom' && heard.answer.state === 'known' && !heard.answer.access.work
  return { kind: 'level', level, lower, raise: facts.open ? raise : [], ...(noWork ? { noWork } : {}) }
}

function hereOf(facts: AccessFacts): AccessHere {
  const { policy } = facts
  const link = LINK_FIRST.has(facts.link)
  if (facts.granted) {
    const level = levelOf(policy)
    const change = link ? 'link' : 'now'
    if (policy.blocked) return { level: 'none', kept: level, change }
    return { level, change, ...(facts.unused && !link ? { unused: true } : {}) }
  }
  return { level: 'none', change: link ? 'link' : facts.ssh ? 'one_way' : facts.online && facts.open ? 'now' : 'offline' }
}

/** Both ways of one device. The only place that decides them. */
export function deviceAccess(facts: AccessFacts): DeviceAccess {
  const here = hereOf(facts)
  if (facts.phone) return { here }
  return { there: { ...thereOf(facts), ask: facts.ask ?? { state: 'none' } }, here }
}
