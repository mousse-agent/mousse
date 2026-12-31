import type { PersonalBinding, livePersonal } from './livePersonal'
import { digest } from '../abilities/inputs'

type Runner = Pick<PersonalBinding, 'channelId' | 'mousseBotId' | 'opId' | 'admission'>
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)
const hash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_:.-]{1,128}$/.test(v)
const words = (v: unknown): v is string => typeof v === 'string' && !/[\u0000\p{Cs}]/u.test(v)

function fields(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== null && proto !== Object.prototype) return false
  return required.every(k => Object.hasOwn(value, k)) && Reflect.ownKeys(value).every(k => {
    if (typeof k !== 'string' || !(required.includes(k) || optional.includes(k))) return false
    const field = Object.getOwnPropertyDescriptor(value, k)
    return !!field?.enumerable && 'value' in field
  })
}

function distinct(values: unknown, key: (item: unknown) => string | undefined): boolean {
  if (!Array.isArray(values)) return false
  const seen = new Set<string>()
  for (const item of values) {
    const name = key(item)
    if (!name || seen.has(name)) return false
    seen.add(name)
  }
  return true
}

function grantKey(g: unknown) {
  if (!fields(g, ['ability', 'abilityVersion', 'scope', 'to', 'groupOwner', 'agreed', 'alone'], ['tools', 'off']) ||
      g.abilityVersion !== 1 || !id(g.groupOwner) || typeof g.alone !== 'boolean' ||
      (g.alone && g.ability !== 'create_event')) return
  const roles = new Set<string>()
  if (!distinct(g.to, holder => {
    if (holder === 'everyone') return holder
    if (fields(holder, ['role']) && id(holder.role)) {
      roles.add(holder.role)
      return 'role:' + holder.role
    }
    if (fields(holder, ['person', 'stay']) && id(holder.person) && id(holder.stay)) return 'person:' + holder.person
  })) return
  if (!distinct(g.agreed, join => {
    if (fields(join, ['role', 'stay', 'joinId']) && id(join.role) && roles.has(join.role) &&
        id(join.stay) && hash(join.joinId)) return join.role + ':' + join.stay
  })) return
  if (!Array.isArray(g.scope) || !distinct(g.scope, item => hash(item) ? item : undefined)) return
  if (g.ability === 'answer' || g.ability === 'private_answers')
    return !g.scope.length && !('tools' in g) && !('off' in g) ? g.ability : undefined
  if (g.ability !== 'free_busy' && g.ability !== 'create_event') return
  const scope = new Set(g.scope)
  if ('off' in g && !distinct(g.off, item => hash(item) && scope.has(item) ? item : undefined)) return
  if (!('tools' in g)) return !scope.size && Array.isArray(g.to) && !g.to.length ? g.ability : undefined
  if (!distinct(g.tools, tool => {
    if (fields(tool, ['id', 'digest']) && hash(tool.id) && hash(tool.digest) && scope.delete(tool.id)) return tool.id
  }) || scope.size) return
  return g.ability
}

/** Only the native owner read may supply this object. Never accept profile
 * instructions, tool configuration or extra fields alongside sealed words. */
export function validRunner(value: unknown): value is Runner {
  if (!fields(value, ['channelId', 'mousseBotId', 'opId', 'admission']) ||
      !id(value.channelId) || !token(value.mousseBotId) || !token(value.opId)) return false
  const a = value.admission
  // What is read back is taken at any size: a newer writer may store a longer name.
  return fields(a, ['owner', 'name', 'about', 'skills', 'grants']) && id(a.owner) &&
    words(a.name) && !!a.name.trim() && !/\p{Cc}/u.test(a.name) &&
    words(a.about) && distinct(a.skills, skill => {
      if (fields(skill, ['id', 'text'], ['on']) && (!('on' in skill) || skill.on === false) &&
          token(skill.id) && words(skill.text) && skill.text.trim()) return skill.id
    }) && distinct(a.grants, grantKey)
}

// The sealed record omits true and retains unticked skills with their old text.
const enabled = (skill: { id: string; on?: boolean }) => skill.on !== false

/** The local binding identifies the bot. Only the current sealed choices
 * supply the words and joins used for an answer. */
export async function personalAnswer(binding: PersonalBinding, asker: string,
  live: Awaited<ReturnType<typeof livePersonal>>, signal: AbortSignal) {
  const proof = await permitted(binding, asker, live, signal, 'answer')
  if (!proof || signal.aborted || live.port.lifetime.aborted) return
  const { pin, version, admission } = proof
  return { pin, version, instructions: [admission.about, ...admission.skills.filter(enabled).map(s => s.text)].join('\n') }
}

/** Private notes need their own explicit holder, even for the bot owner.
 * Never pass Group instructions or skills to the isolated model. */
export async function privateAnswerPin(binding: PersonalBinding, asker: string,
  live: Awaited<ReturnType<typeof livePersonal>>, signal: AbortSignal) {
  const proof = await permitted(binding, asker, live, signal, 'private_answers')
  if (proof && !signal.aborted && !live.port.lifetime.aborted) return proof.pin
}

async function permitted(binding: PersonalBinding, asker: string,
  live: Awaited<ReturnType<typeof livePersonal>>, signal: AbortSignal, ability: 'answer' | 'private_answers') {
  const { port } = live
  const { groupId, memberId, mousseBotId, botId } = binding
  const currentOwner = () => live.epoch === binding.epoch && live.owner === binding.owner &&
    port.memberId === memberId && port.stay === binding.admission.owner && port.groupId === groupId &&
    !signal.aborted && !port.lifetime.aborted
  if (!currentOwner()) return
  const record = await live.runner(botId, signal)
  if (!currentOwner() || !record || record.binding.channelId !== binding.channelId || record.binding.opId !== binding.opId ||
      record.binding.mousseBotId !== mousseBotId || record.binding.botId !== botId ||
      record.binding.owner !== binding.owner || record.binding.epoch !== binding.epoch ||
      record.binding.groupId !== groupId || record.binding.memberId !== memberId ||
      record.binding.admission.owner !== port.stay) return
  const pin = digest(record)
  const { admission } = record.binding
  const snapshot = await port.read({ groupId, botId }, signal)
  if (!currentOwner() || !snapshot?.current || snapshot.botOwnerId !== memberId ||
      snapshot.memberId !== memberId || snapshot.profileId !== port.profileId) return
  const { rights } = snapshot
  if (rights.groupId !== groupId || rights.botId !== botId || rights.personal !== true || !rights.canEdit ||
      rights.set !== true || rights.version !== record.version || rights.about !== admission.about ||
      snapshot.rolesVersion !== record.rolesVersion) return
  const current = await port.stream.list(groupId)
  if (!currentOwner() || !current.current || current.groupId !== groupId ||
      current.owner !== admission.owner || !current.joined.includes(mousseBotId) ||
      current.rolesVersion !== snapshot.rolesVersion || !current.enabled.includes(ability) ||
      !port.chat.list().bots.some(b => b.id === mousseBotId) ||
      rights.skills.length !== admission.skills.length || rights.abilities.filter(a => a.abilityId === 'answer').length !== 1 ||
      !admission.skills.every(s => rights.skills.some(r => r.on === enabled(s) && r.id === s.id) &&
        (!enabled(s) || current.skills.some(r => r.id === s.id && r.text === s.text)))) return
  const answer = rights.abilities.find(a => a.abilityId === 'answer')
  const member = current.members.find(m => m.memberId === asker)
  if (!answer || answer.version !== 1 || answer.paused || !current.enabled.includes('answer') ||
      answer.kind !== 'answer' || !member || member.guest ||
      rights.groupOwner !== current.groupOwner) return
  const holds = (kind: 'answer' | 'private_answers') => {
    const grant = admission.grants.find(g => g.ability === kind)
    if (!grant || grant.abilityVersion !== 1 || grant.groupOwner !== current.groupOwner) return false
    // The ordinary answer right includes the bot owner. Reading notes always
    // needs an explicit grant, even in an owner-only conversation.
    if (kind === 'answer' && asker === memberId && member.stay === admission.owner) return true
    const holders = kind === 'answer' ? answer.to : rights.privateAnswers
    return grant.to.some(holder => holders?.some(h => {
      if (holder === 'everyone') return h.kind === 'everyone'
      if ('person' in holder) return h.kind === 'person' && h.memberId === asker && holder.person === asker && holder.stay === member.stay
      return h.kind === 'role' && h.roleId === holder.role && grant.agreed?.some(j =>
        j.role === holder.role && j.stay === member.stay && current.roles.some(r =>
          r.id === j.role && r.joins.some(now => now.stay === j.stay && now.joinId === j.joinId)))
    }))
  }
  if (!holds('answer') || (ability === 'private_answers' && !holds('private_answers'))) return
  // Discovery of local skills can outlast the login or an edit. Check the
  // signed version and exact sealed choices once more before returning text.
  const latest = await live.runner(botId, signal)
  if (!currentOwner() || !latest || digest(latest) !== pin) return
  return { pin, version: record.version, admission }
}
