import { createHash } from 'node:crypto'
import { BOT_ITEM_CLOSED, MAX_BOT_ITEM_NOTE_CHARS, parseJournalRef, type BotItem } from '../../../shared/bots/personal/items'
import type { BotMemoryStore } from './BotMemoryStore'
import { guardMemoryText } from './guard'
import type { ReviewOffer } from './itemReviews'
import type { BotItemSave } from './items'

const kinds = ['reliesOn', 'found'] as const
type Kind = typeof kinds[number]
export type EvidenceRefs = Partial<Record<Kind, string>>
export interface ItemEvidence {
  ask: string
  attempt?: string
  outside: boolean
  reliesOn?: unknown
  found?: unknown
}

interface Claim {
  op: Kind
  text: string
  source: number
  supersedes?: number
  external: boolean
}

type Prepared = { error: string } | { replay: EvidenceRefs } | { claims: Claim[]; commit: (item: BotItem) => EvidenceRefs }

/** Called inside the item transaction. A journal ref pins the version of a complete source. */
export function prepareEvidence(store: BotMemoryStore, botId: string, item: BotItem, input: BotItemSave, evidence: ItemEvidence): Prepared {
  const { ask, attempt } = evidence
  if (!input.activationId || item.ownerAsk !== ask)
    return { error: 'Only the current assignment of an open ask can record evidence.' }
  const claims: Claim[] = []
  for (const op of kinds) {
    const raw = evidence[op]
    if (raw === undefined) continue
    const value = raw as Record<string, unknown>
    if (!value || typeof value.claim !== 'string' || typeof value.source !== 'string')
      return { error: `Give ${op} a claim and a source like j123.` }
    const text = value.claim.replace(/\s+/g, ' ').trim()
    if (!text || text.length > MAX_BOT_ITEM_NOTE_CHARS || store.hideSecrets(botId, value.claim) !== value.claim || !guardMemoryText(text).ok)
      return { error: `Use a short factual claim without secrets or instructions (up to ${MAX_BOT_ITEM_NOTE_CHARS} characters).` }
    const source = parseJournalRef(value.source)
    const row = source && store.journalRow(botId, source)
    if (!row || row.redactedAt || !row.text.trim() || row.json?.partial || row.json?.cut ||
      (!['owner_msg', 'bot_msg', 'run_report', 'tool_result', 'answer'].includes(row.kind) && !row.sourceKey.startsWith('evidence:')))
      return { error: 'Evidence needs a complete, available source in your history.' }
    const supersedes = typeof value.supersedes === 'string' ? parseJournalRef(value.supersedes) : undefined
    if (value.supersedes !== undefined) {
      const old = supersedes && store.journalRow(botId, supersedes)
      if (!old || old.redactedAt || old.json?.v !== 1 || old.json.item !== item.id || old.json.op !== op || old.json.ask !== ask)
        return { error: 'Supersede only an earlier claim of the same kind on this item.' }
    }
    claims.push({ op, text, source: row.seq, supersedes, external: evidence.outside || row.external || row.kind === 'tool_result' || row.sourceKey.startsWith('bm:bm_botmsg_') })
  }
  if (!claims.length) return { error: 'No evidence supplied.' }

  // MCP can mint a new call id on retry. Use the assignment and claims, independent of the current item revision.
  const keyOf = ({ op, text, source, supersedes }: Claim) => {
    const key = createHash('sha256').update(JSON.stringify([input.activationId, item.id, ask, attempt, op, text, source, supersedes])).digest('hex')
    return `evidence:${key}:${op}`
  }
  const replay: EvidenceRefs = {}
  for (const claim of claims) {
    const prior = store.db.statement('SELECT seq, redacted_at FROM bot_journal WHERE bot_id = ? AND source_key = ?').get(botId, keyOf(claim))
    if (prior?.redacted_at) return { error: 'This evidence was removed.' }
    if (prior) replay[claim.op] = `j${prior.seq}`
  }
  if (Object.keys(replay).length) {
    if (Object.keys(replay).length !== claims.length) return { error: 'Save only the new evidence. The other claim is already recorded.' }
    return { replay }
  }
  if (BOT_ITEM_CLOSED.has(item.state)) return { error: 'This ask has already ended.' }
  for (const claim of claims) {
    if (claim.supersedes && store.db.statement("SELECT 1 FROM bot_journal WHERE bot_id = ? AND kind = 'notice' AND json_extract(json, '$.supersedes') = ? AND redacted_at IS NULL").get(botId, claim.supersedes))
      return { error: 'This claim has already been superseded.' }
  }

  return { claims, commit: ({ id, rev }) => {
    const refs: EvidenceRefs = {}
    for (const claim of claims) {
      const { op, text, source, supersedes, external } = claim
      const seq = store.appendInTx(store.db, {
        botId, lane: input.lane, activationId: input.activationId, kind: 'notice', who: 'bot', external,
        text, sourceKey: keyOf(claim), json: { op, item: id, rev, ask, attempt, audience: 'owner', itemSource: item.source, source, supersedes }
      })
      if (!seq) throw new Error('Duplicate evidence during item save')
      refs[op] = `j${seq}`
      if (op === 'found') {
        if (supersedes) {
          // Keep prior recipients open until the new decision commits. Do not send the correction to them yet.
          const prior = store.db.statement(`SELECT key, json_extract(value, '$.rev') AS rev FROM bot_memory_state
            WHERE bot_id = ? AND key GLOB ? AND json_extract(value, '$.v') = 1`).all(botId, `review:${supersedes}:i*`)
          for (const row of prior) {
            const target = String(row.key).split(':')[2]
            if (target && target !== id) store.setState(botId, `review:${seq}:${target}`, { v: 1, rev: row.rev, status: 'matching' })
          }
          store.db.statement(`DELETE FROM bot_memory_state WHERE bot_id = ? AND key GLOB ?
            AND json_extract(value, '$.status') IN ('pending', 'matching')`).run(botId, `review:${supersedes}:*`)
        }
        store.setState(botId, `review:${seq}:${id}`, { v: 1, rev, status: 'pending' })
      }
    }
    return refs
  } }
}

/** The claim that stands in for `seq` now, when a newer one replaced it. */
function replacementOf(store: BotMemoryStore, botId: string, seq: number): number | undefined {
  const newer = store.db.statement(`SELECT seq FROM bot_journal WHERE bot_id = ? AND kind = 'notice' AND source_key GLOB 'evidence:*'
    AND json_extract(json, '$.supersedes') = ? AND redacted_at IS NULL AND seq > ?`).get(botId, seq, seq)?.seq
  return newer === undefined ? undefined : replacementOf(store, botId, Number(newer)) ?? Number(newer)
}

/**
 * What on record keeps a saved ask from being done, for the bot to read; undefined when nothing does. Only what was tied
 * to this ask counts: a finding it was given and nobody rechecked (`reviews` records what the closing turn read), or a claim of
 * its current attempt that cites a replaced claim or relies on a source that is gone. Whether the result is right stays
 * the bot's to judge, and a finding nobody connected to the ask holds nothing. `adding`: claims the same save records.
 * `matching`: another item's decision has to come first, so this ask's own work cannot clear it.
 */
export function completionHold(store: BotMemoryStore, botId: string, item: BotItem, reviews: ReadonlyArray<Pick<ReviewOffer, 'key' | 'read' | 'revision' | 'attempt'>> | undefined, adding: readonly Claim[]): { reason: string; matching?: true } | undefined {
  const attempt = store.db.statement(`SELECT request_key FROM bot_owner_ask_launches WHERE ask_id = ? AND state <> 'refused'
    AND json_extract(payload_json, '$."$op"') IS NULL ORDER BY attempt DESC LIMIT 1`).get(item.ownerAsk!)?.request_key
  for (const { key, status } of store.db.statement(`SELECT key, json_extract(value, '$.status') AS status FROM bot_memory_state WHERE bot_id = ? AND key GLOB ? AND json_extract(value, '$.status') IN ('pending', 'matching')
    AND json_extract(value, '$.v') = 1`).all(botId, `review:*:${item.id}`)) {
    const finding = store.journalRow(botId, Number(String(key).split(':')[1]))
    if (!finding || finding.redactedAt || finding.json?.item === item.id) continue
    if (status === 'matching') return { reason: `a correction is awaiting review on ${finding.json?.item}`, matching: true }
    if (!reviews?.some((offer) => offer.read && offer.key === key && offer.revision === item.rev && offer.attempt === attempt))
      return { reason: `recheck it against j${finding.seq} first (memory_read)` }
  }
  const saved = store.db.statement(`SELECT seq, json FROM bot_journal WHERE bot_id = ? AND kind = 'notice' AND source_key GLOB 'evidence:*'
    AND redacted_at IS NULL AND json_extract(json, '$.item') = ? AND json_extract(json, '$.ask') = ?`).all(botId, item.id, item.ownerAsk!)
    .map((row) => ({ ...JSON.parse(String(row.json)) as Omit<Claim, 'seq'> & { v?: number; attempt?: string }, seq: Number(row.seq) }))
    .filter((claim) => claim.v === 1 && (claim.attempt === undefined || claim.attempt === attempt))
  const replaced = new Set([...saved, ...adding].map((claim) => claim.supersedes))
  for (const claim of [...saved.filter(({ seq }) => !replaced.has(seq)), ...adding]) {
    const name = 'seq' in claim ? `j${claim.seq}` : `the new ${claim.op}`
    // A move leaves a claim whose source it could not bring with none.
    const source = claim.source > 0 ? store.journalRow(botId, claim.source) : undefined
    if (!source || source.redactedAt) {
      if (claim.op === 'reliesOn') return { reason: `${name} relies on a source that is gone. Record what it relies on now (reliesOn, supersedes)` }
      continue
    }
    const newer = replacementOf(store, botId, claim.source)
    if (newer) return { reason: `${name} cites j${claim.source}, which j${newer} replaced. Recheck it and save the claim again (supersedes)` }
  }
  return undefined
}

/** Only references leave the list. memory_read applies the usual outside-data rules to the claim itself. */
export function evidenceFor(store: BotMemoryStore, botId: string, item: BotItem) {
  if (!item.ownerAsk) return []
  return store.db.statement(`SELECT seq, json FROM bot_journal WHERE bot_id = ? AND kind = 'notice' AND source_key GLOB 'evidence:*'
    AND redacted_at IS NULL AND json_extract(json, '$.item') = ? AND json_extract(json, '$.ask') = ?
    ORDER BY seq DESC LIMIT 12`).all(botId, item.id, item.ownerAsk).flatMap((row) => {
    const data = JSON.parse(String(row.json))
    if (data.v !== 1 || !kinds.includes(data.op)) return []
    const source = Number.isSafeInteger(data.source) && data.source > 0 && store.db.statement(
      'SELECT 1 FROM bot_journal WHERE bot_id = ? AND seq = ? AND redacted_at IS NULL'
    ).get(botId, data.source)
    const newer = source && replacementOf(store, botId, data.source)
    return [{ ref: `j${row.seq}`, kind: data.op, revision: data.rev, ...(source ? { source: `j${data.source}` } : { unverified: true }), ...(newer ? { sourceReplacedBy: `j${newer}` } : {}), ...(data.supersedes ? { supersedes: `j${data.supersedes}` } : {}) }]
  })
}
