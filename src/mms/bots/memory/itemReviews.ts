import { parseItemRef, parseJournalRef, type BotItem } from '../../../shared/bots/personal/items'
import { workWords } from '../../../shared/bots/personal/promises'
import type { BotMemoryStore } from './BotMemoryStore'
import { botItem, botItems } from './items'

/**
 * Which other asks a finding may change (docs/plans/bot-persistent-workers.md, "Connect work even when nobody linked
 * it"). Mousse only offers candidates and keeps the decision: what is related is the model's to judge. Every row is in
 * `bot_memory_state`, as references and versions, so a forget or a wipe takes it along:
 *
 * - `review:<finding>:<its own item>` is written with the finding, `pending` until its owning ask says what it affects,
 *   then `consumed` with the `targets` it named.
 * - `review:<finding>:<target>` is `pending` from that same transaction on, for the version of the target it named,
 *   until the turn that receives it commits. A correction keeps earlier targets in 'matching' only until the new
 *   decision. They receive nothing unless that decision names them again.
 */

export const MAX_REVIEW_TARGETS = 12
const CANDIDATES = 10
/** Places kept for items with nothing in common on record, so that a list of similar wording never hides them. */
const UNMATCHED = 3

interface Review { v: number; rev: number; status: 'pending' | 'matching' | 'consumed'; targets?: string[] }
interface Claim { seq: number; text: string; op: string; item: string; ask: string; source: number; supersedes?: number }

export interface RelatedItem {
  /** The item and the version shown: what a decision names. */
  item: string
  state: BotItem['state']
  text: string
  /** What connects it on record. Similar words and recency are said as such: they connect nothing. */
  why: string[]
  claims?: string[]
}

const versionRef = (item: Pick<BotItem, 'id' | 'rev'>) => `${item.id}@${item.rev}`

/** Every claim still in the journal, oldest first. */
function claimsOf(store: BotMemoryStore, botId: string): Claim[] {
  return store.db.statement(`SELECT seq, text, json FROM bot_journal WHERE bot_id = ? AND kind = 'notice' AND source_key GLOB 'evidence:*'
    AND redacted_at IS NULL ORDER BY seq`).all(botId).flatMap((row) => {
    const data = JSON.parse(String(row.json ?? '{}')) as Omit<Claim, 'seq' | 'text'> & { v?: number; audience?: string }
    return data.v === 1 && data.audience === 'owner' ? [{ ...data, seq: Number(row.seq), text: String(row.text) }] : []
  })
}

/** Why an item can't be given a review, in words that follow its ref; undefined when it can. A finished one can: it stays closed. */
function notReviewable(store: BotMemoryStore, botId: string, item: BotItem): string | undefined {
  const ask = item.ownerAsk
  if (!ask || !store.db.statement('SELECT 1 FROM bot_owner_asks WHERE bot_id = ? AND ask_id = ? AND item_id = ?').get(botId, ask, item.id)) return 'is not a saved ask'
  if (item.state === 'dropped') return 'was dropped'
  const launches = store.db.statement(`SELECT json_extract(payload_json, '$."$op"') AS op, json_extract(payload_json, '$.to') AS heir, state, work_id
    FROM bot_owner_ask_launches WHERE ask_id = ? AND state <> 'refused' ORDER BY attempt DESC`).all(ask)
  const handed = launches.find((row) => row.op === 'handoff' && row.state === 'launched')
  if (handed && handed.heir !== botId) return 'is with another bot'
  const latest = launches.find((row) => row.op !== 'handoff')
  if (!latest || item.state === 'done') return undefined
  const stopped = latest.work_id
    ? store.db.statement("SELECT 1 FROM bot_activations WHERE id = ? AND status = 'cancelled' AND end_reason IN ('stopped', 'thread_trashed')").get(String(latest.work_id))
    // Its cause is not kept with a job: one a restart cut off counts as stopped until it is carried on.
    : store.db.statement('SELECT state FROM bot_jobs WHERE bot_id = ? AND owner_ask_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(botId, ask)?.state === 'stopped'
  return stopped ? 'was stopped' : undefined
}

/** The address a claim's source was read from, when a tool call names one: two workers read one page in rows of their own. */
function pageOf(store: BotMemoryStore, botId: string, seq: number): string | undefined {
  const key = store.db.statement("SELECT source_key FROM bot_journal WHERE bot_id = ? AND seq = ? AND kind = 'tool_result'").get(botId, seq)?.source_key
  if (typeof key !== 'string' || !key.endsWith(':result')) return undefined
  const url = store.db.statement("SELECT json_extract(json, '$.input.url') AS url FROM bot_journal WHERE bot_id = ? AND source_key = ? AND kind = 'tool_call' AND redacted_at IS NULL")
    .get(botId, key.slice(0, -':result'.length))?.url
  return typeof url === 'string' ? url : undefined
}

/**
 * Other asks of this bot that may bear on `id`, or that it may bear on: the ones its records connect first, then similar
 * wording, then the latest changed whatever their words. No claim's text is returned, only its ref.
 */
export function relatedItems(store: BotMemoryStore, botId: string, id: string): { items: RelatedItem[]; more: number } {
  const all = botItems(store, botId)
  const origin = all.find((item) => item.id === id)
  if (!origin) return { items: [], more: 0 }
  const claims = claimsOf(store, botId)
  const replaced = new Set(claims.map((claim) => claim.supersedes))
  const byItem = new Map<string, Claim[]>()
  for (const claim of claims) byItem.set(claim.item, [...(byItem.get(claim.item) ?? []), claim])
  const current = (item: BotItem) => (byItem.get(item.id) ?? []).filter((claim) => claim.ask === item.ownerAsk && !replaced.has(claim.seq))
  const own = byItem.get(id) ?? []
  const ownRefs = new Set(own.map((claim) => claim.seq))
  const ownCurrent = current(origin)
  const ownPages = new Set(ownCurrent.flatMap((claim) => pageOf(store, botId, claim.source) ?? []))
  const wordsOf = (item: BotItem) => workWords([item.text, ...current(item).map((claim) => claim.text)].join('\n'))
  const words = wordsOf(origin)
  // Items that were given a finding this ask has since replaced: they may rest on what was corrected.
  const earlier = new Set(own.filter((claim) => replaced.has(claim.seq))
    .flatMap((claim) => store.getState<Review>(botId, `review:${claim.seq}:${id}`)?.targets ?? []).map((target) => target.split('@')[0]))

  const ranked = all.filter((item) => item.id !== id && item.ownerAsk && item.state !== 'dropped').map((item) => {
    const theirs = current(item)
    const why = new Set<string>()
    for (const claim of theirs) {
      if (ownRefs.has(claim.source)) why.add(`its j${claim.seq} cites your j${claim.source}`)
      for (const mine of ownCurrent) {
        if (mine.source === claim.seq) why.add(`your j${mine.seq} cites its j${claim.seq}`)
        else if (mine.source > 0 && mine.source === claim.source) why.add(`same source j${claim.source}`)
      }
      if (ownPages.size && ownPages.has(pageOf(store, botId, claim.source) ?? '')) why.add('read the same page')
    }
    if (earlier.has(item.id)) why.add('was given an earlier version of your finding')
    if (item.links.some((link) => origin.links.includes(link))) why.add('same link')
    let rank = why.size ? 0 : 3
    if (item.source !== undefined && item.source === origin.source) {
      why.add('same message')
      rank = Math.min(rank, 1)
    }
    if (!why.size && [...wordsOf(item)].some((word) => words.has(word))) {
      why.add('similar words only')
      rank = 2
    }
    if (!why.size) why.add('recent, no recorded link')
    return { item, why: [...why].slice(0, 3), rank, claims: theirs.slice(-3).map((claim) => `${claim.op} j${claim.seq}`) }
  }).sort((a, b) => a.rank - b.rank || b.item.rev - a.item.rev)

  const picked: typeof ranked = []
  const seen = new Set<string>()
  const take = (from: typeof ranked, upTo: number) => {
    for (const entry of from) {
      if (picked.length >= upTo) return
      if (seen.has(entry.item.id)) continue
      seen.add(entry.item.id)
      if (!notReviewable(store, botId, entry.item)) picked.push(entry)
    }
  }
  const unmatched = ranked.filter((entry) => entry.rank === 3)
  take(ranked.filter((entry) => entry.rank < 3), CANDIDATES - Math.min(UNMATCHED, unmatched.length))
  take(unmatched, CANDIDATES)
  take(ranked, CANDIDATES)
  return {
    items: picked.map(({ item, why, claims: refs }) => ({ item: versionRef(item), state: item.state, text: item.text, why, ...(refs.length ? { claims: refs } : {}) })),
    more: ranked.filter((entry) => !seen.has(entry.item.id)).length
  }
}

/**
 * What an item still has to look at: its own findings nobody has matched to other asks yet (`match`), and the findings of
 * other asks it was given (`recheck`, with the version of the item they were given for). None are given to a dropped item.
 */
export function pendingReviews(store: BotMemoryStore, botId: string, item: Pick<BotItem, 'id' | 'state'>): { match: string[]; recheck: Array<{ finding: string; from: string; for: string }> } {
  const match: string[] = []
  const recheck: Array<{ finding: string; from: string; for: string }> = []
  const rows = store.db.statement(`SELECT key, value FROM bot_memory_state WHERE bot_id = ? AND key GLOB ? AND json_extract(value, '$.status') = 'pending'
    AND json_extract(value, '$.v') = 1`).all(botId, `review:*:${item.id}`)
  for (const row of rows) {
    const seq = Number(String(row.key).split(':')[1])
    const finding = store.journalRow(botId, seq)
    if (!finding || finding.redactedAt) continue
    if (finding.json?.item === item.id) match.push(`j${seq}`)
    else if (item.state !== 'dropped') recheck.push({ finding: `j${seq}`, from: String(finding.json?.item), for: `${item.id}@${(JSON.parse(String(row.value)) as Review).rev}` })
  }
  return { match, recheck }
}

export type ReviewDecision = { finding: string; items: string[] } | { error: string }

/**
 * Settles what a finding affects, once: gives it to each named version of an item, or to none, and retires the unresolved
 * entry, in one transaction. Nothing is written unless every name still holds. The caller has checked that this turn
 * works on `ask` now. The same decision again returns the first one; it never gives the finding out a second time.
 */
export function decideReview(store: BotMemoryStore, botId: string, id: string, ask: string, input: { finding: string; items: readonly string[] }): ReviewDecision {
  const seq = /^j\d+$/.test(input.finding) ? parseJournalRef(input.finding) : undefined
  const named = new Map<string, number>()
  for (const value of input.items) {
    const match = /^(i\d+)@(\d+)$/.exec(value)
    const target = match ? parseItemRef(match[1]!) : undefined
    if (!match || !target) return { error: `Name each item with its version, like i3@7 (got ${value.slice(0, 40)}).` }
    if (named.has(target) && named.get(target) !== Number(match[2])) return { error: `${target} is named in two versions.` }
    named.set(target, Number(match[2]))
  }
  if (named.size > MAX_REVIEW_TARGETS) return { error: `Name at most ${MAX_REVIEW_TARGETS} items.` }
  const targets = [...named].map(([target, rev]) => versionRef({ id: target, rev })).sort()
  return store.write((): ReviewDecision => {
    const origin = botItem(store, botId, id)
    const finding = seq === undefined ? undefined : store.journalRow(botId, seq)
    const data = finding?.json
    if (!origin || !finding || finding.redactedAt || !finding.sourceKey.startsWith('evidence:') || data?.v !== 1
      || data.op !== 'found' || data.audience !== 'owner' || data.item !== id || data.ask !== ask)
      return { error: `${input.finding.slice(0, 40)} is not a finding of this item.` }
    const key = `review:${seq}:${id}`
    const review = store.getState<Review>(botId, key)
    if (review?.v === 1 && review.status === 'consumed') {
      const before = review.targets ?? []
      return before.join() === targets.join() ? { finding: `j${seq}`, items: before }
        : { error: `j${seq} was already settled: ${before.length ? before.join(', ') : 'it affects no other item'}.` }
    }
    const newer = store.db.statement(`SELECT seq FROM bot_journal WHERE bot_id = ? AND kind = 'notice' AND source_key GLOB 'evidence:*'
      AND json_extract(json, '$.supersedes') = ? AND redacted_at IS NULL`).get(botId, seq!)?.seq
    if (newer) return { error: `j${newer} replaced this finding. Decide on that one.` }
    if (review?.v !== 1 || review.status !== 'pending' || review.rev !== data.rev) return { error: `j${seq} has no open review.` }
    for (const [target, rev] of named) {
      if (target === id) return { error: 'Name other items: this one already has its finding.' }
      const item = botItem(store, botId, target)
      if (!item) return { error: `There is no item ${target}.` }
      const why = notReviewable(store, botId, item)
      if (why) return { error: `${target} ${why}, so it takes no review.` }
      if (item.rev !== rev) return { error: `${target} changed and is now ${versionRef(item)}. Read it again before you decide.` }
    }
    store.db.statement(`DELETE FROM bot_memory_state WHERE bot_id = ? AND key GLOB ?
      AND json_extract(value, '$.status') = 'matching'`).run(botId, `review:${seq}:*`)
    for (const [target, rev] of named) store.setState(botId, `review:${seq}:${target}`, { v: 1, rev, status: 'pending' } satisfies Review)
    store.setState(botId, key, { v: 1, rev: review.rev, status: 'consumed', targets } satisfies Review)
    return { finding: `j${seq}`, items: targets }
  })
}

/** A dispatch holds references only. A finding's text goes through memory_read, including its outside-data checks. */
export interface ReviewOffer {
  key: string
  finding: string
  item: string
  revision: number
  attempt?: string
  match: boolean
  done: boolean
  read?: true
}

/** A read counts only for the item revision and attempt the turn actually saw. */
export type ReviewRead = Pick<ReviewOffer, 'key' | 'read' | 'revision' | 'attempt'>

/** A live private worker takes its own reviews. The owner's chat gets the rest, including delivered work. */
export function reviewOffers(store: BotMemoryStore, botId: string, worker?: { ask: string; id: string }): ReviewOffer[] {
  const offers: ReviewOffer[] = []
  const target = worker && store.db.statement('SELECT item_id FROM bot_owner_asks WHERE bot_id = ? AND ask_id = ?').get(botId, worker.ask)?.item_id
  if (worker && !target) return []
  const pending = store.db.statement(`SELECT key FROM bot_memory_state WHERE bot_id = ? AND key GLOB ?
    AND json_extract(value, '$.v') = 1 AND json_extract(value, '$.status') = 'pending' ORDER BY rowid`).all(botId, target ? `review:*:${target}` : 'review:*')
  for (const row of pending) {
    const key = String(row.key)
    const parts = /^review:(\d+):(i\d+)$/.exec(key)
    if (!parts) continue
    const item = botItem(store, botId, parts[2]!)
    if (!item?.ownerAsk || (worker && worker.ask !== item.ownerAsk) || notReviewable(store, botId, item)) continue
    const attempt = store.db.statement(`SELECT request_key, work_id, state FROM bot_owner_ask_launches
      WHERE bot_id = ? AND ask_id = ? AND state <> 'refused' AND json_extract(payload_json, '$."$op"') IS NULL
      ORDER BY attempt DESC LIMIT 1`).get(botId, item.ownerAsk)
    if (attempt?.state === 'reserved' || attempt?.state === 'uncertain') continue
    if (worker) {
      if (attempt?.state !== 'launched' || attempt.work_id !== worker.id) continue
    } else if (attempt?.work_id && store.db.statement(`SELECT 1 FROM bot_activations WHERE bot_id = ? AND id = ?
      AND status NOT IN ('done', 'failed', 'cancelled')`).get(botId, String(attempt.work_id))) continue
    const finding = store.journalRow(botId, Number(parts[1]))
    if (!finding || finding.redactedAt || !finding.sourceKey.startsWith('evidence:') || finding.json?.op !== 'found'
      || finding.json.v !== 1 || finding.json.audience !== 'owner') continue
    const match = finding.json.item === item.id
    if (!match) {
      const decision = store.getState<Review>(botId, `review:${finding.seq}:${finding.json.item}`)
      const review = store.getState<Review>(botId, key)
      if (decision?.v !== 1 || decision.status !== 'consumed' || !decision.targets?.includes(`${item.id}@${review?.rev}`)) continue
    }
    offers.push({ key, finding: `j${finding.seq}`, item: item.id, revision: item.rev, match, done: item.state === 'done',
      ...(attempt ? { attempt: String(attempt.request_key) } : {}) })
    if (offers.length === MAX_REVIEW_TARGETS) break
  }
  return offers
}

export function reviewText(offers: readonly ReviewOffer[]): string {
  if (!offers.length) return ''
  return ['[Mousse] Open each finding with memory_read and check the item with item_list (state all). Check its impact within the existing request. No new permission is granted.',
    ...offers.map(({ item, revision, finding, match, done }) => match
      ? `Decide what ${finding} affects for ${item}@${revision} with item_list and item_save.`
      : `Recheck ${item}@${revision} against ${finding}.${done ? ' Already delivered. Flag material changes only, leaving the original closed.' : ''}`)].join('\n')
}

/** Called inside the transaction that ends the receiving dispatch. The origin needs its own explicit decision. */
export function consumeReviews(store: BotMemoryStore, botId: string, received: readonly ReviewOffer[], current: readonly ReviewOffer[]): void {
  for (const offer of received) {
    if (!offer.read || offer.match || !current.some((now) => now.key === offer.key && now.revision === offer.revision && now.attempt === offer.attempt)) continue
    const review = store.getState<Review>(botId, offer.key)
    if (review?.v === 1 && review.status === 'pending') store.setState(botId, offer.key, { ...review, status: 'consumed' })
  }
}
