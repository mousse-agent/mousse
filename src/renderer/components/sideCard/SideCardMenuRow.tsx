import type { ReactNode } from 'react'
import { Check, ChevronRight } from '../../lib/icons'
import { menuRowLabel } from './deviceMenu'

interface SideCardMenuRowProps {
  icon: ReactNode
  label: string
  active: boolean
  disabled?: boolean
  /** Why the row is disabled, or what picking it does instead (`note`); heard and shown as a tooltip. */
  reason?: string
  /** A status or action at the row's end, such as Offline or Retry. */
  note?: ReactNode
  workspaceChoice?: string
  onSelect: () => void
  /** It can't be picked until something is done elsewhere, which this opens. */
  onFix?: () => void
}

/**
 * A radio row of a side card menu. A disabled row stays focusable so keyboard users
 * can reach it and hear why; activating it does nothing, or opens where that is put right (`onFix`).
 */
export function SideCardMenuRow({ icon, label, active, disabled = false, reason, note, workspaceChoice, onSelect, onFix }: SideCardMenuRowProps) {
  const explained = disabled || Boolean(note), elsewhere = Boolean(onFix)
  return (
    <button
      type="button"
      role={elsewhere ? 'menuitem' : 'menuitemradio'}
      tabIndex={-1}
      aria-checked={elsewhere ? undefined : active}
      aria-disabled={(disabled && !onFix) || undefined}
      aria-label={explained ? menuRowLabel(label, reason) : undefined}
      title={explained ? reason : undefined}
      className={`side-card-device-item${onFix ? ' fix' : ''}`}
      data-workspace-choice={workspaceChoice}
      onClick={onFix ?? (disabled ? undefined : onSelect)}
    >
      {icon}
      <span className="side-card-device-item-label">{label}</span>
      {note && <span className="side-card-device-item-note" aria-hidden="true">{note}</span>}
      {elsewhere && <ChevronRight size={13} aria-hidden="true" />}
      {active && !explained && <Check size={13} className="side-card-device-check" aria-hidden="true" />}
    </button>
  )
}
