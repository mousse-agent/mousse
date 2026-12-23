import type { Thread } from '../../shared/types'
import { Server } from '../lib/icons'
import { UNKNOWN_COMPUTER_NAME, computerOfTurns, offlineLabel, threadComputerState, useComputer, type ComputerState } from '../lib/computers'
import '../styles/computers.css'

/** What a badge is on: a thread, a project that is on the computer, or a bot that lives there. */
export type BadgeOf = 'thread' | 'project' | 'bot'

/** The words a badge gives as its tooltip and accessible name. */
export function computerBadgeTitle(name: string, state: ComputerState, offline = 'Offline', of: BadgeOf = 'thread'): string {
  // A thread runs on a computer; a project is on it; a bot lives there.
  const lead = of === 'project' ? `On ${name}` : of === 'bot' ? `Lives on ${name}` : `Runs on ${name}`
  if (state === 'online') return lead
  if (state === 'not-shared') return `${lead} · ${name} is not sharing its threads with this computer`
  return `${lead} · ${offline}`
}

interface ComputerBadgeViewProps {
  name: string
  state: ComputerState
  /** Show the name beside the icon (cards, headers); the compact row shows the icon alone. */
  withName?: boolean
  offline?: string
  /** What the badge is on: a thread (the default), or a project, which is named "On <computer>". */
  of?: BadgeOf
  /** Give the words as a hover tooltip too; off where the row's own hover card already names the computer. */
  tooltip?: boolean
  className?: string
}

/**
 * Which computer runs a thread. One that cannot be reached (offline, or not sharing its threads) has its icon struck
 * through; the tooltip says which and since when.
 */
export function ComputerBadgeView({ name, state, withName = false, offline, of, tooltip = true, className }: ComputerBadgeViewProps) {
  const title = computerBadgeTitle(name, state, offline, of)
  return (
    <span className={`computer-badge${className ? ` ${className}` : ''}`} data-state={state} data-of={of} title={tooltip ? title : undefined}>
      <span className="computer-badge-icon">
        <Server size={withName ? 11 : 12} strokeWidth={2} aria-label={title} />
      </span>
      {withName && <span className="computer-badge-name">{name}</span>}
    </span>
  )
}

/** One of the other computers a project is also on. */
export interface AlsoOnComputer {
  name: string
  state: ComputerState
  offline?: string
}

/** "Also on" and one line per computer, each with its state when it cannot be reached. */
export function alsoOnTitle(computers: readonly AlsoOnComputer[]): string {
  const line = ({ name, state, offline = 'Offline' }: AlsoOnComputer) =>
    state === 'online' ? name : state === 'not-shared' ? `${name} · not sharing its threads` : `${name} · ${offline}`
  return ['Also on', ...computers.map((computer) => `• ${line(computer)}`)].join('\n')
}

/**
 * A project of this computer that other computers hold too: one icon however many there are, listing them on hover.
 * The local copy is online even when every other computer on the list is offline.
 */
export function AlsoOnBadge({ computers, className }: { computers: readonly AlsoOnComputer[]; className?: string }) {
  if (!computers.length) return null
  const title = alsoOnTitle(computers)
  return (
    <span className={`computer-badge${className ? ` ${className}` : ''}`} data-state="online" title={title}>
      <span className="computer-badge-icon">
        <Server size={12} strokeWidth={2} aria-label={title} />
      </span>
    </span>
  )
}

/** The badge of a thread row; nothing for a thread of this computer. */
export function ThreadComputerBadge({ thread, withName, of, tooltip, className }: { thread: Pick<Thread, 'node' | 'offline' | 'notShared' | 'runsOn'>; withName?: boolean; of?: BadgeOf; tooltip?: boolean; className?: string }) {
  const on = computerOfTurns(thread)
  const computer = useComputer(on.node)
  if (!on.node) return null
  let state = threadComputerState(thread, computer)
  if (of === 'project' && computer) {
    // A current connection status wins over a cached project's offline flag.
    const isOffline = computer.status ? computer.status.kind === 'offline' : !computer.online
    state = isOffline ? 'offline' : threadComputerState({ notShared: thread.notShared }, undefined)
  }
  return (
    <ComputerBadgeView
      name={computer?.name ?? on.name ?? UNKNOWN_COMPUTER_NAME}
      state={state}
      withName={withName}
      offline={offlineLabel(computer, Date.now())}
      of={of}
      tooltip={tooltip}
      className={className}
    />
  )
}
