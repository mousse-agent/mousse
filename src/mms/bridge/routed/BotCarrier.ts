import { createHash, randomUUID } from 'node:crypto'
import { commonStarter, devicesOf, readStarter, type Starter } from '../../../shared/access'
import type { NodeId } from '../../../shared/net'
import { parseQualifiedId, qualifyId } from '../../../shared/threadRef'
import {
  BOT_CARRY_METHOD,
  BOT_CARRY_NOT_YET,
  MAX_REPLIES_PER_MESSAGE,
  REACH_KNOWN_MS,
  REPLY_WINDOW_MS,
  taggedBots,
  tagsName,
  withoutChips,
  MAX_OUTBOX_TEXT_BYTES,
  type BotCarriedMessage,
  type BotCarryRefusal,
  type BotOutboxItem,
  type BotOutboxOutcome,
  type BotTagDelivery
} from '../../../shared/bots/personal/botOutbox'
import type { RemoteBotRow } from './RemoteBotRegistry'
import { isComputerUnreached } from '../../../shared/bridge/computerErrors'

/** How long a carry waits for the receiving bot's computer. */
const CALL_DEADLINE_MS = 15_000
/** The most delivery marks kept per chat. */
const MAX_MARKS = 200

const ROUTE_KEY = 'carry-route:'
const ROUTE_OF_KEY = 'carry-route-of:'
const CARRIED_KEY = 'carried:'
const MARK_KEY = 'carry-mark:'
const TRY_KEY = 'carry-try:'
const OWNER_KEY = 'carry-owner:'
/** The answers by which the receiving computer refuses this one: not reaching the bot there, or a call it won't take. */
const REFUSED_CODES: ReadonlySet<string> = new Set(['forbidden', 'computer_forbidden', 'stream_unknown', 'not_found', 'bot_not_found', 'bad_request', 'invalid_params', 'unauthorized'])

/** What the carrier keeps on this computer (`BotEngine.carrierMemory`). */
export interface CarrierMemory {
  get(key: string): string | undefined
  set(key: string, value: string): void
  drop(key: string): void
  list(prefix: string): Array<{ key: string; value: string }>
}

/** A bot of another computer as a route names it to the computers it carries messages to. */
interface Route { node: string; botId: string; name: string; at: string }
/** One message this computer carried: from which bot to which, so only answers between those two go back. */
interface Carried { fromNode: string; fromBot: string; toNode: string; toBot: string; at: string; replies: string[]; starter: Starter }
/** A message this computer sent to a bot of another one: who wrote it, and its words' digest (never the words). */
interface OwnerSend { starter: Starter; words: string; at: string }
/** What became of the owner's tag in a chat of a bot of another computer, as this computer carried it. */
interface Mark { messageId: string; state: BotTagDelivery['state']; name: string; computer?: string; reason?: string; at: string; to?: { node: string; botId: string } }

/** Why the receiving computer refused it (`BotCarryRefusal`), in one plain sentence for the owner. */
function refusalWords(code: unknown, to: Pick<RemoteBotRow, 'name' | 'computerName'>): string {
  const bot = `${to.name} on ${to.computerName}`
  switch (code as BotCarryRefusal) {
    case 'switch_off': return `${bot} has "Messages from other computers' bots" turned off.`
    case 'paused': return `${bot} is paused.`
    case 'gone': return `${to.name} is no longer on ${to.computerName}.`
    case 'too_long': return `The message is too long to pass on (over ${MAX_OUTBOX_TEXT_BYTES / 1024} KiB).`
    case 'busy': return `${bot} can't take messages right now.`
    default: return `${bot} didn't take it.`
  }
}

/** A message as it was pulled from computer `node`, with the devices it came from. */
export interface CarryInput { node: NodeId; from: { botId: string; name: string }; item: BotOutboxItem; starter: Starter }
type CallBot = (node: NodeId, method: string, params: Record<string, unknown>, options: { write: boolean; idem?: string; deadlineMs: number }) => Promise<unknown>

/** Thrown when the receiving computer can't be reached now: the message stays waiting where it was written. */
export class CarryLater extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

function read<T>(value: string | undefined): T | undefined {
  if (value === undefined) return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    return isRecord(parsed) ? parsed as T : undefined
  } catch {
    return undefined
  }
}

const digest = (text: string): string => createHash('sha256').update(text.trim()).digest('hex')

const nameKey = (name: string): string => name.replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * Carries text between two bots of the owner's other computers that this computer reaches and that do not reach each
 * other (docs/bots.md, "Carried by a device that reaches both"): a device with no bots of its own, such as a laptop
 * paired with two computers that each keep a bot, so a tag the owner writes in one bot's chat from this device still
 * reaches the other.
 *
 * Nothing new is opened. This computer pulls the sending bot's waiting messages as it already does (`RemoteBotOutbox`),
 * and only for a message that no bot here takes does it look at the other bots it already lists (their computers shared
 * them with this one). It hands the message on over its own link (`BOT_CARRY_METHOD`), where the receiving computer
 * checks this computer's access to that bot and the bot's switch as for any call. Neither of those computers learns of
 * the other: the receiver gets the sender's name and a random route id kept here, the sender the receiver's name.
 *
 * - An owner's tag goes to the bot its chip names, by this computer's id for it, else the one bot whose name it tags.
 *   Two bots of that name and no chip: it goes to neither, and the owner's message says why.
 * - A message of the sending bot to a name (`toName`) goes to the one bot of that name this computer carried the
 *   owner's tag to in that chat, else the one bot of that name.
 * - A reply goes back only between the two bots of a message this computer carried, within the reply window and at
 *   most `MAX_REPLIES_PER_MESSAGE` times per message; each side checks it again.
 * - A computer that can't be reached keeps it waiting (`CarryLater`); one that is too old to take it, or refuses it,
 *   leaves it with its reason for the owner (`sent`).
 */
export class BotCarrier {
  constructor(private readonly options: {
    registry: { rows(): RemoteBotRow[] }
    callBot: CallBot
    /** Whether computer `node` takes `method` (its version list); false while that can't be read. */
    offers(node: NodeId, method: string): Promise<boolean>
    /** What the carrier keeps here; undefined while the bots store is not open (nothing is carried then). */
    memory(): CarrierMemory | undefined
    now?: () => number
    newId?: () => string
    /** A mark of a chat of bot `botId` of computer `node` changed: that chat reads its marks again (`bots.reach.list`). */
    onMark?(node: string, botId: string): void
  }) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /**
   * Whether a message bot `fromBot` of computer `node` wrote to `toName` follows an owner's tag in its chat that this
   * computer carried to a bot of that name on another computer, within the reply window: it goes there too, before any
   * bot here of that name.
   */
  follows(node: string, fromBot: string, toName: string, messageId?: string): boolean {
    const memory = this.options.memory()
    if (!memory) return false
    // The owner's tag of that turn names where it went; an older computer does not say which tag, so any of that chat's.
    if (messageId) {
      const went = this.tagWentTo(memory, node, fromBot, messageId)
      return Boolean(went && nameKey(went.name) === nameKey(toName))
    }
    const rows = this.others(node).filter((row) => nameKey(row.name) === nameKey(toName))
    return memory.list(CARRIED_KEY).some((entry) => {
      const carried = read<Carried>(entry.value)
      return Boolean(carried && carried.fromNode === node && carried.fromBot === fromBot && Date.parse(carried.at) + REPLY_WINDOW_MS > this.now() && rows.some((row) => row.node === carried.toNode && row.botId === carried.toBot))
    })
  }

  /** Messages on their way to a bot of another computer, by its chat: an item of that chat waits for their answer. */
  private readonly onTheirWay = new Map<string, Set<Promise<void>>>()

  /** `starter` sends bot `botId` of computer `node` a message from here; `answer` names it. Kept, so its tag is known as theirs. */
  sending(node: string, botId: string, text: string, starter: Starter, answer: Promise<unknown>): void {
    const chat = qualifyId(node, botId)
    const waiting = this.onTheirWay.get(chat) ?? new Set()
    const kept = answer.then((result) => {
      const id = isRecord(result) && isRecord(result.message) ? result.message.id : undefined
      const memory = this.options.memory()
      if (typeof id !== 'string' || !memory) return
      memory.set(`${OWNER_KEY}${chat}:${id}`, JSON.stringify({ starter, words: digest(text), at: new Date(this.now()).toISOString() } satisfies OwnerSend))
      this.tidy(memory)
    }).catch(() => undefined).finally(() => {
      waiting.delete(kept)
      if (!waiting.size) this.onTheirWay.delete(chat)
    })
    this.onTheirWay.set(chat, waiting.add(kept))
  }

  /**
   * What `input` came from. A tag came from wherever its words were sent here, and so did what the bot writes in the turn
   * of that message to the bot the tag went to; an answer came from where the message it answers did. Each goes with the
   * other devices the message names. Anything else came from the devices it was pulled with (`starter`).
   */
  async starterOf({ node, from, item, starter }: CarryInput): Promise<Starter> {
    const chat = qualifyId(node, from.botId)
    await Promise.all(this.onTheirWay.get(chat) ?? [])
    const memory = this.options.memory()
    const withOthers = (saved: Starter): Starter => commonStarter([readStarter(saved), ...devicesOf(starter).filter((each) => each !== node)])
    if (item.kind === 'reply') {
      const answered = read<Carried>(memory?.get(`${CARRIED_KEY}${item.replyTo}`))
      return answered?.toNode === node && answered.toBot === from.botId ? withOthers(answered.starter) : starter
    }
    const sent = item.messageId ? read<OwnerSend>(memory?.get(`${OWNER_KEY}${chat}:${item.messageId}`)) : undefined
    const known = sent && (item.toName === undefined ? sent.words === digest(item.text) : this.follows(node, from.botId, item.toName, item.messageId))
    return known ? withOthers(sent.starter) : starter
  }

  /** Whether `id` is a route this computer gave a bot: a reply to it is carried back here, never taken by a bot here. */
  isRoute(id: string | undefined): boolean {
    const memory = this.options.memory()
    return Boolean(id && memory && memory.get(`${ROUTE_KEY}${id}`) !== undefined)
  }

  /** The route this computer gives bot `botId` of computer `node`, kept so its answers come back to it. */
  private routeOf(memory: CarrierMemory, node: string, botId: string, name: string): string {
    const at = new Date(this.now()).toISOString()
    const known = memory.get(`${ROUTE_OF_KEY}${qualifyId(node, botId)}`)
    const route = known && read<Route>(memory.get(`${ROUTE_KEY}${known}`)) ? known : (this.options.newId?.() ?? randomUUID())
    memory.set(`${ROUTE_KEY}${route}`, JSON.stringify({ node, botId, name, at } satisfies Route))
    memory.set(`${ROUTE_OF_KEY}${qualifyId(node, botId)}`, route)
    this.tidy(memory)
    return route
  }

  /** Drops routes and records past their use. */
  private tidy(memory: CarrierMemory): void {
    const routeSince = this.now() - REACH_KNOWN_MS
    for (const row of memory.list(ROUTE_KEY)) {
      const route = read<Route>(row.value)
      if (!route || Date.parse(route.at) < routeSince) {
        memory.drop(row.key)
        if (route) memory.drop(`${ROUTE_OF_KEY}${qualifyId(route.node, route.botId)}`)
      }
    }
    const since = this.now() - 2 * REPLY_WINDOW_MS
    for (const row of memory.list(CARRIED_KEY)) {
      const carried = read<Carried>(row.value)
      if (!carried || Date.parse(carried.at) < since) memory.drop(row.key)
    }
    for (const row of memory.list(OWNER_KEY)) {
      const sent = read<OwnerSend>(row.value)
      if (!sent || Date.parse(sent.at) < since) memory.drop(row.key)
    }
  }

  /**
   * What became of the owner's tags in the chat of bot `botId` of computer `node` that this computer carried, or could
   * not: the quiet marks its chat shows (`bots.reach.list` for a bot of another computer). Kept here only.
   */
  sent(node: string, botId: string): BotTagDelivery[] {
    const memory = this.options.memory()
    if (!memory) return []
    const prefix = `${MARK_KEY}${qualifyId(node, botId)}:`
    return memory.list(prefix).flatMap((row): BotTagDelivery[] => {
      const mark = read<Mark>(row.value)
      if (!mark || typeof mark.messageId !== 'string' || typeof mark.name !== 'string') return []
      return [{ messageId: mark.messageId, state: mark.state, name: mark.name, ...(mark.computer ? { computer: mark.computer } : {}), ...(mark.reason ? { reason: mark.reason } : {}) }]
    })
  }

  private mark(memory: CarrierMemory, node: string, botId: string, mark: Omit<Mark, 'at'>): void {
    const prefix = `${MARK_KEY}${qualifyId(node, botId)}:`
    memory.set(`${prefix}${mark.messageId}`, JSON.stringify({ ...mark, at: new Date(this.now()).toISOString() } satisfies Mark))
    const held = memory.list(prefix).map((row) => ({ key: row.key, at: read<Mark>(row.value)?.at ?? '' })).sort((a, b) => a.at.localeCompare(b.at))
    for (const old of held.slice(0, Math.max(0, held.length - MAX_MARKS))) memory.drop(old.key)
    try {
      this.options.onMark?.(node, botId)
    } catch {
      // A window that can't be told reads the marks again when it next asks.
    }
  }

  /**
   * The bot the owner's tag `messageId` in the chat of bot `fromBot` of computer `node` is for, as this computer took it:
   * delivered, still waiting for that bot's computer, or refused there. The turn's message to that name goes the same way.
   */
  private tagWentTo(memory: CarrierMemory, node: string, fromBot: string, messageId: string | undefined): RemoteBotRow | undefined {
    const mark = messageId ? read<Mark>(memory.get(`${MARK_KEY}${qualifyId(node, fromBot)}:${messageId}`)) : undefined
    if (!mark?.to) return undefined
    return this.others(node).find((row) => row.node === mark.to!.node && row.botId === mark.to!.botId)
  }

  /** The bots this computer lists on computers other than `node`, by this computer's id for each. */
  private others(node: string): RemoteBotRow[] {
    try {
      return this.options.registry.rows().filter((row) => row.node !== node)
    } catch {
      return []
    }
  }

  /** Who an owner's tag in a chat of computer `node` is for: by its chip, else by name. A refusal says why. */
  private tagTarget(memory: CarrierMemory, node: string, text: string): { row: RemoteBotRow } | { reason: string; name: string } | undefined {
    const others = this.others(node)
    // A chip names one bot exactly: by the id this computer gives it (the device that wrote it was this one), or by a
    // route of this computer's (written in that bot's own computer's window, which knows the bot by it).
    for (const chip of taggedBots(text)) {
      const ref = parseQualifiedId(chip.id)
      const route = ref ? read<Route>(memory.get(`${ROUTE_KEY}${ref.id}`)) : undefined
      const row = ref ? others.find((other) => (other.node === ref.node && other.botId === ref.id) || (route && other.node === route.node && other.botId === route.botId)) : undefined
      if (row) return { row }
    }
    // A name is read only outside chips: a chip whose bot is no longer listed here names no other bot of that name.
    const plain = withoutChips(text)
    const named = others.filter((row) => tagsName(plain, row.name))
    if (!named.length) return undefined
    const first = named[0]!
    const same = named.filter((row) => nameKey(row.name) === nameKey(first.name))
    if (same.length > 1)
      return { name: first.name, reason: `More than one of your bots is called ${first.name} (${same.map((row) => row.computerName).join(', ')}). Pick the one you mean from the @ list.` }
    return { row: first }
  }

  /**
   * A message pulled from bot `from` of computer `node` that no bot here took (`not_here`), or a reply to a route of
   * this computer's: carried on when it is for a bot this computer lists on another computer. Undefined: nothing to
   * carry. Throws `CarryLater` while the receiving computer can't be reached.
   */
  async carry(input: CarryInput, callBot: CallBot = this.options.callBot): Promise<{ state: BotOutboxOutcome; name?: string } | undefined> {
    const memory = this.options.memory()
    if (!memory) return undefined
    const { node, from, item, starter } = input
    if (item.kind === 'thread_reply') return undefined
    if (item.kind === 'reply') return this.carryReply(memory, input, callBot)
    const owner = item.toName === undefined
    let target: RemoteBotRow | undefined
    if (owner) {
      const found = this.tagTarget(memory, node, item.text)
      if (!found) return undefined
      if ('reason' in found) {
        if (item.messageId) this.mark(memory, node, from.botId, { messageId: item.messageId, state: 'refused', name: found.name, reason: found.reason })
        return { state: 'refused' }
      }
      target = found.row
    } else {
      // The bot the owner's tag of that turn went to through here; from an older computer, which does not say which tag,
      // the bot one of that chat's tags went to; else the one bot of that name.
      const toName = item.toName!
      const went = this.tagWentTo(memory, node, from.botId, item.messageId)
      if (item.messageId && went && nameKey(went.name) === nameKey(toName)) target = went
      const carriedTo = memory.list(CARRIED_KEY).map((row) => read<Carried>(row.value)).filter((carried): carried is Carried => !!carried && carried.fromNode === node && carried.fromBot === from.botId && Date.parse(carried.at) + REPLY_WINDOW_MS > this.now())
      const others = this.others(node).filter((row) => nameKey(row.name) === nameKey(toName))
      target ??= item.messageId ? (others.length === 1 ? others[0] : undefined) : others.find((row) => carriedTo.some((carried) => carried.toNode === row.node && carried.toBot === row.botId)) ?? (others.length === 1 ? others[0] : undefined)
      if (!target) return others.length > 1 ? { state: 'refused' } : undefined
    }
    // Noted before it goes, so the turn's message to that name waits for the same bot while its computer is away.
    if (owner && item.messageId && !read<Mark>(memory.get(`${MARK_KEY}${qualifyId(node, from.botId)}:${item.messageId}`))?.to)
      this.mark(memory, node, from.botId, { messageId: item.messageId, state: 'waiting', name: target.name, computer: target.computerName, to: { node: target.node, botId: target.botId } })
    const outcome = await this.hand(memory, { node, from, to: target, kind: owner ? 'tag' : 'bot', item, starter }, callBot)
    if (owner && item.messageId) this.mark(memory, node, from.botId, { messageId: item.messageId, state: outcome.state === 'delivered' ? 'delivered' : 'refused', name: target.name, computer: target.computerName, ...(outcome.reason ? { reason: outcome.reason } : {}), to: { node: target.node, botId: target.botId } })
    // Taken already through another computer: delivered, but this one says no, so the sending computer keeps the answers
    // going the way it came (`takenBy`), and offers this message to this computer no more.
    if (outcome.elsewhere) return { state: 'refused' }
    return outcome.state === 'delivered' ? { state: 'delivered', name: target.name } : { state: 'refused' }
  }

  /** A reply to a route of this computer's: carried back only between the two bots of the message it answers. */
  private async carryReply(memory: CarrierMemory, input: CarryInput, callBot: CallBot): Promise<{ state: BotOutboxOutcome } | undefined> {
    const { node, from, item, starter } = input
    const route = item.to ? read<Route>(memory.get(`${ROUTE_KEY}${item.to}`)) : undefined
    if (!route) return undefined
    const answered = item.replyTo ? read<Carried>(memory.get(`${CARRIED_KEY}${item.replyTo}`)) : undefined
    // It answers a message carried from that bot (the route) to the bot that answers, here, within the window and count.
    if (!answered || answered.fromNode !== route.node || answered.fromBot !== route.botId || answered.toNode !== node || answered.toBot !== from.botId) return { state: 'refused' }
    if (answered.replies.includes(item.id)) return { state: 'delivered' }
    if (Date.parse(answered.at) + REPLY_WINDOW_MS <= this.now() || answered.replies.length >= MAX_REPLIES_PER_MESSAGE) return { state: 'refused' }
    const to = this.others(node).find((row) => row.node === route.node && row.botId === route.botId)
    // That bot is no longer listed here (its computer stopped sharing it): not carried.
    if (!to) return { state: 'refused' }
    const outcome = await this.hand(memory, { node, from, to, kind: 'reply', item, starter }, callBot)
    if (outcome.state === 'delivered' && !outcome.elsewhere) {
      const now = read<Carried>(memory.get(`${CARRIED_KEY}${item.replyTo}`)) ?? answered
      memory.set(`${CARRIED_KEY}${item.replyTo}`, JSON.stringify({ ...now, replies: [...new Set([...now.replies, item.id])] } satisfies Carried))
    }
    return { state: outcome.state }
  }

  /** Hands one message to bot `to` over this computer's link, and keeps what it carried for the answers. */
  private async hand(memory: CarrierMemory, input: CarryInput & { to: RemoteBotRow; kind: BotCarriedMessage['kind'] }, callBot: CallBot): Promise<{ state: 'delivered' | 'refused'; reason?: string; elsewhere?: true }> {
    const { node, from, to, kind, item, starter } = input
    if (to.offline) throw new CarryLater(`${to.computerName} is offline`)
    let offered: boolean
    try {
      offered = await this.options.offers(to.node, BOT_CARRY_METHOD)
    } catch {
      throw new CarryLater(`${to.computerName} can't be reached`)
    }
    if (!offered) return { state: 'refused', reason: `${to.computerName} needs a newer Mousse to take messages passed on by this computer.` }
    const route = this.routeOf(memory, node, from.botId, from.name)
    // The receiving computer's request ledger answers a call again with the same key from what it kept: after a "not yet",
    // the next try is a new call (the receiving computer still takes the message once, by its own records).
    const tryKey = `${TRY_KEY}${item.id}:${to.node}:${to.botId}`
    const tries = Number(memory.get(tryKey) ?? 0) || 0
    let answer: unknown
    try {
      answer = await callBot(to.node, BOT_CARRY_METHOD, {
        botId: to.botId, kind, from: { route, name: from.name.slice(0, 100) }, text: item.text, clientRequestId: item.id,
        ...(kind === 'reply' ? { replyTo: item.replyTo } : {})
      }, { write: true, idem: `carry:${item.id}:${to.node}:${to.botId}${tries ? `:${tries}` : ''}`, deadlineMs: CALL_DEADLINE_MS })
    } catch (error) {
      // That computer's say about this one (no access to the bot there, or a call it does not take): said plainly. Gone
      // away, slow, or anything else: it waits, and the next pass tries again.
      const code = (error as { code?: unknown } | undefined)?.code
      if (isComputerUnreached(error) || typeof code !== 'string' || !REFUSED_CODES.has(code)) throw new CarryLater(`${to.computerName} did not answer`)
      return { state: 'refused', reason: `This computer can no longer reach ${to.name} on ${to.computerName}. Check ${to.name}'s Devices list there.` }
    }
    const result = isRecord(answer) ? answer : {}
    // A reply to a message whose delivery this computer has not reported yet: carried again on a later pass.
    if (result.state !== 'delivered' && result.reason === BOT_CARRY_NOT_YET) {
      memory.set(tryKey, String(tries + 1))
      throw new CarryLater(`${to.computerName} waits for the delivery report`)
    }
    if (tries) memory.drop(tryKey)
    if (result.state !== 'delivered') return { state: 'refused', reason: refusalWords(result.reason, to) }
    if (result.elsewhere === true) return { state: 'delivered', elsewhere: true }
    // Kept so the answers go back between these two bots alone (`carryReply`), and a message to a name follows the tag.
    // A reply is not kept: it can't be answered, so an exchange ends with the answers to the owner's tag.
    if (kind !== 'reply' && !memory.get(`${CARRIED_KEY}${item.id}`))
      memory.set(`${CARRIED_KEY}${item.id}`, JSON.stringify({ fromNode: node, fromBot: from.botId, toNode: to.node, toBot: to.botId, at: new Date(this.now()).toISOString(), replies: [], starter: await this.starterOf({ node, from, item, starter }) } satisfies Carried))
    return { state: 'delivered' }
  }
}
