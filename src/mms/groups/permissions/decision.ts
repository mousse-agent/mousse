import type { Approval, Decision, Next, PolicyRequest, PolicyState, Right } from './policyTypes'
import {
  audience,
  botById,
  grantFor,
  holdsRight,
  listed,
  member,
  operators,
  resolveOrigin,
  unique
} from './provenance'

export type * from './policyTypes'
export { canAskGroupBot, deriveItem, holdsRight } from './provenance'

const refused = (): Decision => ({ do: 'refuse', code: 'refused' })
const otherReader = (): Decision => ({ do: 'refuse', code: 'other_reader_not_allowed' })
const hold = (): Decision => ({ do: 'hold' })

function answerRight(state: PolicyState, bot: string, kind: 'answer' | 'private_answers') {
  const ability = unique(state.abilities, (a) => a.bot === bot && a.kind === kind)
  return ability && grantFor(state, bot, ability.id)?.right
}

/** Called before a read, a model call, an effect and publication. 'new private' is a
 * routing instruction: discard public output and establish that audience first. */
export function decide(state: PolicyState, request: PolicyRequest, next: Next): Decision {
  if (state.current !== true || !member(state, state.groupOwner)) return hold()
  const { slip, steps } = request
  if (request.verified !== true || !slip.id || !slip.question || slip.group !== state.group)
    return refused()
  const place = unique(state.places, (p) => p.id === slip.place)
  const bot = botById(state, slip.bot)
  if (!place || !bot || bot.paused !== false || !place.bots.includes(bot.id)) return refused()
  const present = audience(state, place)
  if (!present) return hold()
  if (!present.includes(slip.asker)) return refused()
  if (request.audienceVersion !== place.version) return { do: 'refuse', code: 'readers_changed' }
  if (steps.length) return refused()
  const drafting = request.session === 'draft'
  if (drafting || next.do === 'draft') {
    const notes = answerRight(state, bot.id, 'private_answers')
    if (!bot.owner || !notes || !holdsRight(state, notes, slip.asker)) return refused()
    if (next.do === 'draft' && (drafting || next.question !== slip.question)) return refused()
    if (drafting && next.do !== 'memory' && next.do !== 'send' && next.do !== 'read')
      return refused()
    if (next.do === 'memory' && (next.source !== 'personal' || next.owner !== bot.owner))
      return refused()
  } else if (request.session !== 'group' || next.do === 'memory') return refused()
  if (next.do === 'send' && !next.content) return refused()
  const actors = [slip.asker]
  const answer = answerRight(state, bot.id, 'answer')
  if (!answer || !holdsRight(state, answer, slip.asker)) return refused()
  const sources: Right[] = []
  const items = next.do === 'read' ? [...request.read, next.item] : request.read
  for (const item of items) {
    if (
      item.group !== state.group ||
      (item.place !== undefined && item.place !== place.id) ||
      !listed(state, item.readers, slip.asker)
    )
      return refused()
    for (const origin of item.from) {
      const right = resolveOrigin(state, origin)
      if (!right) return refused()
      sources.push(right)
    }
  }
  if (next.do === 'read' && drafting && next.item.place !== place.id) return refused()
  if (next.do === 'use') {
    const grant = grantFor(state, bot.id, next.ability)
    if (
      !grant ||
      grant.spec.kind !== 'read' ||
      !next.input ||
      !next.resource ||
      !grant.right.scope.includes(next.resource)
    )
      return refused()
    sources.push(grant.right)
  } else if (!['read', 'send', 'draft', 'memory'].includes(next.do)) return refused()
  if (sources.some((right) => actors.some((stay) => !holdsRight(state, right, stay))))
    return refused()
  const restricted =
    sources.some((r) => !r.to.includes('everyone')) ||
    items.some((item) => item.readers !== 'everyone' && item.place !== place.id)
  const move = place.kind !== 'private' && restricted
  const people = operators(state, bot)
  if (!people) return hold()
  const readers = move ? [...new Set([slip.asker, ...people])] : present
  if (
    readers.some(
      (stay) =>
        items.some((item) => !listed(state, item.readers, stay)) ||
        sources.some((right) => stay !== state.groupOwner && !holdsRight(state, right, stay))
    )
  )
    return otherReader()
  if (next.do === 'memory' || next.do === 'draft') {
    if (!bot.owner) return refused()
    return {
      do: 'go',
      place: move ? 'new private' : place.id,
      readers: [bot.owner],
      botIds: [bot.id]
    }
  }
  if (drafting && next.do === 'send') {
    if (!bot.owner) return refused()
    const solo =
      place.kind === 'private' &&
      readers.length === 1 &&
      readers[0] === bot.owner &&
      place.bots.length === 1
    if (!solo) {
      const ok = next.approval
      if (
        move ||
        !ok ||
        !accepts(state, request, ok, bot.owner, readers, place.bots, next.content)
      ) {
        return { do: 'ask', approver: bot.owner, what: 'answer' }
      }
      if (ok.mode === 'today')
        return { do: 'go', place: place.id, readers, botIds: [...place.bots], quote: ok.question }
    }
  }
  return {
    do: 'go',
    place: move ? 'new private' : place.id,
    readers,
    botIds: move ? [bot.id] : [...place.bots]
  }
}

function sameSet(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && new Set(a).size === a.length && a.every((id) => b.includes(id))
}

function accepts(
  state: PolicyState,
  request: PolicyRequest,
  ok: Approval,
  owner: string,
  readers: string[],
  bots: readonly string[],
  content: string
) {
  const { slip } = request
  if (
    ok.active !== true ||
    ok.by !== owner ||
    ok.group !== state.group ||
    ok.bot !== slip.bot ||
    ok.question !== slip.question ||
    ok.content !== content ||
    ok.place !== slip.place ||
    ok.rightsVersion !== state.rightsVersion ||
    ok.sourceVersion !== state.sourceVersion ||
    !Number.isSafeInteger(state.now) ||
    !Number.isSafeInteger(ok.issued) ||
    !Number.isSafeInteger(ok.expires) ||
    ok.issued > state.now ||
    state.now >= ok.expires ||
    ok.expires - ok.issued > 86_400_000
  )
    return false
  if (ok.mode === 'today') return sameSet(readers, ok.readers) && sameSet(bots, ok.bots)
  return (
    ok.mode === 'once' &&
    ok.request === slip.id &&
    readers.every((id) => ok.readers.includes(id)) &&
    bots.every((id) => ok.bots.includes(id))
  )
}

/** A private result is never an asker-facing reason or timing signal. */
export function draftNotice(
  result: 'rejected' | 'away' | 'not_found' | 'too_long' | 'failed' | 'others_source',
  now: number,
  expires: number
) {
  return result === 'rejected' || now >= expires ? 'no_answer' : 'waiting_for_owner'
}

export function canSeeActivity(state: PolicyState, botId: string, stay: string): boolean {
  const bot = botById(state, botId)
  return (
    state.current === true &&
    !!member(state, stay) &&
    !!bot &&
    (bot.owner ?? state.groupOwner) === stay
  )
}

type Change = {
  by: string
  via: 'app' | 'bot' | 'command' | 'automation'
  signedPress: boolean
  what: 'roles' | 'rights' | 'approval'
  bot?: string
}

export function canChangePolicy(state: PolicyState, change: Change): boolean {
  const actor = member(state, change.by)
  if (state.current !== true || !actor || change.via !== 'app' || change.signedPress !== true)
    return false
  const admin = actor.stay === state.groupOwner || actor.admin === true
  if (change.what === 'roles') return admin
  const bot = change.bot && botById(state, change.bot)
  if (!bot) return false
  if (change.what === 'approval') return bot.owner === actor.stay && bot.paused === false
  return change.what === 'rights' && (bot.owner !== undefined ? bot.owner === actor.stay : admin)
}
