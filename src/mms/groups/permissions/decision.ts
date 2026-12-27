import type {
  Approval,
  Decision,
  Next,
  Step,
  PolicyRequest,
  PolicyState,
  Right
} from './policyTypes'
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
  if (steps.length && (request.session === 'draft' || next.do === 'draft')) return refused()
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
  const steering = new Set<string>()
  const actors = new Set([slip.asker])
  const seen = new Set([slip.id])
  let previous = slip.id
  for (const step of steps) {
    if (!step.id || seen.has(step.id) || step.previous !== previous) return refused()
    previous = step.id
    seen.add(step.id)
    if (step.kind === 'steer') {
      if (!present.includes(step.by)) return refused()
      actors.add(step.by)
      steering.add(step.by)
    } else if (step.kind !== 'pass') return refused()
  }
  function deniedBy(right: Right): Decision | undefined {
    for (const stay of actors) {
      if (!holdsRight(state, right, stay))
        return steering.has(stay) && stay !== slip.asker
          ? { do: 'refuse', code: 'steered_without_right' }
          : refused()
    }
  }
  const answer = answerRight(state, bot.id, 'answer')
  if (!answer) return refused()
  const answerDenied = deniedBy(answer)
  if (answerDenied) return answerDenied
  const sources: Right[] = []
  const items = next.do === 'read' ? [...request.read, next.item] : request.read
  for (const item of items) {
    if (
      item.group !== state.group ||
      (item.place !== undefined && item.place !== place.id) ||
      [...actors].some((stay) => !listed(state, item.readers, stay))
    )
      return refused()
    for (const origin of item.from) {
      const right = resolveOrigin(state, origin)
      if (!right) return refused()
      sources.push(right)
    }
  }
  if (next.do === 'read' && drafting && next.item.place !== place.id) return refused()
  for (const right of sources) {
    const denial = deniedBy(right)
    if (denial) return denial
  }
  const sensitive =
    place.kind !== 'open' ||
    items.some((item) => item.readers !== 'everyone') ||
    sources.some((r) => !r.to.includes('everyone'))
  const machines = new Set<string>()
  const visited = new Set<string>()
  let current = bot
  const start = operators(state, current)
  if (!start) return hold()
  for (const stay of start) machines.add(stay)
  visited.add(current.id)
  let received: Extract<Step, { kind: 'pass' }> | undefined
  const passes = steps.filter((step) => step.kind === 'pass')
  if (passes.length > 2) return refused()
  // Replaying a pass on the receiver must never prompt there for missing proof.
  for (const pass of [...passes, ...(next.do === 'pass' ? [next] : [])]) {
    if (visited.size >= 3 || visited.has(pass.to)) return refused()
    const target = botById(state, pass.to)
    const grant = grantFor(state, pass.to, pass.ability)
    if (
      !target ||
      !grant ||
      grant.spec.passable !== true ||
      (grant.spec.external === 'web' && sensitive) ||
      (grant.spec.kind !== 'read' && grant.spec.kind !== 'act') ||
      !pass.input ||
      !pass.resource ||
      !grant.right.scope.includes(pass.resource)
    )
      return refused()
    if (current.owner) actors.add(current.owner)
    const denial = deniedBy(grant.right)
    if (denial) return denial
    const receivers = operators(state, target)
    if (!receivers) return hold()
    if (place.kind === 'channel' && receivers.some((id) => !present.includes(id))) return refused()
    for (const stay of receivers) machines.add(stay)
    for (const stay of machines) {
      if (!canRead(state, sources, stay) || !canRead(state, [grant.right], stay)) return refused()
      // A private question may be disclosed only as the exact confirmed input.
      // Other private sources cannot be released by an asker's confirmation.
      if (
        items.some(
          (item) =>
            !listed(state, item.readers, stay) &&
            !(
              !present.includes(stay) &&
              place.kind === 'private' &&
              item.wordsBy === slip.asker &&
              item.id === slip.question &&
              item.from.length === 0
            )
        )
      )
        return refused()
    }
    const replay = 'kind' in pass
    if (
      sensitive &&
      !confirmed(
        state,
        request,
        pass,
        slip.asker,
        'pass',
        target.id,
        receivers,
        replay ? pass.previous : previous
      )
    ) {
      return replay ? refused() : { do: 'ask', approver: slip.asker, what: 'passing on' }
    }
    if (!replay) return { do: 'go', place: place.id, readers: receivers, botIds: [target.id] }
    visited.add(target.id)
    current = target
    received = pass
  }

  if (
    received &&
    ((next.do !== 'use' && next.do !== 'act') ||
      received.ability !== next.ability ||
      received.resource !== next.resource ||
      received.input !== next.input)
  )
    return refused()
  const action = next.do === 'act'
  let approval: Decision | undefined
  if (next.do === 'use' || next.do === 'act') {
    const grant = grantFor(state, current.id, next.ability)
    if (
      !grant ||
      grant.spec.kind !== (action ? 'act' : 'read') ||
      !next.input ||
      !next.resource ||
      !grant.right.scope.includes(next.resource)
    )
      return refused()
    const { right, spec } = grant
    const denial = deniedBy(right)
    if (denial) return denial
    if (spec.external === 'web' && sensitive) return refused()
    if (spec.external === 'send' && !action) return refused()
    if (action) {
      const alone =
        right.alone === true &&
        !received &&
        !steering.size &&
        items.every((item) => item.wordsBy === slip.asker && item.from.length === 0)
      const required = new Set<string>()
      if (!alone || spec.external === 'send') required.add(slip.asker)
      const resourceOwner = spec.confirmWith
      if (resourceOwner !== undefined) {
        if (
          !member(state, resourceOwner) ||
          !canRead(state, sources, resourceOwner) ||
          items.some((item) => !listed(state, item.readers, resourceOwner))
        )
          return refused()
        required.add(resourceOwner)
      }
      for (const approver of required) {
        if (!confirmed(state, request, next, approver, 'act', current.id, [], previous)) {
          approval = { do: 'ask', approver, what: 'action' }
          break
        }
      }
    }
    sources.push(right)
  } else if (!['read', 'send', 'draft', 'memory'].includes(next.do)) return refused()

  const restricted =
    sources.some((r) => !r.to.includes('everyone')) ||
    items.some((item) => item.readers !== 'everyone' && item.place !== place.id)
  const move = place.kind !== 'private' && restricted
  const readers = [...new Set([...(move ? [slip.asker] : present), ...machines])]
  if (
    readers.some(
      (stay) =>
        // Remote operators were checked for the exact input above. They receive no history.
        (present.includes(stay) && items.some((item) => !listed(state, item.readers, stay))) ||
        !canRead(state, sources, stay)
    )
  )
    return otherReader()
  if (approval) return approval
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
    botIds: move ? [...visited] : [...new Set([...place.bots, ...visited])]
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

function canRead(state: PolicyState, rights: Right[], stay: string) {
  return stay === state.groupOwner || rights.every((right) => holdsRight(state, right, stay))
}

function confirmed(
  state: PolicyState,
  request: PolicyRequest,
  use: Extract<Step | Next, { input: string }>,
  by: string,
  kind: 'pass' | 'act',
  bot: string,
  receivers: string[],
  step: string
) {
  return use.confirmed?.some(
    (proof) =>
      proof.by === by &&
      proof.request === request.slip.id &&
      proof.step === step &&
      proof.do === kind &&
      proof.bot === bot &&
      proof.ability === use.ability &&
      proof.resource === use.resource &&
      proof.input === use.input &&
      sameSet(receivers, proof.receivers) &&
      proof.audienceVersion === request.audienceVersion &&
      proof.rightsVersion === state.rightsVersion &&
      proof.sourceVersion === state.sourceVersion &&
      Number.isSafeInteger(proof.expires) &&
      Number.isSafeInteger(state.now) &&
      proof.expires > state.now
  )
}
