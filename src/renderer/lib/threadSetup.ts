import type { PermissionMode } from '../../shared/permissionMode'
import { isThreadActivityActive, isTurnActivePhase, type Thread, type ThreadActivityState, type TurnPhase } from '../../shared/types'
import type { ModelOverride } from '../../shared/providerInstances'
import { ROUTED_FILES_KEY } from '../../shared/bridge/threadFiles'

/**
 * What a new chat's thread still has to be given after it was made, in the same send: the model and permission mode
 * the composer showed. A thread made on this computer is made with them; one made on another computer gets them in
 * conditional calls after (`threads.applySettings`). Nothing of it is kept: a refusal sends nothing, and the composer
 * shows what the thread really has.
 */
export interface ThreadSetup {
  model?: ModelOverride
  permissionMode?: PermissionMode
}

export function needsSetup(setup: ThreadSetup): boolean {
  return Boolean(setup.model || setup.permissionMode)
}

/** The thread's model is exactly the wanted one: the same account, model and reasoning level. */
export function sameModel(has: ModelOverride | undefined, wanted: ModelOverride): boolean {
  return !!has &&
    (has.instanceId ?? '') === (wanted.instanceId ?? '') &&
    has.llmProvider === wanted.llmProvider &&
    has.model === wanted.model &&
    (has.effort ?? '') === (wanted.effort ?? '')
}

/** The code of a refusal as the window gets it (a serialized app error or an `Error` with `code`). */
export function errorCodeOf(error: unknown): string | undefined {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' ? code : undefined
}

/**
 * The line for a bound send the daemon refused, or undefined for any other refusal: the thread's settings changed since
 * they were shown, the computer that runs it is too old to bind a send, or (`bound`: the send carried `expect`) the
 * thread was busy, where a bound send never waits.
 */
export function boundSendRefusal(error: unknown, bound = false): string | undefined {
  const code = errorCodeOf(error)
  if (code === 'thread_settings_changed') return 'Not sent: settings changed. Check and send again.'
  // This window had not heard that the chat was made for its first message; it reads the thread again.
  if (code === 'first_send_unbound') return 'Not sent: this chat changed. Check and send again.'
  if (code === 'thread_busy' && bound) return 'Not sent: this chat is busy. Send again when it is free.'
  if (code === 'computer_outdated') {
    const details = (error as { details?: { name?: unknown; key?: unknown } }).details
    // Files on the message are what that computer can't take: its own words say so ("…to send it files.").
    const message = (error as { message?: unknown }).message
    if (details?.key === ROUTED_FILES_KEY && typeof message === 'string' && message) return message
    return typeof details?.name === 'string' ? setupRefusalLine(code, details.name) : 'Update Mousse on that computer to send from here.'
  }
  return undefined
}

/**
 * Whether a send to `thread` is its first message, which a window binds to the settings it shows
 * (`Thread.firstSendPending`). A thread with a turn under way has had a message admitted already, so a send now is not
 * its first: it is sent unbound and waits in the queue like any other.
 */
export function sendIsFirst(
  thread: Pick<Thread, 'firstSendPending'> | undefined,
  turn: TurnPhase | undefined,
  activity: ThreadActivityState | undefined
): boolean {
  return thread?.firstSendPending === true && !isTurnActivePhase(turn ?? 'idle') && !isThreadActivityActive(activity)
}

/** The line a send shows when its thread's settings could not be applied on `computer`; nothing was sent. */
/** The refusal `setupRefusalLine` words, as the failure it stands for: an "update needed" one names its computer. */
export function setupRefusalCause(code: string, computer: string): { code: string; details: { name: string } } {
  return { code, details: { name: computer } }
}

export function setupRefusalLine(code: string, computer: string): string {
  return code === 'computer_outdated'
    ? `Update Mousse on ${computer} to send from here.`
    : `Not sent: couldn't apply your settings on ${computer}.`
}
