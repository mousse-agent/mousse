import * as fs from 'node:fs'
import { dirname, join } from 'node:path'
import { groupMessageTooLong, isGroupMessageText, type BotMention, type GroupCalls, type GroupMethod } from '../../../shared/groups'
import type { GroupSendGuard } from '../GroupService'

/**
 * The bot bridge (issue #3287, D5): a local Mousse bot answers people who mention its Group bot.
 *
 * - Only a person's mention invokes it (Rule 6). The chat Group client lists only people's mentions, never a bot's, so
 *   one bot never invokes another; and only the people the owner allowed (`allowed`) invoke it.
 * - The client records the bot's start on its first read, and never lists mentions from before it. That read can fail
 *   for a while after the bot is added (Mousse Plus does not know it yet, no connection), so the bridge first notes how
 *   far each of the bot's channels had come (`since`). Once the feed is read, mentions made in between are found in the
 *   channels' history. Mentions from before the bot was added are never invocations.
 * - One mention runs at most once: polls of one binding never overlap, each mention is marked handled before the bot
 *   is asked, and mentions are deduped by message ID, so a replay of the feed never runs one again.
 * - A reply goes back under an opId named after the mention. It is kept as pending before it is handed to the client.
 *   Only one never handed over may be sent from here; one handed over is read back with `groups.bots.reply.status`
 *   and sent again only when the client confirms it never committed. When the client no longer knows it (its receipt
 *   was pruned, or its storage put back to an older copy), it may have committed, and a second send would get a new
 *   message ID: it is marked uncertain and never sent again.
 * - A bot that is no longer in the Group stops the binding for good: no further turns, and its pending replies are
 *   dropped. `access_denied` alone is no proof of that: Mousse Plus also answers it while the owner is signed out or
 *   their plan lapsed. So the Group's own list of bots decides, and anything else is tried again.
 * - Who may mention the bot, and which channels it is in, are read again for each mention, and before its answer is
 *   posted. The answer waits its turn, and maybe for a new pass, after that: they are read once more right before each
 *   write. Once written, it can't be taken back.
 * - Keys never pass through here: the client keeps them.
 */

/** A Group bot this profile runs, bound to a local Mousse bot, and the people allowed to invoke it. */
export interface GroupBotBinding {
  groupId: string
  /** The Group bot's ID (`groups.bots.register`). */
  botId: string
  /** The local Mousse bot that answers. */
  mousseBotId: string
  /** Member IDs whose mentions invoke the bot. Anyone else's mention is read and skipped. */
  allowed: readonly string[]
  /** What its owner lets it use there now: of its memory choices, only those of the account signed in (`BotBindings.current`). */
  tools?: readonly string[]
}

/** A reply kept before it is handed to the client, until it has a final outcome. */
export interface PendingGroupReply {
  opId: string
  channelId: string
  /** Who asked: an answer kept for them is dropped once they may no longer mention the bot (absent in older states). */
  memberId?: string
  text: string
  /** What the answer rests on (`GroupBotTurns.mention`): dropped once its owner took that back. */
  needs?: readonly string[]
  /** Written to the client: from now on it may have committed. Saved directly before the write, not while it waits. */
  dispatched: boolean
  /** An earlier write may have left it in the client's journal, which can then forget it as soon as it is posted. */
  again?: true
  /**
   * The local bot whose words these are: dropped once another is bound. Older states lack it (and often who asked), so
   * nothing tells whether they may still go out: they are dropped too.
   */
  mousseBotId?: string
}

export interface GroupBotBridgeState {
  /** The last mention cursor handled. */
  cursor?: string
  /** Until the feed was read once: the last message of each of the bot's channels when it was added, by channel ID. */
  since?: Record<string, string>
  /** The feed was read, and the mentions between `since` and that read were handled. */
  caughtUp?: true
  /** Message IDs of recent mentions already handled (bounded). */
  handled: string[]
  pending: PendingGroupReply[]
  /** opIds of replies that may or may not have been posted; never sent again (bounded). */
  uncertain?: string[]
  /** The bot was removed or lost access: nothing more is done for this binding. */
  revoked?: true
}

export interface GroupBotBridgeStore {
  load(binding: GroupBotBinding): GroupBotBridgeState
  save(binding: GroupBotBinding, state: GroupBotBridgeState): void
}

/** Asks the local Mousse bot about one person's mention. Its answer, if any, is posted in the same channel. */
export interface GroupBotTurns {
  mention(input: {
    mousseBotId: string
    /** The Group bot mentioned: one message mentioning two Group bots asks each its own question. */
    groupBotId: string
    groupId: string
    channelId: string
    messageId: string
    memberId: string
    text: string
    /** The channel's messages before the mention, oldest first (read-only, at most a page). */
    recent?: { memberId: string; text: string }[]
  }): Promise<{ reply?: string; /** The tool choices the answer rests on: never posted once one is taken back. */ needs?: readonly string[] }>
}

/** Whether every choice an answer rests on (`needs`) still stands in the binding as it is now. */
export function stillHolds(needs: readonly string[] | undefined, now: Pick<GroupBotBinding, 'tools'>): boolean {
  return !needs || needs.every((choice) => now.tools?.includes(choice))
}

/** What the bridge needs of the chat Group client (`GroupService`). */
export interface GroupBotClient {
  /** A `guard` that refuses fails the request with `withdrawn`. An error marked `unsent` was not posted either: it was never written, or refused for a pass. */
  call<M extends GroupMethod>(
    method: M,
    input: GroupCalls[M][0],
    signal?: undefined,
    requireChat?: false,
    guard?: GroupSendGuard
  ): Promise<GroupCalls[M][1]>
  capabilities(): Promise<readonly string[]>
}

/** The ops the bridge uses. Without all of them it does nothing (Rule 7). */
const NEEDED = ['groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status'] as const
/** Recent handled message IDs, and uncertain opIds, kept beyond the cursor. */
const KEPT = 256
/** What finding mentions in the channels' history needs. Without it only the feed is read. */
const CATCH_UP = ['groups.info', 'groups.channels.info', 'groups.history', 'groups.messages.meta'] as const
/** History pages (12 messages each) read back per channel for the mentions made before the first read. */
const CATCH_UP_PAGES = 100
/** A `before` past every message: the newest page. */
const NEWEST = '9223372036854775807'
/** The failures that are a channel's own, so the catch-up goes on without it. Any other says nothing of it: tried again. */
const CHANNEL_CLOSED = new Set<unknown>(['access_denied', 'not_found', 'unsupported', 'update_required'])

/** The failures the client can also give before it saved a reply, and that may pass. */
const MAYBE_UNSAVED = new Set<unknown>(['unavailable', 'storage_unavailable', 'trust_failed', 'update_required'])

const key = (binding: GroupBotBinding) => `${binding.groupId}-${binding.botId}`
const empty = (): GroupBotBridgeState => ({ handled: [], pending: [] })
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code

export function memoryBridgeStore(): GroupBotBridgeStore {
  const states = new Map<string, GroupBotBridgeState>()
  return {
    load: (binding) => structuredClone(states.get(key(binding)) ?? empty()),
    save: (binding, state) => void states.set(key(binding), structuredClone(state))
  }
}

/** File operations the store uses, replaceable in tests. */
export interface BridgeFiles {
  readFile(path: string): string
  writeFile(path: string, data: string): void
  rename(from: string, to: string): void
  list(dir: string): string[]
  remove(path: string): void
}
const nodeFiles: BridgeFiles = {
  readFile: (path) => fs.readFileSync(path, 'utf8'),
  writeFile: (path, data) => {
    fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    fs.writeFileSync(path, data, { mode: 0o600 })
  },
  rename: (from, to) => fs.renameSync(from, to),
  list: (dir) => {
    try {
      return fs.readdirSync(dir)
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return []
      throw error
    }
  },
  remove: (path) => fs.rmSync(path, { force: true })
}

/**
 * One JSON file per binding in `dir`, each replaced atomically (written beside it, then renamed), so a failed save
 * never touches another binding. Only a missing file is a fresh start: any other read or parse fault throws, and the
 * file is kept.
 */
export function fileBridgeStore(dir: string, files: Partial<BridgeFiles> = {}) {
  const io: BridgeFiles = { ...nodeFiles, ...files }
  const path = (binding: GroupBotBinding) => join(dir, `${key(binding)}.json`)
  return {
    load(binding: GroupBotBinding): GroupBotBridgeState {
      let text: string
      try {
        text = io.readFile(path(binding))
      } catch (error) {
        if (codeOf(error) === 'ENOENT') return empty()
        throw error
      }
      const state = JSON.parse(text) as GroupBotBridgeState
      if (!state || !Array.isArray(state.handled) || !Array.isArray(state.pending)) throw new Error('Unreadable bot bridge state')
      return state
    },
    save(binding: GroupBotBinding, state: GroupBotBridgeState): void {
      const target = path(binding)
      io.writeFile(`${target}.tmp`, JSON.stringify(state))
      io.rename(`${target}.tmp`, target)
    },
    /** Forget the state of bindings that are no longer active. */
    prune(active: readonly GroupBotBinding[]): void {
      const keep = new Set(active.map((binding) => `${key(binding)}.json`))
      for (const name of io.list(dir)) if (name.endsWith('.json') && !keep.has(name)) io.remove(join(dir, name))
    }
  } satisfies GroupBotBridgeStore & { prune(active: readonly GroupBotBinding[]): void }
}

/** A Group message holds at most 16 KiB: cut a longer answer at a code point. Undefined when nothing is left to post. */
function fitted(text: string): string | undefined {
  const points = Array.from(text.trim())
  let end = points.length
  while (end > 0 && groupMessageTooLong(points.slice(0, end).join(''))) end = Math.floor(end * 0.9)
  const out = points.slice(0, end).join('')
  return isGroupMessageText(out) ? out : undefined
}

/** The client refused with `access_denied`: the bot is gone, or only for now (`removed` tells). */
class Denied extends Error {
  readonly code = 'access_denied'
  constructor() {
    super('the bot was refused')
  }
}

/** A mention to answer: from the feed, or (without a cursor) from a channel's history. */
type Mentioned = Omit<BotMention, 'cursor' | 'truncated'> & { cursor?: string }

export class GroupBotBridge {
  /** The poll running for each binding: polls of one binding never overlap. */
  private readonly running = new Map<string, Promise<unknown>>()

  constructor(
    private readonly groups: GroupBotClient,
    private readonly turns: GroupBotTurns,
    private readonly store: GroupBotBridgeStore,
    /** The binding as it is now: re-read before each invocation, so a removed person or binding never invokes it. */
    private readonly current?: (binding: GroupBotBinding) => GroupBotBinding | undefined
  ) {}

  /**
   * Notes how far the channels of a bot about to be bound have come, so that any mention made once it is bound is
   * answered. Throws when they can't be read now: the bot is not bound then, and binding it is tried again.
   */
  async note(binding: GroupBotBinding): Promise<void> {
    const state = this.store.load(binding)
    if (state.since || state.caughtUp || state.cursor !== undefined || state.revoked) return
    const offered = await this.groups.capabilities()
    if (CATCH_UP.every((op) => offered.includes(op))) this.store.save(binding, { ...state, since: await this.heads(binding) })
  }

  /** Read one bound bot's new mentions and answer them. */
  poll(binding: GroupBotBinding): Promise<'ok' | 'unsupported' | 'revoked'> {
    const id = key(binding)
    const before = this.running.get(id) ?? Promise.resolve()
    const run = before.catch(() => undefined).then(() => this.pollOnce(binding))
    const tail = run.catch(() => undefined)
    this.running.set(id, tail)
    void tail.then(() => {
      if (this.running.get(id) === tail) this.running.delete(id)
    })
    return run
  }

  /** Whether the Group no longer lists this bot. Only its own list says so: a list that can't be read proves nothing. */
  private async removed({ groupId, botId }: GroupBotBinding): Promise<boolean> {
    try {
      return !(await this.groups.call('groups.info', { groupId })).bots.some((bot) => bot.botId === botId)
    } catch {
      return false
    }
  }

  /** Returns when the failure is that channel's own; throws when it may pass. A Group that can't be read either proves nothing. */
  private async leaveOut(groupId: string, error: unknown): Promise<void> {
    if (!CHANNEL_CLOSED.has(codeOf(error))) throw error
    if (codeOf(error) === 'access_denied') await this.groups.call('groups.info', { groupId })
  }

  /** Whether the bot is in that channel now. Every bot of the Group is in #general; its owner may read more than it. */
  private async inChannel({ groupId, botId }: GroupBotBinding, channelId: string): Promise<boolean> {
    try {
      const channel = await this.groups.call('groups.channels.info', { groupId, channelId })
      return channel.isGeneral || channel.botIds.includes(botId)
    } catch (error) {
      if (codeOf(error) !== 'access_denied' && codeOf(error) !== 'not_found') throw error
      await this.leaveOut(groupId, error)
      return false
    }
  }

  /** Whether a refused reply is worth sending again: false once the bot left the channel, or only admins post there. */
  private async mayPost(binding: GroupBotBinding, channelId: string): Promise<boolean> {
    try {
      const { groupId } = binding
      const channel = await this.groups.call('groups.channels.info', { groupId, channelId })
      return !channel.adminsOnly && (channel.isGeneral || channel.botIds.includes(binding.botId))
    } catch (error) {
      return codeOf(error) !== 'not_found'
    }
  }

  /** The newest message of each channel this bot is in: mentions after it are for the bot. */
  private async heads(binding: GroupBotBinding): Promise<Record<string, string>> {
    const { groupId } = binding
    const heads: Record<string, string> = {}
    const { channels } = await this.groups.call('groups.info', { groupId })
    for (const { channelId, isGeneral } of channels) {
      try {
        if (!isGeneral && !(await this.inChannel(binding, channelId))) continue
        heads[channelId] = (await this.groups.call('groups.history', { groupId, channelId, before: NEWEST })).head
      } catch (error) {
        await this.leaveOut(groupId, error)
      }
    }
    return heads
  }

  /** People's mentions of the bot after `since`, oldest first in each channel. One it joined since then is read from its start. */
  private async missed(binding: GroupBotBinding, since: Record<string, string>): Promise<Mentioned[]> {
    const { groupId, botId } = binding
    const found: Mentioned[] = []
    const { channels } = await this.groups.call('groups.info', { groupId })
    for (const channelId of new Set([...Object.keys(since), ...channels.map((channel) => channel.channelId)])) {
      const from = BigInt(since[channelId] ?? 0)
      const rows: Mentioned[] = []
      try {
        if (!(await this.inChannel(binding, channelId))) continue
        for (let before = NEWEST, n = 0; n < CATCH_UP_PAGES; n++) {
          const { messages } = await this.groups.call('groups.history', { groupId, channelId, before, includeMeta: true })
          rows.unshift(
            ...messages
              .filter((m) => BigInt(m.sequence) > from && !m.botId && m.mentions?.includes(botId))
              .map(({ messageId, memberId, sequence, text }) => ({ channelId, messageId, memberId, sequence, text }))
          )
          if (!messages.length || BigInt(messages[0].sequence) <= from + 1n) break
          before = messages[0].sequence
        }
      } catch (error) {
        await this.leaveOut(groupId, error)
      }
      found.push(...rows)
    }
    return found
  }

  private async pollOnce(binding: GroupBotBinding): Promise<'ok' | 'unsupported' | 'revoked'> {
    let state = this.store.load(binding)
    if (state.revoked) return 'revoked'
    const offered = await this.groups.capabilities()
    if (!NEEDED.every((op) => offered.includes(op))) return 'unsupported'
    const save = () => this.store.save(binding, state)
    const revoke = () => {
      state = { ...state, pending: [], revoked: true }
      save()
      return 'revoked' as const
    }
    const done = (opId: string) => {
      state = { ...state, pending: state.pending.filter((p) => p.opId !== opId) }
      save()
    }
    const send = async (reply: PendingGroupReply) => {
      // Never committed so far, so it can still be taken back, until the client is handed it.
      const still = () => {
        const now = this.current ? this.current(binding) : binding
        return !!now && (!reply.memberId || now.allowed.includes(reply.memberId)) && reply.mousseBotId === now.mousseBotId && stillHolds(reply.needs, now)
      }
      const mark = (dispatched: boolean, saved = true) => {
        const before = state
        const written = (p: PendingGroupReply) => (p.dispatched && !dispatched && saved ? { again: true as const } : {})
        state = { ...state, pending: state.pending.map((p) => (p.opId === reply.opId ? { ...p, dispatched, ...written(p) } : p)) }
        try {
          save()
        } catch (error) {
          // Not noted, so what it stands for did not happen either: nothing is written then.
          if (dispatched) state = before
          throw error
        }
      }
      if (!still()) return done(reply.opId)
      const inChannel: GroupSendGuard<'groups.channels.info'>['first'] = {
        method: 'groups.channels.info',
        input: { groupId: binding.groupId, channelId: reply.channelId },
        allows: (channel) => channel.isGeneral || channel.botIds.includes(binding.botId)
      }
      // Known never to have committed: a stop while it waits now leaves it to be sent.
      if (reply.dispatched) mark(false)
      try {
        await this.groups.call('groups.bots.reply', {
          groupId: binding.groupId,
          botId: binding.botId,
          opId: reply.opId,
          channelId: reply.channelId,
          text: reply.text
        }, undefined, false, { still, written: mark, ...(offered.includes('groups.channels.info') ? { first: inChannel } : {}) })
      } catch (error) {
        if (codeOf(error) === 'withdrawn') return done(reply.opId)
        const unsent = (error as { unsent?: unknown } | null)?.unsent === true
        const denied = codeOf(error) === 'access_denied'
        // `busy`: this app or the client had no room for it. The client keeps each opId, so a second send never posts twice.
        if (unsent || denied || codeOf(error) === 'pass_required' || codeOf(error) === 'busy') {
          // It never committed: sent later with the same opId, unless this bot may not post there now.
          mark(false)
          if (denied && (await this.removed(binding))) throw new Denied()
          if ((denied || (unsent && codeOf(error) === 'not_found')) && !(await this.mayPost(binding, reply.channelId))) return done(reply.opId)
          return
        }
        // Uncertain: kept as pending and read back with reply.status on the next poll.
        mark(true)
        // Asked at once, the client can't have forgotten a reply that is new to it: it saves each before it sends it, and
        // forgets the oldest first. One it does not know was never saved, so never sent. Asked later, or of a reply from an
        // earlier send, that would prove nothing.
        if (!MAYBE_UNSAVED.has(codeOf(error)) || reply.dispatched || reply.again) return
        const { groupId, botId } = binding
        const found = await this.groups.call('groups.bots.reply.status', { groupId, botId, opId: reply.opId }).then(
          ({ state }) => state,
          (refusal: unknown) => (codeOf(refusal) === 'unknown_operation' ? 'unsaved' : undefined)
        )
        if (found === 'unsaved' || found === 'not_committed') mark(false, found !== 'unsaved')
        else if (found) done(reply.opId)
        return
      }
      done(reply.opId)
    }

    try {
      // Replies kept from earlier polls.
      for (const reply of [...state.pending]) {
        if (!reply.dispatched) {
          await send(reply)
          continue
        }
        let status: GroupCalls['groups.bots.reply.status'][1] | 'forgotten'
        try {
          status = await this.groups.call('groups.bots.reply.status', {
            groupId: binding.groupId,
            botId: binding.botId,
            opId: reply.opId
          })
        } catch (error) {
          if (codeOf(error) === 'access_denied') throw new Denied()
          if (codeOf(error) !== 'unknown_operation') throw error
          status = 'forgotten'
        }
        if (status === 'forgotten') {
          // The client no longer has its receipt: it may have been posted. Never sent again.
          state = { ...state, uncertain: [...(state.uncertain ?? []), reply.opId].slice(-KEPT) }
          done(reply.opId)
        } else if (status.state === 'not_committed') await send(reply)
        else done(reply.opId)
      }

      // Noted before the first read is tried, and kept: that read may only work much later.
      const first = !state.caughtUp && state.cursor === undefined
      if (first && !state.since && CATCH_UP.every((op) => offered.includes(op))) {
        state = { ...state, since: await this.heads(binding) }
        save()
      }

      let page: GroupCalls['groups.bots.mentions'][1]
      try {
        page = await this.groups.call('groups.bots.mentions', {
          groupId: binding.groupId,
          botId: binding.botId,
          ...(state.cursor ? { after: state.cursor } : {})
        })
      } catch (error) {
        if (codeOf(error) === 'access_denied') throw new Denied()
        throw error
      }
      // Read after the feed, so a mention is in one of them at least; one in both is handled once, by its message ID.
      const missed = first && state.since ? await this.missed(binding, state.since) : []
      for (const mention of [...missed, ...page.mentions]) {
        const seen = state.handled.includes(mention.messageId)
        // The page may be minutes old, as each turn takes its time. A failure here leaves the mention for the next read.
        const checks = offered.includes('groups.channels.info')
        const wanted = (this.current ? this.current(binding) : binding)?.allowed.includes(mention.memberId)
        const reads = seen || !checks || !wanted || (await this.inChannel(binding, mention.channelId))
        // Marked handled before the bot is asked: a stop now loses this mention rather than running it twice.
        state = {
          ...state,
          ...(mention.cursor ? { cursor: mention.cursor } : {}),
          handled: seen ? state.handled : [...state.handled, mention.messageId].slice(-KEPT)
        }
        save()
        if (seen) continue
        const now = this.current ? this.current(binding) : binding
        // Unbound meanwhile: nothing more is asked for this binding.
        if (!now) break
        if (!reads || !now.allowed.includes(mention.memberId)) continue
        // The channel's recent messages, read without moving the read position: the turn's only context besides the mention.
        // Read as the owner: used only if the bot is still in the channel after it was read.
        let recent = !checks ? [] : await this.groups
          .call('groups.history', {
            groupId: binding.groupId,
            channelId: mention.channelId,
            before: (BigInt(mention.sequence)).toString()
          })
          .then((page) => page.messages.map((m) => ({ memberId: m.memberId, text: m.text })))
          .catch(() => [])
        // The mention is taken already: when that can't be told now, it is asked without them, never dropped.
        const still = recent.length ? await this.inChannel(binding, mention.channelId).catch(() => undefined) : true
        if (still === false) continue
        if (!still) recent = []
        const { reply, needs } = await this.turns.mention({
          mousseBotId: binding.mousseBotId,
          groupBotId: binding.botId,
          groupId: binding.groupId,
          channelId: mention.channelId,
          messageId: mention.messageId,
          memberId: mention.memberId,
          text: mention.text,
          ...(recent.length ? { recent } : {})
        })
        const text = fitted(reply ?? '')
        // Unbound, or this person no longer allowed, or what the answer rests on taken back, while the bot was answering: nothing is posted.
        const after = this.current ? this.current(binding) : binding
        if (!text || !after?.allowed.includes(mention.memberId) || !stillHolds(needs, after)) continue
        const pending: PendingGroupReply = {
          opId: `group-reply-${mention.messageId}`,
          channelId: mention.channelId,
          memberId: mention.memberId,
          mousseBotId: binding.mousseBotId,
          text,
          ...(needs ? { needs } : {}),
          dispatched: false
        }
        state = { ...state, pending: [...state.pending, pending] }
        save()
        await send(pending)
      }
      if (first) {
        const { since: _since, ...rest } = state
        state = { ...rest, caughtUp: true }
        save()
      }
      return 'ok'
    } catch (error) {
      if (error instanceof Denied && (await this.removed(binding))) return revoke()
      throw error
    }
  }
}
