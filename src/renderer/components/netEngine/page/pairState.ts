import type { LinkState } from '../../../../shared/netEngine/deviceState'
import type { RemoteLink } from '../../../../shared/bridge/remoteDevices'
import type { NetEngineDevice, NetEngineSshParked } from '../../../../shared/netEngine/local'
import { lastSeenLabel } from '../../../lib/netDevices'
import { mayWorkAnywhere, worksAnywhere, type PairWay } from '../../../../shared/netEngine/pairWays'
import type { Place } from './place'

/** What a device's state asks for, as a colour: nothing, an answer from this person, a problem, or that it's away. */
export type Tone = 'ok' | 'ask' | 'warn' | 'off'

/** The one line between the two cards. */
export interface PairLine {
  tone: Tone
  text: string
  detail?: string
  /** Try again helps: this computer dials the device at once. */
  again?: true
  /** It says no more than that all is well, or away: the page shows it by an icon, or not at all. */
  quiet?: true
  /** "last seen yesterday", for a device that is away. */
  seen?: string
}

/** A state that stops everything until someone does one thing: it takes the place of the ways. */
export interface PairFix {
  title: string
  text: string
  /**
   * `check`: ask it again now; `pair`: pair again; `retry`: go on with the pairing; `remove`: only Remove is left;
   * `connect`: connect a device of the old networking here.
   */
  action: 'check' | 'pair' | 'retry' | 'remove' | 'connect'
  button: string
}

const SSH_FIX: Readonly<Record<NetEngineSshParked, (name: string) => { text: string; detail: string }>> = {
  auth_denied: (name) => ({
    text: `SSH sign-in to ${name} was refused`,
    detail: 'Mousse uses your SSH keys or agent, never a password. Fix the key, then try again.'
  }),
  host_key_changed: (name) => ({
    text: `${name}’s SSH key changed`,
    detail: 'Add SSH again to check its new key. Mousse won’t sign in until then.'
  }),
  host_key_unknown: (name) => ({ text: `Check ${name}’s SSH key`, detail: 'Add SSH again to check its key.' })
}

/** The kind of route a device was tried over (`triedOver`). */
export type Tried = NonNullable<NetEngineDevice['route']>

/**
 * What to do when one direction to a device does not come up, by the route it uses. `in`: it can't reach the page's
 * computer; `out`: that computer can't reach it. That computer dials the device, so `out` was tried and failed; whether
 * the device ever tried to dial it, nothing there knows.
 */
function unreachableDetail(name: string, way: 'in' | 'out', tried: Tried | undefined, place: Place): string {
  if (tried === 'tailnet') return 'Keep Tailscale on and online on both computers, then try again.'
  if (tried === 'ssh') return `Check you can sign in to ${name} over SSH, then try again.`
  if (tried && tried !== 'lan') return `Check the address ${way === 'in' ? place.name : name} shares, then try again.`
  return way === 'in'
    ? `Keep Mousse open on ${name}, and check in its Devices that it uses ${place.name}.`
    : `${place.start} can't reach ${name}. Let Mousse through the firewall on ${name}, then try again.`
}

/** The line for a device whose link works, or may work again by itself. */
export function pairLine(
  device: Pick<RemoteLink, 'direction'> & { name: string },
  state: LinkState,
  /** None where the page's computer doesn't say them. */
  ways: readonly PairWay[] | undefined,
  { lastSeenAt, now, tried, place }: { lastSeenAt?: number; now: number; tried?: Tried; place: Place }
): PairLine {
  const name = device.name
  switch (state.kind) {
    case 'connected':
      return !ways || worksAnywhere(ways) || mayWorkAnywhere(ways) ? { tone: 'ok', text: 'Connected', quiet: true } : { tone: 'ok', text: 'Only on this network' }
    case 'removing':
      return { tone: 'off', text: 'Removing…' }
    case 'connecting':
      return { tone: 'off', text: 'Connecting…' }
    case 'pairing':
      return state.stuck
        ? { tone: 'warn', text: 'Still finishing the pairing…', detail: unreachableDetail(name, 'in', tried, place), again: true }
        : { tone: 'off', text: 'Finishing the pairing…' }
    case 'half':
      return {
        tone: 'warn',
        text: state.missing === 'in' ? `${name} isn’t using ${place.name} now` : `${place.start} can’t reach ${name}`,
        detail: unreachableDetail(name, state.missing, tried, place),
        again: true
      }
    case 'clock':
      return { tone: 'warn', text: 'One of the clocks is wrong', detail: `The clock on ${place.name} or ${name} looks wrong. Check the date and time.`, again: true }
    case 'ssh':
      return { tone: 'warn', ...SSH_FIX[state.why](name), again: true }
    case 'no_way':
      return { tone: 'warn', text: 'Every way to connect is off' }
    default: {
      const seen = lastSeenLabel(lastSeenAt, now)
      return {
        tone: 'off',
        text: seen ? `Offline, ${seen}` : 'Offline',
        quiet: true,
        ...(seen ? { seen } : {}),
        detail: `Mousse is closed on ${name}, or it’s on another network.`,
        ...(device.direction === 'in' ? {} : { again: true as const })
      }
    }
  }
}

/** The one thing to do for a device that can't connect until it's done, or undefined when its ways show instead. */
export function pairFix(device: Pick<RemoteLink, 'unfinished'> & { name: string }, state: LinkState, place: Place, step?: string): PairFix | undefined {
  const name = device.name
  if (state.kind === 'update')
    return state.who === 'here'
      ? {
          title: step ?? (place.other ? `${place.name}’s Mousse is too old` : 'This Mousse is too old'),
          text: `Update Mousse on ${place.name} to connect to ${name}.`,
          action: 'check',
          button: 'Check again'
        }
      : {
          title: step ?? 'Its Mousse is too old',
          text: `Update Mousse on ${name}. It can’t be done from here.`,
          action: 'check',
          button: 'Check again'
        }
  if (state.kind === 'pair_again')
    return state.why === 'removed_there'
      ? {
          title: 'Not let in',
          text: `Someone removed ${place.name} there. Pair again to use it.`,
          action: 'pair',
          button: 'Pair again'
        }
      : {
          title: 'Needs pairing again',
          text: `${place.start} has a new network key, so ${name} doesn’t know it any more.`,
          action: 'pair',
          button: 'Pair again'
        }
  if (state.kind === 'pairing' && device.unfinished)
    return state.retry
      ? {
          title: 'Pairing didn’t finish',
          text: 'Try again asks for the code once more.',
          action: 'retry',
          button: 'Try again'
        }
      : {
          title: 'Pairing didn’t finish',
          text: 'The link has run out. Remove it, then ask for a new link.',
          action: 'remove',
          button: 'Remove…'
        }
  return undefined
}

/** A device this computer hasn't seen for this long is asked about once: does it still belong here? */
export const STALE_MS = 90 * 24 * 60 * 60 * 1000
