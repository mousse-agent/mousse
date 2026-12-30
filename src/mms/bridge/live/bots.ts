import type { BotChatMessage, BotChip, BotSummary } from '../../../shared/bots/personal/chat'
import type { BotReplyEvent } from '../../../shared/bots/personal/methods'
import type { BotTalkRow } from '../../../shared/bots/personal/talkUsage'
import type { BotTalkUsages } from '../remote/botTalkUsage'
import type { ModelListRevisionPort } from '../remote/modelListRevision'
import type { BotAttention } from '../../../shared/bots/personal/telling'
import { liveSilentText } from '../../../shared/bots/personal/wakes'
import { withoutNameQuestion } from '../../../shared/ownerAddress'
import type { BotReachPort } from '../../protocol/botReachPort'
import { NetError } from '../../../shared/net'
import { fittedBotMessage, fittedBotPage, phoneBotSummary, remoteBotSummary, type RemoteBotMessage, type RemoteBotPage } from '../remote/RemoteBots'
import type { SentVoiceAsk } from '../../run/voiceAsk'
import type { VoiceAsk } from '../../../shared/voiceAsk'
import type { PictureFiles } from '../../bots/chat/messagePictures'
import { pictureInfos } from '../../pictures/PictureInfos'
import { devicePictureFiles, NO_PICTURE_FILES } from '../remote/botFiles'
import type { LiveSink, LiveSource } from './LiveView'

/**
 * The bot views of one device on the bot's computer (`docs/plans/live-views.md`): the bots feed and one bot's chat. What
 * their rows say depends on who reads them, so each device has its own, and it carries only the bots the device reaches:
 * it has Full here and the bot isn't private (`BotReachPort`). No thread switch decides them.
 */

/** How another device knows what to tell of a bot, and when to take it back (`BotEngine.feedTelling`). */
export interface BotFeedTelling {
  /** The bot's newest message in its chat, and how loudly it asked to be told (`tell`); absent for an empty chat. */
  latest?: { id: string; seq: number; author: 'owner' | 'bot'; tell?: 'now' | 'soon' | 'later' }
  /**
   * The messages past `readSeq` that ask to be told now or soon and still want the owner (an open ask, question or
   * action, or a reply not read yet), newest first, at most 20: a notification of one that leaves this list is withdrawn.
   */
  attention: BotAttention[]
}

/** One bot as another device lists it: its summary as the phone lists have it, its live chip, and its read state here. */
export type BotFeedRow = BotSummary & {
  activity?: BotChip
  /** How far the owner has read its chat, on any device: the bot's computer owns it (`bots.chat.markRead`). */
  readSeq: number
  telling: BotFeedTelling
  /**
   * How many messages the bot keeps waiting for the reader (`botOutbox.ts`): replies to its bots and the owner's tags,
   * which the reader pulls (`bots.botMessage.outbox`). Absent when none, for a phone, and from an older computer.
   */
  outbox?: number
}

/** The bots feed: every bot the reader reaches, oldest first. A change (`bots.feed`) is the whole of it. */
export interface BotsFeedSnapshot {
  bots: BotFeedRow[]
  /** A phone may show this when its feed is empty. It reveals nothing about unshared bots. */
  emptyReason?: 'no_bots_shared'
  /**
   * This computer's model-list revision (#2412), for the reader, which reads and sets its bots' models
   * (`bots.model.get`): it moves when a provider here or its models change, and the feed is sent again then.
   */
  models?: string
}

/** One bot's chat: its row and its newest messages, as `bots.chat.list` answers another device. */
export interface BotStreamSnapshot {
  bot: BotStreamRow
  page: RemoteBotPage
  /** The replies being written, as far as they are: its chat turn's, and one to another bot. */
  replies: BotReplyEvent[]
}

/**
 * The bot's row on its own chat stream: as the feed has it, with `talk`, the usage of the provider it talks on as its
 * header rings it (and `rows`, `BotTalkRow`). It goes with the row, in the full state and in each
 * `bots.changed`. Absent from an older computer, which the reader's window then names.
 */
export type BotStreamRow = BotFeedRow & { talk?: BotTalkRow }

/** The changes of a bot's chat: a chat row added or changed, the bot's row, its live chip and its reply as it is written. */
export interface BotStreamEvents {
  'bots.message': { botId: string; message: RemoteBotMessage }
  'bots.changed': { botId: string; bot: BotStreamRow }
  'bots.activity': { botId: string; activationId: string; chip: BotChip | null; status?: string }
  /**
   * The bot's chat turn writing its reply, from the thread where the turn runs: its text as a change, a new message or
   * step (`added`) as a notice.
   */
  'bots.reply': BotReplyEvent
  /** What the bot's voice tool asks of the device its owner talks on: a notice, to that device only. */
  'voice.ask': VoiceAsk
  /** The bot's open secret cards changed (`opened`: a new one): a notice, read again with `bots.secrets.requests.list`. */
  'secrets.requests.changed': { botId: string; opened?: true }
}

interface Emitter {
  on(event: string, listener: (...args: any[]) => void): unknown
  off(event: string, listener: (...args: any[]) => void): unknown
}

/** What the bot streams read of the profile's personal bots (`BotEngine`). */
export interface BotStreamsBotsPort {
  service: {
    list(): { bots: BotSummary[] }
    summary(botId: string): BotSummary
    chatList(botId: string, page?: { beforeSeq?: number; limit?: number }): ReturnType<import('../../bots/chat/BotChatService').BotChatService['chatList']>
    /** The same page with the pictures its messages show described (`BotChatService.chatListShown`). */
    chatListShown?(botId: string, page?: { beforeSeq?: number; limit?: number }, files?: PictureFiles): ReturnType<import('../../bots/chat/BotChatService').BotChatService['chatListShown']>
    /** A sender of live messages that describes their pictures first, in order (`BotChatService.describedMessages`). */
    describedMessages?(files?: (botId: string) => PictureFiles): <T extends { botId: string; message: BotChatMessage }>(event: T, send: (event: T) => void) => void
    /** The bot's files folder, the only files another device is told of (`BotChatService.filesFolderOf`). */
    filesFolderOf?(botId: string): string
  }
  liveActivity(botId: string): { chip?: BotChip } | undefined
  feedTelling(botId: string): BotFeedTelling & { readSeq: number }
  /** How many messages the bot keeps waiting for computer `reader` (`BotEngine.outboxWaiting`). */
  outboxWaiting?(botId: string, reader: string): number
  /** `changed`, `message` and `activity`, as `bots.changed`, `bots.message` and `bots.activity`; `cleared` when a chat's messages were deleted. */
  events: Emitter
}

/** A message of the thread a bot's turn runs in, as far as its reply is read from it. */
interface TurnMessage {
  id?: unknown
  role?: unknown
  kind?: unknown
  content?: unknown
  hidden?: unknown
  streaming?: unknown
  timestamp?: unknown
}

export interface BotStreamsServices {
  personalBots?: BotStreamsBotsPort | null
  botReach?: BotReachPort
  /** The bot's reply as its chat turn writes it comes from its home thread's messages. */
  orchestrator: Emitter & { isTurnActive?(threadId: string): boolean; getMessages?(threadId: string): readonly TurnMessage[] }
  /** The secrets asked for, a bot's all in its home thread (`changed`, with the thread and whether one opened). */
  secretRequests?: Emitter | null
}

/** Coalesces a burst (a send changes the bot, adds a row and starts a turn) into one snapshot or one row. */
const SETTLE_MS = 40
/** A live reply carries at most this much of its text, measured as it is sent (JSON-encoded, escapes included). */
const REPLY_BYTES = 24 * 1024


/** The files of `botId`'s messages a device of the stream is told of: those of its files folder, as it reads them. */
function deviceFiles(service: BotStreamsBotsPort['service'], botId: string): PictureFiles {
  let folder: string | undefined
  try {
    folder = service.filesFolderOf?.(botId)
  } catch {
    // A bot gone: nothing to describe.
  }
  return folder ? devicePictureFiles(folder, botId, pictureInfos) : NO_PICTURE_FILES
}

function rowOf(port: BotStreamsBotsPort, bot: BotSummary, phone: boolean, reader?: string): BotFeedRow {
  const { readSeq, ...telling } = port.feedTelling(bot.id)
  const chip = port.liveActivity(bot.id)?.chip
  // Messages waiting for the reader to pull: only a computer pulls them, and only its own.
  const outbox = !phone && reader ? port.outboxWaiting?.(bot.id, reader) ?? 0 : 0
  // A phone gets the bot as its lists carry it: only its threads on this computer.
  return { ...(phone ? phoneBotSummary(bot) : remoteBotSummary(bot)), ...(chip ? { activity: chip } : {}), readSeq, telling, ...(outbox > 0 ? { outbox } : {}) }
}

/** A string's size as the delta encodes it (`canonicalJson` writes a string as `JSON.stringify` does). */
const encodedBytes = (text: string): number => Buffer.byteLength(JSON.stringify(text))

/** Cuts text to its longest start that encodes in `REPLY_BYTES`, never through a character. */
export function clipped(text: string): string {
  if (encodedBytes(text) <= REPLY_BYTES) return text
  // Each code unit encodes in at least one byte, so the cut is within the first REPLY_BYTES of them.
  let low = 0
  let high = Math.min(text.length, REPLY_BYTES)
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (encodedBytes(text.slice(0, middle)) <= REPLY_BYTES) low = middle
    else high = middle - 1
  }
  const last = text.charCodeAt(low - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? low - 1 : low)
}

/** Whether `reader` is a phone; a reader that can't be told apart now counts as a computer. */
function isPhone(services: BotStreamsServices, reader: string): boolean {
  try {
    return services.botReach?.isPhone?.(reader) === true
  } catch {
    return false
  }
}

/**
 * The bots feed of `reader`: the bots it reaches, with their rows, live chips, read state and telling metadata, and with
 * `models` this computer's model-list revision.
 */
export function botsFeedSource(services: BotStreamsServices, reader: string, models?: ModelListRevisionPort): LiveSource {
  const read = (): BotsFeedSnapshot => {
    const port = services.personalBots
    // Bots that can't be read are never listed as none: the reader would take them all as gone. The view ends instead,
    // and is asked for again.
    if (!port) throw new NetError('internal', 'The bots here could not be read.')
    const hidden = services.botReach?.hiddenFor(reader)
    const phone = isPhone(services, reader)
    const bots = port.service.list().bots.filter((bot) => !hidden?.(bot.id)).map((bot) => rowOf(port, bot, phone, reader))
    const revision = models?.revision()
    return {
      bots,
      ...(revision ? { models: revision } : {}),
      ...(!bots.length && services.botReach?.isPhone?.(reader) ? { emptyReason: 'no_bots_shared' } : {})
    }
  }
  /** What the last change carried. A whole feed may say something newer, so the change after one always goes. */
  let last = ''
  return {
    full: () => {
      const feed = read()
      last = ''
      return feed
    },
    watch: (sink) => {
      let pending: ReturnType<typeof setTimeout> | undefined
      let stopped = false
      /** The feed, when it is not the one last sent. */
      const moved = (): BotsFeedSnapshot | undefined => {
        try {
          const feed = read()
          const next = JSON.stringify(feed)
          if (next === last) return undefined
          last = next
          return feed
        } catch {
          // Read again at the next change.
          return undefined
        }
      }
      moved()
      const check = (): void => {
        const feed = stopped ? undefined : moved()
        if (feed) sink.change('feed', 'bots.feed', feed)
      }
      const poke = (): void => {
        if (stopped || pending !== undefined) return
        pending = setTimeout(() => {
          pending = undefined
          check()
        }, SETTLE_MS)
      }
      const disposers: Array<() => void> = []
      const events = services.personalBots?.events
      if (events)
        for (const event of ['changed', 'message', 'activity']) {
          events.on(event, poke)
          disposers.push(() => events.off(event, poke))
        }
      // A bot made private or shown again, the reader's access or the devices on the account changed: a bot it no longer reaches leaves
      // at once, and no feed made before is sent again.
      if (services.botReach) disposers.push(services.botReach.onChange(() => sink.restart()))
      // A provider here or its models changed: the reader reads its bots' models again.
      if (models) disposers.push(models.onChange(poke))
      return () => {
        stopped = true
        if (pending !== undefined) clearTimeout(pending)
        for (const dispose of disposers.splice(0)) dispose()
      }
    }
  }
}

/**
 * One bot's chat for `reader`, which must reach it: its row (with `talkUsage`, the usage of the provider it talks on
 * as its `talk`) and its newest messages, then each change as it comes.
 */
export function botStreamSource(services: BotStreamsServices, reader: string, botId: string, talkUsage?: Pick<BotTalkUsages, 'usage' | 'watch' | 'rows'>): LiveSource {
  const port = (): BotStreamsBotsPort => {
    const bots = services.personalBots
    if (!bots) throw new NetError('stream_unknown', 'This bot is gone.')
    return bots
  }
  const reached = (): void => {
    if (services.botReach && !services.botReach.canReach(botId, reader)) throw new NetError('stream_unknown', 'This bot is gone.')
  }
  const talk = (): BotTalkRow | undefined => {
    if (!talkUsage) return undefined
    const rows = talkUsage.rows(botId)
    return { usage: talkUsage.usage(botId), ...(rows ? { rows } : {}) }
  }
  const row = (): BotStreamRow => {
    const bots = port()
    let summary: BotSummary
    try {
      summary = bots.service.summary(botId)
    } catch {
      throw new NetError('stream_unknown', 'This bot is gone.')
    }
    const told = talk()
    return { ...rowOf(bots, summary, isPhone(services, reader), reader), ...(told ? { talk: told } : {}) }
  }
  /** The texts being written now, for a reader that joins meanwhile; gone once a message is posted or the turn ends. */
  const writing = new Map<string, BotReplyEvent>()
  /** The row the last change carried. A whole state may say something newer, so the row after one always goes. */
  let last = ''
  /** The pictures of the messages last read ahead (`prepare`) or sent live, by message: `full` can't wait for their files. */
  const pictures = new Map<string, NonNullable<BotChatMessage['pictures']>>()
  const keepPictures = (message: BotChatMessage): void => {
    if (message.pictures) pictures.set(message.id, message.pictures)
    else pictures.delete(message.id)
  }
  const withKeptPictures = (message: BotChatMessage): BotChatMessage => {
    const kept = pictures.get(message.id)
    return kept ? { ...message, pictures: kept } : message
  }
  return {
    prepare: async () => {
      try {
        reached()
        const { service } = port()
        const shown = await service.chatListShown?.(botId, {}, deviceFiles(service, botId))
        for (const message of [...(shown?.messages ?? []), ...(shown?.open ?? [])]) keepPictures(message)
      } catch {
        // A bot gone or not this reader's: `full` says so.
      }
    },
    full: (): BotStreamSnapshot => {
      reached()
      last = ''
      const { messages, open, ...page } = port().service.chatList(botId)
      return {
        bot: row(),
        page: fittedBotPage({ ...page, messages: messages.map(withKeptPictures), ...(open ? { open: open.map(withKeptPictures) } : {}) }, botId, reader),
        replies: [...writing.values()]
      }
    },
    watch: (sink: LiveSink) => {
      const bots = port()
      let stopped = false
      let pending: ReturnType<typeof setTimeout> | undefined
      let current: BotStreamRow | undefined
      try {
        current = row()
        last = JSON.stringify(current)
      } catch {
        // Read again at the next change.
      }
      const sendRow = (): void => {
        pending = undefined
        if (stopped) return
        try {
          current = row()
        } catch {
          // A bot deleted meanwhile: the view ends (`BridgeProfileService`).
          return
        }
        const text = JSON.stringify(current)
        if (text === last) return
        last = text
        sink.change('row', 'bots.changed', { botId, bot: current } satisfies BotStreamEvents['bots.changed'])
      }
      const refreshRow = (): void => {
        if (!stopped && pending === undefined) pending = setTimeout(sendRow, SETTLE_MS)
      }
      const changed = (event: { botId?: unknown }): void => {
        if (event?.botId === botId) refreshRow()
      }
      // Each message goes once the pictures it shows are described, in the order they came.
      const described = bots.service.describedMessages?.((id) => deviceFiles(bots.service, id))
      let clears = 0
      const message = (event: { botId?: unknown; message?: BotChatMessage }): void => {
        if (event?.botId !== botId || !event.message) return
        const before = clears
        const go = (shown: { botId: string; message: BotChatMessage }): void => {
          // A message whose pictures were still being described when the chat was cleared is deleted.
          if (stopped || before !== clears) return
          keepPictures(shown.message)
          if (shown.message.author === 'bot') writing.clear()
          sink.change(
            `message\n${shown.message.id}`,
            'bots.message',
            { botId, message: fittedBotMessage(shown.message, botId, reader) } satisfies BotStreamEvents['bots.message'],
            { inPlace: true }
          )
        }
        if (described) described({ botId, message: event.message }, go)
        else go({ botId, message: event.message })
        // Its unread count, last line and telling metadata move with it.
        refreshRow()
      }
      // Which messages a clear deleted is never said, and a reader that was away hears only what came since: everyone
      // starts over with the chat as it is now.
      const cleared = (event: { botId?: unknown }): void => {
        if (event?.botId !== botId) return
        clears += 1
        writing.clear()
        pictures.clear()
        sink.restart()
      }
      const activity = (event: { botId?: unknown; activationId?: string; chip?: BotChip | null; status?: string }): void => {
        if (event?.botId !== botId || typeof event.activationId !== 'string') return
        if (!event.chip) writing.clear()
        sink.change('activity', 'bots.activity', { botId, activationId: event.activationId, chip: event.chip ?? null, ...(event.status ? { status: event.status } : {}) } satisfies BotStreamEvents['bots.activity'])
      }
      /** What a message of a thread says of the reply being written, noted in `writing`; undefined when nothing. */
      const noted = (added: boolean, payload: { threadId?: string; message?: TurnMessage }): { turn: string; event: BotReplyEvent } | undefined => {
        const message = payload?.message
        if (!payload?.threadId || !message || typeof message.id !== 'string' || message.hidden === true) return undefined
        const notice = current?.chat?.fromBot ? current.chat : current?.botMessageChat
        const botMessageActivationId = payload.threadId === notice?.threadId ? notice.activationId : undefined
        if (!botMessageActivationId && (current?.chat?.fromBot || payload.threadId !== current?.homeThreadId)) return undefined
        const role = typeof message.role === 'string' ? message.role : ''
        // A window reads the marks itself (`liveReplyText`); a phone gets only what the bot says.
        const words = (content: string): string => (isPhone(services, reader) ? withoutNameQuestion(liveSilentText(content)) : content)
        const text = role === 'assistant' && typeof message.content === 'string' ? clipped(words(message.content)) : undefined
        // Only what changes the reply shown: its words, or a new message or step that ends it.
        if (text === undefined && !added) return undefined
        const event = {
          botId,
          messageId: message.id,
          ...(botMessageActivationId ? { botMessageActivationId } : {}),
          role,
          ...(typeof message.kind === 'string' ? { kind: message.kind } : {}),
          ...(text !== undefined ? { text } : {}),
          added,
          ...(typeof message.timestamp === 'string' ? { timestamp: message.timestamp } : {})
        } satisfies BotStreamEvents['bots.reply']
        const turn = botMessageActivationId ?? ''
        if (text) writing.set(turn, { ...event, added: false })
        // A new row ends the reply before it, and one whose words turn out to be a mark ("[SILENT]") says nothing.
        else if (added || text !== undefined) writing.delete(turn)
        return { turn, event }
      }
      const reply = (added: boolean) => (payload: { threadId?: string; message?: TurnMessage }): void => {
        // A quick reply can start before the coalesced summary that names its thread.
        if (pending !== undefined && typeof payload?.message?.id === 'string' && payload.message.hidden !== true) {
          clearTimeout(pending)
          sendRow()
        }
        const said = noted(added, payload)
        if (!said) return
        const { turn, event } = said
        // A message that begins ends the one shown, and comes before any of its text. It is the turn's newest text too, so
        // what was written before it never follows it, and a reader that was away has it. A step is apart: the words before
        // it stay the turn's, and their end may still be on its way.
        if (added) sink.notice(`reply\n${event.messageId}`, 'bots.reply', event)
        const step = event.text === undefined && event.role !== 'user'
        sink.change(`${step ? 'step' : 'reply'}\n${turn}`, 'bots.reply', { ...event, added: false }, { text: true })
      }
      const voiceAsk = ({ ask, to }: SentVoiceAsk): void => {
        if (to === reader && 'botId' in ask && ask.botId === botId) sink.notice(`voice\n${ask.askId}`, 'voice.ask', ask satisfies BotStreamEvents['voice.ask'])
      }
      // Never the request's label or value, as in a thread's view (`ThreadLiveSource`).
      const secrets = ({ threadId, opened }: { threadId?: string; opened?: unknown }): void => {
        if (!threadId || threadId !== current?.homeThreadId) return
        sink.notice(`secrets\n${opened ? 'opened' : ''}`, 'secrets.requests.changed', { botId, ...(opened ? { opened: true } : {}) } satisfies BotStreamEvents['secrets.requests.changed'])
      }
      const added = reply(true)
      const updated = reply(false)
      // A turn already writing when the first device comes: its reply so far.
      for (const threadId of new Set([current?.homeThreadId, current?.chat?.threadId, current?.botMessageChat?.threadId])) {
        if (!threadId || !services.orchestrator.isTurnActive?.(threadId)) continue
        const newest = services.orchestrator.getMessages?.(threadId).at(-1)
        if (newest?.streaming === true) noted(false, { threadId, message: newest })
      }
      bots.events.on('changed', changed)
      bots.events.on('message', message)
      bots.events.on('activity', activity)
      bots.events.on('cleared', cleared)
      services.orchestrator.on('thread-message', added)
      services.orchestrator.on('thread-message-updated', updated)
      services.orchestrator.on('voice-ask', voiceAsk)
      services.secretRequests?.on('changed', secrets)
      // The usage changed (a reading kept, the entries read, the model it talks on): the row goes again with it, kept
      // like any row, so a reader that was not listening yet still gets it. The rows' revision moves with `changed`.
      const offUsage = talkUsage?.watch(botId, () => refreshRow())
      // The reader's level here changed: below Full, its row no longer carries the rows' revision.
      const offReach = talkUsage ? services.botReach?.onChange(refreshRow) : undefined
      return () => {
        stopped = true
        if (pending !== undefined) clearTimeout(pending)
        offUsage?.()
        offReach?.()
        bots.events.off('changed', changed)
        bots.events.off('message', message)
        bots.events.off('activity', activity)
        bots.events.off('cleared', cleared)
        services.orchestrator.off('thread-message', added)
        services.orchestrator.off('thread-message-updated', updated)
        services.orchestrator.off('voice-ask', voiceAsk)
        services.secretRequests?.off('changed', secrets)
      }
    }
  }
}
