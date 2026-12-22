import { ACCESS_PRESETS, accessPreset, accessPresetOf, type AccessPresetFields, type AccessPresetId } from '../../../../shared/net/accessPresets'
import type { BridgeNodePolicy } from '../../../../shared/net/local'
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

/** What a device may do here, as its Access shows it. A phone shows the nearest: it has no Custom. */
export function accessChoice(policy: BridgeNodePolicy, phone: boolean): AccessChoice {
  const nearest = policy.work === false ? 'view' : policy.maxPermissionMode === 'full' ? 'full' : 'work'
  return phone ? nearest : (accessPresetOf(policy) ?? nearest)
}

/** The change picking `choice` makes: every field of the preset. Which bots the device can use has its own row and stays. */
export const accessChange = (choice: AccessPresetId): AccessPresetFields => ({ ...accessPreset(choice).fields })

/** The fields `change` sets, as they are now: what Undo sends back. */
export const before = <K extends keyof BridgeNodePolicy>(policy: BridgeNodePolicy, change: Partial<Pick<BridgeNodePolicy, K>>) =>
  Object.fromEntries(Object.keys(change).map((key) => [key, policy[key as K]]))
