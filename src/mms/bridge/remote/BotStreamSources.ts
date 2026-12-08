import type { BotChatMessage, BotChip, BotSummary } from '../../../shared/bots/personal/chat'
import type { BotReplyEvent } from '../../../shared/bots/personal/methods'
import type { BotTalkRow } from '../../../shared/bots/personal/talkUsage'
import type { BotTalkUsages } from './botTalkUsage'
import type { ModelListRevisionPort } from './modelListRevision'
import type { BotAttention } from '../../../shared/bots/personal/telling'
import type { BotReachPort } from '../../protocol/botReachPort'
import { NetError } from '../../../shared/net'
import { isBotLevel, type BotLevel } from '../../../shared/net/local'
import { mmsJson } from './jsonOutput'
import { fittedBotMessage, fittedBotPage, phoneBotSummary, remoteBotSummary, type RemoteBotMessage, type RemoteBotPage } from './RemoteBots'
import type { ThreadSourceEvent } from './ThreadStreamAdapter'
import type { PictureFiles } from '../../bots/chat/messagePictures'
import { pictureInfos } from '../../pictures/PictureInfos'
import { devicePictureFiles, NO_PICTURE_FILES } from './botFiles'

/**
 * The bot streams of one device on the bot's computer: the bots feed (`bridge.bots.open`) and one bot's chat
 * (`bridge.bot.open`). Each is read by that device alone (`privateStreams.ts`), and carries only the bots it reaches:
 * its bot level here is not Off and each bot's Devices include it (`BotReachPort`). No thread switch decides them.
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

/** The bots feed: every bot the reader reaches, oldest first. One snapshot per change. */
export interface BotsFeedSnapshot {
  kind: 'mousse.bots'
  version: 1
  bots: BotFeedRow[]
  /** A phone may show this when its feed is empty. It reveals nothing about unshared bots. */
  emptyReason?: 'no_bots_shared'
  /**
   * The reader's bot level here (Settings, Devices), so its window learns at once when it changes. A reader that finds
   * no `grant` beside it asks `bridge.access.mine` for the level the gate lets through. Absent from an older computer.
   */
  level?: 'use' | 'full'
  /**
   * The level the gate here lets the reader through now (`BotReachPort.grant`): what its window shows it may do with
   * these bots, sent again whenever the device's grant, bot level, block or connection here changes. Every call is
   * still checked here as it arrives. Absent from an older computer, and while it can't be checked; the reader then
   * asks `bridge.access.mine`.
   */
  grant?: BotLevel
  /**
   * This computer's model-list revision (#2412) for a reader the gate lets through at Full, which reads and sets its bots'
   * models (`bots.model.get`): it moves when a provider here or its models change, and the feed is sent again then, so
   * the reader reads a bot's models again whatever "Work on threads" says. Absent at Use, while the grant can't be
   * checked, and from an older computer.
   */
  models?: string
}

/** One bot's chat: its row and its newest messages, as `bots.chat.list` answers another device. */
export interface BotStreamSnapshot {
  kind: 'mousse.bot'
  version: 1
  bot: BotStreamRow
  page: RemoteBotPage
}

/**
 * The bot's row on its own chat stream: as the feed has it, with `talk`, the usage of the provider it talks on as its
 * header rings it (and `rows` for a reader at Full, `BotTalkRow`). It goes with the row, in the snapshot and in each
 * `bots.changed`, records a reader from before it already takes, so a reader that was not listening yet catches up from
 * the stream like any other row. Absent from an older computer, which the reader's window then names.
 */
export type BotStreamRow = BotFeedRow & { talk?: BotTalkRow }

/** A bot's stream records: a chat row added or changed, the bot's row, its live chip and its reply as it is written. */
export interface BotStreamEvents {
  'bots.message': { botId: string; message: RemoteBotMessage }
  'bots.changed': { botId: string; bot: BotStreamRow }
  'bots.activity': { botId: string; activationId: string; chip: BotChip | null; status?: string }
  /**
   * The bot's chat turn writing its reply, from the thread where the turn runs. Display only, never stored.
   */
  'bots.reply': BotReplyEvent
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
    /** A sender of live messages that describes their pictures first, in order (`BotChatService.describedMessages`). */
    describedMessages?(files?: (botId: string) => PictureFiles): <T extends { botId: string; message: BotChatMessage }>(event: T, send: (event: T) => void) => void
    /** The bot's files folder, the only files another device is told of (`BotChatService.filesFolderOf`). */
    filesFolderOf?(botId: string): string
  }
  liveActivity(botId: string): { chip?: BotChip } | undefined
  feedTelling(botId: string): BotFeedTelling & { readSeq: number }
  /** How many messages the bot keeps waiting for computer `reader` (`BotEngine.outboxWaiting`). */
  outboxWaiting?(botId: string, reader: string): number
  /** `changed`, `message` and `activity`, as `bots.changed`, `bots.message` and `bots.activity`. */
  events: Emitter
}

export interface BotStreamsServices {
  personalBots?: BotStreamsBotsPort | null
  botReach?: BotReachPort
  /** The bot's reply as its chat turn writes it comes from its home thread's messages. */
  orchestrator: Emitter
}

/** Coalesces a burst (a send changes the bot, adds a row and starts a turn) into one snapshot or one row. */
const SETTLE_MS = 40
/**
 * A live reply carries at most this much of its text, measured as it is sent (JSON-encoded, escapes included): with
 * the ids around it, well inside one delta (32 KiB).
 */
export const REPLY_BYTES = 24 * 1024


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

type Source = {
  snapshot(): unknown
  watch(listener: (event: ThreadSourceEvent) => void, onError?: (error: unknown) => void): () => void
}

/**
 * The bots feed of `reader`: the bots it reaches, with their rows, live chips, read state and telling metadata, and with
 * `models` this computer's model-list revision for a reader at Full.
 */
export function botsFeedSource(services: BotStreamsServices, reader: string, models?: ModelListRevisionPort): Source {
  const read = (): BotsFeedSnapshot => {
    const port = services.personalBots
    let bots: BotFeedRow[] = []
    if (port) {
      try {
        const hidden = services.botReach?.hiddenFor(reader)
        const phone = isPhone(services, reader)
        bots = port.service.list().bots.filter((bot) => !hidden?.(bot.id)).map((bot) => rowOf(port, bot, phone, reader))
      } catch {
        // Bots that can't be read are listed as none, as the lists do.
        bots = []
      }
    }
    let level: BotsFeedSnapshot['level']
    try {
      const raw = services.botReach?.level(reader)
      if (raw === 'use' || raw === 'full') level = raw
    } catch {
      // Not readable now: the reader keeps the level it has.
    }
    let grant: BotLevel | undefined
    try {
      const raw = services.botReach?.grant?.(reader)
      if (isBotLevel(raw)) grant = raw
    } catch {
      // Not checkable now: the reader asks `bridge.access.mine`.
    }
    // Only a reader the gate lets through at Full reads its bots' models; the revision says nothing more than that.
    const revision = grant === 'full' ? models?.revision() : undefined
    return {
      kind: 'mousse.bots', version: 1, bots,
      ...(level ? { level } : {}),
      ...(grant ? { grant } : {}),
      ...(revision ? { models: revision } : {}),
      ...(!bots.length && services.botReach?.isPhone?.(reader) ? { emptyReason: 'no_bots_shared' } : {})
    }
  }
  return {
    snapshot: () => mmsJson(read()),
    watch: (listener, onError) => {
      let last = JSON.stringify(read())
      let pending: ReturnType<typeof setTimeout> | undefined
      let stopped = false
      const check = (): void => {
        if (stopped) return
        try {
          const next = JSON.stringify(read())
          if (next === last) return
          last = next
          listener({ snapshot: true })
        } catch (error) {
          if (onError) onError(error)
          else throw error
        }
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
      // A bot's Devices, the reader's bot level, or the devices on the account changed: a bot it no longer reaches leaves.
      if (services.botReach) disposers.push(services.botReach.onChange(poke))
      // A provider here or its models changed: a reader at Full reads its bots' models again.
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
export function botStreamSource(services: BotStreamsServices, reader: string, botId: string, talkUsage?: Pick<BotTalkUsages, 'usage' | 'watch' | 'rows'>): Source {
  const port = (): BotStreamsBotsPort => {
    const bots = services.personalBots
    if (!bots) throw new NetError('stream_unknown', 'This bot is gone.')
    return bots
  }
  const reached = (): void => {
    if (services.botReach && !services.botReach.canReach(botId, reader)) throw new NetError('stream_unknown', 'This bot is gone.')
  }
  /** Whether the gate here lets the reader through at Full now: only then does `talk` carry the rows' revision. */
  const full = (): boolean => {
    try {
      return services.botReach?.grant?.(reader) === 'full'
    } catch {
      return false
    }
  }
  const talk = (): BotTalkRow | undefined => {
    if (!talkUsage) return undefined
    const rows = full() ? talkUsage.rows(botId) : undefined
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
  return {
    snapshot: () => {
      reached()
      const bot = row()
      const snapshot: BotStreamSnapshot = {
        kind: 'mousse.bot',
        version: 1,
        bot,
        // No picture described: a snapshot can't wait for the checked reads that would say (`devicePictureFiles`); its
        // pictures keep their fixed boxes, and the list read next describes them.
        page: fittedBotPage(port().service.chatList(botId), botId, reader)
      }
      return mmsJson(snapshot)
    },
    watch: (listener, onError) => {
      const bots = port()
      let stopped = false
      let pending: ReturnType<typeof setTimeout> | undefined
      let last = ''
      let current: BotStreamRow | undefined
      try {
        current = row()
        last = JSON.stringify(current)
      } catch {
        // Read again at the next change.
      }
      const send = (event: ThreadSourceEvent): void => {
        if (stopped) return
        try {
          listener(event)
        } catch (error) {
          if (onError) onError(error)
          else throw error
        }
      }
      const sendRow = (): void => {
        pending = undefined
        if (stopped) return
        try {
          current = row()
        } catch {
          // A bot deleted meanwhile: the bot's computer ends the stream (`BridgeProfileService`).
          return
        }
        const text = JSON.stringify(current)
        if (text === last) return
        last = text
        send({ type: 'bots.changed', data: { botId, bot: current } satisfies BotStreamEvents['bots.changed'] })
      }
      const refreshRow = (): void => {
        if (!stopped && pending === undefined) pending = setTimeout(sendRow, SETTLE_MS)
      }
      const changed = (event: { botId?: unknown }): void => {
        if (event?.botId === botId) refreshRow()
      }
      // Each message goes once the pictures it shows are described, in the order they came.
      const described = bots.service.describedMessages?.((id) => deviceFiles(bots.service, id))
      const message = (event: { botId?: unknown; message?: BotChatMessage }): void => {
        if (event?.botId !== botId || !event.message) return
        const go = (shown: { botId: string; message: BotChatMessage }): void => {
          if (stopped) return
          send({ type: 'bots.message', data: { botId, message: fittedBotMessage(shown.message, botId, reader) } satisfies BotStreamEvents['bots.message'] })
        }
        if (described) described({ botId, message: event.message }, go)
        else go({ botId, message: event.message })
        // Its unread count, last line and telling metadata move with it.
        refreshRow()
      }
      const activity = (event: { botId?: unknown; activationId?: string; chip?: BotChip | null; status?: string }): void => {
        if (event?.botId !== botId || typeof event.activationId !== 'string') return
        send({
          type: 'bots.activity',
          ephemeral: true,
          data: { botId, activationId: event.activationId, chip: event.chip ?? null, ...(event.status ? { status: event.status } : {}) } satisfies BotStreamEvents['bots.activity']
        })
      }
      const reply = (added: boolean) => (payload: { threadId?: string; message?: { id?: unknown; role?: unknown; kind?: unknown; content?: unknown; hidden?: unknown; timestamp?: unknown } }): void => {
        const message = payload?.message
        if (!payload?.threadId || !message || typeof message.id !== 'string' || message.hidden === true) return
        // A quick reply can start before the coalesced summary that names its thread.
        if (pending !== undefined) {
          clearTimeout(pending)
          sendRow()
        }
        const notice = current?.chat?.fromBot ? current.chat : current?.botMessageChat
        const botMessageActivationId = payload.threadId === notice?.threadId ? notice.activationId : undefined
        if (!botMessageActivationId && (current?.chat?.fromBot || payload.threadId !== current?.homeThreadId)) return
        const role = typeof message.role === 'string' ? message.role : ''
        const text = role === 'assistant' && typeof message.content === 'string' ? clipped(message.content) : undefined
        // Only what changes the reply shown: its words, or a new message or step that ends it.
        if (text === undefined && !added) return
        send({
          type: 'bots.reply',
          ephemeral: true,
          data: {
            botId,
            messageId: message.id,
            ...(botMessageActivationId ? { botMessageActivationId } : {}),
            role,
            ...(typeof message.kind === 'string' ? { kind: message.kind } : {}),
            ...(text !== undefined ? { text } : {}),
            added,
            ...(typeof message.timestamp === 'string' ? { timestamp: message.timestamp } : {})
          } satisfies BotStreamEvents['bots.reply']
        })
      }
      const added = reply(true)
      const updated = reply(false)
      bots.events.on('changed', changed)
      bots.events.on('message', message)
      bots.events.on('activity', activity)
      services.orchestrator.on('thread-message', added)
      services.orchestrator.on('thread-message-updated', updated)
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
        services.orchestrator.off('thread-message', added)
        services.orchestrator.off('thread-message-updated', updated)
      }
    }
  }
}
