import * as fs from 'node:fs'
import { dirname, join } from 'node:path'
import type { GroupQuestion } from '../../../shared/groupQuestions'
import type { BotMention } from '../../../shared/groups'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'

/**
 * What this computer keeps of its Group bots' replies, questions and answers, and how an owner has one of them
 * forgotten. It needs no Group, account or running bridge, so it works the same in a build without Groups.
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
export type Gone = 'question' | 'asked' | 'answer'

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
export type AskedGroupQuestion = Omit<OpenGroupQuestion, 'text' | 'sealed'>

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
export type AskingMention = Omit<BotMention, 'cursor' | 'truncated' | 'text'> & {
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

/** How much is kept of what a question was asked for, in characters. */
export const ASKED_CHARS = 4000
/** Takes what is forgotten out of a text. */
export type Cut = (text: string) => string
export const cutQuestion = <T extends GroupQuestion>(asks: T, cut: Cut): T => ({
  ...asks,
  question: cut(asks.question),
  choices: asks.choices.map(({ label, detail }) => ({ label: cut(label), ...(detail === undefined ? {} : { detail: cut(detail) }) }))
})
/** What the bot is told instead of words that are `Gone` and lost. */
export const NOT_KEPT = '(not kept any more)'
/**
 * What a state keeps of that bot, without what its owner had it forget. Words that can't be read now may hold it, so they
 * are given up: a waiting post is made again from the bot's record.
 */
export function without(state: GroupBotBridgeState, mousseBotId: string, cut: Cut): GroupBotBridgeState {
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
export const key = (binding: GroupBotBinding) => `${binding.groupId}-${binding.botId}`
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
 * Takes what an owner had that bot forget out of all that is kept here for it. Throws when that can't be saved. Returns
 * what puts it back, for when the bot's record can't forget it after all. `working` is how to reach the state a running
 * poll works on: its own copy would come back over what is saved here.
 */
export function forgetSavedReplies(
  store: GroupBotBridgeStore,
  mousseBotId: string,
  cut: Cut,
  working?: (binding: GroupBotBinding) => ((mousseBotId: string, cut: Cut) => () => void) | undefined
): () => void {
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
    for (const binding of store.kept()) {
      const inUse = working?.(binding)
      if (inUse) {
        undo.push(inUse(mousseBotId, cut))
        continue
      }
      let before: GroupBotBridgeState
      try {
        before = store.load(binding)
      } catch (error) {
        if (error instanceof DamagedState) continue
        throw error
      }
      // Also when this save fails: without an OS vault the store's memory may have the new words already.
      undo.push(() => store.save(binding, before))
      store.save(binding, without(before, mousseBotId, cut))
    }
  } catch (error) {
    // Then nothing is forgotten, here as in the bot's record.
    putBack()
    throw error
  }
  return putBack
}
