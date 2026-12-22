import { ACCESS_PRESETS, accessPreset, accessPresetOf, type AccessPresetFields, type AccessPresetId } from '../../../../shared/net/accessPresets'
import type { BridgeNodePolicy } from '../../../../shared/net/local'
import type { SelectOption } from '../../ui/Select'

export type AccessChoice = AccessPresetId | 'custom'

const PRESET_OPTIONS: readonly SelectOption<AccessChoice>[] = ACCESS_PRESETS.map((preset) => ({
  value: preset.id,
  label: preset.label,
  textValue: preset.label
}))

/** What a device may be given: a phone never opens terminals or editors, so it has the first two only. */
export const accessOptions = (phone: boolean, value: AccessChoice): SelectOption<AccessChoice>[] =>
  phone
    ? PRESET_OPTIONS.filter((option) => option.value !== 'full')
    : [...PRESET_OPTIONS, { value: 'custom', label: value === 'custom' ? 'Custom' : 'Custom…', textValue: 'Custom' }]

export const accessName = (choice: AccessChoice): string => (choice === 'custom' ? 'Custom' : accessPreset(choice).label)

/** What a device may do here, as its Access shows it. Bots have their own row, so they never make it Custom. */
export function accessChoice(policy: BridgeNodePolicy, phone: boolean): AccessChoice {
  if (phone) return policy.work === false ? 'view' : 'work'
  return accessPresetOf(policy) ?? (policy.work === false ? 'view' : 'work')
}

/**
 * The change picking `choice` makes. Which bots the device can use has its own row and stays; setting bots up goes with
 * a lower choice, so what the row says is all the device can do. Picking a higher one never turns it on.
 */
export function accessChange(choice: AccessPresetId, phone: boolean, now: BridgeNodePolicy): Partial<AccessPresetFields> {
  const { bots: _bots, ...fields } = accessPreset(choice).fields
  const lower = now.bots === 'full' && (choice === 'view' || (choice === 'work' && !phone))
  return { ...(phone ? { work: choice !== 'view' } : fields), ...(lower ? { bots: 'use' } : {}) }
}

/** The fields `change` sets, as they are now: what Undo sends back. */
export const before = <K extends keyof BridgeNodePolicy>(policy: BridgeNodePolicy, change: Partial<Pick<BridgeNodePolicy, K>>) =>
  Object.fromEntries(Object.keys(change).map((key) => [key, policy[key as K]]))
