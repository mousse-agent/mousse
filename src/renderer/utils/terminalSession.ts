import { parseTerminalOffMessage } from '../../shared/bridge/routed'
import { errorText, isSessionClosing, serviceFailureLine } from '../lib/errorText'

/** What the terminal panel says when a terminal on another computer could not be opened. */
export interface TerminalNotice {
  message: string
  /** What to do about it, when there is something. */
  hint?: string
}

/**
 * The words for a terminal that could not be opened on another computer. When that computer has this
 * device's terminals off (the default), the panel says so and where to turn them on; any other failure
 * shows what the computer said, without the wrapper the window's own process adds.
 */
export function terminalNoticeFor(error: unknown): TerminalNotice {
  const text = errorText(error)
  const off = parseTerminalOffMessage(text)
  if (off)
    return {
      message: `Terminals from this computer are off on ${off.computer}.`,
      hint: `On ${off.computer}, open Devices and turn on Terminals for this computer.`
    }
  return { message: text.replace(/^Error invoking remote method '[^']+': (?:\w+: )?/, '') }
}

/**
 * What the terminal panel says when the terminals already running on another computer could not be listed, or null
 * when the window is closing. When that computer has this device's terminals off, it says so and where to turn them
 * on; otherwise (offline, no answer in time, another refusal) it says the running terminals are not shown, and why.
 */
export function terminalListNoticeFor(error: unknown): TerminalNotice | null {
  if (isSessionClosing(error)) return null
  const notice = terminalNoticeFor(error)
  if (notice.hint) return notice
  return { message: 'Terminals running there can’t be shown.', hint: serviceFailureLine(error) ?? notice.message }
}
