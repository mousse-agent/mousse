import * as fs from 'node:fs'
import { dirname, join } from 'node:path'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'
import { groupMessageTooLong, isGroupMessageText, type GroupCalls, type GroupMethod } from '../../../shared/groups'

/**
 * The bot bridge (issue #3287, D5): a local Mousse bot answers people who mention its Group bot.
 *
 * - Only a person's mention invokes it (Rule 6). The chat Group client lists only people's mentions, never a bot's, so
 *   one bot never invokes another; and only the people the owner allowed (`allowed`) invoke it.
 * - The client records the bot's start on its first read: mentions from before it are never invocations.
 * - One mention runs at most once: polls of one binding never overlap, each mention is marked handled before the bot
 *   is asked, and mentions are deduped by message ID, so a replay of the feed never runs one again.
 * - A reply goes back under an opId named after the mention. It is kept as pending before it is handed to the client.
 *   Only one never handed over may be sent from here; one handed over is read back with `groups.bots.reply.status`
 *   and sent again only when the client confirms it never committed. When the client no longer knows it (its receipt
 *   was pruned), it may have committed: it is marked uncertain and never sent again.
 * - A revocation (`access_denied`: the bot was removed or lost the channel) stops the binding for good: no further
 *   turns, and its pending replies are dropped.
 * - No reply's text is on disk unencrypted (`fileBridgeStore`).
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
}

/** A reply kept before it is handed to the client, until it has a final outcome. */
export interface PendingGroupReply {
  opId: string
  channelId: string
  /** Missing while it cannot be read: `sealed` waits for the OS vault, and without either the text is gone. */
  text?: string
  /** The text as the OS vault encrypted it. The only form of it on disk. */
  sealed?: string
  /** Handed to the client: from now on it may have committed. */
  dispatched: boolean
}

export interface GroupBotBridgeState {
  /** The last mention cursor handled. */
  cursor?: string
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
  }): Promise<{ reply?: string }>
}

/** What the bridge needs of the chat Group client (`GroupService`). */
export interface GroupBotClient {
  call<M extends GroupMethod>(method: M, input: GroupCalls[M][0]): Promise<GroupCalls[M][1]>
  capabilities(): Promise<readonly string[]>
}

/** The ops the bridge uses. Without all of them it does nothing (Rule 7). */
const NEEDED = ['groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status'] as const
/** Recent handled message IDs, and uncertain opIds, kept beyond the cursor. */
const KEPT = 256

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
 *
 * The text of a pending reply is on disk only as the OS vault encrypted it, for its binding and opId. Without a vault
 * it is kept in memory: a restart then loses a reply not posted yet, and never posts it twice. Files an earlier
 * version wrote with plain text are converted before the first use, which fails while that fails.
 */
export function fileBridgeStore(
  dir: string,
  files: Partial<BridgeFiles> = {},
  codec: () => SecretCodec = createSecretCodec
) {
  const io: BridgeFiles = { ...nodeFiles, ...files }
  const path = (binding: GroupBotBinding) => join(dir, `${key(binding)}.json`)
  /** Texts the vault did not take, by binding and opId. */
  const unsealed = new Map<string, string>()
  const at = (name: string, opId: string) => JSON.stringify([name, opId])
  function seal(name: string, reply: PendingGroupReply): PendingGroupReply {
    const { text, ...rest } = reply
    if (text === undefined) return rest
    const vault = codec()
    const sealed = vault.osProtected?.() ? vault.encrypt(JSON.stringify([name, reply.opId, text])) : null
    if (sealed) return { ...rest, sealed: sealed.toString('base64') }
    unsealed.set(at(name, reply.opId), text)
    const { sealed: _old, ...plain } = rest
    return plain
  }
  function open(name: string, reply: PendingGroupReply): PendingGroupReply {
    const kept = unsealed.get(at(name, reply.opId))
    if (kept !== undefined) return { ...reply, text: kept }
    if (reply.sealed === undefined) return reply
    try {
      const vault = codec()
      const plain = vault.osProtected?.() ? vault.decrypt(Buffer.from(reply.sealed, 'base64')) : null
      const [of, opId, text] = JSON.parse(plain ?? '[]') as unknown[]
      return of === name && opId === reply.opId && typeof text === 'string' ? { ...reply, text } : reply
    } catch {
      return reply
    }
  }
  function write(name: string, state: GroupBotBridgeState) {
    const target = join(dir, `${name}.json`)
    io.writeFile(`${target}.tmp`, JSON.stringify({ ...state, pending: state.pending.map((p) => seal(name, p)) }))
    io.rename(`${target}.tmp`, target)
    const pending = new Set(state.pending.map((p) => at(name, p.opId)))
    for (const id of unsealed.keys()) if ((JSON.parse(id) as string[])[0] === name && !pending.has(id)) unsealed.delete(id)
  }
  let converted = false
  function convert() {
    if (converted) return
    for (const file of io.list(dir)) {
      // Left by a write cut short: the file it was for is whole.
      if (file.endsWith('.tmp')) io.remove(join(dir, file))
      if (!file.endsWith('.json')) continue
      let state: GroupBotBridgeState | undefined
      try {
        state = JSON.parse(io.readFile(join(dir, file))) as GroupBotBridgeState
      } catch (error) {
        // Not JSON: its own binding reports it, and it is kept.
        if (!(error instanceof SyntaxError)) throw error
      }
      if (Array.isArray(state?.pending) && state.pending.some((p) => p.text !== undefined)) write(file.slice(0, -5), state)
    }
    converted = true
  }
  return {
    load(binding: GroupBotBinding): GroupBotBridgeState {
      convert()
      let text: string
      try {
        text = io.readFile(path(binding))
      } catch (error) {
        if (codeOf(error) === 'ENOENT') return empty()
        throw error
      }
      const state = JSON.parse(text) as GroupBotBridgeState
      if (!state || !Array.isArray(state.handled) || !Array.isArray(state.pending)) throw new Error('Unreadable bot bridge state')
      return { ...state, pending: state.pending.map((p) => open(key(binding), p)) }
    },
    save(binding: GroupBotBinding, state: GroupBotBridgeState): void {
      convert()
      write(key(binding), state)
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

class Revoked extends Error {}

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
    const forget = (reply: PendingGroupReply) => {
      state = { ...state, uncertain: [...(state.uncertain ?? []), reply.opId].slice(-KEPT) }
      done(reply.opId)
    }
    const send = async (reply: PendingGroupReply) => {
      const { text } = reply
      if (text === undefined) {
        // Sealed: sent once the OS vault answers. Otherwise a restart without a vault lost it.
        if (reply.sealed === undefined) forget(reply)
        return
      }
      state = { ...state, pending: state.pending.map((p) => (p.opId === reply.opId ? { ...p, dispatched: true } : p)) }
      save()
      try {
        await this.groups.call('groups.bots.reply', {
          groupId: binding.groupId,
          botId: binding.botId,
          opId: reply.opId,
          channelId: reply.channelId,
          text
        })
      } catch (error) {
        if (codeOf(error) === 'access_denied') throw new Revoked()
        if (codeOf(error) === 'pass_required') {
          // Refused before the client journaled it: never sent, so resent later with the same opId.
          state = { ...state, pending: state.pending.map((p) => (p.opId === reply.opId ? { ...p, dispatched: false } : p)) }
          save()
          return
        }
        // Uncertain: kept as pending and read back with reply.status on the next poll.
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
          if (codeOf(error) === 'access_denied') throw new Revoked()
          if (codeOf(error) !== 'unknown_operation') throw error
          status = 'forgotten'
        }
        if (status === 'forgotten') {
          // The client no longer has its receipt: it may have been posted. Never sent again.
          forget(reply)
        } else if (status.state === 'not_committed') await send(reply)
        else done(reply.opId)
      }

      let page: GroupCalls['groups.bots.mentions'][1]
      try {
        page = await this.groups.call('groups.bots.mentions', {
          groupId: binding.groupId,
          botId: binding.botId,
          ...(state.cursor ? { after: state.cursor } : {})
        })
      } catch (error) {
        if (codeOf(error) === 'access_denied') throw new Revoked()
        throw error
      }
      for (const mention of page.mentions) {
        const seen = state.handled.includes(mention.messageId)
        // Marked handled before the bot is asked: a stop now loses this mention rather than running it twice.
        state = {
          ...state,
          cursor: mention.cursor,
          handled: seen ? state.handled : [...state.handled, mention.messageId].slice(-KEPT)
        }
        save()
        if (seen) continue
        const now = this.current ? this.current(binding) : binding
        // Unbound meanwhile: nothing more is asked for this binding.
        if (!now) break
        if (!now.allowed.includes(mention.memberId)) continue
        // The channel's recent messages, read without moving the read position: the turn's only context besides the mention.
        const recent = await this.groups
          .call('groups.history', {
            groupId: binding.groupId,
            channelId: mention.channelId,
            before: (BigInt(mention.sequence)).toString()
          })
          .then((page) => page.messages.map((m) => ({ memberId: m.memberId, text: m.text })))
          .catch(() => [])
        const { reply } = await this.turns.mention({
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
        if (!text) continue
        const pending: PendingGroupReply = {
          opId: `group-reply-${mention.messageId}`,
          channelId: mention.channelId,
          text,
          dispatched: false
        }
        state = { ...state, pending: [...state.pending, pending] }
        save()
        await send(pending)
      }
      return 'ok'
    } catch (error) {
      if (error instanceof Revoked) return revoke()
      throw error
    }
  }
}
