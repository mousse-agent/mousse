import { ACCESS_PRESETS } from '../net/accessPresets'
import type { AgentReach } from '../net/local'
import { describePermissionMode, isStricter, type PermissionMode } from '../permissionMode'

/** Work on another computer that runs in a stricter mode than was asked, because of the limit that computer set for this one. */
export interface DeviceModeLimit {
  asked: PermissionMode
  mode: PermissionMode
}

/** `mode` against the `asked` one; undefined when the work got what was asked. */
export const deviceModeLimit = (asked: PermissionMode, mode: PermissionMode): DeviceModeLimit | undefined =>
  isStricter(mode, asked) ? { asked, mode } : undefined

/** What was asked, what it got and whose limit did it. `starter` is the computer that started the work, the one the limit is for. */
export const deviceModeLimitText = ({ asked, mode }: DeviceModeLimit, computer: string, starter = 'this computer'): string =>
  `It runs in ${describePermissionMode(mode)}, not ${describePermissionMode(asked)}: the most ${computer} lets ${starter} use.`

/** The same for the chat of the thread that started it. It names no single piece of work, so one line does for many. */
export const deviceModeLimitNote = ({ asked, mode }: DeviceModeLimit, computer: string): string =>
  `What this thread starts on ${computer} runs in ${describePermissionMode(mode)}, not ${describePermissionMode(asked)}: the most ${computer} lets this computer use. You can change that on ${computer}, in Settings → Devices.`

/** What a tool's result says about work held to a stricter mode on `computer`: fields to read, and words for its note. */
export const deviceModeLimitResult = (limit: DeviceModeLimit, computer: string) => ({
  permissionMode: limit.mode,
  modeLimit: { asked: limit.asked, got: limit.mode, by: computer, change: `On ${computer}, in Settings → Devices.` }
})
export const deviceModeLimitToolNote = (limit: DeviceModeLimit, computer: string): string =>
  `${deviceModeLimitText(limit, computer)} Tell the user: only a person can change that, on ${computer} in Settings → Devices.`

/** The access level a computer that refused names (`agent_reach` details `level`), as its Devices page calls it. */
const levelName = (level: unknown): string | undefined =>
  level === 'custom' ? 'Custom' : ACCESS_PRESETS.find((preset) => preset.id === level)?.label

/** What `computer` lets this computer's agents change there, and the access level that says so when it named one. */
export function agentReachText(computer: string, reach: Exclude<AgentReach, 'all'>, level?: unknown): string {
  const name = levelName(level)
  const who = name ? `${computer} gives this computer “${name}” access, which` : computer
  return reach === 'none' ? `${who} does not let agents here change any thread there` : `${who} lets agents here change only the threads they started there`
}

/** Where a person changes it, and to what at least. */
export const agentReachChange = (computer: string, to: 'Threads they started' | 'All threads'): string =>
  `A person can change it on ${computer}, in Settings → Devices, with the switches beside this computer's Access: set “Its agents can change” to ${to}`

/** The reach and level a refusal carries. Its words are read only for a computer that sent no details. */
export function agentReachOf(details: unknown, message: string): { reach: Exclude<AgentReach, 'all'>; level?: string } {
  const { reach, level } = (details && typeof details === 'object' ? details : {}) as { reach?: unknown; level?: unknown }
  return {
    reach: reach === 'none' || reach === 'launched' ? reach : /work here/.test(message) ? 'none' : 'launched',
    ...(typeof level === 'string' && levelName(level) ? { level } : {})
  }
}
