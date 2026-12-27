import { createHash } from 'node:crypto'
import { BOT_ITEM_CLOSED, MAX_BOT_ITEM_NOTE_CHARS, parseJournalRef, type BotItem } from '../../../shared/bots/personal/items'
import type { BotMemoryStore } from './BotMemoryStore'
import { guardMemoryText } from './guard'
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

type Prepared = { error: string } | { replay: EvidenceRefs } | { commit: (item: BotItem) => EvidenceRefs }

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

  return { commit: ({ id, rev }) => {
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
        if (supersedes) store.db.statement("DELETE FROM bot_memory_state WHERE bot_id = ? AND key GLOB ? AND json_extract(value, '$.status') = 'pending'").run(botId, `review:${supersedes}:*`)
        store.setState(botId, `review:${seq}:${id}`, { v: 1, rev, status: 'pending' })
      }
    }
    return refs
  } }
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
    return [{ ref: `j${row.seq}`, kind: data.op, revision: data.rev, ...(source ? { source: `j${data.source}` } : { unverified: true }), ...(data.supersedes ? { supersedes: `j${data.supersedes}` } : {}) }]
  })
}
