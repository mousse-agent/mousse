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
 * it is kept in memory: a restart then loses a reply not posted yet, and never posts it twice. What was encrypted once
 * stays so while the vault does not answer. `convert` does the same to what an earlier version wrote as plain text,
 * also for bindings that are gone. A binding whose file can't be converted is not used until it can.
 */
export function fileBridgeStore(
  dir: string,
  files: Partial<BridgeFiles> = {},
  codec: () => SecretCodec = createSecretCodec
) {
  const io: BridgeFiles = { ...nodeFiles, ...files }
  const path = (name: string) => join(dir, `${name}.json`)
  /** Values the vault did not take, by binding and ID. */
  const unsealed = new Map<string, unknown>()
  /** The encrypted form of each value in use, so that a save needs the vault only for a new one. */
  const known = new Map<string, { plain: string; sealed: string }>()
  const at = (name: string, id: string) => JSON.stringify([name, id])
  function encrypt(plain: string): string | undefined {
    try {
      const vault = codec()
      return (vault.osProtected?.() && vault.encrypt(plain)?.toString('base64')) || undefined
    } catch {
      return undefined
    }
  }
  /** Encrypts a value for its binding and ID. Undefined when the vault did not take it: it is kept in memory then. */
  function seal(name: string, id: string, value: unknown): string | undefined {
    const plain = JSON.stringify([name, id, value])
    const before = known.get(at(name, id))
    const sealed = before?.plain === plain ? before.sealed : encrypt(plain)
    if (sealed === undefined) unsealed.set(at(name, id), value)
    else known.set(at(name, id), { plain, sealed })
    return sealed
  }
  /** The value `seal` kept. Undefined while the vault does not answer, or when it was kept in memory of an earlier run. */
  function open(name: string, id: string, sealed: string | undefined): unknown {
    if (sealed === undefined) return unsealed.get(at(name, id))
    try {
      const vault = codec()
      const plain = vault.osProtected?.() ? vault.decrypt(Buffer.from(sealed, 'base64')) : null
      const [of, itsId, value] = JSON.parse(plain ?? '[]') as unknown[]
      if (of !== name || itsId !== id) return undefined
      known.set(at(name, id), { plain: plain!, sealed })
      return value
    } catch {
      return undefined
    }
  }
  function sealReply(name: string, { text, sealed, ...reply }: PendingGroupReply): PendingGroupReply {
    // The text of an opId never changes, so what is encrypted stays as it is, also while the vault does not answer.
    const kept = sealed ?? (text === undefined ? undefined : seal(name, reply.opId, text))
    return { ...reply, ...(kept === undefined ? {} : { sealed: kept }) }
  }
  function openReply(name: string, reply: PendingGroupReply): PendingGroupReply {
    const text = open(name, reply.opId, reply.sealed)
    return typeof text === 'string' ? { ...reply, text } : reply
  }
  function replace(name: string, data: unknown) {
    io.writeFile(`${path(name)}.tmp`, JSON.stringify(data))
    io.rename(`${path(name)}.tmp`, path(name))
  }
  function write(name: string, state: GroupBotBridgeState) {
    replace(name, { ...state, pending: state.pending.map((p) => sealReply(name, p)) })
    // Only now is it on disk: a value stays in memory until its encrypted form is, or it is not used any more.
    const used = new Set(state.pending.map((p) => at(name, p.opId)))
    const ours = (id: string) => (JSON.parse(id) as string[])[0] === name
    for (const id of known.keys()) if (ours(id) && !used.has(id)) known.delete(id)
    for (const id of unsealed.keys()) if (ours(id) && (!used.has(id) || known.has(id))) unsealed.delete(id)
  }
  const valid = (state: GroupBotBridgeState | undefined) => Array.isArray(state?.handled) && Array.isArray(state.pending)
  function convertFile(name: string) {
    let raw: string
    try {
      raw = io.readFile(path(name))
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return
      throw error
    }
    let state: (GroupBotBridgeState & { damaged?: unknown }) | undefined
    try {
      state = JSON.parse(raw) as GroupBotBridgeState
    } catch {
      // Not JSON: treated as any other damaged file.
    }
    if (valid(state)) {
      if (state!.pending.some((p) => p.text !== undefined)) write(name, state!)
    } else if (state?.damaged === undefined) {
      // It may hold text and still stops its binding. Encrypted it stays for a repair.
      replace(name, { damaged: encrypt(raw) ?? '' })
    }
  }
  /** Files not converted yet, by name. Undefined until the folder was read. */
  let waiting: Set<string> | undefined
  /** Left by writes cut short: the files they were for are whole. */
  let leftovers = new Set<string>()
  function convert() {
    if (!waiting) {
      const found = io.list(dir)
      leftovers = new Set(found.filter((file) => file.endsWith('.json.tmp')))
      waiting = new Set(found.filter((file) => file.endsWith('.json')).map((file) => file.slice(0, -5)))
    }
    let failed: unknown
    for (const name of waiting) {
      try {
        convertFile(name)
        waiting.delete(name)
      } catch (error) {
        failed ??= error
      }
    }
    for (const file of leftovers) {
      try {
        io.remove(join(dir, file))
        leftovers.delete(file)
      } catch (error) {
        failed ??= error
      }
    }
    if (failed !== undefined) throw failed
  }
  function ready(name: string) {
    if (waiting && !waiting.has(name) && !leftovers.size) return
    try {
      convert()
    } catch (error) {
      if (!waiting || waiting.has(name)) throw error
    }
  }
  return {
    /** Leaves no text of an earlier version readable. Call it once at the start; it is tried again with each use. */
    convert,
    load(binding: GroupBotBinding): GroupBotBridgeState {
      const name = key(binding)
      ready(name)
      let text: string
      try {
        text = io.readFile(path(name))
      } catch (error) {
        if (codeOf(error) === 'ENOENT') return empty()
        throw error
      }
      const state = JSON.parse(text) as GroupBotBridgeState
      if (!valid(state)) throw new Error('Unreadable bot bridge state')
      const opened = { ...state, pending: state.pending.map((p) => openReply(name, p)) }
      // The vault answers again: what waited in memory goes to disk, encrypted.
      if (opened.pending.some((p) => p.sealed === undefined && p.text !== undefined) && encrypt(name) !== undefined) write(name, opened)
      return opened
    },
    save(binding: GroupBotBinding, state: GroupBotBridgeState): void {
      ready(key(binding))
      write(key(binding), state)
    },
    /** Forget the state of bindings that are no longer active. */
    prune(active: readonly GroupBotBinding[]): void {
      const keep = new Set(active.map((binding) => `${key(binding)}.json`))
      for (const name of io.list(dir)) if (name.endsWith('.json') && !keep.has(name)) io.remove(join(dir, name))
    }
  } satisfies GroupBotBridgeStore & { convert(): void; prune(active: readonly GroupBotBinding[]): void }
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
