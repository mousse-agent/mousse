import type { StoreApi } from 'zustand'
import { handedFilesOf } from '../../shared/handedFiles'
import { isThreadActivityActive, isTurnStoppable, type ChatMessage, type QueuedMessage, type ThreadActivityState, type TurnState } from '../../shared/types'
import { assistantDisplayText } from '../chat/adapters/mousseToUI'
import { showToast } from '../components/ui/Toast'
import { lineTaken } from '../lib/newChatSends'
import { isOutcomeUncertain } from '../lib/uncertainSend'
import type { SpeechAttachments } from '../readAloud/speechText'
import { useAppStore, type AppState } from '../stores/appStore'
import { liveTextOver, subscribeLiveText } from '../stores/liveTextStore'
import { observeVoiceTarget, type SentWords, type WordsRead } from './observeVoiceTarget'
import { toolCueCategory } from './processingCues'
import { keepUnsentWords } from './unsentWords'
import type { VoiceReply, VoiceSendOptions, VoiceStall, VoiceTarget } from './voiceTarget'

export interface VoiceThreadSnapshot {
  /** Null while a Quick chat has no thread yet. */
  threadId: string | null
  messages: readonly ChatMessage[]
  turn?: Pick<TurnState, 'turnId' | 'phase'>
  activity?: ThreadActivityState
  /** The computer it runs on cannot be reached. */
  offline?: boolean
}

export interface VoiceThreadSource {
  getSnapshot(): VoiceThreadSnapshot
  /** The conversation's transcript or turn state changed. Live text is observed separately. */
  subscribe(refresh: () => void): () => void
}

/** The last words said in a thread that is no longer shown: they reach it, or wait in its composer. */
async function sendToLeftThread(profileId: string, threadId: string | null, text: string, options?: VoiceSendOptions): Promise<void> {
  try {
    if (threadId === null || !await lineTaken(threadId) || useAppStore.getState().profileId !== profileId) throw new Error('The conversation was closed')
    const answer = await window.mousse.orchestrator.sendToThread(threadId, {
      ...(options?.requestId ? { requestId: options.requestId } : {}), content: text, steer: true, ...(options?.spoken ? { spoken: true } : {})
    })
    if (answer.error && answer.requestAcknowledged === false) throw answer.error
  } catch (error) {
    // No answer: the words may have arrived, and are then not kept a second time.
    if (threadId !== null && options?.requestId && isOutcomeUncertain(error)) {
      const { accepted } = await window.mousse.platformRequest.request<{ accepted: boolean }>(
        'orchestrator.sendAccepted', { threadId, clientRequestId: options.requestId }).catch(() => ({ accepted: false }))
      if (accepted) return
    }
    keepUnsentWords(profileId, threadId, text)
    showToast({ tone: 'error', message: 'The last thing you said wasn’t sent. It’s in that chat’s composer.' })
    throw error
  }
}

/** The chat voice chat runs in: the main one, or one in the side panel, whose thread and transcript are its own. */
export interface VoiceChatPane extends Pick<StoreApi<AppState>, 'getState' | 'subscribe'> {
  /** It is no longer on screen. A side panel's chat always names its own thread, so nothing else tells it was left. */
  closed?: () => boolean
}

/** C4 passes the composer Send handler with a text override, including its admission errors. */
export function createThreadVoiceTarget(pane: VoiceChatPane, threadId: string, send: VoiceTarget['send']): VoiceTarget {
  return shownThreadVoiceTarget(pane, () => threadId, send)
}

/**
 * A new chat's voice chat: no thread until its first spoken message makes one (`followed` is null until then), then
 * that thread, as `createThreadVoiceTarget` follows it. The chat on screen moves to it; voice chat ends if it moves
 * anywhere else.
 */
export function createNewChatVoiceTarget(pane: VoiceChatPane, followed: () => string | null, send: VoiceTarget['send']): VoiceTarget {
  return shownThreadVoiceTarget(pane, followed, send)
}

function shownThreadVoiceTarget(pane: VoiceChatPane, followed: () => string | null, send: VoiceTarget['send']): VoiceTarget {
  const { profileId, activeThreadId: startedOn } = pane.getState()
  // The thread followed, while it is the one shown in this profile: null before a new chat's first message made it.
  const shown = () => {
    const threadId = followed()
    const state = pane.getState()
    return threadId !== null && !pane.closed?.() && state.activeThreadId === threadId && state.profileId === profileId ? threadId : null
  }
  return createQuickChatVoiceTarget(async (text, options) => {
    const state = pane.getState()
    const threadId = followed()
    if (state.profileId !== profileId) throw new Error('The conversation was closed')
    if (threadId === null ? state.activeThreadId === startedOn : shown() !== null) return send(text, options)
    // The chat was left while its last words were still on their way: they go to it, never to the chat shown now.
    await sendToLeftThread(profileId, threadId ?? startedOn, text, options)
  }, {
    getSnapshot: () => {
      const threadId = shown()
      if (threadId === null) return { threadId: null, messages: [] }
      const state = pane.getState()
      return {
        threadId, messages: state.messages, turn: state.turnStates[threadId], activity: state.threadActivity[threadId],
        offline: Boolean(state.threads.find((thread) => thread.id === threadId)?.offline)
      }
    },
    subscribe: (refresh) => pane.subscribe((state, previous) => {
      const threadId = followed()
      if (state.messages !== previous.messages || state.activeThreadId !== previous.activeThreadId ||
        state.profileId !== previous.profileId || (threadId !== null && (state.turnStates[threadId] !== previous.turnStates[threadId] ||
        state.threadActivity[threadId] !== previous.threadActivity[threadId])) || state.threads !== previous.threads) refresh()
    })
  })
}

/** A message as the transcript has it once the agent read it. */
interface SaidRow extends WordsRead {
  id: string
  /** The queued message it was. */
  queueItemId?: string
  text: string
}

function sameWords(left: string, right: string): boolean {
  const plain = (text: string) => text.replace(/\s+/g, ' ').trim()
  return plain(left) === plain(right) || plain(left).startsWith(`${plain(right)} `)
}

/** C5 passes B3's Send and the transcript of the Quick chat it creates on the first message. */
export function createQuickChatVoiceTarget(send: VoiceTarget['send'], source: VoiceThreadSource): VoiceTarget {
  /** The thread's queue as last told, and the queued message each send became. */
  let queue: readonly QueuedMessage[] = []
  const itemOf = new Map<string, string>()
  /** Everything said, with the messages the transcript had then: none of those is it. */
  const sent = new Map<string, { text: string; before: ReadonlySet<string> }>()
  /** The turn that ran when a row without one came. */
  const cameIn = new Map<string, string>()
  const noteQueue = (items: readonly QueuedMessage[]): void => {
    queue = items
    for (const item of items) {
      if (item.clientRequestId && sent.has(item.clientRequestId)) itemOf.set(item.clientRequestId, item.id)
      // A steer its turn never read comes back as the next message, under a new id.
      if (item.source !== 'steer-late' || [...itemOf.values()].includes(item.id)) continue
      for (const [id, words] of sent) {
        if (itemOf.has(id) && !items.some((entry) => entry.id === itemOf.get(id)) && sameWords(item.content, words.text)) itemOf.set(id, item.id)
      }
    }
  }

  /**
   * A row is told its turn only when that turn ends. Until then it is the one that ran when the row came: a turn nobody
   * wrote a message for (a goal, a resumed run) has no message above it to name it.
   */
  const turnOf = (message: ChatMessage, turn: VoiceThreadSnapshot['turn'], lastTurnId: string): string => {
    if (message.turnId) return message.turnId
    if (turn?.turnId && !cameIn.has(message.id)) cameIn.set(message.id, turn.turnId)
    return cameIn.get(message.id) ?? lastTurnId
  }

  /** Where the turn read `words`: its row, which a queued message gets only once a turn takes it. */
  const readWords = (said: readonly SaidRow[], words: SentWords, late: boolean): WordsRead | null => {
    const itemId = itemOf.get(words.id)
    const row = said.find((entry) => itemId !== undefined && (entry.id === itemId || entry.queueItemId === itemId))
    if (row) return row
    if (itemId !== undefined && queue.some((item) => item.id === itemId)) return null
    const known = sent.get(words.id)?.before
    // Not handed over yet, so nobody read them: the same words above are ones said earlier.
    if (!known) return null
    const fresh = said.filter((entry) => !known.has(entry.id))
    return fresh.find((entry) => sameWords(entry.text, words.text)) ?? (late ? fresh[0] ?? null : null)
  }

  return observeVoiceTarget((text, options) => {
    sent.set(options.requestId, { text, before: new Set(source.getSnapshot().messages.map(({ id }) => id)) })
    return send(text, options)
  }, {
    conversation: () => {
      const { threadId } = source.getSnapshot()
      return threadId ? { threadId } : null
    },
    subscribe: (refresh) => {
      const unsubscribe = source.subscribe(refresh)
      const unsubscribeLive = subscribeLiveText(refresh)
      const unsubscribeQueue = window.mousse?.queue?.onUpdated?.(({ threadId, items }) => {
        if (threadId !== source.getSnapshot().threadId) return
        noteQueue(items)
        refresh()
      })
      return () => {
        unsubscribe()
        unsubscribeLive()
        unsubscribeQueue?.()
      }
    },
    read: () => {
      const { threadId, messages, turn, activity, offline } = source.getSnapshot()
      if (threadId === null) return { activeTurnId: null, rows: [], readWords: () => null }
      const rows: VoiceReply[] = []
      const said: SaidRow[] = []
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
        if (message.role === 'user') {
          // A message read in the middle of a turn starts none: what follows it is still that turn's.
          if (!message.steered) lastTurnId = message.turnId ?? message.id
          if (!message.id.startsWith('optimistic:')) {
            said.push({
              id: message.id, text: message.content, at: rows.length,
              ...(message.queueItemId ? { queueItemId: message.queueItemId } : {}),
              ...(message.steered ? {} : { turnId: lastTurnId })
            })
          }
        }
        const kind = message.kind
        const tool = kind?.endsWith('tool_call') || kind?.endsWith('_tool_result')
        if (tool) {
          // A subagent's tools say nothing of the reply, which may go on in the middle of a sentence.
          if (message.activity?.parentId) continue
          rows.push({
            threadId, turnId: turnOf(message, turn, lastTurnId), rowId: message.id, text: '', kind: 'tool',
            toolCategory: toolCueCategory(message.toolCall?.toolName ?? kind)
          })
          continue
        }
        if (message.role !== 'assistant' || message.error || message.turnEnd) continue
        const turnId = turnOf(message, turn, lastTurnId)
        if (message.streaming) streamingTurnId = turnId
        addAttachments(turnId, message)
        if (!kind || kind === 'message' || kind === 'plan_card') {
          const final = message.streaming === false && !message.incomplete
          rows.push({
            threadId, turnId, rowId: message.id,
            text: assistantDisplayText(final ? message.content : liveTextOver(message.id, message.content)), ...(final ? { final } : {})
          })
        }
      }
      const paused = turn?.phase === 'paused' || activity === 'paused'
      // A turn paused by a usage limit goes on later: its answer is still owed.
      const working = turn ? isTurnStoppable(turn) || turn.phase === 'paused' : isThreadActivityActive(activity) || paused
      const activeTurnId = working ? turn?.turnId ?? streamingTurnId ?? lastTurnId : turn?.turnId ? null : streamingTurnId
      const waits = queue.some((item) => [...itemOf.values()].includes(item.id) && !(working && item.intent === 'steer' && !item.heldAfterStop))
      const stalled: VoiceStall | undefined = offline ? 'offline' : paused ? 'paused' : waits ? 'queued' : undefined
      return {
        activeTurnId, settledTurnId: working ? null : turn?.turnId, rows, ...(attachments.size ? { attachments } : {}),
        card: turn?.phase === 'awaiting_input' || activity === 'awaiting_input',
        ...(stalled ? { stalled } : {}),
        readWords: (words, late) => readWords(said, words, late)
      }
    }
  })
}
