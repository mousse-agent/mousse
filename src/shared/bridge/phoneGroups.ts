/**
 * The three calls with which the owner's own phone asks this computer to add one of their bots to a Group
 * (docs/plans/groups-phone-admission.md). They are no rows of `ROUTED_METHODS`: that table is offered to every device, and
 * answers a repeated change from what it kept. These are offered only to a phone that may ask, and never answered from
 * anything but the Group's own journal at that moment.
 */
export const PHONE_GROUP_METHODS = ['groups.phone.personal.list', 'groups.phone.personal.add', 'groups.phone.personal.status'] as const
export type PhoneGroupMethod = (typeof PHONE_GROUP_METHODS)[number]
/**
 * As in `net.info`'s `routed`, for a phone that may ask now. 1 named the Group by the phone's own `groupId`, which no other
 * device knows it by, so it never worked; 2 names it by `memberId`.
 */
export const PHONE_GROUP_VERSIONS: Readonly<Record<string, number>> = Object.freeze(Object.fromEntries(PHONE_GROUP_METHODS.map((method) => [method, 2])))
