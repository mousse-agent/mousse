import { botFileRef } from '../../../shared/bots/personal/remoteFiles'
import type { BotWaitingFile } from '../../../shared/bots/personal/authority'
import type { BotLane } from '../../../shared/bots/personal/definition'
import {
  BOT_ITEM_CLOSED, BOT_ITEM_KEY, BOT_ITEM_LIST_LIMIT, BOT_ITEM_NEXT_KEY, BOT_ITEM_REV_KEY, BOT_ITEM_STATES, BOT_ITEMS_FROM_DIGEST,
  MAX_BOT_ITEM_LINK_CHARS, MAX_BOT_ITEM_LINKS, MAX_BOT_ITEM_LIST_LIMIT, MAX_BOT_ITEM_NOTE_CHARS, MAX_BOT_ITEM_TEXT_CHARS, MAX_BOT_ITEMS,
  itemStages, itemThreads, openItems, parseItemRef, parseJournalRef, type BotItem, type BotItemBy, type BotItemState
} from '../../../shared/bots/personal/items'
import type { BotJob } from '../../../shared/bots/personal/jobs'
import { namesPromise, promiseParts, replyPromises, workWords, MAX_PROMISES_PER_REPLY } from '../../../shared/bots/personal/promises'
import { threadLink } from '../../../shared/threadLink'
import type { BotMemoryStore } from './BotMemoryStore'
import { completionHold, prepareEvidence, type EvidenceRefs, type ItemEvidence } from './itemEvidence'
import type { ReviewOffer } from './itemReviews'
import { guardMemoryText } from './guard'

/**
 * Where a bot's open items live (docs/bot-memory.md, "Open items"): one row each in `bot_memory_state` (`item:<n>`), so
 * a wipe or a purge of the bot's memory takes them, and a forget removes the ones that hold what was forgotten
 * (`BotMemoryStore.forget`). No table of their own: an item is small, read whole, and never joined.
 */

/**
 * A chat row an item may point to: something the owner or the bot said in the chat, or the row of another of the
 * owner's own bots' message (`BotOwnerBotMark`), where an ask saved from it comes from.
 */
const SOURCE_KINDS = new Set(['owner_msg', 'bot_msg', 'ask', 'run_report'])
const isSourceRow = (row: { kind: string; sourceKey: string }) => SOURCE_KINDS.has(row.kind) || (row.kind === 'notice' && row.sourceKey.startsWith('bm:bm_botmsg_'))

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
const sameText = (a: string, b: string) => oneLine(a).toLowerCase() === oneLine(b).toLowerCase()

function itemOf(value: unknown): BotItem | undefined {
  let item: Partial<BotItem> | undefined
  try {
    item = typeof value === 'string' ? JSON.parse(value) as Partial<BotItem> : undefined
  } catch {
    return undefined
  }
  if (!item || typeof item.id !== 'string' || typeof item.text !== 'string' || !(BOT_ITEM_STATES as readonly unknown[]).includes(item.state)) return undefined
  return { ...item, links: Array.isArray(item.links) ? item.links.filter((link): link is string => typeof link === 'string') : [], rev: typeof item.rev === 'number' ? item.rev : 0 } as BotItem
}

/** An item written before a password was saved may say it. */
function shownItem(item: BotItem | undefined, hide: (text: string) => string): BotItem | undefined {
  return item && { ...item, text: hide(item.text), ...(item.note === undefined ? {} : { note: hide(item.note) }), links: item.links.map(hide) }
}

/** Every item of a bot, open and closed, by its latest change. */
export function botItems(store: BotMemoryStore, botId: string): BotItem[] {
  // The keys `item:…` and nothing else: `;` is the character after `:`.
  const rows = store.db.statement("SELECT value FROM bot_memory_state WHERE bot_id = ? AND key >= 'item:' AND key < 'item;'").all(botId) as Array<{ value: unknown }>
  const hide = store.hiding(botId)
  return rows.map((row) => shownItem(itemOf(row.value), hide)).filter((item): item is BotItem => Boolean(item)).sort((a, b) => b.rev - a.rev)
}

export function botItem(store: BotMemoryStore, botId: string, id: string): BotItem | undefined {
  return shownItem(itemOf(store.db.statement('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?').get(botId, `${BOT_ITEM_KEY}${id.slice(1)}`)?.value), store.hiding(botId))
}

/** The change counter: the newest change of any item has it. */
export function botItemsRev(store: BotMemoryStore, botId: string): number {
  return store.getState<number>(botId, BOT_ITEM_REV_KEY) ?? 0
}

export interface BotItemSave {
  /** The item to change (`i12`); absent: a new one. */
  id?: string
  text?: string
  state?: BotItemState
  /** Where it is now; an empty note clears it. */
  note?: string
  /** Links to add. */
  links?: string[]
  /** The chat row it came from: `j123`. */
  source?: string | number
  /** The rights of the turn that writes it: a chat turn the owner started, or anything else. */
  lane: BotLane
  activationId?: string
  /** The write is a tool result of the chat's own conversation, which so holds it already. */
  inConversation?: boolean
  /** Written by Mousse itself, not by a call of the bot. */
  by?: Extract<BotItemBy, 'mousse' | 'digest' | 'promise'>
  /** Set only by owner ask registration (which owns the item identity). */
  ownerAsk?: string
  /** A tool saving its own promise does not use an owner message as the source. */
  ownPromise?: boolean
  evidence?: ItemEvidence
  /** The reviews the calling turn holds (`BotEngine`): a finding it read is rechecked, and its own save outdates none. */
  reviews?: readonly ReviewOffer[]
  /** Its work's report could not close it (`OwnerAsks.finishItem`), or its file was lost (`OwnerAsks.reopen`). */
  held?: BotItem['held']
  /** Resolve a link to the copy handed to the owner before checking it for memory. */
  attached?: readonly BotWaitingFile[]
}

export type BotItemSaveResult =
  | { item: BotItem; added: boolean; open: number; evidence?: EvidenceRefs }
  | { error: 'refused' | 'not_found'; reason: string }

const refuse = (reason: string): BotItemSaveResult => ({ error: 'refused', reason })

function checkedText(store: BotMemoryStore, botId: string, text: string, max: number, what: string): string | BotItemSaveResult {
  // An open item is part of every message: a password memory keeps is only named in it.
  const line = oneLine(store.hideSecrets(botId, text))
  if (line.length > max) return refuse(`Keep ${what} to one line of at most ${max} characters (got ${line.length}): the details are in the chat row it points to.`)
  const guard = guardMemoryText(line)
  return guard.ok ? line : refuse(guard.message)
}

/** The chat row an item written now comes from when the call names none: the owner's message that started the turn. */
function defaultSource(store: BotMemoryStore, botId: string, input: BotItemSave): number | undefined {
  if (input.lane !== 'chat' || !input.activationId) return undefined
  const row = store.db.statement("SELECT seq FROM bot_journal WHERE bot_id = ? AND kind = 'owner_msg' AND activation_id = ? AND redacted_at IS NULL ORDER BY seq DESC LIMIT 1").get(botId, input.activationId)
  return typeof row?.seq === 'number' ? row.seq : undefined
}

export function attachmentLink(botId: string, file: BotWaitingFile): string | undefined {
  const ref = file.kind === 'file' && botFileRef(file.path, botId)
  return ref ? `files/${ref}` : undefined
}

function put(store: BotMemoryStore, botId: string, item: BotItem): void {
  store.setState(botId, `${BOT_ITEM_KEY}${item.id.slice(1)}`, item)
}

/**
 * `item_save`: adds an item, or changes one. Its text, note and links pass the memory guard (no secrets, nothing
 * instruction-shaped); its source must be a row of the bot's own chat. Adding the words of an item that is still open
 * returns that item. A write outside a chat turn the owner started is marked (`by: 'run'`) until such a turn confirms it.
 */
export function saveBotItem(store: BotMemoryStore, botId: string, input: BotItemSave): BotItemSaveResult {
  const text = input.text === undefined ? undefined : checkedText(store, botId, input.text, MAX_BOT_ITEM_TEXT_CHARS, 'an item')
  if (typeof text === 'object') return text
  const note = input.note === undefined ? undefined : checkedText(store, botId, input.note, MAX_BOT_ITEM_NOTE_CHARS, 'a note')
  if (typeof note === 'object') return note
  const links: string[] = []
  for (const value of input.links ?? []) {
    const file = input.attached?.find((entry) => entry.path === value || entry.source === value)
    // A space can distinguish two files. The attachment ref already excludes line breaks.
    const link = (file && attachmentLink(botId, file)) ?? oneLine(value)
    if (!link) continue
    if (link.length > MAX_BOT_ITEM_LINK_CHARS) return refuse(`A link is at most ${MAX_BOT_ITEM_LINK_CHARS} characters (got ${link.length}).`)
    const guard = guardMemoryText(link)
    if (!guard.ok) return refuse(guard.message)
    if (!links.includes(link)) links.push(link)
  }
  if (input.id === undefined && links.length > MAX_BOT_ITEM_LINKS)
    return refuse(`An item holds at most ${MAX_BOT_ITEM_LINKS} links (got ${links.length}).`)
  if (input.state !== undefined && !(BOT_ITEM_STATES as readonly unknown[]).includes(input.state)) return refuse(`state is one of ${BOT_ITEM_STATES.join(', ')}.`)
  let source: number | undefined
  if (input.source !== undefined) {
    source = parseJournalRef(input.source)
    const row = source === undefined ? undefined : store.journalRow(botId, source)
    if (!row) return refuse(`${String(input.source)} is not a row of your chat. memory_search finds the message it came from; its ref looks like j123.`)
    if (row.redactedAt) return refuse(`${String(input.source)} was removed from your chat and cannot be used as an item source.`)
    if (!isSourceRow(row)) return refuse(`${String(input.source)} is a ${row.kind} row; an item source must be a chat row (owner_msg, bot_msg, ask, run_report, or a bot message notice).`)
  }
  return store.write((): BotItemSaveResult => {
    const all = botItems(store, botId)
    const at = store.now()
    const rev = botItemsRev(store, botId) + 1
    const by: BotItemBy = input.by ?? (input.lane === 'chat' ? 'chat' : 'run')
    const conversation = input.inConversation && input.activationId ? { activationId: input.activationId } : {}
    let item: BotItem
    let added = false
    let commitEvidence: ((item: BotItem) => EvidenceRefs) | undefined
    let claims: Parameters<typeof completionHold>[4] = []
    if (input.id === undefined) {
      if (input.evidence) return refuse('Evidence needs an existing assigned item.')
      if (!text) return refuse('A new item needs its text: what was asked or promised, in one line.')
      const same = input.ownerAsk ? undefined : all.find((entry) => !BOT_ITEM_CLOSED.has(entry.state) && sameText(entry.text, text))
      if (same) return { item: same, added: false, open: openItems(all).length }
      if (all.length >= MAX_BOT_ITEMS) return refuse(`The list is full (${all.length}/${MAX_BOT_ITEMS} items, open and closed). Tell your owner.`)
      const next = Math.max(store.getState<number>(botId, BOT_ITEM_NEXT_KEY) ?? 0, ...all.map((entry) => Number(entry.id.slice(1)) || 0)) + 1
      const state = input.state ?? 'todo'
      if (!input.ownPromise) source ??= defaultSource(store, botId, input)
      item = {
        id: `i${next}`, text, state, ...(note ? { note } : {}), ...(source !== undefined ? { source } : {}),
        links, by, createdAt: at, updatedAt: at,
        ...(BOT_ITEM_CLOSED.has(state) ? { closedAt: at } : {}), ...(input.ownerAsk ? { ownerAsk: input.ownerAsk } : {}), rev, ...conversation
      }
      store.setState(botId, BOT_ITEM_NEXT_KEY, next)
      added = true
    } else {
      const id = parseItemRef(input.id)
      const current = id ? all.find((entry) => entry.id === id) : undefined
      if (!current) return { error: 'not_found', reason: `There is no item ${input.id}. item_list shows your items.` }
      if (input.evidence) {
        const prepared = prepareEvidence(store, botId, current, input, input.evidence)
        if ('error' in prepared) return refuse(prepared.error)
        if ('replay' in prepared) {
          if ((text !== undefined && text !== current.text) || (note !== undefined && note !== (current.note ?? ''))
            || (input.state && input.state !== current.state) || links.some((link) => !current.links.includes(link)))
            return refuse('The evidence is already recorded. Send any new item changes separately.')
          return { item: current, added: false, open: openItems(all).length, evidence: prepared.replay }
        }
        commitEvidence = prepared.commit
        claims = prepared.claims
      }
      if (text === '') return refuse('An item text cannot be empty; omit text to keep the current wording.')
      if (text === undefined && note === undefined && input.state === undefined && !links.length && source === undefined && !commitEvidence)
        return refuse('Say what changes: text, state, note, links or source.')
      const merged = [...current.links, ...links.filter((link) => !current.links.includes(link))]
      if (merged.length > MAX_BOT_ITEM_LINKS) return refuse(`An item holds at most ${MAX_BOT_ITEM_LINKS} links (currently ${current.links.length}, total would be ${merged.length}).`)
      const state = input.state ?? current.state
      if (state === 'done' && current.state !== 'done' && current.ownerAsk) {
        const hold = completionHold(store, botId, current, input.reviews, claims)
        if (hold) return refuse(`${current.id} is not done yet: ${hold.reason}. Nothing was saved.`)
      }
      const { note: oldNote, closedAt: oldClosedAt, activationId: _activationId, source: oldSource, held: _held, closedFrom, ...rest } = current
      // Only undo a close by the same chat turn. A dropped item must never be revived by a missing file.
      const previous = !BOT_ITEM_CLOSED.has(current.state) ? current.state
        : current.activationId === conversation.activationId ? closedFrom : undefined
      const nextNote = note === undefined ? oldNote : note
      const nextSource = source ?? oldSource
      item = {
        ...rest, ...(text ? { text } : {}), state, ...(nextNote ? { note: nextNote } : {}), ...(nextSource !== undefined ? { source: nextSource } : {}),
        links: merged,
        ...(current.ownerAsk && text && text !== current.text ? { reworded: { at, rev, ...(input.activationId ? { activationId: input.activationId } : {}) } } : {}),
        ...(input.held ? { held: input.held } : {}),
        ...(conversation.activationId && state === 'done' && previous ? { closedFrom: previous } : {}),
        // What Mousse or unattended work added stays marked until a chat turn the owner started takes it up.
        by: input.by ?? (input.lane === 'chat' ? 'chat' : current.by),
        updatedAt: at,
        ...(BOT_ITEM_CLOSED.has(state) ? { closedAt: oldClosedAt ?? at } : {}), rev, ...conversation
      }
      for (const review of input.reviews ?? []) if (review.item === current.id && review.revision === current.rev) review.revision = rev
    }
    put(store, botId, item)
    store.setState(botId, BOT_ITEM_REV_KEY, rev)
    const open = openItems(all.filter((entry) => entry.id !== item.id).concat(item)).length
    return { item, added, open, ...(commitEvidence ? { evidence: commitEvidence(item) } : {}) }
  })
}

export interface BotItemListInput {
  /** `open` (default), `closed`, or `all`. */
  state?: 'open' | 'closed' | 'all' | BotItemState
  /** Words every listed item holds, in its text, note or links. */
  query?: string
  limit?: number
}

/** `item_list`: the items as they stand, latest change first, and how many more match. */
export function listBotItems(store: BotMemoryStore, botId: string, input: BotItemListInput = {}): { items: BotItem[]; more: number; open: number; closed: number; stages: Partial<Record<BotItemState, number>> } {
  const all = botItems(store, botId)
  const state = input.state ?? 'open'
  const words = oneLine(input.query ?? '').toLowerCase().split(' ').filter(Boolean)
  const exact = words.length === 1 && parseItemRef(words[0]!) === words[0] ? words[0] : undefined
  const matching = all.filter((item) => {
    const closed = BOT_ITEM_CLOSED.has(item.state)
    if (state === 'open' ? closed : state === 'closed' ? !closed : state !== 'all' && item.state !== state) return false
    if (exact) return item.id === exact
    if (!words.length) return true
    const hay = `${item.id} ${item.text} ${item.note ?? ''} ${item.links.join(' ')}`.toLowerCase()
    return words.every((word) => hay.includes(word))
  })
  const limit = Math.max(1, Math.min(MAX_BOT_ITEM_LIST_LIMIT, Math.floor(input.limit ?? BOT_ITEM_LIST_LIMIT)))
  const open = openItems(all).length
  return { items: matching.slice(0, limit), more: Math.max(0, matching.length - limit), open, closed: all.length - open, stages: itemStages(all) }
}

/**
 * After a chat turn: a thread the turn handed an owner's request to belongs to an item. When no item links the thread
 * yet, it joins the one item this turn wrote or that came from the same message; with none, Mousse adds the item itself
 * (the thread's title, the owner's message as its source), so a request is listed even when the bot only handed it off.
 * With several candidates nothing is guessed: the bot links the thread itself.
 */
export function linkHandoffs(store: BotMemoryStore, botId: string, activationId: string, jobs: readonly BotJob[]): void {
  const handed = jobs.filter((job) => job.activationId === activationId && job.askedBy === 'owner' && job.state !== 'gone' && !job.ownerAsk)
  if (!handed.length) return
  store.write(() => {
    const source = defaultSource(store, botId, { lane: 'chat', activationId })
    // Oldest first, so items follow the order the threads were started in.
    for (const job of [...handed].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const all = botItems(store, botId)
      if (all.some((item) => itemThreads(item).includes(job.threadId))) continue
      const link = threadLink(job.threadId)
      const near = all.filter((item) => item.activationId === activationId || (source !== undefined && item.source === source))
      // An item Mousse added for another thread of this turn is that thread's, not this one's.
      const candidates = near.filter((item) => !item.ownerAsk && !(item.by === 'mousse' && itemThreads(item).length))
      // Linked by Mousse outside the conversation: who wrote the item stays as it was, and the next turn is told.
      if (candidates.length === 1 && handed.length === 1) saveBotItem(store, botId, { id: candidates[0]!.id, links: [link], lane: 'run' })
      else if (!candidates.length) saveBotItem(store, botId, { text: oneLine(job.title).slice(0, MAX_BOT_ITEM_TEXT_CHARS) || 'Work handed to a thread', state: 'building', links: [link], ...(source !== undefined ? { source } : {}), lane: 'run', by: 'mousse' })
    }
  })
}

/**
 * The open threads of a chat digest (`digestOpenThreads`) that no item holds: each becomes an item marked as found by a
 * digest, for the bot to confirm with its owner or drop. Whether an item holds a thread is read from the list, never
 * from what the chat says was listed: the thread names an item, or cites the chat row an item (open or closed) came
 * from, or says the same words. The item points to the first row the thread cites in the digest's range that the owner
 * or the bot wrote, leaving out `answering` (the owner's message the running turn is still answering); the guard
 * refuses what reads like a secret or an instruction.
 */
export function addUntrackedAsks(store: BotMemoryStore, botId: string, threads: ReadonlyArray<{ text: string; seqs: readonly number[]; items?: readonly string[] }>, range: { fromSeq: number; throughSeq: number; answering?: number }): number {
  let added = 0
  store.write(() => {
    for (const thread of threads) {
      if (added >= BOT_ITEMS_FROM_DIGEST) break
      const all = botItems(store, botId)
      if (thread.items?.some((id) => all.some((item) => item.id === id))) continue
      if (all.some((item) => (item.source !== undefined && thread.seqs.includes(item.source)) || sameText(item.text, thread.text))) continue
      const text = thread.text.slice(0, MAX_BOT_ITEM_TEXT_CHARS)
      for (const seq of thread.seqs) {
        if (seq < range.fromSeq || seq > range.throughSeq || seq === range.answering) continue
        const result = saveBotItem(store, botId, { text, source: seq, lane: 'run', by: 'digest' })
        if ('error' in result) continue
        if (result.added) added++
        break
      }
    }
  })
  return added
}

// A partial match can be a paraphrase or a separate commitment. Keep references only. The next owner chat sees
// the original sentence beside the item, without starting a job or creating a second item on a guess.
interface PromiseCheck { seq: number; index: number; item: string; carried?: string }
const PROMISE_CHECKS = 'promise_checks'

function keepPromiseChecks(store: BotMemoryStore, botId: string, checks: PromiseCheck[]): void {
  store.write(() => {
    if (checks.length) store.setState(botId, PROMISE_CHECKS, checks)
    else store.deleteState(botId, PROMISE_CHECKS)
  })
}

/** Drop only references whose reply or item went away, or whose receiving turn settled. */
export function discardPromiseChecks(store: BotMemoryStore, botId: string, discard: (entry: PromiseCheck) => boolean): void {
  const pending = store.getState<PromiseCheck[]>(botId, PROMISE_CHECKS)
  if (!Array.isArray(pending)) return
  const keep = pending.filter((entry) => !discard(entry))
  if (keep.length !== pending.length) keepPromiseChecks(store, botId, keep)
}

export function promiseChecks(store: BotMemoryStore, botId: string, activationId: string) {
  const pending = store.getState<PromiseCheck[]>(botId, PROMISE_CHECKS)
  if (!Array.isArray(pending) || !pending.length) return []
  const owner = store.db.statement("SELECT 1 FROM bot_journal WHERE bot_id = ? AND activation_id = ? AND kind = 'owner_msg' AND redacted_at IS NULL LIMIT 1")
  if (!owner.get(botId, activationId)) return []
  const shown: Array<{ item: string; seq: number; text: string }> = []
  const keep = pending.filter((check) => {
    if (shown.length >= MAX_PROMISES_PER_REPLY) return true
    const row = store.journalRow(botId, check.seq)
    if (!row || row.redactedAt || row.external || row.who !== 'bot' || row.lane !== 'chat') return false
    if (row.activationId === activationId) return true
    const item = botItem(store, botId, check.item)
    if (!item?.ownerAsk || item.state === 'dropped') return false
    const text = replyPromises(row.text, MAX_BOT_ITEM_TEXT_CHARS)[check.index]?.text
    if (!text || !guardMemoryText(text).ok) return false
    shown.push({ item: item.id, seq: row.seq, text: store.hideSecrets(botId, text) })
    check.carried = activationId
    return true
  })
  if (shown.length || keep.length !== pending.length) keepPromiseChecks(store, botId, keep)
  return shown
}

/** How far the bot's replies were read for promises: the journal seq of the last one read. */
export const PROMISES_READ_KEY = 'promises_read'
/** Replies read in one pass; a longer backlog (a daemon that was down) is read on the next. */
const PROMISE_REPLIES_PER_PASS = 50

/**
 * After a chat reply is posted (and before a chat turn reads the list): each reply since the last read is read for what it
 * says the bot will still do (`replyPromises`). A promise no open item names becomes an item marked as from that reply
 * (`by: 'promise'`, the reply as its source), which the next chat turn is told of with the other changes made outside
 * its conversation, to reword, merge or drop. No model is called, and nothing is posted, so a check never starts another.
 * A turn that handed work off speaks of that work: what it handed (`namedBy`, its title and request, and notes) names a
 * promise as an item would, so the hand-off's own item (`linkHandoffs`) is not listed twice. An item the reply's own
 * turn saved is the bot's wording of what it promised, and names it with a word in common. An item closed after the
 * reply (done, or dropped by the owner) still names it: a late read never reopens it. A pass's items and its read mark
 * move in one transaction, so a crash re-reads its replies or none of them. A
 * promise the guard refuses (it reads like a secret or an instruction) or a full list skips is not retried: the mark
 * moves on, so one bad reply never holds up the ones after it. The first pass starts at `activationId`'s turn (or the
 * end of the journal), so replies from before this check existed are never read.
 */
export function trackReplyPromises(store: BotMemoryStore, botId: string, input: {
  activationId?: string
  /** The line `activationId`'s turn said before its last tools, when it is the turn's reply: what it was doing then, those did. */
  said?: string
  isIntroduction?: (activationId: string) => boolean
  namedBy?: (activationId: string) => string[]
} = {}): number {
  let read = store.getState<number>(botId, PROMISES_READ_KEY)
  if (read === undefined) {
    const first = input.activationId ? store.db.statement('SELECT MIN(seq) AS seq FROM bot_journal WHERE bot_id = ? AND activation_id = ?').get(botId, input.activationId)?.seq : undefined
    const start = typeof first === 'number' ? first - 1 : Number(store.db.statement('SELECT MAX(seq) AS seq FROM bot_journal WHERE bot_id = ?').get(botId)?.seq ?? 0)
    store.write(() => store.setState(botId, PROMISES_READ_KEY, start))
    read = start
  }
  // A dispatch's reply (`bm_<activation>_d<n>`), by its words as posted, also one that carries a permission card (`ask`):
  // not a question's bubble, a service line, or the cards a journal row carries after the words.
  type Reply = { seq: number; at: string; activationId: string | null; id: string; text: string }
  const posted = `SELECT j.seq AS seq, j.at AS at, j.activation_id AS activationId, m.id AS id, m.text AS text FROM bot_journal j JOIN bot_messages m ON m.id = substr(j.source_key, 4)
    WHERE j.bot_id = ? AND j.kind IN ('bot_msg', 'ask') AND j.who = 'bot' AND j.lane = 'chat' AND j.redacted_at IS NULL`
  const rows = store.db.statement(`${posted} AND j.seq > ? AND j.source_key GLOB 'bm:bm_*_d[0-9]*' ORDER BY j.seq LIMIT ?`).all(botId, read, PROMISE_REPLIES_PER_PASS) as Reply[]
  // Wherever the read mark is: a turn beside this one may have moved it on since the line was said.
  const line = input.said ? store.db.statement(`${posted} AND j.source_key = ?`).all(botId, `bm:${input.said}`) as Reply[] : []
  // The glob also takes a question's bubble of a turn whose id has "_d<digit>" in it: only a reply's id ends in one.
  const replies = [...line, ...rows.filter((row) => /_d\d+$/.test(row.id))]
  const last = rows.length < PROMISE_REPLIES_PER_PASS
    ? Number(store.db.statement('SELECT MAX(seq) AS seq FROM bot_journal WHERE bot_id = ?').get(botId)?.seq ?? read)
    : rows[rows.length - 1]!.seq
  let added = 0
  store.write(() => {
    // Read again inside the write: another pass may have read these replies meanwhile.
    if ((store.getState<number>(botId, PROMISES_READ_KEY) ?? 0) !== read) return
    for (const reply of replies) {
      const promises = replyPromises(reply.text, MAX_BOT_ITEM_TEXT_CHARS)
      // Check the original turn even when a later chat is catching up after a crash.
      if (!promises.length || (reply.activationId && input.isIntroduction?.(reply.activationId))) continue
      const handed = reply.activationId ? input.namedBy?.(reply.activationId) ?? [] : []
      for (const [index, promise] of promises.entries()) {
        if (promise.started && reply.id === input.said) continue
        // Open items, and those closed since the reply; a closed item's note tracks nothing.
        const items = botItems(store, botId).filter((item) => !item.closedAt || item.closedAt > reply.at)
        const ownTurn = (item: BotItem) => !item.closedAt && Boolean(reply.activationId) && item.activationId === reply.activationId
        // Each piece of work the promise holds needs a name of its own; two items may name its two pieces.
        const words = (item: BotItem) => item.closedAt ? item.text : `${item.text} ${item.note ?? ''}`
        const parts = promiseParts(promise.text)
        const named = (part: string) => items.some((item) => namesPromise(words(item), part, ownTurn(item))) ||
          handed.some((text) => namesPromise(text, part))
        if (parts.every(named)) {
          // Only compare against requests saved from this chat turn. Titles in a different turn aren't a link.
          if (!reply.activationId) continue
          const sources = new Set(store.db.statement("SELECT seq FROM bot_journal WHERE bot_id = ? AND activation_id = ? AND kind = 'owner_msg' AND redacted_at IS NULL")
            .all(botId, reply.activationId).map((row) => row.seq))
          const sameTurn = items.filter((item) => item.ownerAsk && item.source !== undefined && sources.has(item.source))
          for (const part of parts) {
            const match = sameTurn.find((item) => namesPromise(words(item), part, ownTurn(item)))
            if (!match) continue
            const wanted = [...workWords(part)]
            const covers = (text: string) => {
              const have = workWords(text)
              return wanted.every((word) => have.has(word))
            }
            if (handed.some(covers) || items.some((item) => covers(words(item)))) continue
            const pending = store.getState<PromiseCheck[]>(botId, PROMISE_CHECKS) ?? []
            store.setState(botId, PROMISE_CHECKS, [...pending, { seq: reply.seq, index, item: match.id }])
            break
          }
          continue
        }
        const result = saveBotItem(store, botId, { text: promise.text, state: promise.started ? 'building' : 'todo', source: reply.seq, lane: 'run', by: 'promise' })
        if ('item' in result && result.added) added++
      }
    }
    if (last > read!) store.setState(botId, PROMISES_READ_KEY, last)
  })
  return added
}
