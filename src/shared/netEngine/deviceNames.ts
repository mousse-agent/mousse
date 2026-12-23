/**
 * What a device is called here. Its real name comes from the device itself: when it pairs, in each `hello`, or as the
 * label it gave the account. Mousse Plus lists only its system ("Windows x64", "Android arm64"), so until the device
 * has said a name it goes by what it is ("Windows PC", "Android phone"), and that gives way to the first real name.
 */

/** The system text the network helper gives Plus: a system, then its processor. */
const SYSTEM = /^(macos|darwin|windows|linux|android|ios)(?:\s+(?:arm64|aarch64|arm|x64|x86_64|x86|riscv64))?$/i

const KINDS = new Map([
  ['macos', 'Mac'],
  ['darwin', 'Mac'],
  ['windows', 'Windows PC'],
  ['linux', 'Linux computer'],
  ['android', 'Android phone'],
  ['ios', 'iPhone']
])

/** Names nobody gave the device: what it is, what phone apps called themselves, and the helper's own stand-in. */
const NOT_NAMES = new Set([...KINDS.values(), 'Phone', 'Computer', 'Mousse app'])

/** What a device is, from the system text Plus lists for it. */
export function kindName(system: string, phone: boolean): string {
  const found = KINDS.get(SYSTEM.exec(system.trim())?.[1]?.toLowerCase() ?? '')
  return found ?? (phone ? 'Phone' : 'Computer')
}

/** `Computer 04a1b2c3`: a device no list and no pairing named. */
export const shortName = (identity: string): string => `Computer ${identity.slice(0, 8)}`

/** Whether `name` says only what a device is, so a name the device gives itself takes its place. */
export const isStandIn = (name: string): boolean => NOT_NAMES.has(name) || SYSTEM.test(name)

/** `name` as a row shows it: a system text reads as what the device is, any other name stays. */
export const shownName = (name: string, phone: boolean): string =>
  SYSTEM.test(name) || name === 'Mousse app' ? kindName(name, phone) : name

/** A name a device said, as one may be kept: printable text only, trimmed and bounded as a link's name is. */
export const cleanName = (said: string): string => said.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80)
