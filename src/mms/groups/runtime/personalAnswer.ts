import type { PersonalBinding, livePersonal } from './livePersonal'
import { digest } from '../abilities/inputs'

/** The local binding identifies the bot. Only the current sealed choices
 * supply the words and joins used for an answer. */
export async function personalAnswer(binding: PersonalBinding, asker: string,
  live: Awaited<ReturnType<typeof livePersonal>>, signal: AbortSignal) {
  const { port } = live
  const { groupId, memberId, mousseBotId, botId } = binding
  if (live.epoch !== binding.epoch || live.owner !== binding.owner || port.memberId !== memberId ||
      port.stay !== binding.admission.owner || port.groupId !== groupId || signal.aborted || port.lifetime.aborted) return
  const record = await live.runner(botId, signal)
  if (!record || record.binding.channelId !== binding.channelId || record.binding.opId !== binding.opId ||
      record.binding.mousseBotId !== mousseBotId || record.binding.botId !== botId ||
      record.binding.owner !== binding.owner || record.binding.epoch !== binding.epoch ||
      record.binding.groupId !== groupId || record.binding.memberId !== memberId) return
  const { admission } = record.binding
  const snapshot = await port.read({ groupId, botId }, signal)
  if (!snapshot?.current || snapshot.botOwnerId !== memberId || snapshot.memberId !== memberId) return
  const { rights } = snapshot
  if (rights.groupId !== groupId || rights.botId !== botId || rights.personal !== true || !rights.canEdit ||
      rights.set !== true || rights.version !== record.version || rights.about !== admission.about ||
      snapshot.rolesVersion !== record.rolesVersion) return
  const current = await port.stream.list(groupId)
  if (signal.aborted || port.lifetime.aborted || !current.current || current.groupId !== groupId ||
      current.owner !== admission.owner || !current.joined.includes(mousseBotId) ||
      current.rolesVersion !== snapshot.rolesVersion || !current.enabled.includes('answer') ||
      !port.chat.list().bots.some(b => b.id === mousseBotId) ||
      rights.skills.length !== admission.skills.length ||
      !admission.skills.every(s => rights.skills.some(r => r.on && r.id === s.id) &&
        current.skills.some(r => r.id === s.id && r.text === s.text))) return
  const grant = admission.grants.find(g => g.ability === 'answer')
  const answer = rights.abilities.find(a => a.abilityId === 'answer')
  const member = current.members.find(m => m.memberId === asker)
  if (!grant || grant.abilityVersion !== 1 || !answer || answer.version !== 1 || answer.paused ||
      answer.kind !== 'answer' || !member || member.guest || grant.groupOwner !== current.groupOwner ||
      rights.groupOwner !== current.groupOwner) return
  const allowed = grant.to.some(holder => answer.to.some(h => {
    if (holder === 'everyone') return h.kind === 'everyone'
    if ('person' in holder) return h.kind === 'person' && h.memberId === asker && holder.person === asker && holder.stay === member.stay
    return h.kind === 'role' && h.roleId === holder.role && grant.agreed?.some(j =>
      j.role === holder.role && j.stay === member.stay && current.roles.some(r =>
        r.id === j.role && r.joins.some(now => now.stay === j.stay && now.joinId === j.joinId)))
  }))
  if (allowed) return {
    pin: digest(record),
    instructions: [admission.about, ...admission.skills.map(s => s.text)].join('\n')
  }
}
