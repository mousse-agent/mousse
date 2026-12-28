import type {
  Bot,
  Item,
  Member,
  Mention,
  Origin,
  Place,
  PolicyState,
  Right,
  Subject
} from './policyTypes'

export function matches(
  member: Member,
  to: readonly Subject[],
  inRole: (role: string) => boolean
): boolean {
  return to.some((subject) => {
    if (subject === 'everyone') return !member.guest
    if ('role' in subject) return inRole(subject.role)
    return subject.person === member.memberId && subject.stay === member.stay
  })
}

/** The direct mention path needs only the current Group bot answer grant. */
export function canAskGroupBot(input: Mention): boolean {
  return (
    input.current === true &&
    input.botPresent === true &&
    input.paused === false &&
    !!input.asker.memberId &&
    !!input.asker.stay &&
    input.members.includes(input.asker.stay) &&
    matches(input.asker, input.to, (role) => input.roleIds.includes(role))
  )
}

/** Reject ambiguity instead of choosing a matching stale entry by array order. */
export function unique<T>(values: readonly T[], match: (value: T) => boolean): T | undefined {
  const found = values.filter(match)
  return found.length === 1 ? found[0] : undefined
}

export function member(state: PolicyState, stay: string) {
  return unique(state.members, (m) => !!stay && m.stay === stay)
}

export function hasAuthority(state: PolicyState): boolean {
  return (
    state.current === true &&
    !!state.group &&
    !!state.rightsVersion &&
    !!state.sourceVersion &&
    !!member(state, state.groupOwner)
  )
}

export function botById(state: PolicyState, id: string) {
  return unique(state.bots, (b) => !!id && b.id === id)
}

export function grantFor(state: PolicyState, bot: string, ability: string) {
  const spec = unique(state.abilities, (a) => a.bot === bot && a.id === ability)
  const right = unique(state.rights, (r) => r.bot === bot && r.ability === ability)
  const source = botById(state, bot)
  if (
    !spec ||
    !right ||
    !source ||
    source.paused !== false ||
    !Number.isSafeInteger(right.version) ||
    right.version < 0 ||
    !Number.isSafeInteger(spec.version) ||
    spec.version < 0 ||
    right.abilityVersion !== spec.version ||
    !unique(state.rights, (r) => r.id === right.id) ||
    !right.id ||
    !ability
  )
    return
  if (
    source.owner !== undefined &&
    (!member(state, source.owner) ||
      (!right.to.includes('everyone') && right.groupOwner !== state.groupOwner))
  )
    return
  return { right, spec, source }
}

export function holdsRight(state: PolicyState, right: Right, stay: string): boolean {
  const current = grantFor(state, right.bot, right.ability)
  const person = member(state, stay)
  if (
    !hasAuthority(state) ||
    !current ||
    !person ||
    current.right.id !== right.id ||
    current.right.version !== right.version
  )
    return false
  if (current.source.owner === stay) return true
  return matches(person, current.right.to, (role) =>
    state.roles.some(
      (m) =>
        m.role === role &&
        m.stay === stay &&
        (!current.source.owner ||
          (!!m.joinId &&
            current.right.agreed?.some(
              (a) => a.role === role && a.stay === stay && a.joinId === m.joinId
            )))
    )
  )
}

export function operators(state: PolicyState, bot: Bot): string[] | undefined {
  if (!bot.operators?.length) return
  const people = new Set([
    ...(bot.owner !== undefined ? [bot.owner] : []),
    ...bot.operators,
    state.groupOwner
  ])
  if ([...people].every((stay) => member(state, stay))) return [...people]
}

export function audience(state: PolicyState, place: Place): string[] | undefined {
  const readers = new Set(
    place.kind === 'open' ? state.members.filter((m) => !m.guest).map((m) => m.stay) : place.members
  )
  readers.add(state.groupOwner)
  for (const id of place.bots) {
    const bot = botById(state, id)
    const people = bot && operators(state, bot)
    if (!people) return
    for (const person of people) readers.add(person)
  }
  if ([...readers].every((stay) => member(state, stay))) return [...readers]
}

export function resolveOrigin(state: PolicyState, origin: Origin) {
  const right = unique(state.rights, (r) => r.id === origin.right)
  if (
    !right ||
    right.ability !== origin.ability ||
    !origin.resource ||
    !right.scope.includes(origin.resource)
  )
    return
  const grant = grantFor(state, right.bot, right.ability)
  if (grant && (grant.spec.kind === 'read' || grant.spec.kind === 'act')) return grant.right
}

export function listed(state: PolicyState, readers: Item['readers'], stay: string) {
  const person = member(state, stay)
  return !!person && (readers === 'everyone' ? !person.guest : readers.includes(stay))
}

/** Label a conversation note or summary from all its inputs. Never accept the model's selection. */
export function deriveItem(
  destination: Pick<Item, 'id' | 'group' | 'place' | 'readers'>,
  inputs: readonly Item[]
): Item {
  let readers = destination.readers
  const from: Origin[] = []
  for (const input of inputs) {
    if (input.group !== destination.group) throw new Error('Different Group')
    if (input.place !== undefined && input.place !== destination.place)
      throw new Error('Different conversation')
    const allowed = input.readers
    if (allowed !== 'everyone')
      readers =
        readers === 'everyone' ? [...allowed] : readers.filter((stay) => allowed.includes(stay))
    for (const origin of input.from) {
      if (
        !from.some(
          (o) =>
            o.right === origin.right &&
            o.ability === origin.ability &&
            o.resource === origin.resource
        )
      )
        from.push({ ...origin })
    }
  }
  const { id, group, place } = destination
  return { id, group, place, readers, from }
}
