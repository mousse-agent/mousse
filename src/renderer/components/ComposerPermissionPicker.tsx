import type { HarnessCaps } from '../../shared/harness/types'
import type { LlmProviderOption } from '../../shared/settings'
import { isRepeatClick } from '../lib/repeatClick'
import {
  describePermissionMode,
  effectivePermissionMode,
  isStricter,
  supportedPermissionModes,
  type PermissionLimits,
  type PermissionMode
} from '../../shared/permissionMode'
import { Check } from '../lib/icons'
import { permissionModeIcon } from '../lib/permissionModeIcon'

/** The chat's permission mode, as the composer's chip gets it: picked before the first message, a fork's to pick after it. */
export interface PermissionControl {
  mode: PermissionMode
  /** The thread has started, so its mode stays: the menu forks it into another one. */
  settled: boolean
  /** The selected agent's name ("Claude Code"). */
  agent: string
  caps?: Pick<HarnessCaps, 'toolControl' | 'autoPermissionMode'>
  limits?: PermissionLimits
  /** The most another computer lets this device use; no mode above it is offered. */
  ceiling?: PermissionMode
  onSelect: (mode: PermissionMode) => void
}

/** What each mode does on this agent, in one short line. */
function modeDescription(mode: PermissionMode, agent: string, sandboxOff: boolean): string {
  switch (mode) {
    case 'ask':
      return 'Asks before every command and file edit.'
    case 'accept_edits':
      return 'Edits go ahead; commands ask first.'
    case 'auto':
      return `Edits go ahead; ${agent} runs the commands it judges safe.`
    case 'full':
      return sandboxOff ? 'Runs everything without asking, sandbox off.' : 'Runs everything without asking.'
  }
}

/** The modes the menu offers, strictest first: those the model has, without the thread's own once it has started. */
export function offeredModes({ mode, settled, caps, limits, ceiling }: Pick<PermissionControl, 'mode' | 'settled' | 'caps' | 'limits' | 'ceiling'>): PermissionMode[] {
  // Without a snapshot yet the instance is assumed able: the daemon still refuses what it cannot enforce.
  return supportedPermissionModes(caps ?? { toolControl: 'exact' }, limits)
    .filter((entry) => !(settled && entry === mode) && !(ceiling && isStricter(ceiling, entry)))
}

/**
 * The mode a chat with this model starts in: the one wanted, or the nearest stricter one the model has. With none
 * stricter, or a listing that says nothing yet, it stays as it is, and the send says what the model has.
 */
export function modeOnModel(mode: PermissionMode, listing: Pick<LlmProviderOption, 'caps' | 'permissionLimits'> | undefined): PermissionMode {
  if (!listing?.caps) return mode
  return effectivePermissionMode(mode, supportedPermissionModes(listing.caps, listing.permissionLimits)).mode ?? mode
}

/**
 * The permission menu: one row per mode, strictest first, each with its icon, name and what it does on this agent in
 * one line, so every choice reads without hovering. Before the first message the chosen row is filled and checked.
 * After it each row forks the thread, and a last line says what stays behind.
 */
export function PermissionModeSection({ control, onPicked }: {
  control: PermissionControl
  /** Called after a pick, so the menu can close. */
  onPicked: () => void
}) {
  const { agent, limits, mode, settled } = control
  const offered = offeredModes(control)
  const approvesItself = control.caps !== undefined && supportedPermissionModes(control.caps, limits).join() === 'full'
  // Choosing a permission mode grants access: while the menu is open a theme's CSS is off (its colors stay), so it
  // cannot relabel the modes.
  return <div className="composer-mode-menu-section composer-permission-modes" data-mousse-guarded="" role="group" aria-label="Permissions">
    {offered.map((entry) => {
      const Icon = permissionModeIcon(entry)
      const name = settled ? `Fork in ${describePermissionMode(entry)}` : describePermissionMode(entry)
      const on = !settled && mode === entry
      const line = approvesItself ? `${agent} approves tools itself.` : modeDescription(entry, agent, limits?.sandboxOffInFull === true)
      return <button
        key={entry}
        type="button"
        role={settled ? 'menuitem' : 'menuitemradio'}
        {...(settled ? {} : { 'aria-checked': on })}
        aria-label={`${name}. ${line}`}
        className={`composer-permission-mode${on ? ' selected' : ''}`}
        onClick={(event) => {
          if (isRepeatClick(event)) return
          onPicked()
          if (!on) control.onSelect(entry)
        }}
      >
        <Icon size={15} aria-hidden="true" className="composer-permission-mode-icon" />
        <span className="composer-permission-mode-text">
          <span className="composer-permission-mode-name">{name}</span>
          <span className="composer-permission-mode-desc">{line}</span>
        </span>
        {settled ? null : <span className="composer-permission-mode-check" aria-hidden="true">{on ? <Check size={14} /> : null}</span>}
      </button>
    })}
    {settled ? <p className="composer-permission-stays">{offered.length ? 'Running subagents and the pull request link stay in this thread.' : `${agent} has no other mode.`}</p> : null}
  </div>
}
