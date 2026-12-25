import type { LinkState } from '../../../../shared/netEngine/deviceState'
import type { NetEngineDevice, NetEngineSshParked } from '../../../../shared/netEngine/local'
import { lastSeenLabel } from '../../../lib/netDevices'
import { clockMessage, unreachableDetail } from '../engineRows'
import { mayWorkAnywhere, worksAnywhere, type PairWay } from '../../../../shared/netEngine/pairWays'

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

/** The line for a device whose link works, or may work again by itself. */
export function pairLine(
  device: NetEngineDevice,
  state: LinkState,
  ways: readonly PairWay[],
  { lastSeenAt, now }: { lastSeenAt?: number; now: number }
): PairLine {
  const name = device.name
  switch (state.kind) {
    case 'connected':
      return worksAnywhere(ways) || mayWorkAnywhere(ways) ? { tone: 'ok', text: 'Connected', quiet: true } : { tone: 'ok', text: 'Only on this network' }
    case 'removing':
      return { tone: 'off', text: 'Removing…' }
    case 'connecting':
      return { tone: 'off', text: 'Connecting…' }
    case 'pairing':
      return state.stuck
        ? { tone: 'warn', text: 'Still finishing the pairing…', detail: unreachableDetail(device, 'in'), again: true }
        : { tone: 'off', text: 'Finishing the pairing…' }
    case 'half':
      return {
        tone: 'warn',
        text: state.missing === 'in' ? `${name} isn’t using this computer now` : `This computer can’t reach ${name}`,
        detail: unreachableDetail(device, state.missing),
        again: true
      }
    case 'clock':
      return { tone: 'warn', text: 'One of the clocks is wrong', detail: clockMessage(name), again: true }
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
export function pairFix(device: NetEngineDevice, state: LinkState, step?: string): PairFix | undefined {
  const name = device.name
  if (state.kind === 'update')
    return state.who === 'here'
      ? {
          title: step ?? 'This Mousse is too old',
          text: `Update Mousse on this computer to connect to ${name}.`,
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
          text: 'Someone removed this computer there. Pair again to use it.',
          action: 'pair',
          button: 'Pair again'
        }
      : {
          title: 'Needs pairing again',
          text: `This computer has a new network key, so ${name} doesn’t know it any more.`,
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
