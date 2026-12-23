import { chatCard, type BotChatMessage } from '../../shared/bots/personal/chat'
import { shownApplets } from '../../shared/bots/personal/remoteApplets'
import { previewFiles } from '../components/bots/botFileKinds'
import { replyImages } from '../components/bots/botReplyImages'
import { submitBotChat } from '../components/bots/runBotCommand'
import type { SpeechAttachments } from '../readAloud/speechText'
import { botHasRead, botReadsSoFar, getOwnerBotLiveReply, getOwnerBotLiveTools, liveReplyText, subscribeBotLiveReply } from '../stores/botLiveReplies'
import { useBotsStore } from '../stores/botsStore'
import { observeVoiceTarget, type SentWords, type WordsRead } from './observeVoiceTarget'
import { toolCueCategory } from './processingCues'
import type { VoiceReply, VoiceStall, VoiceTarget } from './voiceTarget'

function stripIncompleteTrailingImage(text: string): string {
  const unclosed = text.search(/!(?:\[[^\]]*(?:\]\([^)]*)?)?$/)
  if (unclosed < 0) return text
  // Leave sentence-ending `!` alone; only hold back `!` when it starts a line/whitespace or is followed by `[`.
  if (text[unclosed + 1] !== '[' && unclosed > 0 && !/[\s\n]/.test(text[unclosed - 1]!)) return text
  return text.slice(0, unclosed).trimEnd()
}

/** Something said to the bot, followed until one of its turns reads it. */
interface Said {
  text: string
  /** The owner's turn that ran when it was said, and what the bot had read by then. */
  activeTurnId: string | null
  readsBefore: number
  /** Its message, once saved. */
  saved?: BotChatMessage
  /** It waited for a card on screen, so it gets a turn of its own. */
  waited?: true
}

export function createBotVoiceTarget(botId: string): VoiceTarget {
  const { profileId } = useBotsStore.getState()
  const said = new Map<string, Said>()
  let last: Said | undefined
  /** The owner's turn that runs now, as last read. */
  let running: string | null = null
  // The live text comes from the bot's home thread. Its posted chat row has a different id.
  const liveRows = new Map<string, { rowId: string; afterSeq: number }>()
  const replyRows = new Map<string, string>()
  const landedRows = new Set<string>()
  return observeVoiceTarget(async (text, options) => {
    if (useBotsStore.getState().profileId !== profileId) throw new Error('The conversation was closed')
    const words: Said = { text, activeTurnId: running, readsBefore: botReadsSoFar() }
    said.set(options.requestId, words)
    last = words
    await submitBotChat(botId, text, (saved) => { words.saved = saved }, options)
  }, {
    conversation: () => ({ botId }),
    subscribe: (refresh) => {
      const unsubscribe = useBotsStore.subscribe((state, previous) => {
        if (state.profileId !== previous.profileId || state.bots !== previous.bots ||
          state.live[botId] !== previous.live[botId] || state.chats[botId] !== previous.chats[botId]) refresh()
      })
      const unsubscribeLive = subscribeBotLiveReply(botId, refresh)
      return () => {
        unsubscribe()
        unsubscribeLive()
        liveRows.clear()
        replyRows.clear()
        landedRows.clear()
        said.clear()
        last = undefined
      }
    },
    read: () => {
      const state = useBotsStore.getState()
      const bot = state.bots.find((entry) => entry.id === botId)
      if (state.profileId !== profileId || !bot) return { activeTurnId: null, rows: [], readWords: () => null }
      const live = getOwnerBotLiveReply(botId)
      const legacyWorking = bot.chat === undefined && bot.work === undefined && bot.threads === undefined && bot.state === 'working'
      // The live store allows the final row to arrive after the bot's status settles.
      const activeTurnId = (bot.chat?.fromBot ? undefined : bot.chat?.activationId) ?? (legacyWorking ? state.live[botId]?.activationId : undefined) ??
        (live ? live.activationId ?? live.messageId : null)
      running = activeTurnId
      const messages = state.chats[botId]?.messages ?? []
      /** The message as the chat has it now: its turn changes when the one it joined ended without reading it. */
      const messageOf = (words: Said | undefined): BotChatMessage | undefined => words?.saved && (messages.find((message) => message.id === words.saved!.id) ?? words.saved)
      const spoken = messageOf(last)
      const liveTurnId = live?.activationId ?? activeTurnId ?? live?.messageId
      if (live && liveTurnId && !landedRows.has(live.messageId)) {
        liveRows.set(liveTurnId, { rowId: live.messageId, afterSeq: live.afterSeq })
      }
      const rows: VoiceReply[] = []
      /** The place in the chat of each posted row of `rows`. */
      const seqs = new Map<string, number>()
      const attachments = new Map<string, SpeechAttachments>()
      const failures: Array<{ rowId: string; turnId: string; error: string }> = []
      const remote = Boolean(bot.lives)
      for (const message of messages) {
        if (message.author !== 'bot' || message.systemLine) continue
        const turnId = message.activationId ?? message.id
        // A saved spoken message carries its chat activation, even when starting it was refused.
        // Older services posted refusals without a lane or activation while the chat was idle.
        const lane = message.error?.lane
        const followsSpoken = spoken && message.seq > spoken.seq && lane !== 'run' &&
          (message.activationId ? message.activationId === spoken.activationId : !lane && !activeTurnId)
        if (message.kind === 'error' && followsSpoken) {
          failures.push({ rowId: message.id, turnId, error: message.error?.text || message.text || 'The bot could not answer' })
        }
        if (message.kind !== 'text') continue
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
        const streamed = liveRows.get(turnId)
        if (streamed && message.seq > streamed.afterSeq && !replyRows.has(message.id)) {
          replyRows.set(message.id, streamed.rowId)
          landedRows.add(streamed.rowId)
          liveRows.delete(turnId)
        }
        const rowId = replyRows.get(message.id) ?? message.id
        seqs.set(rowId, message.seq)
        rows.push({ botId, turnId, rowId, text: liveReplyText(media.text) })
      }
      // The chat turn's tool calls, in order with its live words: a tool after them ends what is spoken so far.
      const toolTurnId = activeTurnId ?? liveTurnId
      const tools = toolTurnId ? getOwnerBotLiveTools(botId, bot.chat?.activationId ?? live?.activationId) : []
      const toolRow = (tool: (typeof tools)[number]): VoiceReply =>
        ({ botId, turnId: toolTurnId!, rowId: tool.rowId, text: '', kind: 'tool', toolCategory: toolCueCategory(tool.name) })
      const afterLive = live ? tools.filter((tool) => tool.afterMessageId === live.messageId) : []
      for (const tool of tools) if (!afterLive.includes(tool)) rows.push(toolRow(tool))
      if (live && liveTurnId && !rows.some((row) => row.rowId === live.messageId)) {
        // Hold back an unfinished Markdown image while streaming so extracting it on completion keeps the live prefix intact.
        const stableLiveText = stripIncompleteTrailingImage(live.text)
        const liveMedia = replyImages({ id: live.messageId, author: 'bot', kind: 'text', text: stableLiveText }, remote, botId)
        rows.push({ botId, turnId: liveTurnId, rowId: live.messageId, text: liveReplyText(liveMedia.text) })
      }
      for (const tool of afterLive) rows.push(toolRow(tool))
      const readWords = ({ id }: SentWords, late: boolean): WordsRead | null => {
        const words = said.get(id)
        const message = messageOf(words)
        if (!words || !message) return null
        if (message.waitsForAnswer) {
          words.waited = true
          return null
        }
        const turnId = message.activationId
        const firstRowOf = (turn: string): number => {
          const at = rows.findIndex((row) => row.turnId === turn)
          return at < 0 ? rows.length : at
        }
        const posted = messages.filter((other) => other.author === 'bot' && !other.systemLine && other.seq > message.seq)
        // It joined a turn that had started: read when that turn says so, or when its reply answers it.
        const joined = turnId !== undefined && !words.waited && (turnId === words.activeTurnId ||
          (words.activeTurnId === null && messages.some((other) => other.author === 'owner' && other.activationId === turnId && other.seq < message.seq)))
        if (turnId !== undefined && !joined) {
          if (activeTurnId === turnId || posted.some((other) => other.activationId === turnId)) return { at: firstRowOf(turnId), turnId }
        } else if (turnId !== undefined) {
          if (botHasRead(botId, words.text, words.readsBefore)) return { at: rows.length, turnId }
          const reply = posted.find((other) => other.replyTo?.id === message.id)
          const at = reply ? rows.findIndex((row) => row.rowId === (replyRows.get(reply.id) ?? reply.id)) : -1
          if (at >= 0) return { at, turnId: rows[at]!.turnId }
          if (activeTurnId !== null && activeTurnId !== turnId && turnId === words.activeTurnId) return { at: firstRowOf(activeTurnId), turnId: activeTurnId }
        }
        if (!late) return null
        const at = rows.findIndex((row) => (seqs.get(row.rowId) ?? 0) > message.seq)
        return at < 0 ? null : { at, turnId: rows[at]!.turnId }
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
