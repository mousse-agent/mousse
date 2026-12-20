import { handedFilesOf } from '../../shared/handedFiles'
import { isThreadActivityActive, isTurnStoppable, type ChatMessage, type ThreadActivityState, type TurnState } from '../../shared/types'
import { assistantDisplayText } from '../chat/adapters/mousseToUI'
import type { SpeechAttachments } from '../readAloud/speechText'
import { useAppStore } from '../stores/appStore'
import { liveTextOver, subscribeLiveText } from '../stores/liveTextStore'
import { observeVoiceTarget } from './observeVoiceTarget'
import { toolCueCategory } from './processingCues'
import type { VoiceReply, VoiceTarget } from './voiceTarget'

export interface VoiceThreadSnapshot {
  /** Null while a Quick chat has no thread yet. */
  threadId: string | null
  messages: readonly ChatMessage[]
  turn?: Pick<TurnState, 'turnId' | 'phase'>
  activity?: ThreadActivityState
}

export interface VoiceThreadSource {
  getSnapshot(): VoiceThreadSnapshot
  /** The conversation's transcript or turn state changed. Live text is observed separately. */
  subscribe(refresh: () => void): () => void
}

/** C4 passes the composer Send handler with a text override, including its admission errors. */
export function createThreadVoiceTarget(threadId: string, send: VoiceTarget['send']): VoiceTarget {
  return shownThreadVoiceTarget(() => threadId, send)
}

/**
 * A new chat's voice chat: no thread until its first spoken message makes one (`followed` is null until then), then
 * that thread, as `createThreadVoiceTarget` follows it. The chat on screen moves to it; voice chat ends if it moves
 * anywhere else.
 */
export function createNewChatVoiceTarget(followed: () => string | null, send: VoiceTarget['send']): VoiceTarget {
  return shownThreadVoiceTarget(followed, send)
}

function shownThreadVoiceTarget(followed: () => string | null, send: VoiceTarget['send']): VoiceTarget {
  const { profileId } = useAppStore.getState()
  // The thread followed, while it is the one shown in this profile: null before a new chat's first message made it.
  const shown = () => {
    const threadId = followed()
    const state = useAppStore.getState()
    return threadId !== null && state.activeThreadId === threadId && state.profileId === profileId ? threadId : null
  }
  return createQuickChatVoiceTarget(async (text, options) => {
    const state = useAppStore.getState()
    if (state.profileId !== profileId || (followed() !== null && shown() === null)) throw new Error('The conversation was closed')
    await send(text, options)
  }, {
    getSnapshot: () => {
      const threadId = shown()
      if (threadId === null) return { threadId: null, messages: [] }
      const state = useAppStore.getState()
      return { threadId, messages: state.messages, turn: state.turnStates[threadId], activity: state.threadActivity[threadId] }
    },
    subscribe: (refresh) => useAppStore.subscribe((state, previous) => {
      const threadId = followed()
      if (state.messages !== previous.messages || state.activeThreadId !== previous.activeThreadId ||
        state.profileId !== previous.profileId || (threadId !== null && (state.turnStates[threadId] !== previous.turnStates[threadId] ||
        state.threadActivity[threadId] !== previous.threadActivity[threadId]))) refresh()
    })
  })
}

/** C5 passes B3's Send and the transcript of the Quick chat it creates on the first message. */
export function createQuickChatVoiceTarget(send: VoiceTarget['send'], source: VoiceThreadSource): VoiceTarget {
  return observeVoiceTarget(send, {
    conversation: () => {
      const { threadId } = source.getSnapshot()
      return threadId ? { threadId } : null
    },
    subscribe: (refresh) => {
      const unsubscribe = source.subscribe(refresh)
      const unsubscribeLive = subscribeLiveText(refresh)
      return () => {
        unsubscribe()
        unsubscribeLive()
      }
    },
    read: () => {
      const { threadId, messages, turn, activity } = source.getSnapshot()
      if (threadId === null) return { activeTurnId: null, rows: [] }
      const rows: VoiceReply[] = []
      const attachments = new Map<string, SpeechAttachments>()
      const addAttachments = (turnId: string, msg: ChatMessage): void => {
        const appletTitles = (msg.presentationParts ?? [])
          .flatMap((part) => (part.type === 'applet' ? [part.reference.title] : []))
        let images = 0
        let files = 0
        for (const file of handedFilesOf(msg.handedFiles)) {
          if (file.type === 'image') images += 1
          else files += 1
        }
        if (!appletTitles.length && !images && !files) return
        const existing = attachments.get(turnId)
        const mergedApplets = [...(existing?.applets ?? []), ...appletTitles]
        const mergedImages = (existing?.images ?? 0) + images
        const mergedFiles = (existing?.files ?? 0) + files
        attachments.set(turnId, {
          ...(mergedApplets.length ? { applets: mergedApplets } : {}),
          ...(mergedImages ? { images: mergedImages } : {}),
          ...(mergedFiles ? { files: mergedFiles } : {})
        })
      }
      let lastTurnId = threadId
      let streamingTurnId: string | null = null
      for (const message of messages) {
        if (message.hidden || message.inherited) continue
        if (message.role === 'user') lastTurnId = message.turnId ?? message.id
        if (message.role !== 'assistant' || message.error || message.turnEnd) continue
        const turnId = message.turnId ?? lastTurnId
        if (message.streaming) streamingTurnId = turnId
        addAttachments(turnId, message)
        const kind = message.kind
        if (!kind || kind === 'message' || kind === 'plan_card') {
          rows.push({ threadId, turnId, rowId: message.id, text: assistantDisplayText(liveTextOver(message.id, message.content)) })
        } else if (kind.endsWith('_tool_call') || kind === 'tool_call' || kind.endsWith('_tool_result')) {
          rows.push({ threadId, turnId, rowId: message.id, text: '', kind: 'tool', toolCategory: toolCueCategory(message.toolCall?.toolName ?? kind) })
        }
      }
      const working = turn ? isTurnStoppable(turn) : isThreadActivityActive(activity)
      const activeTurnId = working ? turn?.turnId ?? streamingTurnId ?? lastTurnId : turn?.turnId ? null : streamingTurnId
      return { activeTurnId, settledTurnId: working ? null : turn?.turnId, rows, ...(attachments.size ? { attachments } : {}) }
    }
  })
}
