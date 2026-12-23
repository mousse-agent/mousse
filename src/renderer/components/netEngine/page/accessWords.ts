import { ACCESS_PRESETS, accessPreset, accessPresetOf, type AccessPresetFields, type AccessPresetId } from '../../../../shared/net/accessPresets'
import type { BridgeAccessThere, BridgeNodePolicy } from '../../../../shared/net/local'
import type { AccessLevelNow } from '../../../../shared/netEngine/deviceAccess'
import type { SelectOption } from '../../ui/Select'

export type AccessChoice = AccessPresetId | 'custom'

const PRESET_OPTIONS: readonly SelectOption<AccessChoice>[] = ACCESS_PRESETS.map((preset) => ({
  value: preset.id,
  label: preset.label,
  textValue: preset.label
}))

/** What a device may be given. A phone has no switches of its own to set one by one, so it never has Custom. */
export const accessOptions = (phone: boolean, value: AccessChoice): SelectOption<AccessChoice>[] =>
  phone
    ? [...PRESET_OPTIONS]
    : [...PRESET_OPTIONS, { value: 'custom', label: value === 'custom' ? 'Custom' : 'Custom…', textValue: 'Custom' }]

export const accessName = (choice: AccessChoice): string => (choice === 'custom' ? 'Custom' : accessPreset(choice).label)

/** A level of access as the page says it, no access included. */
export const levelName = (level: AccessLevelNow): string => (level === 'none' ? 'No access' : accessName(level))

const LEVELS: readonly AccessLevelNow[] = ['none', 'view', 'work', 'custom', 'full']
export const levelsInOrder = (levels: readonly AccessLevelNow[]): AccessLevelNow[] => LEVELS.filter((level) => levels.includes(level))

/** What another computer's request for `level` asks this owner, by what it may do here now. */
export function asksForWords(level: AccessPresetId, now: AccessLevelNow): { question: (name: string) => string; line: string } {
  const wants = `“${levelName(level)}”`
  return now === 'none'
    ? { question: (name) => `Let ${name} use this computer?`, line: `It asks for ${wants}.` }
    : { question: (name) => `Let ${name} do more here?`, line: `It has “${levelName(now)}” and asks for ${wants}.` }
}

/** What a device may do here, as its Access shows it. A phone shows the nearest: it has no Custom. */
export function accessChoice(policy: BridgeNodePolicy, phone: boolean): AccessChoice {
  const nearest = policy.work === false ? 'view' : policy.maxPermissionMode === 'full' ? 'full' : 'work'
  return phone ? nearest : (accessPresetOf(policy) ?? nearest)
}

/** What this computer may do there, in the same words as the left card; undefined until the device said so. */
export function accessThereWords(there: BridgeAccessThere | undefined): string | undefined {
  if (there?.state !== 'known') return undefined
  const { access } = there
  if (!access.threads) return 'Nothing'
  // What its owner's own card says. It may let no other computer work there at all, whatever this one's limits are.
  const choice = accessPresetOf(access) ?? 'custom'
  return accessName(choice === 'custom' && !access.work && !access.terminal && !access.editor ? 'view' : choice)
}

/** The change picking `choice` makes: every field of the preset. Which bots the device can use has its own row and stays. */
export const accessChange = (choice: AccessPresetId): AccessPresetFields => ({ ...accessPreset(choice).fields })

/** The fields `change` sets, as they are now: what Undo sends back. */
export const before = <K extends keyof BridgeNodePolicy>(policy: BridgeNodePolicy, change: Partial<Pick<BridgeNodePolicy, K>>) =>
  Object.fromEntries(Object.keys(change).map((key) => [key, policy[key as K]]))
