import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { dirname, join } from 'node:path'
import type { BotGroupQuestion } from '../../../shared/bots/personal/questions'
import {
  answersQuestion,
  ASKED,
  askedAs,
  botWordsAlone,
  groupQuestionOf,
  groupQuestionText,
  groupSettlementText,
  readGroupAnswer,
  readGroupQuestion,
  type GroupAnswer,
  type GroupQuestion
} from '../../../shared/groupQuestions'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'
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
 *   their plan lapsed. So the Group's own list of bots decides, and anything else is tried again. That list is read
 *   again at each start for a bot noted as gone, as earlier versions noted that at any `access_denied`.
 * - Who may mention the bot, and which channels it is in, are read again for each mention, and before its answer is
 *   posted. The answer waits its turn, and maybe for a new pass, after that: they are read once more right before each
 *   write. Once written, it can't be taken back.
 * - A bot may ask the channel a question (`shared/groupQuestions`). It is kept as open before it is posted, and an answer
 *   is a mention that quotes it. The same words are never asked twice in a channel, so a quote is of one question only. Answers are taken one at a time in the order the server gave them, and the first valid one
 *   counts, for everyone: from a person who may mention the bot and is in the channel when it is read here, not when it was
 *   written. That it counted, and the turn that carries on with it, are saved together, so a stop loses neither.
 * - No text of a reply, a question or an answer is on disk unencrypted (`fileBridgeStore`).
 *   One that can't be read here is read from the channel when it was posted there; a reply that was not is never posted.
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
  /** Missing while it cannot be read: `sealed` waits for the OS vault, and without either the text is gone. */
  text?: string
  /** The text as the OS vault encrypted it. The only form of it on disk. */
  sealed?: string
  /** What the answer rests on (`GroupBotTurns.mention`): dropped once its owner took that back. */
  needs?: readonly string[]
  /** Its words held something its owner had the bot forget, and are gone here: they are made again from the bot's record. */
  cut?: true
  /** Written to the client: from now on it may have committed. Saved directly before the write, not while it waits. */
  dispatched: boolean
  /** An earlier write may have left it in the client's journal, which can then forget it as soon as it is posted. */
  again?: true
  /**
   * The local bot whose words these are: dropped once another is bound. Older states lack it (and often who asked), so
   * nothing tells whether they may still go out: they are dropped too. Absent as well for a settlement, which is
   * Mousse's own word: it goes out whoever is bound.
   */
  mousseBotId?: string
  /** Of a reply or a question: the message it was said to, so its words can be had again from the bot's own record. */
  messageId?: string
  /** Tells those words again (`wordsKey`): no others go out in their place. */
  digest?: string
  /** What to take up again should its words be lost for good before it was posted. */
  from?: { asking: AskingMention } | { answered: AnsweredGroupQuestion }
  /** Of a settlement: what it tells of, so its words can be made again from the channel when they are lost here. */
  settles?: { question: AskedGroupQuestion; answer?: { memberId: string; messageId: string; sequence: string; /** It was gone once: its words are not read again. */ missing?: true } }
}

/**
 * Words that held something forgotten, or may have. The mark holds none itself, and stays when they are lost: the bot is
 * never given them again from the channel, but `NOT_KEPT`. A follow-up question takes over what led to it as `asked`.
 */
type Gone = 'question' | 'asked' | 'answer'

/** A question the bot asked a channel, open until an answer counts. */
export interface OpenGroupQuestion {
  /** Names its posts here (`opId`); never in the channel. */
  questionId: string
  /** Its words' fingerprint (`wordsKey`): an answer is recognised by it also while the words cannot be read. */
  key: string
  /** The local bot that asked: another one bound since never answers for it. */
  mousseBotId: string
  channelId: string
  /** The message it was asking about, and where the question itself stands once that is known (sequences). */
  since: string
  at?: string
  /** Which of its words held something its owner had the bot forget (`Gone`). Those of the question are not quoted again. */
  gone?: Gone[]
  /** What tells it from the same words asked before (`askedAs`). */
  suffix?: string
  /** The message it began with and the answers since, as sequences, the newest last (bounded). */
  about?: string[]
  /** Who the bot was answering when it asked. */
  asker: string
  /** What it asks, and what the asker wrote. Missing and `sealed` as in `PendingGroupReply`. */
  text?: GroupQuestion & { asked: string }
  sealed?: string
}
/** A question without its words. */
type AskedGroupQuestion = Omit<OpenGroupQuestion, 'text' | 'sealed'>
const wordless = ({ text: _text, sealed: _sealed, ...question }: OpenGroupQuestion): AskedGroupQuestion => question

/** An answer that counted, until the bot has carried on with it. */
export interface AnsweredGroupQuestion {
  question: AskedGroupQuestion
  memberId: string
  messageId: string
  sequence: string
  /** Its turn went on past the time it is waited for: looked at again, not waited for again (also in `asking`). */
  slow?: true
  /** As in `OpenGroupQuestion`. */
  gone?: Gone[]
  /** How often what it led to was lost, and it was taken up again. */
  redo?: number
  /** What the answer lost last rested on: once its owner took that back, nothing is asked anew (also in `asking`). */
  needs?: readonly string[]
  /** The answer, and what it answers. Missing and `sealed` as in `PendingGroupReply`. */
  text?: { question: string; asked: string; answer: string }
  sealed?: string
}

/** A mention taken from the feed. `redo`: how often its words were lost since, and it was taken up again. */
type AskingMention = Omit<Mentioned, 'cursor' | 'text'> & {
  mousseBotId: string
  slow?: true
  redo?: number
  needs?: readonly string[]
  /** Something was forgotten since: its words are not kept for a later turn (as `asked`). */
  cut?: true
}

export interface GroupBotBridgeState {
  /** Open questions, oldest first (bounded). */
  questions?: OpenGroupQuestion[]
  answered?: AnsweredGroupQuestion[]
  /** Mentions taken from the feed whose turn has not ended: a stop in between loses none. */
  asking?: AskingMention[]
  /** How many questions each channel had, and which (`wordsKey`, bounded), so none there reads like an earlier one. */
  asked?: Record<string, { count: number; keys: string[] }>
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
  /** The Group no longer lists the bot: nothing is done for this binding unless it lists it again. */
  revoked?: true
}

export interface GroupBotBridgeStore {
  load(binding: GroupBotBinding): GroupBotBridgeState
  save(binding: GroupBotBinding, state: GroupBotBridgeState): void
  /** Every Group bot a state is kept for, bound or not. */
  kept(): GroupBotBinding[]
}

/** A turn ended, but what the bot said, or what that rests on, can't be read now: it is read again later, never given up. */
export class TurnUnread extends Error {
  readonly code = 'storage_unavailable'
  constructor(cause: unknown) {
    super(`what the bot said cannot be read now: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  }
}

/** The turn goes on: nothing is taken from it before it ended, as it may still ask, or read what its answer must rest on. */
export class TurnRunning extends TurnUnread {
  constructor() {
    super('its turn has not ended')
  }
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
    /** `text` answers this question the bot asked while it helped `asker`, who wrote `asked`. */
    answering?: { question: string; asker: string; asked: string }
  }): Promise<{ reply?: string; question?: BotGroupQuestion; /** The tool choices the answer rests on: never posted once one is taken back. */ needs?: readonly string[] }>
  /**
   * What the bot said and asked in the turn that message started, from its own record. Nothing when there was none, or its
   * words are lost for good: then the same message starts it again;
   * throws while the record can't be read, or the turn goes on (`TurnRunning`).
   */
  said?(input: { groupBotId: string; groupId: string; messageId: string; memberId: string }): { replies: string[]; question?: BotGroupQuestion } | undefined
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
/** Open questions kept per bot; the oldest is closed when there are more. */
const OPEN_QUESTIONS = 16
/** The most it keeps, with the results that wait to be told. The bot can't ask another then (`mayAsk`). */
const MAX_QUESTIONS = 64
/** Messages kept of what led to a question (`about`). */
const ABOUT = 8
/** How much is kept of what a question was asked for, in characters. */
const ASKED_CHARS = 4000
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

const LOST = Symbol('lost')
/** Takes what is forgotten out of a text. */
type Cut = (text: string) => string
const cutQuestion = <T extends GroupQuestion>(asks: T, cut: Cut): T => ({
  ...asks,
  question: cut(asks.question),
  choices: asks.choices.map(({ label, detail }) => ({ label: cut(label), ...(detail === undefined ? {} : { detail: cut(detail) }) }))
})
/** What the bot is told instead of words that are `Gone` and lost. */
const NOT_KEPT = '(not kept any more)'
/**
 * What a state keeps of that bot, without what its owner had it forget. Words that can't be read now may hold it, so they
 * are given up: a waiting post is made again from the bot's record.
 */
function without(state: GroupBotBridgeState, mousseBotId: string, cut: Cut): GroupBotBridgeState {
  // Looked for in the words themselves, never in how they are written down.
  const holds = (value: unknown): boolean => (typeof value === 'string' ? cut(value) !== value : typeof value === 'object' && value !== null && Object.values(value).some(holds))
  const marked = (before: Gone[] | undefined, found: Gone[]) => [...new Set([...(before ?? []), ...found])]
  // A full one was shortened: what it dropped may hold it, and could be read again from the channel.
  const mayHold = (about: string) => about.length >= ASKED_CHARS || holds(about)
  const asked = (q: OpenGroupQuestion): OpenGroupQuestion => {
    if (q.mousseBotId !== mousseBotId || (q.text && !holds(q.text) && !mayHold(q.text.asked))) return q
    const { text, sealed: _sealed, gone, ...rest } = q
    if (!text) return { ...rest, gone: marked(gone, ['question', 'asked']) }
    const { asked: about, ...asks } = text
    return { ...rest, gone: marked(gone, [...(holds(asks) ? ['question' as const] : []), ...(mayHold(about) ? ['asked' as const] : [])]), text: { ...cutQuestion(asks, cut), asked: cut(about) } }
  }
  const answered = (a: AnsweredGroupQuestion): AnsweredGroupQuestion => {
    if (a.question.mousseBotId !== mousseBotId || (a.text && !holds(a.text) && !mayHold(a.text.asked))) return a
    const { text, sealed: _sealed, gone, ...rest } = a
    if (!text) return { ...rest, gone: marked(gone, ['question', 'asked', 'answer']) }
    const parts = ['question', 'asked', 'answer'] as const
    return { ...rest, gone: marked(gone, parts.filter((part) => (part === 'asked' ? mayHold : holds)(text[part]))), text: { question: cut(text.question), asked: cut(text.asked), answer: cut(text.answer) } }
  }
  // Its words are only in the channel, so nothing here tells whether they held it.
  const asking = (a: AskingMention): AskingMention => (a.mousseBotId === mousseBotId ? { ...a, cut: true } : a)
  const waiting = (p: PendingGroupReply): PendingGroupReply => {
    const from = !p.from ? {} : { from: 'answered' in p.from ? { answered: answered(p.from.answered) } : { asking: asking(p.from.asking) } }
    if ((p.mousseBotId ?? p.settles?.question.mousseBotId) !== mousseBotId || (p.text !== undefined && !holds(p.text))) return { ...p, ...from }
    const { text: _text, sealed: _sealed, ...rest } = p
    return { ...rest, ...from, cut: true }
  }
  return {
    ...state,
    pending: state.pending.map(waiting),
    ...(state.asking ? { asking: state.asking.map(asking) } : {}),
    ...(state.questions ? { questions: state.questions.map(asked) } : {}),
    ...(state.answered ? { answered: state.answered.map(answered) } : {})
  }
}
const key = (binding: GroupBotBinding) => `${binding.groupId}-${binding.botId}`
const keptAs = (name: string): GroupBotBinding => ({ groupId: name.slice(0, name.indexOf('-')), botId: name.slice(name.indexOf('-') + 1), mousseBotId: '', allowed: [] })
const empty = (): GroupBotBridgeState => ({ handled: [], pending: [] })
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code

export function memoryBridgeStore(): GroupBotBridgeStore {
  const states = new Map<string, GroupBotBridgeState>()
  return {
    load: (binding) => structuredClone(states.get(key(binding)) ?? empty()),
    save: (binding, state) => void states.set(key(binding), structuredClone(state)),
    kept: () => [...states.keys()].map(keptAs)
  }
}

/** Not a state: it is kept for a repair, and nothing in it is used. */
class DamagedState extends Error {
  constructor() {
    super('Unreadable bot bridge state')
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
 * The text of a pending reply, an open question and an answer not carried on with is on disk only as the OS vault
 * encrypted it, for its binding and ID. Without a vault it is kept in memory: a restart then loses it, and nothing is
 * posted or counted twice. What was encrypted once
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
    if (sealed === undefined) {
      // The form of an earlier value says nothing of this one.
      known.delete(at(name, id))
      unsealed.set(at(name, id), value)
    } else known.set(at(name, id), { plain, sealed })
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
  type Kept = { text?: unknown; sealed?: string }
  function sealItem<T extends Kept>(name: string, id: string, { text, sealed, ...rest }: T): T {
    // The text of an ID never changes, so what is encrypted stays as it is, also while the vault does not answer.
    const kept = sealed ?? (text === undefined ? undefined : seal(name, id, text))
    return { ...rest, ...(kept === undefined ? {} : { sealed: kept }) } as T
  }
  function openItem<T extends Kept>(name: string, id: string, item: T): T {
    const text = open(name, id, item.sealed)
    return text === undefined ? item : { ...item, text }
  }
  /** Everything of a state that holds text, each under an ID of its own. */
  function each(state: GroupBotBridgeState, turn: <T extends Kept>(id: string, item: T) => T): GroupBotBridgeState {
    return {
      ...state,
      pending: state.pending.map((p) => turn(p.opId, p.from && 'answered' in p.from ? { ...p, from: { answered: turn(`answer:${p.from.answered.messageId}`, p.from.answered) } } : p)),
      ...(state.questions ? { questions: state.questions.map((q) => turn(`question:${q.questionId}`, q)) } : {}),
      ...(state.answered ? { answered: state.answered.map((a) => turn(`answer:${a.messageId}`, a)) } : {})
    }
  }
  function replace(name: string, data: unknown) {
    io.writeFile(`${path(name)}.tmp`, JSON.stringify(data))
    io.rename(`${path(name)}.tmp`, path(name))
  }
  function write(name: string, state: GroupBotBridgeState) {
    const used = new Set<string>()
    const onDisk = new Set<string>()
    replace(name, each(state, (id, item) => {
      const kept = sealItem(name, id, item)
      // Without words an item leaves none here either.
      if (item.text !== undefined || item.sealed !== undefined) used.add(at(name, id))
      if (kept.sealed !== undefined) onDisk.add(at(name, id))
      return kept
    }))
    // Only now is it on disk: a value stays in memory until its encrypted form is, or it is not used any more.
    const ours = (id: string) => (JSON.parse(id) as string[])[0] === name
    for (const id of known.keys()) if (ours(id) && !used.has(id)) known.delete(id)
    for (const id of unsealed.keys()) if (ours(id) && (!used.has(id) || onDisk.has(id))) unsealed.delete(id)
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
      if (!valid(state)) throw new DamagedState()
      let waits = false
      const opened = each(state, (id, item) => {
        const read = openItem(name, id, item)
        waits ||= read.sealed === undefined && read.text !== undefined
        return read
      })
      // The vault answers again: what waited in memory goes to disk, encrypted.
      if (waits && encrypt(name) !== undefined) write(name, opened)
      return opened
    },
    save(binding: GroupBotBinding, state: GroupBotBridgeState): void {
      ready(key(binding))
      write(key(binding), state)
    },
    kept: () => io.list(dir).filter((file) => file.endsWith('.json')).map((file) => keptAs(file.slice(0, -5))),
    /** Forget the state of bindings that are no longer active. */
    prune(active: readonly GroupBotBinding[]): void {
      const keep = new Set(active.map((binding) => `${key(binding)}.json`))
      for (const name of io.list(dir)) if (name.endsWith('.json') && !keep.has(name)) io.remove(join(dir, name))
    }
  } satisfies GroupBotBridgeStore & { convert(): void; prune(active: readonly GroupBotBinding[]): void }
}

/**
 * A Group message holds at most 16 KiB: cut a longer answer at a code point. Undefined when nothing is left to post.
 * `asks`: the question the message ends with, which is never cut.
 */
function fitted(text: string, asks?: GroupQuestion): string | undefined {
  const points = Array.from(text.trim())
  const message = (end: number) => {
    const words = points.slice(0, end).join('').trimEnd()
    // With a question, Mousse's own comes last and is the one read, whatever the words hold.
    return asks ? groupQuestionText(asks, words) : botWordsAlone(words)
  }
  let end = points.length
  while (end > 0 && groupMessageTooLong(message(end))) end = Math.floor(end * 0.9)
  const out = message(end)
  return isGroupMessageText(out) ? out : undefined
}

const questionOp = (questionId: string) => `group-question-${questionId}`
const settledOp = (questionId: string) => `group-settled-${questionId}`
const followUp = (question: string, answer: string) => `You then asked: ${question}\nAnswer: ${answer}`
/** Tells a question's words again without keeping them. */
const wordsKey = (channelId: string, words: string) => createHash('sha256').update(`${channelId}\n${words}`).digest('hex').slice(0, 32)
const closing = (question: OpenGroupQuestion, words: string): PendingGroupReply => ({
  opId: settledOp(question.questionId),
  channelId: question.channelId,
  text: groupSettlementText({ question: words }),
  settles: { question: wordless(question) },
  dispatched: false
})

/** The client refused with `access_denied`: the bot is gone, or only for now (`removed` tells). */
class Denied extends Error {
  readonly code = 'access_denied'
  constructor() {
    super('the bot was refused')
  }
}

/** A mention to answer: from the feed, or (without a cursor) from a channel's history. */
type Mentioned = Omit<BotMention, 'cursor' | 'truncated'> & { cursor?: string }

/** `revoked`: its Group no longer lists the bot. `unheld`: this computer has no key of it. */
type PollResult = 'ok' | 'unsupported' | 'revoked' | 'unheld'

export class GroupBotBridge {
  /** The poll running for each binding: polls of one binding never overlap. */
  private readonly running = new Map<string, Promise<unknown>>()
  /** The state each running poll works on, by binding: `forget` reaches it too. */
  private readonly working = new Map<string, (mousseBotId: string, cut: Cut) => () => void>()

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

  /**
   * Takes what an owner had that bot forget out of all that is kept here for it, also of a post on its way: one that is
   * not written yet is not written with it. Throws when that can't be saved. Returns what puts it back, for when the
   * bot's record can't forget it after all.
   */
  forget(mousseBotId: string, cut: Cut): () => void {
    const undo: (() => void)[] = []
    const putBack = () => {
      for (const back of undo) {
        try {
          back()
        } catch {
          // It keeps less than it could.
        }
      }
    }
    try {
      for (const binding of this.store.kept()) {
        const working = this.working.get(key(binding))
        if (working) {
          undo.push(working(mousseBotId, cut))
          continue
        }
        let before: GroupBotBridgeState
        try {
          before = this.store.load(binding)
        } catch (error) {
          if (error instanceof DamagedState) continue
          throw error
        }
        // Also when this save fails: without an OS vault the store's memory may have the new words already.
        undo.push(() => this.store.save(binding, before))
        this.store.save(binding, without(before, mousseBotId, cut))
      }
    } catch (error) {
      // Then nothing is forgotten, here as in the bot's record.
      putBack()
      throw error
    }
    return putBack
  }

  /** Read one bound bot's new mentions and answer them. */
  poll(binding: GroupBotBinding): Promise<PollResult> {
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

  /** That person, if they are in the channel now: who left it, or the Group, answers nothing there any more. */
  private async reader(groupId: string, channelId: string, memberId: string): Promise<{ name: string } | undefined> {
    const channel = await this.groups.call('groups.channels.info', { groupId, channelId })
    if (!channel.isGeneral && !channel.memberIds.includes(memberId)) return undefined
    return (await this.groups.call('groups.info', { groupId })).members.find((member) => member.memberId === memberId)
  }

  /** A channel's messages before that place, with the bot that wrote each: the client names it only when asked to. */
  private async history(groupId: string, channelId: string, before: string) {
    return (await this.groups.call('groups.history', { groupId, channelId, before, includeMeta: true })).messages
  }

  /** The message at that place of a channel, if it is still there. */
  private async messageAt(groupId: string, channelId: string, sequence: string) {
    const messages = await this.history(groupId, channelId, (BigInt(sequence) + 1n).toString())
    return messages.find((m) => m.sequence === sequence)
  }

  /** The question as it stands in its channel before that place, and where. Nothing once it is not there any more. */
  private async posted({ groupId, botId }: GroupBotBinding, question: AskedGroupQuestion, before = NEWEST): Promise<{ at: string; asks: GroupQuestion } | undefined> {
    const { channelId, at, since, key } = question
    const read = (m: { botId?: string; text: string; sequence: string } | undefined) => {
      const asks = m?.botId === botId ? readGroupQuestion(m.text)?.question : undefined
      return m && asks && wordsKey(channelId, asks.question) === key ? { at: m.sequence, asks } : undefined
    }
    if (at) return BigInt(at) < BigInt(before) ? read(await this.messageAt(groupId, channelId, at)) : undefined
    // It is not known where it was posted: the channel tells, however far back, up to what it was asked about.
    for (let end = before; BigInt(end) > BigInt(since); ) {
      const messages = await this.history(groupId, channelId, end)
      const found = messages.filter((m) => BigInt(m.sequence) > BigInt(since)).map(read).find(Boolean)
      if (found) return found
      if (!messages.length || BigInt(messages[0]!.sequence) >= BigInt(end)) return undefined
      end = messages[0]!.sequence
    }
    return undefined
  }

  /**
   * The question with its words: from the channel when they can't be read here, but for those that were forgotten. Nothing
   * once it is not there any more.
   */
  private async whole(binding: GroupBotBinding, question: OpenGroupQuestion): Promise<OpenGroupQuestion | undefined> {
    if (question.text) return question
    const found = await this.posted(binding, question)
    if (!found) return undefined
    const { gone = [] } = question
    const led = gone.includes('asked') ? undefined : await this.led(binding.groupId, question)
    const marks: Gone[] = led?.missing ? [...gone, 'asked'] : gone
    return {
      ...question,
      at: found.at,
      ...(marks.length ? { gone: marks } : {}),
      text: {
        ...(gone.includes('question') ? { question: NOT_KEPT, choices: [], other: true } : found.asks),
        asked: led?.asked ?? NOT_KEPT
      }
    }
  }

  /**
   * What led to a question, as its channel still has it: the message it began with, and each question and answer since.
   * `missing`: not all of it is there. Then the words kept here say less than what is pointed to, and something forgotten
   * later would not be found in them: they are marked `gone` at once.
   */
  private async led(groupId: string, { channelId, since, about = [since] }: AskedGroupQuestion): Promise<{ asked: string; missing: boolean }> {
    const parts: string[] = []
    for (const sequence of about) {
      const text = (await this.messageAt(groupId, channelId, sequence))?.text
      const answer = text === undefined || sequence === about[0] ? undefined : readGroupAnswer(text)
      if (text !== undefined) parts.push(answer ? followUp(answer.question, answer.answer) : text.slice(0, ASKED_CHARS))
    }
    return { asked: parts.join('\n\n').slice(-ASKED_CHARS), missing: parts.length < about.length }
  }

  /** The words of a settlement, made again from the channel. Nothing once its question is not there any more. `missing` as in `led`. */
  private async settlement(binding: GroupBotBinding, { question, answer }: NonNullable<PendingGroupReply['settles']>): Promise<{ text: string; missing: boolean } | undefined> {
    const found = await this.posted(binding, question)
    if (!found || !answer) return found && { text: groupSettlementText({ question: found.asks.question }), missing: false }
    const said = answer.missing ? undefined : await this.messageAt(binding.groupId, question.channelId, answer.sequence)
    const read = said?.messageId === answer.messageId ? readGroupAnswer(said.text) : undefined
    const { members } = await this.groups.call('groups.info', { groupId: binding.groupId })
    const name = members.find((member) => member.memberId === answer.memberId)?.name
    return { text: groupSettlementText({ question: found.asks.question, by: { name, answer: read?.answer ?? '(removed)' } }), missing: !read }
  }

  /**
   * Whether that bot may ask one more question now: not while so many are open, or closed and not told yet. Each turn not
   * read yet may hold one too. The turn that asks is among those.
   */
  mayAsk(binding: GroupBotBinding): boolean {
    const { questions = [], pending, asking = [], answered = [] } = this.store.load(binding)
    const told = pending.filter((p) => p.opId.startsWith(settledOp('')))
    return questions.length + told.length + Math.max(1, asking.length + answered.length) <= MAX_QUESTIONS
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

  /**
   * Whether this computer has no key of that bot, so it can never answer for it: its Group was deleted or left here, or
   * its account signed out. The client tells that from its own records, without the server, so no passing refusal looks
   * like it. Throws when the client can't tell now.
   */
  private async unheld({ groupId, botId }: GroupBotBinding): Promise<boolean> {
    try {
      return !(await this.groups.call('groups.bots.list', { groupId })).bots.some((bot) => bot.botId === botId)
    } catch (error) {
      if (codeOf(error) === 'access_denied') return true
      throw error
    }
  }

  private async pollOnce(binding: GroupBotBinding): Promise<PollResult> {
    try {
      return await this.pollState(binding)
    } catch (error) {
      if (codeOf(error) === 'access_denied' && (await this.unheld(binding).catch(() => false))) return 'unheld'
      throw error
    } finally {
      this.working.delete(key(binding))
    }
  }

  private async pollState(binding: GroupBotBinding): Promise<PollResult> {
    let state = this.store.load(binding)
    /**
     * What was forgotten since this poll began. Each save takes it out of the whole state again, as words held elsewhere
     * during a wait come back into it; and nothing is sent but what the state has (`send`).
     */
    const cuts: { bot: string; cut: Cut }[] = []
    const save = () => {
      state = cuts.reduce((now, { bot, cut }) => without(now, bot, cut), state)
      this.store.save(binding, state)
    }
    /** For words that never come into the state, such as a turn's prompt. */
    const forgetful: Cut = (text) => cuts.reduce((words, { bot, cut }) => (bot === binding.mousseBotId ? cut(words) : words), text)
    this.working.set(key(binding), (bot, cut) => {
      const before = state
      cuts.push({ bot, cut })
      const undo = () => {
        cuts.splice(cuts.findIndex((one) => one.cut === cut), 1)
        state = before
        save()
      }
      try {
        save()
      } catch (error) {
        try {
          undo()
        } catch {
          // The disk still has what it had, and the store's memory has it again.
        }
        throw error
      }
      return undo
    })
    const offered = await this.groups.capabilities()
    if (!NEEDED.every((op) => offered.includes(op))) return 'unsupported'
    if (state.revoked) {
      // Earlier versions noted this at any `access_denied`. Only the Group's own list tells: one that can't be read is tried again.
      // Its key here comes first: not known is no reason to take the mark off, and without a key the server is not asked.
      if (!offered.includes('groups.bots.list')) return 'revoked'
      if (await this.unheld(binding)) return 'unheld'
      const { bots } = await this.groups.call('groups.info', { groupId: binding.groupId })
      // An inactive one was switched off, or its computer was removed.
      if (!bots.some((bot) => bot.botId === binding.botId && !bot.inactive)) return 'revoked'
      // What it was in the middle of ended with the mark: only what comes from the feed is answered.
      const { revoked: _revoked, asking: _asking, answered: _answered, ...rest } = state
      state = rest
      save()
    }
    const revoke = () => {
      state = { ...state, pending: [], revoked: true }
      save()
      return 'revoked' as const
    }
    const done = (opId: string) => {
      state = { ...state, pending: state.pending.filter((p) => p.opId !== opId) }
      save()
    }
    /** Posted: a question then has its place in the channel, and only what comes after it is an answer. */
    const arrived = (opId: string, at: string) => {
      state = { ...state, questions: state.questions?.map((q) => (questionOp(q.questionId) === opId ? { ...q, at } : q)) }
      done(opId)
    }
    /** It may have been posted: never sent again. */
    const forget = (opId: string) => {
      state = { ...state, uncertain: [...(state.uncertain ?? []), opId].slice(-KEPT) }
      done(opId)
    }
    /** Never posted: a question nobody saw is not open either. */
    const drop = (opId: string, lost = false) => {
      state = { ...state, questions: state.questions?.filter((q) => questionOp(q.questionId) !== opId) }
      if (lost) forget(opId)
      else done(opId)
    }
    /** Whether that person may have this bot answer now: read again after every wait. */
    const entitled = (memberId: string) => {
      const now = this.current ? this.current(binding) : binding
      return now?.mousseBotId === binding.mousseBotId && now.allowed.includes(memberId)
    }
    /** Another local bot was bound meanwhile: the rest of the feed is for its own poll. */
    const replaced = () => {
      const now = this.current ? this.current(binding) : binding
      return now !== undefined && now.mousseBotId !== binding.mousseBotId
    }
    /** The words of a reply or question that can't be read here, from the bot's own record of that turn. */
    const saidAgain = ({ opId, channelId, messageId, memberId, digest }: PendingGroupReply): string | typeof LOST | undefined => {
      const said = messageId && memberId ? this.turns.said?.({ groupBotId: binding.botId, groupId: binding.groupId, messageId, memberId }) : undefined
      const open = state.questions?.find((q) => questionOp(q.questionId) === opId)
      const asks = open && said?.question && groupQuestionOf(said.question)
      const words = asks && { ...asks, question: `${asks.question}${open.suffix ?? ''}` }
      if (messageId && !said) return LOST
      if (!said || (opId.startsWith(questionOp('')) && !words)) return undefined
      // The bot may have said more after this was made.
      for (let n = said.replies.length; n >= 0; n--) {
        const text = fitted(said.replies.slice(0, n).join('\n\n').trim(), words)
        if (text !== undefined && wordsKey(channelId, text) === digest) return text
      }
      return undefined
    }
    const send = async (reply: PendingGroupReply): Promise<void> => {
      // Never committed so far, so it can still be taken back, until the client is handed it.
      const cutOut = () => state.pending.some((p) => p.opId === reply.opId && p.cut)
      /** Whether it may go out at all, whatever its words: else they are not made again, and nothing is asked anew. */
      const allowed = () => {
        const now = this.current ? this.current(binding) : binding
        return !!now && (!reply.memberId || now.allowed.includes(reply.memberId)) && (reply.opId.startsWith(settledOp('')) || reply.mousseBotId === now.mousseBotId) && stillHolds(reply.needs, now)
      }
      const still = () => !cutOut() && allowed()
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
      // A settlement waits for the bot to be bound again: people still see its question.
      // One whose words were forgotten on its way stays, to be made again.
      const takenBack = () => ((cutOut() && allowed()) || reply.opId.startsWith(settledOp('')) ? undefined : drop(reply.opId))
      const { settles } = reply
      if (cutOut() && settles) return drop(reply.opId)
      if (!allowed()) return takenBack()
      let text: string | typeof LOST | undefined = cutOut() ? LOST : reply.text
      try {
        if (text === undefined && !settles) text = saidAgain(reply)
      } catch {
        // The bot's record can't be read now either. It stays, and holds nothing else up.
        return
      }
      if (text === LOST) {
        // Its sealed form is still here: it is opened once the OS vault answers.
        if (reply.sealed !== undefined && !cutOut()) return
        // Never posted, and its words are nowhere: what it was said to is taken up again, and the bot says it anew.
        const { from } = reply
        const anew = <T extends { redo?: number; needs?: readonly string[] }>(one: T): T => ({ ...one, redo: (one.redo ?? 0) + 1, needs: reply.needs })
        // In one save, so that a stop loses neither.
        state = {
          ...state,
          ...(from && 'asking' in from ? { asking: [...(state.asking ?? []), anew(from.asking)] } : {}),
          ...(from && 'answered' in from ? { answered: [...(state.answered ?? []), anew(from.answered)] } : {})
        }
        return drop(reply.opId)
      }
      if (text === undefined && settles) {
        let made: Awaited<ReturnType<typeof this.settlement>>
        try {
          made = await this.settlement(binding, settles)
        } catch {
          // Told once the channel can be read.
          return
        }
        if (made === undefined) return drop(reply.opId)
        // Never posted so far. The client may hold the first words under the first ID, so these get their own.
        const again: PendingGroupReply = { opId: settledOp(randomUUID().replaceAll('-', '')), channelId: reply.channelId, text: made.text, settles: made.missing && settles.answer ? { ...settles, answer: { ...settles.answer, missing: true } } : settles, dispatched: false }
        state = { ...state, pending: state.pending.map((p) => (p.opId === reply.opId ? again : p)) }
        save()
        return send(again)
      }
      if (text === undefined) {
        // Sealed: sent once the OS vault answers. Otherwise its words are nowhere any more, as its owner cleared the bot's history.
        if (reply.sealed === undefined) drop(reply.opId, true)
        return
      }
      const inChannel: GroupSendGuard<'groups.channels.info'>['first'] = {
        method: 'groups.channels.info',
        input: { groupId: binding.groupId, channelId: reply.channelId },
        allows: (channel) => channel.isGeneral || channel.botIds.includes(binding.botId)
      }
      // Known never to have committed: a stop while it waits now leaves it to be sent.
      if (reply.dispatched) mark(false)
      let sequence: string
      try {
        ;({ sequence } = await this.groups.call('groups.bots.reply', {
          groupId: binding.groupId,
          botId: binding.botId,
          opId: reply.opId,
          channelId: reply.channelId,
          text
        }, undefined, false, { still, written: mark, ...(offered.includes('groups.channels.info') ? { first: inChannel } : {}) }))
      } catch (error) {
        if (codeOf(error) === 'withdrawn') return takenBack()
        const unsent = (error as { unsent?: unknown } | null)?.unsent === true
        const denied = codeOf(error) === 'access_denied'
        // `busy`: this app or the client had no room for it. The client keeps each opId, so a second send never posts twice.
        if (unsent || denied || codeOf(error) === 'pass_required' || codeOf(error) === 'busy') {
          // It never committed: sent later with the same opId, unless this bot may not post there now.
          mark(false)
          if (denied && (await this.removed(binding))) throw new Denied()
          // A settlement waits while only admins may post: the question would stay open for everyone.
          if ((denied || (unsent && codeOf(error) === 'not_found')) && !(await this.mayPost(binding, reply.channelId))) {
            const waits = reply.opId.startsWith(settledOp('')) && (await this.inChannel(binding, reply.channelId).catch(() => true))
            if (!waits) return drop(reply.opId)
          }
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
          (status) => status,
          (refusal: unknown) => (codeOf(refusal) === 'unknown_operation' ? 'unsaved' : undefined)
        )
        if (found === 'unsaved') mark(false, false)
        else if (found?.state === 'not_committed') mark(false)
        else if (found) arrived(reply.opId, found.sequence)
        return
      }
      arrived(reply.opId, sequence)
    }

    /** Closes the oldest questions that are posted, for all to see, until no more than `most` are open. */
    /** What is marked of that question now, also when it was forgotten during a wait. */
    const goneNow = ({ questionId, gone = [] }: OpenGroupQuestion): Gone[] => [...new Set([...gone, ...(state.questions?.find((q) => q.questionId === questionId)?.gone ?? [])])]
    /** Whether nothing may quote that question any more, as known now. */
    const quiet = ({ questionId }: OpenGroupQuestion) => state.questions?.find((q) => q.questionId === questionId)?.gone?.includes('question') === true
    const makeRoom = async (most: number) => {
      const closed: PendingGroupReply[] = []
      const gone = new Set<string>()
      let questions = state.questions ?? []
      for (const question of questions) {
        if (questions.length <= most) break
        if (state.pending.some((p) => p.opId === questionOp(question.questionId))) continue
        let found: Awaited<ReturnType<typeof this.posted>>
        try {
          found = await this.posted(binding, question)
        } catch {
          // Its channel can't be read now: it stays, and a later one goes.
          continue
        }
        // One that is not in the channel any more needs no word, and its words are not said again.
        if (found && !quiet(question)) closed.push(closing({ ...question, at: found.at }, found.asks.question))
        questions = questions.filter((q) => q.questionId !== question.questionId)
        gone.add(question.questionId)
      }
      if (!gone.size) return
      state = { ...state, questions: state.questions?.filter((q) => !gone.has(q.questionId)), pending: [...state.pending, ...closed] }
      save()
      for (const next of closed) await send(next)
    }
    /** Asks the bot, and posts what it says: an answer, or a question to the channel. */
    const ask = async (
      mention: Omit<Mentioned, 'cursor'>,
      asker: { memberId: string; asked: string; about: string[]; gone?: boolean },
      recent: { memberId: string; text: string }[],
      answered?: AnsweredGroupQuestion
    ) => {
      const settle = () => {
        const { messageId } = mention
        state = { ...state, answered: state.answered?.filter((a) => a.messageId !== messageId), asking: state.asking?.filter((a) => a.messageId !== messageId) }
        save()
      }
      // Taken off, another bot bound, or what its lost answer rested on taken back, also while the channel was read:
      // nothing is asked.
      const bound = this.current ? this.current(binding) : binding
      const rested = (answered ?? state.asking?.find((a) => a.messageId === mention.messageId))?.needs
      if (!entitled(mention.memberId) || !bound || !stillHolds(rested, bound)) return settle()
      const { reply, question, needs: own } = await this.turns.mention({
        mousseBotId: binding.mousseBotId,
        groupBotId: binding.botId,
        groupId: binding.groupId,
        channelId: mention.channelId,
        messageId: mention.messageId,
        memberId: mention.memberId,
        text: mention.text,
        ...(recent.length ? { recent } : {}),
        ...(answered ? { answering: { question: answered.text!.question, asker: asker.memberId, asked: answered.text!.asked } } : {})
      }).catch((error: unknown) => {
        if (!(error instanceof TurnUnread)) refused = error
        throw error
      })
      const needs = own ?? []
      const now = this.current ? this.current(binding) : binding
      if (!now || !stillHolds(needs, now)) return settle()
      if (question) await makeRoom(OPEN_QUESTIONS - 1)
      const asks = question && groupQuestionOf(cutQuestion(question, forgetful))
      const before = state.asked?.[mention.channelId] ?? { count: 0, keys: [] }
      const keyed = (words: string) => wordsKey(mention.channelId, words)
      const words = asks && { ...asks, question: askedAs(asks.question, before.count, (as) => before.keys.includes(keyed(as))) }
      const open = words && { questionId: randomUUID().replaceAll('-', ''), key: keyed(words.question), mousseBotId: binding.mousseBotId, channelId: mention.channelId, since: mention.sequence, suffix: words.question.slice(asks.question.length), about: asker.about.length > ABOUT ? [asker.about[0]!, ...asker.about.slice(1 - ABOUT)] : asker.about, asker: asker.memberId, ...(asker.gone ? { gone: ['asked' as const] } : {}), text: { ...words, asked: asker.asked } }
      const text = fitted(forgetful(reply ?? ''), words)
      const taken = state.asking?.find((a) => a.messageId === mention.messageId)
      const from = answered ? { answered: { ...answered, slow: undefined } } : taken && { asking: { ...taken, slow: undefined } }
      const redo = (answered ?? taken)?.redo
      // Unbound, or this person no longer allowed, while the bot was answering: nothing is posted.
      if (!text || !entitled(mention.memberId)) return settle()
      const pending: PendingGroupReply = {
        // The client may hold the first words under the first ID, so others said later get their own.
        opId: open ? questionOp(open.questionId) : `group-reply-${mention.messageId}${redo ? `-${redo}` : ''}`,
        channelId: mention.channelId,
        memberId: mention.memberId,
        messageId: mention.messageId,
        digest: wordsKey(mention.channelId, text),
        ...(from ? { from } : {}),
        mousseBotId: binding.mousseBotId,
        text,
        ...(needs.length ? { needs } : {}),
        dispatched: false
      }
      const questions = open ? [...(state.questions ?? []), open] : state.questions
      // In one save: carried on with, and what it said.
      state = { ...state, ...(questions ? { questions } : {}), ...(open ? { asked: { ...state.asked, [open.channelId]: { count: before.count + 1, keys: [...before.keys, open.key].slice(-ASKED) } } } : {}), pending: [...state.pending, pending] }
      settle()
      await send(pending)
    }
    /** The channel's messages before one, as the bot may read them now; undefined once it is not in the channel. */
    const before = async (channelId: string, sequence: string) => {
      const recent = await this.groups
        .call('groups.history', { groupId: binding.groupId, channelId, before: BigInt(sequence).toString() })
        .then((page) => page.messages.map((m) => ({ memberId: m.memberId, text: m.text })))
        .catch(() => [])
      // It is taken already: when that can't be told now, the bot is asked without them, never dropped.
      const still = recent.length ? await this.inChannel(binding, channelId).catch(() => undefined) : true
      return still === false ? undefined : still ? recent : []
    }
    /** The first turn that could not be started or read: it is kept, and the rest is read before that is told. */
    let unstarted: { error: unknown } | undefined
    /** Whether the bot's record has a turn of that message. Throws while that can't be read, and for one waited for in vain. */
    const recorded = ({ messageId, memberId, slow }: { messageId: string; memberId: string; slow?: true }): boolean => {
      try {
        return this.turns.said?.({ groupBotId: binding.botId, groupId: binding.groupId, messageId, memberId }) !== undefined
      } catch (error) {
        if (error instanceof TurnRunning && !slow) return true
        throw error
      }
    }
    /** Kept for later: its turn goes on, or something around it failed. */
    const later = (messageId: string, error: unknown) => {
      unstarted ??= { error }
      if (!(error instanceof TurnRunning)) return
      const slow = <T extends { messageId: string }>(all?: T[]) => all?.map((one) => (one.messageId === messageId ? { ...one, slow: true as const } : one))
      state = { ...state, asking: slow(state.asking), answered: slow(state.answered) }
      save()
    }
    /** What the bot itself refused last. */
    let refused: unknown
    /** Asks the bot about a mention. Only one the bot itself refuses is given up; any other failure keeps it. */
    const take = async (mention: Omit<Mentioned, 'cursor'>, recent: { memberId: string; text: string }[], cut = false) => {
      try {
        await ask(mention, { memberId: mention.memberId, asked: cut ? NOT_KEPT : mention.text.slice(0, ASKED_CHARS), about: [mention.sequence], gone: cut }, recent)
      } catch (error) {
        if (error instanceof Denied) throw error
        if (error !== refused) return later(mention.messageId, error)
        state = { ...state, asking: state.asking?.filter((a) => a.messageId !== mention.messageId) }
        save()
        throw error
      }
    }
    /** Carry on with an answer that counted. */
    const resume = async (taken: AnsweredGroupQuestion) => {
      const { question, memberId, messageId, sequence } = taken
      /** As the state has it now: something may be forgotten during any wait. */
      const now = () => state.answered?.find((a) => a.messageId === messageId) ?? taken
      const answered = now()
      try {
        const had = recorded(answered)
        let { text } = answered
        /** What the words made here do not have, though it is pointed to (`led`). */
        const partly: Gone[] = []
        if (!text && entitled(memberId)) {
          // Its words can't be read here: the channel has them.
          const said = await this.messageAt(binding.groupId, question.channelId, sequence)
          const read = said?.messageId === messageId ? readGroupAnswer(said.text) : undefined
          const { gone = [] } = answered
          const led = !read || gone.includes('asked') ? undefined : await this.led(binding.groupId, question)
          if (led?.missing) partly.push('asked')
          text = read && {
            question: gone.includes('question') ? NOT_KEPT : read.question,
            asked: led?.asked ?? NOT_KEPT,
            answer: gone.includes('answer') ? NOT_KEPT : read.answer
          }
          // Removed since: only what the bot said by then is still posted.
          if (had && !text) {
            text = { question: '(removed)', asked: '(removed)', answer: '(removed)' }
            partly.push('question', 'asked', 'answer')
          }
        }
        const recent = entitled(memberId) ? await before(question.channelId, sequence) : undefined
        // The history alone doesn't tell: one that can't be read may be the channel's own refusal.
        if (!text || !recent || !(await this.inChannel(binding, question.channelId))) {
          state = { ...state, answered: state.answered?.filter((a) => a.messageId !== messageId) }
          return save()
        }
        const cut = forgetful
        text = { question: cut(text.question), asked: cut(text.asked), answer: cut(text.answer) }
        const asked = `${text.asked}\n\n${followUp(text.question, text.answer)}`
        // Its turn is keyed by the answer's message, so starting it again after a restart never runs it twice.
        await ask({ channelId: question.channelId, messageId, memberId, sequence, text: text.answer }, { memberId: question.asker, asked: asked.slice(-ASKED_CHARS), about: [...(question.about ?? [question.since]), sequence], gone: partly.length > 0 || !!now().gone?.length }, recent, { ...now(), ...(partly.length ? { gone: [...new Set([...(now().gone ?? []), ...partly])] } : {}), text })
      } catch (error) {
        if (error instanceof Denied) throw error
        later(messageId, error)
      }
    }
    /** Who wrote an answer, if they may answer that question now. A failure leaves it for the next read. */
    const counts = async (question: OpenGroupQuestion, { memberId, sequence }: Mentioned) => {
      if (!entitled(memberId) || !offered.includes('groups.channels.info')) return undefined
      const person = (await this.inChannel(binding, question.channelId)) ? await this.reader(binding.groupId, question.channelId, memberId) : undefined
      const before = person && (question.at ? BigInt(question.at) < BigInt(sequence) : await this.posted(binding, question, sequence))
      // Words sent before the question may read like an answer to it.
      if (!before) return undefined
      // Read again last: taken off meanwhile, it no longer counts.
      return entitled(memberId) ? person : undefined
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
          // The client no longer has its receipt: it may have been posted. Never sent again. A question stays open, as an
          // answer to it shows that it arrived.
          forget(reply.opId)
        } else if (status.state === 'not_committed') await send(reply)
        else arrived(reply.opId, status.sequence)
      }

      // This poll waited while its own bot was replaced: nothing here is for it to close or carry on.
      if (replaced()) return 'ok'
      // Another bot bound since: what the last one asked is closed, and it carries on with nothing.
      const others = (state.questions ?? []).filter((q) => q.mousseBotId !== binding.mousseBotId)
      if (others.length || state.answered?.some((a) => a.question.mousseBotId !== binding.mousseBotId)) {
        const stale: PendingGroupReply[] = []
        const over = new Set<string>()
        for (const question of others) {
          try {
            const found = await this.posted(binding, question)
            if (found && !quiet(question)) stale.push(closing({ ...question, at: found.at }, found.asks.question))
            over.add(question.questionId)
          } catch {
            // Closed once its channel can be read, or by an answer to it.
          }
        }
        if (replaced()) return 'ok'
        state = {
          ...state,
          questions: state.questions?.filter((q) => !over.has(q.questionId)),
          answered: state.answered?.filter((a) => a.question.mousseBotId === binding.mousseBotId),
          pending: [...state.pending, ...stale]
        }
        save()
        for (const next of stale) await send(next)
      }

      // More than it should hold, as posts that were stuck have gone out.
      await makeRoom(OPEN_QUESTIONS)

      // Mentions whose turn had not ended when Mousse stopped. Each turn is keyed by its message, so none runs twice.
      for (const mention of [...(state.asking ?? [])]) {
        const over = () => {
          state = { ...state, asking: state.asking?.filter((a) => a.messageId !== mention.messageId) }
          save()
        }
        if (mention.mousseBotId !== binding.mousseBotId || !entitled(mention.memberId)) {
          over()
          continue
        }
        try {
          const had = recorded(mention)
          const there = await this.messageAt(binding.groupId, mention.channelId, mention.sequence)
          const text = there?.messageId === mention.messageId ? there.text : undefined
          const recent = had ? [] : await before(mention.channelId, mention.sequence)
          // Removed since: only what the bot said by then is still posted.
          if (!recent || (text === undefined && !had)) over()
          else await take({ ...mention, text: text ?? '(removed)' }, recent, mention.cut || text === undefined)
        } catch (error) {
          if (error instanceof Denied) throw error
          try {
            // Its channel is closed to the bot, so nothing can be posted there.
            await this.leaveOut(binding.groupId, error)
            over()
          } catch {
            // It stays, and the rest goes on.
            unstarted ??= { error }
          }
        }
      }

      // Answers that counted before a stop, or whose turn could not be started.
      for (const answered of [...(state.answered ?? [])]) await resume(answered)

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
        const answer = readGroupAnswer(mention.text)
        const asked = answer && wordsKey(mention.channelId, answer.question)
        const question = asked ? state.questions?.find((q) => q.key === asked && q.channelId === mention.channelId) : undefined
        if (answer && asked && !seen && (question || state.asked?.[mention.channelId]?.keys.includes(asked))) {
          // An answer is never a mention to reply to: one that is late, or not theirs to give, only moves the feed on.
          const person = question && (!question.text || quiet(question) || answersQuestion(question.text, answer)) ? await counts(question, mention) : undefined
          const whole = person && question && (await this.whole(binding, question))
          // One with something forgotten in it reads differently here: what people answer is what its channel shows.
          const shown = whole && quiet(whole) ? (await this.posted(binding, whole))?.asks : whole?.text
          const taken = whole && shown && answersQuestion(shown, answer) && entitled(mention.memberId) ? whole : undefined
          const { memberId, messageId, sequence } = mention
          const settled: PendingGroupReply | undefined = taken && !quiet(taken) ? {
            opId: settledOp(taken.questionId),
            channelId: taken.channelId,
            text: groupSettlementText({ question: answer.question, by: { name: person?.name, answer: answer.answer } }),
            settles: { question: wordless(taken), answer: { memberId, messageId, sequence } },
            dispatched: false
          } : undefined
          // What a bot that is not bound any more asked is only closed.
          const theirs = taken !== undefined && taken.mousseBotId !== binding.mousseBotId
          const told = theirs && settled ? closing(taken, answer.question) : settled
          const answered = taken && !theirs ? { question: wordless(taken), text: { question: taken.text!.question, asked: taken.text!.asked, answer: answer.answer }, ...(goneNow(taken).length ? { gone: goneNow(taken) } : {}), memberId, messageId, sequence } : undefined
          if (replaced()) return 'ok'
          // In one save: read, no longer open, and to be told and carried on with. An answered question did arrive.
          state = {
            ...state,
            ...(mention.cursor ? { cursor: mention.cursor } : {}),
            handled: [...state.handled, messageId].slice(-KEPT),
            ...(taken
              ? { questions: state.questions?.filter((q) => q.questionId !== taken.questionId), pending: [...state.pending.filter((p) => p.opId !== questionOp(taken.questionId)), ...(told ? [told] : [])] }
              : {}),
            ...(answered ? { answered: [...(state.answered ?? []), answered] } : {})
          }
          save()
          if (told) await send(told)
          if (answered) await resume(answered)
          continue
        }
        // The page may be minutes old, as each turn takes its time. A failure here leaves the mention for the next read.
        const checks = offered.includes('groups.channels.info')
        const wanted = (this.current ? this.current(binding) : binding)?.allowed.includes(mention.memberId)
        // Whoever was taken out of the channel or the Group since could not read the answer, and gets none.
        const both = checks && offered.includes('groups.info')
        const reads = seen || !checks || !wanted || ((await this.inChannel(binding, mention.channelId)) && (!both || !!(await this.reader(binding.groupId, mention.channelId, mention.memberId))))
        if (replaced()) return 'ok'
        // Marked handled before the bot is asked, and kept as `asking` until it was: a stop now neither loses it nor runs it twice.
        const { channelId, messageId, memberId, sequence } = mention
        state = {
          ...state,
          ...(seen ? {} : { asking: [...(state.asking ?? []), { channelId, messageId, memberId, sequence, mousseBotId: binding.mousseBotId }] }),
          ...(mention.cursor ? { cursor: mention.cursor } : {}),
          handled: seen ? state.handled : [...state.handled, mention.messageId].slice(-KEPT)
        }
        save()
        if (seen) continue
        const now = this.current ? this.current(binding) : binding
        // Unbound meanwhile: nothing more is asked for this binding.
        const pass = () => {
          state = { ...state, asking: state.asking?.filter((a) => a.messageId !== messageId) }
          save()
        }
        if (!now) {
          pass()
          break
        }
        if (!reads || !now.allowed.includes(mention.memberId)) {
          pass()
          continue
        }
        // The channel's recent messages, read without moving the read position: the turn's only context besides the mention.
        // Read as the owner: used only if the bot is still in the channel after it was read.
        const recent = checks ? await before(mention.channelId, mention.sequence) : []
        if (!recent) {
          pass()
          continue
        }
        await take(mention, recent)
      }
      if (first) {
        const { since: _since, ...rest } = state
        state = { ...rest, caughtUp: true }
        save()
      }
      // Tried again later, less and less often; everything else was read meanwhile.
      if (unstarted) throw unstarted.error
      return 'ok'
    } catch (error) {
      if (error instanceof Denied && (await this.removed(binding))) return revoke()
      throw error
    }
  }
}
