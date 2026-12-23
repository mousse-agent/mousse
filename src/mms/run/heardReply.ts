import type { HeardPart } from '../../shared/heardReply'

/**
 * What the person did not hear of a thread's replies read aloud in voice chat (`HeardPart`), kept until its agent is
 * told: with the thread's next turn, or with the message that joins the turn running now. The note goes only to the
 * agent, never into the transcript. Kept in memory: after a restart the next turn starts without it.
 */
export class HeardReplies {
  private readonly notes = new Map<string, HeardNote[]>()

  note(threadId: string, parts: readonly HeardPart[]): void {
    const kept = this.notes.get(threadId) ?? []
    const key = JSON.stringify(parts)
    // The same note again: its first try arrived, or the person spoke twice while nothing new was heard.
    if (kept.some((note) => !note.claimedBy && JSON.stringify(note.parts) === key)) return
    this.notes.set(threadId, [...kept, { parts: [...parts] }].slice(-NOTES_MAX))
  }

  /** Claims what waits for `threadId` under `token`, and returns the text that tells it; empty when nothing waits. */
  claim(threadId: string, token: string): string {
    const waiting = (this.notes.get(threadId) ?? []).filter((note) => !note.claimedBy)
    for (const note of waiting) note.claimedBy = token
    return heardReplyNote(waiting.flatMap((note) => note.parts))
  }

  /** The agent read what `token` claimed. */
  delivered(threadId: string, token: string): void {
    this.keep(threadId, (note) => note.claimedBy !== token)
  }

  /** Nobody read what `token` claimed: it waits for the next turn or message again. */
  release(threadId: string, token: string): void {
    for (const note of this.notes.get(threadId) ?? []) if (note.claimedBy === token) delete note.claimedBy
  }

  /** The thread's agent no longer has the replies the notes are about. */
  forget(threadId: string): void {
    this.notes.delete(threadId)
  }

  private keep(threadId: string, wanted: (note: HeardNote) => boolean): void {
    const left = (this.notes.get(threadId) ?? []).filter(wanted)
    if (left.length) this.notes.set(threadId, left)
    else this.notes.delete(threadId)
  }
}

interface HeardNote {
  parts: HeardPart[]
  claimedBy?: string
}

/** Notes kept for one thread; the latest win. */
const NOTES_MAX = 4

function partLine({ heard, cut, missed, more }: HeardPart): string {
  if (!heard && !cut && !missed) return 'If you already wrote something in reply to their message before this one, none of it was read aloud.'
  return [
    heard ? `They heard everything up to and including “${heard}”.` : '',
    cut ? `The voice stopped in the middle of “${cut}”.` : '',
    missed ? `They did not hear: “${missed}”.` : '',
    more ? 'Nothing you wrote after that was read aloud.' : ''
  ].filter(Boolean).join(' ')
}

/** How the agent is told `parts`; empty without any. */
export function heardReplyNote(parts: readonly HeardPart[]): string {
  if (!parts.length) return ''
  return [
    '[Note from Mousse, not the user\'s words: your reply was being read aloud to the user, and they did not hear all of it.',
    ...parts.map((part) => `- ${partLine(part)}`),
    'What was not heard is in the chat, but do not assume they read it: do not refer to it as something they know, and do not repeat what they heard. If what they missed still matters, cover it in the one answer you give next. Do not mention this note.]'
  ].join('\n')
}
