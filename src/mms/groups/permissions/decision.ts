import type { Decision, Next, PolicyRequest, PolicyState, Right } from './policyTypes'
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
  if (steps.length || request.session !== 'group') return refused()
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
  } else if (next.do !== 'read' && next.do !== 'send') return refused()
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
  return {
    do: 'go',
    place: move ? 'new private' : place.id,
    readers,
    botIds: move ? [bot.id] : [...place.bots]
  }
}
