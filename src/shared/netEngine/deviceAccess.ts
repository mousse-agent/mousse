import type { BridgeAccessThere } from '../net/local'
import type { AskedLevel, Level } from '../access'
import type { LinkKind } from './deviceState'

/**
 * What one computer may do on another, for one device and each way on its own (`docs/plans/access-by-device.md`). Every
 * case has a name here: a page never works one out from several fields.
 */

/** What this computer asked the other one's owner for. The level is the one asked for. */
export type AccessAsk =
  | { state: 'none' }
  /** Its owner has not answered yet. */
  | { state: 'waiting'; level: AskedLevel }
  /** Its owner pressed Not now. */
  | { state: 'declined'; level: AskedLevel }
  /** Nobody answered in time (`accessAskMs`). */
  | { state: 'expired'; level: AskedLevel }

type AccessThereNow =
  /** It is connected and has not said yet. `last`: what it was before. */
  | { kind: 'reading'; last?: Level }
  /** It can't be asked now. `last`: what it was, when this computer heard so since it started. */
  | { kind: 'offline'; last?: Level }
  | {
      kind: 'level'
      level: Level
      /** The levels it can ask for (`netEngine.access.ask`): none while nothing is open to ask over. */
      raise: AskedLevel[]
    }
  /** `link`: the pairing itself needs something first (`linkState`). `one_way`: added over SSH from there, which never lets this one in. */
  | { kind: 'unavailable'; why: 'link' | 'one_way' }

/** What this computer may do on the other one, which only the other one decides, and what this computer asked it for. */
export type AccessThere = AccessThereNow & { ask: AccessAsk }

/** The level in it, as far as that is known, whatever stands in the way of using the other computer now. */
export const levelThere = (there: AccessThere): Level | undefined =>
  there.kind === 'level' ? there.level : there.kind === 'offline' || there.kind === 'reading' ? there.last : undefined

/** What the other computer (or a phone) may do on this one. This computer decides it. */
export interface AccessHere {
  /** Nobody has picked a mode for it yet, so it is Off. */
  fresh?: true
  level: Level
  /**
   * `now`: its mode can be changed. The others say what stands in the way of one that this computer only uses so far:
   * `offline`, letting it in takes a connection; `link`, the pairing itself needs something first; `one_way`, this
   * computer added it over SSH.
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
  /** What it may do here, once somebody has picked a mode for it. */
  level?: Level
  phone: boolean
}

/** Nothing about a link in one of these can be used or asked for: the link itself comes first. */
const LINK_FIRST: ReadonlySet<LinkKind> = new Set(['removing', 'pair_again', 'pairing', 'update'])

const levelHeard = ({ answer }: AccessHeard): Level => (answer.state === 'refused' ? 'off' : answer.access.level)
const raiseFrom = (level: Level): AskedLevel[] => (level === 'off' ? ['read', 'full'] : level === 'read' ? ['full'] : [])
/** Whether somebody with `level` can do all that `asked` gives. */
export const covers = (level: Level, asked: AskedLevel): boolean => level === 'full' || level === asked

/** Whether the level `ask` is for is there already, by what the other computer said. */
export const heardCovers = (heard: AccessHeard, level: AskedLevel): boolean => covers(levelHeard(heard), level)

function thereOf(facts: AccessFacts): AccessThereNow {
  const { heard } = facts
  if (LINK_FIRST.has(facts.link)) return { kind: 'unavailable', why: 'link' }
  if (!facts.uses) {
    if (facts.ssh) return { kind: 'unavailable', why: 'one_way' }
    return facts.open ? { kind: 'level', level: 'off', raise: raiseFrom('off') } : { kind: 'offline', last: 'off' }
  }
  const last = heard ? { last: levelHeard(heard) } : {}
  if (!facts.online) return { kind: 'offline', ...last }
  if (!heard?.fresh) return { kind: 'reading', ...last }
  const level = levelHeard(heard)
  return { kind: 'level', level, raise: facts.open ? raiseFrom(level) : [] }
}

function hereOf(facts: AccessFacts): AccessHere {
  const link = LINK_FIRST.has(facts.link)
  const { level = 'off' } = facts
  const fresh = facts.level ? {} : { fresh: true as const }
  if (facts.granted) return { ...fresh, level, change: 'now', ...(facts.unused && !link && level !== 'off' ? { unused: true } : {}) }
  return { ...fresh, level: 'off', change: link ? 'link' : facts.ssh ? 'one_way' : facts.online && facts.open ? 'now' : 'offline' }
}

/** Both ways of one device. The only place that decides them. */
export function deviceAccess(facts: AccessFacts): DeviceAccess {
  const here = hereOf(facts)
  if (facts.phone) return { here }
  return { there: { ...thereOf(facts), ask: facts.ask ?? { state: 'none' } }, here }
}
