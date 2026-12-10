import type { BotChatMessage } from '../../shared/bots/personal/chat'
import { submitBotChat } from '../components/bots/runBotCommand'
import { getOwnerBotLiveReply, getOwnerBotLiveTools, liveReplyText, subscribeBotLiveReply } from '../stores/botLiveReplies'
import { useBotsStore } from '../stores/botsStore'
import { observeVoiceTarget } from './observeVoiceTarget'
import { toolCueCategory } from './processingCues'
import type { VoiceReply, VoiceTarget } from './voiceTarget'

export function createBotVoiceTarget(botId: string): VoiceTarget {
  const { profileId } = useBotsStore.getState()
  let spoken: BotChatMessage | undefined
  // The live text comes from the bot's home thread. Its posted chat row has a different id.
  const liveRows = new Map<string, { rowId: string; afterSeq: number }>()
  const replyRows = new Map<string, string>()
  const landedRows = new Set<string>()
  return observeVoiceTarget(async (text, options) => {
    if (useBotsStore.getState().profileId !== profileId) throw new Error('The conversation was closed')
    await submitBotChat(botId, text, (saved) => { spoken = saved }, options)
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
        spoken = undefined
      }
    },
    read: () => {
      const state = useBotsStore.getState()
      const bot = state.bots.find((entry) => entry.id === botId)
      if (state.profileId !== profileId || !bot) return { activeTurnId: null, rows: [] }
      const live = getOwnerBotLiveReply(botId)
      const legacyWorking = bot.chat === undefined && bot.work === undefined && bot.threads === undefined && bot.state === 'working'
      // The live store allows the final row to arrive after the bot's status settles.
      const activeTurnId = (bot.chat?.fromBot ? undefined : bot.chat?.activationId) ?? (legacyWorking ? state.live[botId]?.activationId : undefined) ??
        (live ? live.activationId ?? live.messageId : null)
      const liveTurnId = live?.activationId ?? activeTurnId ?? live?.messageId
      if (live && liveTurnId && !landedRows.has(live.messageId)) {
        liveRows.set(liveTurnId, { rowId: live.messageId, afterSeq: live.afterSeq })
      }
      const rows: VoiceReply[] = []
      const failures: Array<{ rowId: string; turnId: string; error: string }> = []
      for (const message of state.chats[botId]?.messages ?? []) {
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
        const streamed = liveRows.get(turnId)
        if (streamed && message.seq > streamed.afterSeq && !replyRows.has(message.id)) {
          replyRows.set(message.id, streamed.rowId)
          landedRows.add(streamed.rowId)
          liveRows.delete(turnId)
        }
        rows.push({ botId, turnId, rowId: replyRows.get(message.id) ?? message.id, text: liveReplyText(message.text) })
      }
      // The chat turn's tool calls, in order with its live words: a tool after them ends what is spoken so far.
      const toolTurnId = activeTurnId ?? liveTurnId
      const tools = toolTurnId ? getOwnerBotLiveTools(botId, bot.chat?.activationId ?? live?.activationId) : []
      const toolRow = (tool: (typeof tools)[number]): VoiceReply =>
        ({ botId, turnId: toolTurnId!, rowId: tool.rowId, text: '', kind: 'tool', toolCategory: toolCueCategory(tool.name) })
      const afterLive = live ? tools.filter((tool) => tool.afterMessageId === live.messageId) : []
      for (const tool of tools) if (!afterLive.includes(tool)) rows.push(toolRow(tool))
      if (live && liveTurnId && !rows.some((row) => row.rowId === live.messageId)) {
        rows.push({ botId, turnId: liveTurnId, rowId: live.messageId, text: live.text })
      }
      for (const tool of afterLive) rows.push(toolRow(tool))
      return { activeTurnId, rows, failures }
    }
  })
}
