import type { BridgeAccessThere, BridgeNodePolicy } from '../../../../shared/net/local'
import { DEVICE_NAME_SHOWN_MAX, cleanDeviceName } from '../../../../shared/bridge/deviceName'
import type { AskedLevel, Level, NewPerson } from '../../../../shared/people'
import type { SelectOption } from '../../ui/Select'

const NAMES: Readonly<Record<Level, string>> = { off: 'No access', read: 'Read-only', full: 'Full' }
/** A level of access as the page says it, no access included. */
export const levelName = (level: Level): string => NAMES[level]

const option = <T extends Level>(value: T): SelectOption<T> => ({ value, label: levelName(value), textValue: levelName(value) })
/** What a device may be given, beside nothing at all. */
export const ACCESS_OPTIONS: SelectOption<AskedLevel>[] = [option('read'), option('full')]

/** What another computer's request for `level` asks this owner, by what it may do here now. */
export function asksForWords(level: AskedLevel, now: Level): { question: (name: string) => string; line: string } {
  const wants = `“${levelName(level)}”`
  return now === 'off'
    ? { question: (name) => `Let ${name} use this computer?`, line: `It asks for ${wants}.` }
    : { question: (name) => `Let ${name} do more here?`, line: `It has “${levelName(now)}” and asks for ${wants}.` }
}

/** What a device may do here, as its Access shows it. */
export const accessChoice = (policy: BridgeNodePolicy): AskedLevel => (policy.maxPermissionMode === 'full' ? 'full' : 'read')

/** What this computer may do there, in the same words as the left card; undefined until the device said so. */
export const accessThereWords = (there: BridgeAccessThere | undefined): string | undefined =>
  there?.state === 'known' ? levelName(there.access.level) : undefined

/** Until the page asks whose a device is, one let in here is somebody of its own, with the device's name. */
export const asSomebody = (device: string, level: Level): NewPerson => ({
  name: cleanDeviceName(device, 'A device').slice(0, DEVICE_NAME_SHOWN_MAX),
  level
})
