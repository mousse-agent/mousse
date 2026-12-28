import { createHash } from 'node:crypto'
import type { BotRights, GroupPermissionCalls, GroupRoles, RightHolder } from '../../../shared/groupPermissions'
import { stableStringify } from '../../../shared/workflows/canonical'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { canAskGroupBot, type Member, type Subject } from './decision'
import { matches } from './provenance'

type Role = { roleId: string; name: string; stays: string[] }
type Bot = { botId: string; about: string; abilityVersion: number; to: Subject[] }

/** Projection of the verified Group log. Version includes changes to membership, roles and rights.
 * A role ID is never reused. Each departure ends a stay, even on a return with the same member ID. */
export type RightsState = {
  groupId: string
  version: number
  head: string
  current: boolean
  myStay: string
  members: (Member & { role: 'owner' | 'admin' | 'member' })[]
  roles: Role[]
  bots: Bot[]
  /** Receipt for the requested operation by this signer, if committed. */
  receipt?: string
}

type Entry = { kind: 'role'; role: Role } | { kind: 'remove'; roleId: string } | { kind: 'answer'; bot: Bot }
export type Question = {
  groupId: string
  channelId: string
  botId: string
  hostId: string
  memberId: string
  messageId: string
  textDigest: string
}
type Evidence = {
  state: RightsState
  /** The signed mention matches the exact question and has remained authorized from its creation. */
  valid: boolean
  askerStay: string
  channelStays: string[]
  botPresent: boolean
  paused: boolean
  /** Stable across retries. Changes with the signed question, audience or authority to answer it. */
  grant: string
}

/** Only the trusted profile client may supply this. Never construct it from a window or a server roster.
 * Reads require independent freshness evidence. Append signs after local human consent, checks the head
 * and current admin authority atomically, and records opId + digest with the change. Publish must check
 * the same head and grant in the publication transaction, looking up an uncertain opId before retry. */
export interface VerifiedRightsLog {
  read(groupId: string, opId?: string, signal?: AbortSignal): Promise<RightsState>
  append(change: { groupId: string; opId: string; digest: string; head: string; entry: Entry }, signal?: AbortSignal): Promise<RightsState>
  question(question: Question, signal: AbortSignal): Promise<Evidence>
  publish(answer: Question & { head: string; grant: string; opId: string; text: string }, still: () => boolean): Promise<unknown>
}

type Method = 'groups.roles.list' | 'groups.roles.save' | 'groups.roles.remove' | 'groups.rights.read' | 'groups.rights.save'
type Methods = { [M in Method]: (input: GroupPermissionCalls[M][0], signal?: AbortSignal) => Promise<GroupPermissionCalls[M][1]> }

function fail(code: string): never {
  throw new DomainRpcError(code, 'Group permissions could not be confirmed.')
}
const digest = (value: unknown) => createHash('sha256').update(stableStringify(value)).digest('hex')
function checked(state: RightsState, groupId: string, signal?: AbortSignal) {
  if (signal?.aborted || state.current !== true || state.groupId !== groupId || !state.head ||
      !Number.isSafeInteger(state.version) || state.version < 0) fail('cannot_check')
  if (!state.members.some(m => m.stay === state.myStay)) fail('access_denied')
  return state
}
const canEdit = (s: RightsState) => s.members.some(m => m.stay === s.myStay && (m.role === 'owner' || m.role === 'admin'))
const botOf = (s: RightsState, botId: string) => s.bots.find(b => b.botId === botId) ?? fail('not_available')
const present = (s: RightsState, id: string) => s.members.find(m => m.memberId === id) ?? fail('stale_revision')
const roleOf = (s: RightsState, id: string) => s.roles.find(r => r.roleId === id) ?? fail('stale_revision')

function roles(s: RightsState): GroupRoles {
  return {
    groupId: s.groupId, version: s.version, canEdit: canEdit(s),
    roles: s.roles.map(({ roleId, name, stays }) => ({
      roleId, name, memberIds: s.members.filter(m => stays.includes(m.stay)).map(m => m.memberId)
    }))
  }
}

function rights(s: RightsState, botId: string): BotRights {
  const bot = botOf(s, botId)
  const editor = canEdit(s)
  const me = s.members.find(member => member.stay === s.myStay) ?? fail('access_denied')
  const usable = bot.abilityVersion === 1 && matches(me, bot.to,
    id => s.roles.some(role => role.roleId === id && role.stays.includes(me.stay)))
  const to: RightHolder[] = []
  for (const subject of editor ? bot.to : []) {
    if (subject === 'everyone') to.push({ kind: 'everyone' })
    else if ('role' in subject) {
      if (s.roles.some(r => r.roleId === subject.role)) to.push({ kind: 'role', roleId: subject.role })
    } else if (s.members.some(m => m.memberId === subject.person && m.stay === subject.stay)) {
      to.push({ kind: 'person', memberId: subject.person })
    }
  }
  return {
    groupId: s.groupId, botId, version: s.version, canEdit: editor, personal: false, about: bot.about,
    groupOwner: s.members.find(m => m.role === 'owner')?.memberId ?? fail('cannot_check'),
    skills: [], agreements: [],
    abilities: !editor && !usable ? [] : [{
      abilityId: 'answer', kind: 'answer', name: 'Answer questions', about: 'Answer a mention in the channel.',
      version: 1, to, ...(bot.abilityVersion === 1 ? {} : { paused: 'changed' as const })
    }]
  }
}

function subject(s: RightsState, to: RightHolder): Subject {
  if (to.kind === 'everyone') return 'everyone'
  if (to.kind === 'person') return { person: to.memberId, stay: present(s, to.memberId).stay }
  if (to.kind === 'role') return { role: roleOf(s, to.roleId).roleId }
  return fail('invalid_params')
}

export class GroupRights {
  constructor(private readonly log: VerifiedRightsLog) {}

  readonly methods: Methods = {
    'groups.roles.list': async ({ groupId }, signal) => roles(checked(await this.log.read(groupId, undefined, signal), groupId, signal)),
    'groups.rights.read': async ({ groupId, botId }, signal) => rights(checked(await this.log.read(groupId, undefined, signal), groupId, signal), botId),
    'groups.roles.save': async (input, signal) => roles(await this.change('role', input, signal, (s, p) => {
      const roleId = p.roleId === undefined ? digest([s.groupId, s.myStay, p.opId]).slice(0, 32) : roleOf(s, p.roleId).roleId
      if (!p.name.trim() || new Set(p.memberIds).size !== p.memberIds.length) fail('invalid_params')
      return { kind: 'role', role: { roleId, name: p.name, stays: p.memberIds.map(id => present(s, id).stay) } }
    })),
    'groups.roles.remove': async (input, signal) => roles(await this.change('remove', input, signal, (s, p) =>
      ({ kind: 'remove', roleId: roleOf(s, p.roleId).roleId }))),
    'groups.rights.save': async (input, signal) => {
      const { botId } = input
      return rights(await this.change('answer', input, signal, (s, p) => {
        botOf(s, p.botId)
        const [a] = p.abilities
        if (p.privateAnswers !== undefined || p.skills.length || p.abilities.length !== 1 ||
            a.abilityId !== 'answer' || a.version !== 1 || a.alone !== undefined || a.scope !== undefined) fail('not_available')
        return { kind: 'answer', bot: { botId, about: p.about, abilityVersion: 1, to: a.to.map(t => subject(s, t)) } }
      }), botId)
    }
  }

  private async change<T extends { groupId: string; opId: string; expectedVersion: number }>(
    kind: Entry['kind'], input: T, signal: AbortSignal | undefined, build: (s: RightsState, input: T) => Entry
  ) {
    const copy = structuredClone(input)
    const { groupId, opId, expectedVersion } = copy
    if (!opId || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) fail('invalid_params')
    const state = checked(await this.log.read(groupId, opId, signal), groupId, signal)
    if (!canEdit(state)) fail('access_denied')
    const intent = digest([kind, copy])
    if (state.receipt !== undefined) return state.receipt === intent ? state : fail('id_conflict')
    if (state.version !== expectedVersion) fail('stale_revision')
    const entry = build(state, copy)
    const result = checked(await this.log.append({ groupId, opId, digest: intent, head: state.head, entry }, signal), groupId, signal)
    if (result.receipt !== intent || result.version <= expectedVersion || result.head === state.head ||
        result.myStay !== state.myStay) fail('cannot_check')
    return result
  }

  /** Repeated before the model, on invalidation and before every publish, including after a restart. */
  async permit(question: Question, signal: AbortSignal) {
    const proof = await this.log.question(question, signal)
    const s = checked(proof.state, question.groupId, signal)
    if (!proof.grant || !s.members.some(m => m.stay === s.myStay && m.memberId === question.hostId)) fail('cannot_check')
    const asker = s.members.find(m => m.memberId === question.memberId && m.stay === proof.askerStay)
    const bot = s.bots.find(b => b.botId === question.botId)
    if (!asker || !bot || bot.abilityVersion !== 1 || proof.valid !== true || !proof.channelStays.includes(s.myStay)) return
    if (!canAskGroupBot({
      current: s.current, asker, members: proof.channelStays, botPresent: proof.botPresent, paused: proof.paused,
      roleIds: s.roles.filter(r => r.stays.includes(asker.stay)).map(r => r.roleId), to: bot.to
    })) return
    const { grant } = proof
    const { head } = s
    return {
      grant,
      publish: (opId: string, text: string, still: () => boolean) => {
        if (!still() || signal.aborted) fail('withdrawn')
        return this.log.publish({ ...question, grant, head, opId, text }, () => !signal.aborted && still())
      }
    }
  }
}
