import type { Project } from '../../shared/types'
import { UNKNOWN_COMPUTER_NAME, useComputersStore } from './computers'
import { levelThere } from './levelThere'
import { LEVEL_WORDS } from './people'
import type { Device } from './netDevices'

/** What keeps threads of this computer from running on another one it knows. */
export interface CannotRun {
  /** In a word or two, for the end of its row. */
  note: string
  /** The whole of it, with no full stop. */
  reason: string
  /** What to do about it is on its card in Settings → Devices. Without this it is only a matter of waiting. */
  fix?: true
}

/**
 * Why nothing can be started on `device`, one of the user's other computers, now; undefined when it can. Every list
 * that offers computers to run on says it in these words, so none is missing or fails without a word.
 */
export function cannotRun({ name, state, computerStatus: status, there }: Device): CannotRun | undefined {
  const fix = (note: string, reason: string): CannotRun => ({ note, reason, fix: true })
  if (status?.kind === 'update')
    return fix('Needs an update', status.side === 'here' ? `This computer runs an older Mousse than ${name}` : `${name} runs an older Mousse`)
  if (there?.kind === 'unavailable')
    return there.why === 'one_way'
      ? fix('One way', `${name} added this computer over SSH, so only ${name} can use the other one`)
      : fix('Needs pairing', `${name} needs pairing with this computer`)
  if (status?.kind === 'offline' || (!status && state === 'closed') || (status?.kind === 'not_used' && there?.kind === 'offline'))
    return { note: 'Offline', reason: `${name} is offline` }
  const level = there && levelThere(there)
  if ((level === 'off' || level === 'read') && there?.ask.state === 'waiting') return fix('Asked', `You asked ${name} for access, and someone has to say yes there`)
  if (level === 'off' || status?.kind === 'not_used') return fix('No access', `${name} hasn’t given this computer access`)
  if (level === 'read') return fix(LEVEL_WORDS.read, `This computer is ${LEVEL_WORDS.read} on ${name}`)
  if (status?.kind === 'denied') return fix('No access', `${name} refused this computer`)
  if (state === 'connecting') return { note: 'Connecting…', reason: `${name} is connecting` }
  return undefined
}

/**
 * The same for what a row of another computer names (`node`): why nothing can be started or written there. Undefined on
 * this computer, and where waiting is all it takes: what to do while a computer is away is each place's own.
 */
export function cannotRunOn(node: string | undefined, devices: readonly Device[] = useComputersStore.getState().devices): CannotRun | undefined {
  const device = node ? devices.find((entry) => entry.node === node) : undefined
  const why = device && cannotRun(device)
  return why?.fix && why
}

/** Why no thread can start in a project where it is; undefined when one can. Whatever starts one asks here. */
export function cannotStartIn(
  { node, offline, notShared }: Pick<Project, 'node' | 'offline' | 'notShared'>,
  devices: readonly Device[] = useComputersStore.getState().devices
): CannotRun | undefined {
  const why = cannotRunOn(node, devices)
  if (why || !(offline || notShared)) return why
  const name = devices.find((entry) => entry.node === node)?.name ?? UNKNOWN_COMPUTER_NAME
  return offline ? { note: 'Offline', reason: `${name} is offline` } : { note: 'Not shared', reason: `${name} is not sharing its projects with this computer` }
}
