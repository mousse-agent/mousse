import { isStricter, type PermissionMode } from '../permissionMode'
import { AGENT_REACHES, type AgentReach, type BridgeNodePolicy } from './local'

/**
 * Three ways to set what another computer may do here at once, each a whole set of its per-device fields
 * (`bridge.policy`). Settings, Devices shows them as one control on each computer's row; fields that match none show
 * as Custom, and the single switches and Limits stay as they are. Blocked is left out: it keeps its own control.
 */
export type AccessPresetId = 'view' | 'work' | 'full'

/** Every field a preset sets. What the device may do with bots follows from them (`botLevelOf`). */
export interface AccessPresetFields {
  work: boolean
  terminal: boolean
  editor: boolean
  maxPermissionMode: PermissionMode
  agentReach: AgentReach
}

export interface AccessPreset {
  id: AccessPresetId
  label: string
  /** One short phrase for the row. */
  line: string
  /** What the device may then do here, for a tooltip. */
  detail: string
  fields: AccessPresetFields
}

export const ACCESS_PRESETS: readonly AccessPreset[] = [
  {
    id: 'view',
    label: 'View and chat',
    line: 'Reads threads · uses bots',
    detail:
      "Reads threads here and uses this computer's bots, within each bot's own permissions. It can't start, send to, steer or stop threads, see files or Git, open terminals or editors, or set bots up.",
    fields: {
      work: false,
      terminal: false,
      editor: false,
      maxPermissionMode: 'accept_edits',
      agentReach: 'launched'
    }
  },
  {
    id: 'work',
    label: 'Work on threads',
    line: 'Works on threads · no shell',
    detail:
      "Starts and works on threads here up to Auto-accept edits; its agents change only the threads they started. Uses this computer's bots without setting them up. No terminals or editor connections.",
    fields: {
      work: true,
      terminal: false,
      editor: false,
      maxPermissionMode: 'accept_edits',
      agentReach: 'launched'
    }
  },
  {
    id: 'full',
    label: 'Full control',
    line: 'Full access · terminals · editor',
    detail:
      "Works on every thread here in Full access, and its agents may change all threads. Opens terminals and editor connections: shell access as you. Sets up this computer's bots and makes new ones.",
    fields: {
      work: true,
      terminal: true,
      editor: true,
      maxPermissionMode: 'full',
      agentReach: 'all'
    }
  }
]

const PRESET_KEYS: ReadonlyArray<keyof AccessPresetFields> = ['work', 'terminal', 'editor', 'maxPermissionMode', 'agentReach']

/**
 * The preset `policy` matches, `custom` when it matches none, or undefined for a service that does not report every field
 * a preset sets (one from before the switches). This is what decides Full control (updates, other devices' access).
 */
export function accessPresetOf(
  policy: Pick<BridgeNodePolicy, 'terminal' | 'editor' | 'maxPermissionMode' | 'agentReach' | 'work'>
): AccessPresetId | 'custom' | undefined {
  if (policy.work === undefined || policy.agentReach === undefined) return undefined
  const found = ACCESS_PRESETS.find(({ fields }) => PRESET_KEYS.every((key) => policy[key] === fields[key]))
  return found?.id ?? 'custom'
}

export const isAccessPresetId = (value: unknown): value is AccessPresetId => ACCESS_PRESETS.some((preset) => preset.id === value)

export const accessPreset = (id: AccessPresetId): AccessPreset =>
  ACCESS_PRESETS.find((preset) => preset.id === id)!

/** Whether a device that had `before` may do less with `now`. Its limits on work count only when it could work at all. */
export function accessLowered(before: AccessPresetFields, now: AccessPresetFields): boolean {
  if ((before.terminal && !now.terminal) || (before.editor && !now.editor)) return true
  if (!before.work) return false
  return (
    !now.work ||
    isStricter(now.maxPermissionMode, before.maxPermissionMode) ||
    AGENT_REACHES.indexOf(now.agentReach) < AGENT_REACHES.indexOf(before.agentReach)
  )
}
