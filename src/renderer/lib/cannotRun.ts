import { accessPreset } from '../../shared/net/accessPresets'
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
  if (there?.kind === 'off') return fix('Turned off', `“Let my other devices work here” is off on ${name}`)
  const level = there?.kind === 'level' ? there.level : there?.last
  const only = level === 'none' || level === 'view' || (there?.kind === 'level' && there.noWork)
  if (only && there?.ask.state === 'waiting') return fix('Asked', `You asked ${name} for access, and someone has to say yes there`)
  if (level === 'none' || status?.kind === 'not_used') return fix('No access', `${name} hasn’t given this computer access`)
  if (only) return fix(accessPreset('view').label, `${name} doesn’t let this computer start threads`)
  if (status?.kind === 'denied') return fix('No access', `${name} refused this computer`)
  if (state === 'connecting') return { note: 'Connecting…', reason: `${name} is connecting` }
  return undefined
}
