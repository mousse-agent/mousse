import { SPEECH_REMOTE_PROGRESS_EVENT } from '../../shared/speechRelay'

/** Renderer channel for each event the daemon sends on one window's own connection, meant for that window alone. */
const CHANNELS: Readonly<Record<string, string>> = {
  // Live output of a Git action.
  'git.operation': 'git:operation',
  // A picture of a bot's browser this window watches.
  'bots.browser.frame': 'bots:browserFrame',
  // A picture of a thread's browser without a window this window watches.
  'browser.view.frame': 'browser:viewFrame',
  // Live progress of a remote speech call (download state, streamed audio clips, partial transcripts).
  [SPEECH_REMOTE_PROGRESS_EVENT]: 'speech:remoteProgress',
  // A change to a Group this window watches.
  'groups.watch': 'groups:watch'
}

/**
 * Where an event on a window's own connection goes, or null when that window does not get it. The pill gets only the
 * progress of remote speech calls: its voice chat and dictation can run on the computer chosen for speech, whose audio
 * arrives as that progress.
 */
export function windowConnectionEventChannel(
  event: { type: string; data: unknown },
  isPill: boolean
): { channel: string; payload: unknown } | null {
  const channel = Object.hasOwn(CHANNELS, event.type) ? CHANNELS[event.type] : undefined
  if (!channel || (isPill && event.type !== SPEECH_REMOTE_PROGRESS_EVENT)) return null
  const payload = event.type === 'git.operation' ? (event.data as { event?: unknown } | null)?.event : event.data
  return { channel, payload }
}
