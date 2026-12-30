import type { AbilityResource, AbilityRight, GroupPermissionCalls, RightHolder } from '../../../shared/groupPermissions'
import type { Member, Right, RoleMembership, Subject } from '../permissions/policyTypes'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { digest } from './inputs'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { normalizeBotLook, wireBotLook } from '../../../shared/bots/personal/look'

type List = GroupPermissionCalls['groups.personal.list']
type Add = GroupPermissionCalls['groups.personal.add']

/** Owner-local, Group-safe catalogue. The bot's private profile is never a source of instructions. */
export type PersonalCatalogue = {
  current: boolean
  /** Bound into the desktop consent digest, never exposed separately to the window. */
  nativeSnapshotId?: string
  rolesVersion: number
  groupId: string
  owner: string // stay
  groupOwner: string // stay
  members: readonly Member[]
  roles: readonly { id: string; joins: readonly RoleMembership[] }[]
  bots: readonly {
    mousseBotId: string
    name: string
    look?: string
    joined: boolean
    /** Advisory only; never part of `admissionSnapshot`. */
    answers?: false
    answersReason?: 'local_only' | 'unavailable'
  }[]
  /** The owner's bots in this Group that this profile doesn't hold: they live on another of the owner's computers. */
  joinedElsewhere?: readonly string[]
  skills: readonly { id: string; name: string; text: string; version?: string }[]
  /** The verified owner catalogue supplies separate installation pins for reads and writes. */
  calendars: readonly { id: string; name: string; tools?: Partial<Record<'free_busy' | 'create_event', AbilityResource['tool']>> }[]
  enabled: readonly ('answer' | 'free_busy' | 'create_event' | 'private_answers')[]
}

type Grant = Pick<Right, 'ability' | 'abilityVersion' | 'scope' | 'to' | 'agreed' | 'groupOwner' | 'alone'> & {
  tools?: { id: string; digest: string }[]
}
export type PersonalAdmission = {
  owner: string
  name: string
  about: string
  skills: { id: string; text: string }[]
  grants: Grant[]
}

export interface PersonalBotStore {
  /** Only available to the signed-in owner with current authority to add bots. */
  list(groupId: string): Promise<PersonalCatalogue>
  /**
   * Resolve identical retries first. On a new operation check the signed human choice,
   * including current role additions, channel, operator and Group owner. Build against
   * that exact snapshot and atomically register a fresh Group bot and its private rights.
   * Local IDs, skills and grants stay in the owner's stream.
   */
  admit(key: Pick<Add[0], 'groupId' | 'channelId' | 'mousseBotId' | 'opId' | 'snapshotId'> & { digest: string },
    build: (snapshot: PersonalCatalogue) => PersonalAdmission): Promise<Add[1]>
}

type OwnerCatalogue = Omit<PersonalCatalogue, 'bots'> & { joined: readonly string[] }
export interface PersonalOwnerStream {
  list(groupId: string): Promise<OwnerCatalogue>
  admit(key: Parameters<PersonalBotStore['admit']>[0],
    build: (snapshot: OwnerCatalogue) => PersonalAdmission): Promise<Add[1]>
}

export type BotAnswersLookup = (mousseBotId: string) => { answers: false; answersReason: 'local_only' | 'unavailable' } | undefined

/** Read only names and public looks from this profile. Repeat the projection inside the owner's commit,
 * so deleting the bot after opening the sheet also removes it from admission. */
export function personalBotStore(chat: { list(): { bots: Pick<BotSummary, 'id' | 'name' | 'look'>[] } },
  stream: PersonalOwnerStream,
  botAnswers?: BotAnswersLookup): PersonalBotStore {
  function catalogue(group: string, { joined, ...snapshot }: OwnerCatalogue): PersonalCatalogue {
    if (!snapshot.current || snapshot.groupId !== group)
      throw new DomainRpcError('cannot_check', 'Cannot check the readers.')
    const bots = chat.list().bots.map(({ id, name, look }) => {
      const warning = botAnswers?.(id)
      return {
        mousseBotId: id, name, look: wireBotLook(normalizeBotLook(look)), joined: joined.includes(id),
        ...(warning ? warning : {})
      }
    })
    const here = new Set(bots.map(b => b.mousseBotId))
    return { ...snapshot, bots, joinedElsewhere: joined.filter(id => !here.has(id)) }
  }
  return {
    async list(groupId) { return catalogue(groupId, await stream.list(groupId)) },
    admit(key, build) { return stream.admit(key, snapshot => build(catalogue(key.groupId, snapshot))) }
  }
}

function requireChoice(ok: unknown): asserts ok {
  if (!ok) throw new DomainRpcError('not_available', 'This bot is not available.')
}

function catalogue(snapshot: PersonalCatalogue, groupId: string): AbilityRight[] {
  const { current, owner, members, groupOwner, calendars, enabled } = snapshot
  if (!current || snapshot.groupId !== groupId || !members.some(m => m.stay === owner) ||
      !members.some(m => m.stay === groupOwner))
    throw new DomainRpcError('cannot_check', 'Cannot check the readers.')
  const choices: AbilityRight[] = []
  if (enabled.includes('answer')) choices.push({
    abilityId: 'answer', name: 'Answer questions', about: 'Reply using the text and skills chosen here.',
    kind: 'answer', version: 1, to: []
  })
  if (new Set(calendars.map(c => c.id)).size !== calendars.length)
    throw new DomainRpcError('cannot_check', 'Cannot identify calendar.')
  const scope = (kind: 'free_busy' | 'create_event') => calendars.flatMap(({ id, name, tools }) => {
    const pin = tools?.[kind]
    if (!pin?.name || !/^[a-f0-9]{64}$/.test(pin.digest)) return []
    const tool = { name: pin.name, digest: pin.digest, ...(pin.account ? { account: pin.account } : {}) }
    return [{ id, name, on: false, tool }]
  })
  const busy = scope('free_busy')
  const events = scope('create_event')
  if (busy.length && enabled.includes('free_busy')) choices.push({
    abilityId: 'free_busy', name: "See when I’m free", about: 'Free and busy times for up to 14 days.',
    kind: 'read', version: 1, to: [], scope: busy,
    fields: { input: ['Calendar', 'Start', 'End'], output: ['Start', 'End', 'Free or busy'] }
  })
  if (events.length && enabled.includes('create_event')) choices.push({
    abilityId: 'create_event', name: 'Create an event', about: 'Create a calendar event and return its ID.',
    kind: 'act', version: 1, to: [], scope: events, alone: false,
    fields: { input: ['Calendar', 'Start', 'End', 'Title', 'Invitees'], output: ['Event ID'] }
  })
  return choices
}

function grant(snapshot: PersonalCatalogue, ability: string, to: RightHolder[], scope: string[], alone = false): Grant {
  const agreed: RoleMembership[] = []
  requireChoice(Array.isArray(to))
  const subjects = to.map((holder): Subject => {
    if (holder.kind === 'everyone') return 'everyone'
    if (holder.kind === 'role') {
      const role = snapshot.roles.find(r => r.id === holder.roleId)
      requireChoice(role)
      for (const { stay, joinId } of role.joins) agreed.push({ role: role.id, stay, joinId })
      return { role: role.id }
    }
    requireChoice(holder.kind === 'person')
    const person = snapshot.members.find(m => m.memberId === holder.memberId)
    requireChoice(person)
    return { person: person.memberId, stay: person.stay }
  })
  return { ability, abilityVersion: 1, groupOwner: snapshot.groupOwner, scope, to: subjects, agreed, alone }
}

// Bind the owner's displayed choices, including joins that may change without
// a role name changing. Never hash arbitrary local bot profile fields.
function admissionSnapshot(snapshot: PersonalCatalogue): string {
  const { groupId, owner, groupOwner, rolesVersion, members, roles, enabled, calendars, skills, bots } = snapshot
  if (!Number.isSafeInteger(rolesVersion) || rolesVersion < 0)
    throw new DomainRpcError('cannot_check', 'Cannot check the role list.')
  return digest({
    nativeSnapshotId: snapshot.nativeSnapshotId,
    groupId, owner, groupOwner, rolesVersion, members, roles, enabled, calendars, skills,
    bots: bots.map(({ mousseBotId, name, look, joined }) => ({ mousseBotId, name, look, joined }))
  })
}

export class GroupPersonalBots {
  constructor(private readonly store: PersonalBotStore) {}

  async list({ groupId }: List[0]): Promise<List[1]> {
    const snapshot = await this.store.list(groupId)
    // Desktop only: a phone's list (`choices` alone) never learns of the bots of other computers.
    const elsewhere = snapshot.joinedElsewhere
    return { ...GroupPersonalBots.choices(snapshot, groupId, { includeAnswers: true }), ...(elsewhere?.length ? { joinedElsewhere: [...elsewhere] } : {}) }
  }

  static choices(snapshot: PersonalCatalogue, groupId: string, options?: { includeAnswers?: boolean }): List[1] {
    const abilities = catalogue(snapshot, groupId)
    return {
      snapshotId: admissionSnapshot(snapshot), rolesVersion: snapshot.rolesVersion,
      bots: snapshot.bots.map(({ mousseBotId, name, look, joined, answers, answersReason }) => ({
        mousseBotId, name, joined, about: '', ...(look ? { look } : {}),
        ...(options?.includeAnswers && answers === false
          ? { answers: false as const, ...(answersReason ? { answersReason } : {}) }
          : {})
      })),
      template: {
        groupId, personal: true, about: '', abilities, canEdit: true, agreements: [],
        groupOwner: snapshot.members.find(m => m.stay === snapshot.groupOwner)!.memberId,
        skills: snapshot.skills.map(({ id, name }) => ({ id, name, on: false })),
        ...(snapshot.enabled.includes('private_answers') ? { privateAnswers: [] } : {})
      }
    }
  }

  async add(input: Add[0]): Promise<Add[1]> {
    const choice = structuredClone(input)
    const { groupId, channelId, mousseBotId, opId, about, skills, abilities } = choice
    requireChoice([groupId, channelId, mousseBotId, opId].every(id => typeof id === 'string' && id.length))
    requireChoice(typeof about === 'string' && Array.isArray(skills) && Array.isArray(abilities))
    requireChoice(new Set(skills).size === skills.length &&
      new Set(abilities.map(a => a.abilityId)).size === abilities.length)
    return this.store.admit({ groupId, channelId, mousseBotId, opId, snapshotId: choice.snapshotId, digest: digest(choice) },
      snapshot => GroupPersonalBots.prepare(choice, snapshot))
  }

  /** Validate the same selection before showing a phone request and again inside local admission. */
  static prepare(choice: Add[0], snapshot: PersonalCatalogue): PersonalAdmission {
    const { groupId, mousseBotId, about, skills, abilities, privateAnswers } = choice
    const available = catalogue(snapshot, groupId)
    const bot = snapshot.bots.find(b => b.mousseBotId === mousseBotId)
    requireChoice(bot && !bot.joined)
    if (choice.snapshotId !== admissionSnapshot(snapshot))
      throw new DomainRpcError('stale_revision', 'Review the current bot permissions before adding it.')
    const grants = abilities.map(({ abilityId, version, to, scope = [], tools, alone = false }) => {
      const entry = available.find(a => a.abilityId === abilityId)
      if (abilityId === 'free_busy' || abilityId === 'create_event') {
        requireChoice(new Set(scope).size === scope.length && (scope.length > 0 || !to.length) &&
          (tools?.length ?? 0) === scope.length)
        const pins = new Map(tools?.map(t => [t.id, t.digest]))
        requireChoice(scope.every(id => pins.has(id)))
        if (scope.some(id => entry?.scope?.find(s => s.id === id)?.tool?.digest !== pins.get(id)))
          throw new DomainRpcError('stale_revision', 'The calendar tool changed.')
      } else requireChoice(tools === undefined)
      requireChoice(entry && version === entry.version && typeof alone === 'boolean' && (!alone || entry.kind === 'act'))
      requireChoice(Array.isArray(scope) && scope.every(id => entry.scope?.some(s => s.id === id)))
      return { ...grant(snapshot, abilityId, to, scope, alone), ...(tools?.length ? { tools } : {}) }
    })
    if (privateAnswers !== undefined) {
      requireChoice(snapshot.enabled.includes('private_answers'))
      grants.push(grant(snapshot, 'private_answers', privateAnswers, []))
    }
    return {
      owner: snapshot.owner, name: bot.name, about, grants,
      skills: skills.map(id => {
        const skill = snapshot.skills.find(s => s.id === id)
        requireChoice(skill)
        return { id, text: skill.text }
      })
    }
  }
}
