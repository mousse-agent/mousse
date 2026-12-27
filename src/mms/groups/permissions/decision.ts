import type { Member, Mention, Subject } from './policyTypes'
export type * from './policyTypes'

function matches(member: Member, to: readonly Subject[], inRole: (role: string) => boolean): boolean {
  return to.some(subject => {
    if (subject === 'everyone') return !member.guest
    if ('role' in subject) return inRole(subject.role)
    return subject.person === member.memberId && subject.stay === member.stay
  })
}

/** The direct mention path needs only the current Group bot answer grant. */
export function canAskGroupBot(input: Mention): boolean {
  return input.current === true && input.botPresent === true && input.paused === false &&
    !!input.asker.memberId && !!input.asker.stay && input.members.includes(input.asker.stay) &&
    matches(input.asker, input.to, role => input.roleIds.includes(role))
}
