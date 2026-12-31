import type {
  AbilityResource, AbilityRight, BotRights, GroupPermissionCalls, RightHolder
} from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { PersonalCatalogue } from '../abilities/personal'
import type { GroupPermissionHandlers } from '../registerPermissions'
import { validPermissionInput } from '../validation'

type Read = GroupPermissionCalls['groups.rights.read'][0]
type Save = GroupPermissionCalls['groups.rights.save'][0]
type CalendarAbility = 'free_busy' | 'create_event'

/** An authenticated snapshot for an active personal bot. The stored selection carries
 * its original digests. Only the isolated Group catalogue supplies live choices. */
export interface PersonalRightsSnapshot {
  profileId: string
  isolatedProfileId?: string
  memberId: string
  botOwnerId: string
  current: boolean
  rolesVersion: number
  rights: BotRights
  calendars: PersonalCatalogue['calendars']
}

/** Install only for a verified owner stream. Native must resolve exact retries before
 * checking expectedVersion and rolesVersion. Never rebuild role joins on retry. Atomically check owner, Group, grants and supplied pins.
 * A retained ID without a digest preserves its stored pin and stays disabled.
 * Return an empty live catalogue when discovery is offline, without losing saved scope.
 * Never fall back to Group admin rights if the owner cannot be confirmed. */
export interface PersonalRightsPort {
  profileId: string
  groupId: string
  lifetime: AbortSignal
  read(input: Read, signal: AbortSignal): Promise<PersonalRightsSnapshot>
  save(input: Save, signal: AbortSignal): Promise<{ version: number }>
}

function requireValid(ok: unknown, code = 'cannot_check'): asserts ok {
  if (!ok) throw new DomainRpcError(code, 'Personal bot permissions could not be confirmed.')
}

const id = (s: string) => typeof s === 'string' && /^[a-f0-9]{32}$/.test(s)
const digest = (s: string) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const token = (s: string) => typeof s === 'string' && /^[A-Za-z0-9_:.-]{1,128}$/.test(s)
const label = (s: string) => typeof s === 'string' && !!s.trim() && !/[\p{Cc}\p{Cs}]/u.test(s)
const unique = (ids: string[]) => new Set(ids).size === ids.length
const same = (a: string[], b: string[]) => a.length === b.length && a.every(item => b.includes(item))

function holders(values: RightHolder[]): RightHolder[] {
  requireValid(Array.isArray(values))
  const result = values.map((h): RightHolder => {
    if (h.kind === 'everyone') return { kind: 'everyone' }
    if (h.kind === 'person' && id(h.memberId)) return { kind: 'person', memberId: h.memberId }
    requireValid(h.kind === 'role' && id(h.roleId))
    return { kind: 'role', roleId: h.roleId }
  })
  requireValid(unique(result.map(h => JSON.stringify(h))))
  return result
}

function resources(kind: CalendarAbility, saved: AbilityResource[], calendars: PersonalCatalogue['calendars']) {
  requireValid(Array.isArray(saved) && unique(saved.map(r => r.id)))
  const selected = new Map<string, AbilityResource>()
  for (const item of saved) {
    requireValid(digest(item.id) && typeof item.on === 'boolean')
    if (item.on) selected.set(item.id, item)
  }
  const scope: AbilityResource[] = []
  let paused = false
  for (const calendar of calendars) {
    const pin = calendar.tools?.[kind]
    if (!pin) continue
    requireValid(digest(calendar.id) && label(calendar.name) && label(pin.name) && digest(pin.digest) &&
      (pin.account === undefined || label(pin.account)))
    const prior = selected.get(calendar.id)
    const changed = !!prior && (prior.tool?.digest !== pin.digest || prior.tool?.changed === true || pin.changed === true)
    paused ||= changed
    scope.push({
      id: calendar.id, name: calendar.name, on: !!prior,
      tool: { name: pin.name, digest: pin.digest, ...(pin.account && { account: pin.account }), ...(changed && { changed: true }) }
    })
    selected.delete(calendar.id)
  }
  // No live pin means removal only. Never substitute a similarly named calendar.
  for (const prior of selected.values()) {
    requireValid(label(prior.name))
    scope.push({ id: prior.id, name: prior.name, on: true })
    paused = true
  }
  return { scope, ...(paused && { paused: 'changed' as const }) }
}

function project(snapshot: PersonalRightsSnapshot, target: Read, profileId: string): BotRights {
  const { rights: r, memberId, calendars, isolatedProfileId } = snapshot
  requireValid(snapshot.current === true && snapshot.profileId === profileId && !!profileId &&
    id(memberId) && snapshot.botOwnerId === memberId && r.personal === true && r.canEdit === true, 'access_denied')
  // What is read back is taken at any size: a newer writer may send more than this one does (`validation.ts` keeps its limit).
  requireValid(r.groupId === target.groupId && r.botId === target.botId && id(r.groupOwner) &&
    Number.isSafeInteger(r.version) && r.version >= 0 && typeof r.about === 'string' &&
    !/[\u0000\p{Cs}]/u.test(r.about) && (r.set === undefined || typeof r.set === 'boolean'))
  requireValid(Array.isArray(calendars) && unique(calendars.map(c => c.id)) &&
    (!calendars.length || (typeof isolatedProfileId === 'string' && !!isolatedProfileId.trim() && isolatedProfileId !== profileId)))
  requireValid(Array.isArray(r.abilities) && unique(r.abilities.map(a => a.abilityId)))
  // An old owner record may still contain preferences before the first grant.
  // Preserve it in storage, but never preselect its holders or tools on save.
  const granted = r.set === true
  const abilities = r.abilities.map((a): AbilityRight => {
    const { abilityId, version } = a
    requireValid(version === 1 && (a.paused === undefined || a.paused === 'changed'))
    const to = granted ? holders(a.to) : []
    if (abilityId === 'answer') {
      requireValid(a.kind === 'answer' && a.scope === undefined && a.alone === undefined && !a.paused)
      return { abilityId, version, to, kind: 'answer', name: 'Answer questions', about: 'Reply using the text and skills chosen here.' }
    }
    requireValid(abilityId === 'free_busy' || abilityId === 'create_event')
    const choices = resources(abilityId, granted ? a.scope ?? [] : [], calendars)
    if (a.paused) choices.paused = 'changed'
    if (abilityId === 'free_busy') {
      requireValid(a.kind === 'read' && a.alone === undefined)
      return { abilityId, version, to, ...choices, kind: 'read', name: 'See when I’m free',
        about: 'Free and busy times for up to 14 days.',
        fields: { input: ['Calendar', 'Start', 'End'], output: ['Start', 'End', 'Free or busy'] } }
    }
    requireValid(a.kind === 'act' && (a.alone === undefined || typeof a.alone === 'boolean'))
    return { abilityId, version, to, ...choices, kind: 'act', alone: granted && a.alone === true, name: 'Create an event',
      about: 'Create a calendar event and return its ID.',
      fields: { input: ['Calendar', 'Start', 'End', 'Title', 'Invitees'], output: ['Event ID'] } }
  })
  requireValid(Array.isArray(r.skills) && unique(r.skills.map(s => s.id)) &&
    Array.isArray(r.agreements) && unique(r.agreements.map(a => a.agreementId)))
  return {
    groupId: target.groupId, botId: target.botId, version: r.version, groupOwner: r.groupOwner,
    canEdit: true, personal: true, about: r.about, abilities, set: granted,
    ...(r.privateAnswers !== undefined && { privateAnswers: granted ? holders(r.privateAnswers) : [] }),
    skills: r.skills.map(({ id, name, on }) => {
      requireValid(token(id) && label(name) && typeof on === 'boolean')
      return { id, name, on: granted && on }
    }),
    agreements: !granted ? [] : r.agreements.map(({ agreementId, memberId, roleId, kind, abilityIds }) => {
      requireValid(token(agreementId) && id(memberId) && Array.isArray(abilityIds) && abilityIds.length > 0 && unique(abilityIds) &&
        abilityIds.every(token) && (kind === 'joined_role' ? !!roleId && id(roleId) : kind === 'new_group_owner' && roleId === undefined))
      return { agreementId, memberId, kind, abilityIds: [...abilityIds], ...(roleId && { roleId }) }
    })
  }
}

function checkChoice(edit: Save, rights: BotRights, committed: boolean) {
  const check = (ok: unknown) => requireValid(ok, committed ? 'cannot_check' : 'stale_revision')
  const subjects = (list: RightHolder[]) => holders(list).map(h => JSON.stringify(h))
  check(same(edit.abilities.map(a => a.abilityId), rights.abilities.map(a => a.abilityId)))
  check((edit.privateAnswers === undefined) === (rights.privateAnswers === undefined))
  const privateAnswers = subjects(edit.privateAnswers ?? [])
  check(edit.skills.every(key => rights.skills.some(skill => skill.id === key)))
  if (committed) {
    check(rights.about === edit.about && same(privateAnswers, subjects(rights.privateAnswers ?? [])))
    check(same(edit.skills, rights.skills.filter(skill => skill.on).map(skill => skill.id)))
  }
  for (const choice of edit.abilities) {
    const ability = rights.abilities.find(a => a.abilityId === choice.abilityId)
    requireValid(ability && ability.version === choice.version, committed ? 'cannot_check' : 'stale_revision')
    const to = subjects(choice.to)
    if (ability.kind !== 'act') check(choice.alone === undefined)
    if (ability.kind === 'answer') check(choice.scope === undefined && choice.tools === undefined)
    const scope = choice.scope ?? []
    const pins = choice.tools ?? []
    check(unique(scope) && pins.every(pin => scope.includes(pin.id)))
    if (!committed && ability.kind !== 'answer' && !pins.length) {
      // Clearing the final resource must not require resetting existing holders.
      // An empty or entirely dormant scope cannot grant anyone new access.
      const existing = subjects(ability.to)
      requireValid(to.every(subject => existing.includes(subject)) &&
        (!choice.alone || ability.alone === true), 'invalid_params')
    }
    for (const key of scope) {
      const pin = pins.find(p => p.id === key)
      const resource = ability.scope?.find(item => item.id === key)
      if (!pin) {
        if (!committed) requireValid(resource?.on, 'invalid_params')
        else if (resource?.on) check(!resource.tool || resource.tool.changed === true || ability.paused === 'changed')
        continue
      }
      check(resource?.tool?.digest === pin.digest && (!committed || !resource?.tool?.changed))
    }
    if (committed) {
      check(same(to, subjects(ability.to)) && !!choice.alone === !!ability.alone)
      const active = (ability.scope ?? []).filter(item => item.on).map(item => item.id)
      check(active.every(item => scope.includes(item)) && pins.every(pin => active.includes(pin.id)))
    }
  }
}

export function createPersonalRightsHandlers(port: PersonalRightsPort, uncapped?: () => boolean): GroupPermissionHandlers {
  const { groupId, profileId, lifetime } = port
  async function read(input: Read, signal: AbortSignal) {
    requireValid(!signal.aborted)
    try {
      const snapshot = await port.read({ ...input }, signal)
      requireValid(!signal.aborted)
      return {
        rights: project(snapshot, input, profileId),
        stored: new Map(snapshot.rights.abilities.flatMap(a =>
          (a.scope ?? []).map(item =>
            [a.abilityId + ':' + item.id, { digest: item.tool?.digest, on: item.on }] as const))),
        rolesVersion: snapshot.rolesVersion, memberId: snapshot.memberId, installation: snapshot.isolatedProfileId
      }
    } catch (error) {
      if (!signal.aborted && error instanceof DomainRpcError && error.code === 'access_denied') requireValid(false, 'access_denied')
      throw new DomainRpcError('cannot_check', 'Personal bot permissions could not be confirmed.')
    }
  }
  return {
    async 'groups.rights.read'(input, caller) {
      requireValid(validPermissionInput('groups.rights.read', input) && input.groupId === groupId, 'invalid_params')
      const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime
      const result = await read(structuredClone(input), signal)
      requireValid(!signal.aborted)
      return result.rights
    },
    async 'groups.rights.save'(input, caller) {
      const flags = { botText: uncapped?.() === true }
      requireValid(validPermissionInput('groups.rights.save', input, flags) && input.groupId === groupId, 'invalid_params')
      const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime
      const edit = structuredClone(input)
      requireValid(edit.rolesVersion !== undefined, 'invalid_params')
      const target = { groupId, botId: edit.botId }
      const before = await read(target, signal)
      // The native journal resolves an old operation ID before checking the
      // expected version. Never rebase it or require a live tool to find a receipt.
      requireValid(before.rights.version >= edit.expectedVersion)
      if (before.rights.version === edit.expectedVersion) {
        requireValid(before.rolesVersion === edit.rolesVersion, 'stale_revision')
        checkChoice(edit, before.rights, false)
      }
      // Recheck right before sending: a downgrade restores the 2,000-unit about cap before anything is written.
      requireValid(validPermissionInput('groups.rights.save', edit, { botText: uncapped?.() === true }), 'invalid_params')
      requireValid(!signal.aborted)
      let receipt: { version: number }
      try {
        receipt = await port.save(structuredClone(edit), signal)
      } catch (error) {
        if (!signal.aborted && error instanceof DomainRpcError &&
            ['access_denied', 'stale_revision', 'id_conflict', 'invalid_params', 'not_available', 'limit'].includes(error.code))
          requireValid(false, error.code)
        throw new DomainRpcError('cannot_check', 'Personal bot permissions could not be confirmed.')
      }
      try {
        requireValid(Number.isSafeInteger(receipt.version) && receipt.version > edit.expectedVersion)
        const after = await read(target, signal)
        const approves = edit.abilities.some(a => a.tools?.length)
        requireValid(!signal.aborted && after.rights.set === true && after.memberId === before.memberId &&
          after.rolesVersion === edit.rolesVersion &&
          (!approves || after.installation === before.installation) && after.rights.groupOwner === before.rights.groupOwner &&
          after.rights.version === receipt.version)
        checkChoice(edit, after.rights, true)
        for (const ability of edit.abilities) {
          for (const id of ability.scope ?? []) {
            const key = ability.abilityId + ':' + id
            const approval = ability.tools?.find(pin => pin.id === id)
            // A missing live tool can pause an enabled grant in the UI. Check the stored flag itself.
            const stored = after.stored.get(key)
            requireValid(stored && stored.on === !!approval && (approval
              ? stored.digest === approval.digest
              : before.stored.has(key) && stored.digest === before.stored.get(key)?.digest))
          }
        }
        return after.rights
      } catch {
        // The write may have committed. Never fabricate a successful projection from the edit.
        throw new DomainRpcError('cannot_check', 'Personal bot permissions could not be confirmed.')
      }
    }
  }
}
