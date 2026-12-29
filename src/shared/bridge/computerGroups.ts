/**
 * The two calls with which another computer of the owner's same Mousse ID asks this computer to list or add one of its
 * personal bots to a Group (docs/plans/groups-add-bot-from-any-computer.md). They are no rows of `ROUTED_METHODS`:
 * that table is offered to every device, and answers a repeated change from what it kept. These are offered only to
 * a same-account computer verified by the hello computer proof with Full access, and never answered from anything but
 * the Group's own journal at that moment.
 */
export const COMPUTER_GROUP_METHODS = ['groups.computer.personal.list', 'groups.computer.personal.add'] as const
export type ComputerGroupMethod = (typeof COMPUTER_GROUP_METHODS)[number]
/** As in `net.info`'s `routed`, for a same-account computer that may ask now. */
export const COMPUTER_GROUP_VERSIONS: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(COMPUTER_GROUP_METHODS.map((method) => [method, 1]))
)

/**
 * Setting up a new Group bot that this computer will run, asked by the same computers but only with Full access: it runs
 * on this computer's own models. The Group is named by `spaceId`, since each computer has its own `groupId` for it.
 */
export const COMPUTER_RESPONDER_METHODS = ['groups.computer.responders.choices', 'groups.computer.responders.save'] as const
export type ComputerResponderMethod = (typeof COMPUTER_RESPONDER_METHODS)[number]
export const COMPUTER_RESPONDER_VERSIONS: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(COMPUTER_RESPONDER_METHODS.map((method) => [method, 1]))
)
