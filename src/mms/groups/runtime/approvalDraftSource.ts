import { BOT_MEMORY_CAPS, MAX_BOT_MEMORY_TEXT_CHARS } from '../../../shared/bots/personal/memory'
import type { BotMemoryStore } from '../../bots/memory/BotMemoryStore'
import { guardMemoryText } from '../../bots/memory/guard'
import { DomainRpcError } from '../../protocol/domainRegistry'

/** Supplied only by the authenticated owner verifier, never by the asker or model.
 * Verify the explicit holder, current stay, local binding and request on every call.
 * The lifetime covers that binding and login, including while the model runs. */
export type ApprovalDraftGrant = {
  profileId: string
  groupId: string
  ownerId: string
  botId: string
  localBotId: string
  requestId: string
  sourceVersion: string
  question: string
  askerId: string
  ability: 'private_answers'
  lifetime: AbortSignal
}

type Memory = Pick<BotMemoryStore, 'active' | 'current' | 'hideSecrets'>
type Pin = { id: string; version: number; text: string; learnedAt: string }
const keys = [
  'profileId', 'groupId', 'ownerId', 'botId', 'localBotId', 'requestId', 'sourceVersion', 'askerId'
] as const

function unavailable(): never {
  throw new DomainRpcError('cannot_check', 'Private draft source unavailable')
}

function terms(text: string) {
  return new Set(text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu))
}

// active() masks known secrets and is capped by the memory store on save. Its
// "you said" label includes chat, so require the actual provenance from current().
function current(memory: Memory, bot: string, pin: Pin) {
  const row = memory.current(bot, pin.id)
  const now = Date.now()
  return !!row && row.botId === bot && row.id === pin.id && row.version === pin.version &&
    row.learnedAt === pin.learnedAt && Date.parse(row.learnedAt) <= now &&
    row.status === 'active' && row.kind === 'owner' && row.writtenIn === 'owner_ui' &&
    row.secret === null && row.text === pin.text &&
    (row.validFrom === null || Date.parse(row.validFrom) <= now) &&
    (row.expiresAt === null || Date.parse(row.expiresAt) > now) &&
    guardMemoryText(pin.text).ok && memory.hideSecrets(bot, pin.text) === pin.text
}

function select(memory: Memory, bot: string, question: string) {
  const query = [...terms(question)].filter(word =>
    !/^(?:a|an|and|are|can|do|for|how|is|me|my|of|on|the|to|what|when|where|which|who|why|you|your)$/.test(word)
  ).slice(0, 16)
  const pins: Pin[] = []
  if (!query.length) return pins
  const candidates: { pin: Pin; score: number }[] = []
  let count = 0
  for (const entry of memory.active(bot)) {
    if (entry.kind !== 'owner') continue
    if (++count > BOT_MEMORY_CAPS.owner) unavailable()
    const { text, version, id, learnedAt } = entry
    if (entry.secret || entry.status !== 'active' || !text?.trim() ||
        text.length > MAX_BOT_MEMORY_TEXT_CHARS || !/^m[1-9]\d*$/.test(id) ||
        !Number.isSafeInteger(version) || version < 1) continue
    const words = terms(text)
    const score = query.filter(word => words.has(word)).length
    if (score) candidates.push({ pin: { id, version, text, learnedAt }, score })
  }
  for (const { pin } of candidates.sort((a, b) => b.score - a.score)) {
    if (current(memory, bot, pin)) pins.push(pin)
    if (pins.length === 3) break
  }
  return pins
}

/** Profile-local memory only. No journal, Group notes, history, packs or file access.
 * Skip generation for empty notes. Recheck before use and before accepting a draft. */
export function approvalDraftSource(
  profileId: string,
  memory: Memory,
  verify: (signal: AbortSignal) => Promise<ApprovalDraftGrant | undefined>
) {
  async function authorize(signal: AbortSignal) {
    if (signal.aborted) unavailable()
    let cancel!: () => void
    const stopped = new Promise<undefined>(resolve => { cancel = () => resolve(undefined) })
    signal.addEventListener('abort', cancel, { once: true })
    let result: ApprovalDraftGrant | undefined
    try {
      result = await Promise.race([verify(signal), stopped])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
    const grant = result && { ...result }
    if (!grant || signal.aborted || grant.profileId !== profileId ||
        grant.ability !== 'private_answers' || !(grant.lifetime instanceof AbortSignal) ||
        grant.lifetime.aborted || keys.some(k => typeof grant[k] !== 'string' ||
          !grant[k].trim() || grant[k].length > 256 || /[\p{Cc}\p{Cs}]/u.test(grant[k])) ||
        typeof grant.question !== 'string' || !grant.question.trim() || grant.question.length > 16384)
      unavailable()
    return grant
  }

  return async (signal: AbortSignal) => {
    try {
      const grant = await authorize(signal)
      const live = AbortSignal.any([signal, grant.lifetime])
      if (live.aborted) unavailable()
      const pins = select(memory, grant.localBotId, grant.question)
      let valid = true
      function still(): boolean {
        try {
          valid = valid && !live.aborted && pins.every(pin => current(memory, grant.localBotId, pin))
        } catch {
          valid = false
        }
        return valid
      }
      async function recheck() {
        try {
          if (!valid) unavailable()
          const fresh = await authorize(live)
          if (fresh.lifetime !== grant.lifetime || fresh.question !== grant.question ||
              keys.some(k => fresh[k] !== grant[k]) || !still()) unavailable()
        } catch {
          valid = false
          unavailable()
        }
      }
      await recheck()
      if (!still()) unavailable()
      return { notes: Object.freeze(pins.map(pin => pin.text)), still, recheck,
        question: grant.question, localBotId: grant.localBotId, lifetime: live }
    } catch {
      unavailable()
    }
  }
}
