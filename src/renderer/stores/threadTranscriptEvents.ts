import type { ChatMessage, ThreadMessagesSnapshot } from '../../shared/types'

interface ThreadMessage {
  threadId: string
  message: ChatMessage
}

interface TranscriptListener {
  message(event: ThreadMessage): void
  update(event: ThreadMessage): void
  snapshot(event: ThreadMessagesSnapshot): void
}

const listeners = new Set<TranscriptListener>()
let disconnect: (() => void) | undefined

/** Subscribes the window to transcript events once, then delivers them to the panes interested in each thread. */
export function watchThreadTranscripts(listener: TranscriptListener): () => void {
  listeners.add(listener)
  if (!disconnect) {
    const { orchestrator } = window.mousse
    const offs = [
      orchestrator.onThreadMessage((event) => listeners.forEach((pane) => pane.message(event))),
      orchestrator.onThreadMessageUpdated((event) => listeners.forEach((pane) => pane.update(event))),
      orchestrator.onThreadMessages((event) => listeners.forEach((pane) => pane.snapshot(event)))
    ]
    disconnect = () => offs.forEach((off) => off())
  }
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return
    disconnect?.()
    disconnect = undefined
  }
}
