import { chatCard, type BotChatMessage } from '../../shared/bots/personal/chat'
import { liveReplyText } from '../../shared/bots/personal/liveReply'
import { shownApplets } from '../../shared/bots/personal/remoteApplets'
import { previewFiles } from '../components/bots/botFileKinds'
import { replyImages } from '../components/bots/botReplyImages'
import { submitBotChat } from '../components/bots/runBotCommand'
import type { SpeechAttachments } from '../readAloud/speechText'
import { ownerLiveReplies, ownerReadOf, ownerTurnOf, subscribeBotLiveReply } from '../stores/botLiveReplies'
import { useBotsStore } from '../stores/botsStore'
import { observeVoiceTarget, type SentWords, type WordsRead } from './observeVoiceTarget'
import type { VoiceReply, VoiceStall, VoiceTarget } from './voiceTarget'

function stripIncompleteTrailingImage(text: string): string {
  const unclosed = text.search(/!(?:\[[^\]]*(?:\]\([^)]*)?)?$/)
  if (unclosed < 0) return text
  // Leave sentence-ending `!` alone; only hold back `!` when it starts a line/whitespace or is followed by `[`.
  if (text[unclosed + 1] !== '[' && unclosed > 0 && !/[\s\n]/.test(text[unclosed - 1]!)) return text
  return text.slice(0, unclosed).trimEnd()
}

/** A row and the place in the chat of the owner's message it answers, when it answers one this window has. */
interface AnswerRow { reply: VoiceReply; answers?: number; seq: number }

/**
 * A bot's chat for voice chat. Which message a text answers is said by the service (`BotReplyEvent.answers`, the posted
 * message's `replyTo`), and which text a message was posted from too (`streamedAs`): nothing is told by its words.
 */
export function createBotVoiceTarget(botId: string): VoiceTarget {
  const { profileId } = useBotsStore.getState()
  /** What was said, once saved, by the utterance's id. */
  const said = new Map<string, BotChatMessage>()
  let last: string | undefined
  return observeVoiceTarget(async (text, options) => {
    if (useBotsStore.getState().profileId !== profileId) throw new Error('The conversation was closed')
    await submitBotChat(botId, text, (saved) => {
      said.set(options.requestId, saved)
      last = options.requestId
    }, options)
  }, {
    conversation: () => ({ botId }),
    subscribe: (refresh) => {
      const unsubscribe = useBotsStore.subscribe((state, previous) => {
        if (state.profileId !== previous.profileId || state.bots !== previous.bots || state.chats[botId] !== previous.chats[botId]) refresh()
      })
      const unsubscribeLive = subscribeBotLiveReply(botId, refresh)
      return () => {
        unsubscribe()
        unsubscribeLive()
        said.clear()
        last = undefined
      }
    },
    read: () => {
      const state = useBotsStore.getState()
      const bot = state.bots.find((entry) => entry.id === botId)
      if (state.profileId !== profileId || !bot) return { activeTurnId: null, rows: [], readWords: () => null }
      const messages = state.chats[botId]?.messages ?? []
      /** The message as the chat has it now: its turn changes when the one it joined ended without reading it. */
      const messageOf = (id: string | undefined): BotChatMessage | undefined => {
        const saved = id === undefined ? undefined : said.get(id)
        return saved && (messages.find((message) => message.id === saved.id) ?? saved)
      }
      const seqOf = (id: string | undefined): number | undefined =>
        id === undefined ? undefined : (messages.find((message) => message.id === id) ?? [...said.values()].find((message) => message.id === id))?.seq
      const spoken = messageOf(last)
      const live = ownerLiveReplies(botId)
      // A text whose message is still to come outlasts its turn.
      const activeTurnId = ownerTurnOf(bot) ?? live.at(-1)?.activationId ?? null
      const found: AnswerRow[] = []
      const attachments = new Map<string, SpeechAttachments>()
      const failures: Array<{ rowId: string; turnId: string; error: string }> = []
      const remote = Boolean(bot.lives)
      /** An answer to something said before the last words is not wanted any more, however late it comes. */
      const wanted = (answers: number | undefined): boolean => answers === undefined || !spoken || answers >= spoken.seq
      for (const message of messages) {
        if (message.author !== 'bot' || message.systemLine) continue
        const turnId = message.activationId ?? message.id
        // A saved spoken message carries its chat activation, even when starting it was refused.
        if (message.kind === 'error' && spoken && message.seq > spoken.seq && message.error?.lane !== 'run' && message.activationId && message.activationId === spoken.activationId) {
          failures.push({ rowId: message.id, turnId, error: message.error?.text || message.text || 'The bot could not answer' })
        }
        const answers = seqOf(message.replyTo?.id)
        if (message.kind !== 'text' || !wanted(answers)) continue
        const applets = shownApplets(message.applets)
        const cards = message.cards?.length ? message.cards : undefined
        const ownRow = (cards || applets) && message.plainFrom !== undefined
          ? { ...message, text: message.text.slice(0, message.plainFrom).trimEnd() }
          : message
        const media = replyImages(ownRow, remote, botId)
        const files = previewFiles(media.files, ownRow.attachments)
        const appletTitles = applets?.map((entry) => entry.reference.title) ?? []
        if (appletTitles.length || media.images.length || files.length) {
          const existing = attachments.get(turnId)
          const mergedApplets = [...(existing?.applets ?? []), ...appletTitles]
          const mergedImages = (existing?.images ?? 0) + media.images.length
          const mergedFiles = (existing?.files ?? 0) + files.length
          attachments.set(turnId, {
            ...(mergedApplets.length ? { applets: mergedApplets } : {}),
            ...(mergedImages ? { images: mergedImages } : {}),
            ...(mergedFiles ? { files: mergedFiles } : {})
          })
        }
        found.push({
          reply: { botId, turnId, rowId: message.streamedAs ?? message.id, text: liveReplyText(media.text, { whole: true }), ...(message.cut ? {} : { final: 'end' as const }) },
          seq: message.seq, ...(answers !== undefined ? { answers } : {})
        })
      }
      for (const row of live) {
        const answers = seqOf(row.answers)
        if (!wanted(answers)) continue
        // Hold back an unfinished Markdown image while streaming so extracting it on completion keeps the live prefix intact.
        const media = replyImages({ id: row.key, author: 'bot', kind: 'text', text: stripIncompleteTrailingImage(row.text) }, remote, botId)
        const entry: AnswerRow = {
          reply: { botId, turnId: row.activationId, rowId: row.key, text: liveReplyText(media.text, { whole: row.whole }), ...(row.whole ? { final: 'end' as const } : {}) },
          seq: Infinity, ...(answers !== undefined ? { answers } : {})
        }
        // Words that wait for their turn's end (an applet) come before the answers to what was said after them.
        const next = answers === undefined ? -1 : found.findIndex((other) => (other.answers ?? -1) > answers)
        found.splice(next < 0 ? found.length : next, 0, entry)
      }
      const rows = found.map(({ reply }) => reply)
      const readWords = ({ id }: SentWords, late: boolean): WordsRead | null => {
        const message = messageOf(id)
        // One that waits for a card on screen gets a turn of its own later.
        if (!message || message.waitsForAnswer) return null
        const at = found.findIndex(({ answers }) => answers !== undefined && answers >= message.seq)
        if (at >= 0) return { at, turnId: rows[at]!.turnId }
        if ((seqOf(ownerReadOf(bot)) ?? -1) >= message.seq) return { at: rows.length, turnId: activeTurnId ?? undefined }
        if (!late) return null
        const after = found.findIndex(({ seq }) => seq > message.seq)
        return after < 0 ? null : { at: after, turnId: rows[after]!.turnId }
      }
      // Its own turn waits behind another of the owner's.
      const waits = spoken?.activationId !== undefined && activeTurnId !== null && activeTurnId !== spoken.activationId &&
        !messages.some((message) => message.author === 'bot' && message.activationId === spoken.activationId)
      const stalled: VoiceStall | undefined = bot.lives?.offline || bot.chat?.offline || bot.waiting === 'internet' ? 'offline'
        : bot.state === 'paused' ? 'paused' : waits ? 'queued' : undefined
      return {
        activeTurnId, rows, failures, ...(attachments.size ? { attachments } : {}),
        card: chatCard(state.chats[botId]?.open ?? [], messages) !== undefined, ...(stalled ? { stalled } : {}), readWords
      }
    }
  })
}
