import type { GroupAnswerInput, GroupEditMessage, GroupMessage, GroupRemoveMessage } from './groupMessages'

/**
 * What a person does with a message that stands in a channel already. `answer`: with a question, whose answer they choose
 * or take back.
 */
export type GroupChangeRequest =
  | { kind: 'edit'; input: GroupEditMessage }
  | { kind: 'remove'; input: GroupRemoveMessage }
  | { kind: 'answer'; input: GroupAnswerInput }

/**
 * A change kept on this computer until the Group's server answered it. MMS sends it, not the window, so it arrives also
 * when that window or Mousse was closed meanwhile.
 *
 * - `waiting`: on its way, however long that takes.
 * - `saved`: the server has it. Told for a moment, with the `message` as it stands now.
 * - `refused`: nothing was written, and it stays for the person. `why`: `changed` when somebody was faster, then
 *   `message` is the newest; `removed` or `expired` when nothing is left to change, or to choose; or the code of the
 *   refusal.
 */
export type GroupChange = GroupChangeRequest & {
  order: number
  state: 'waiting' | 'saved' | 'refused'
  why?: string
  message?: GroupMessage
  /** It could not be written to the disk, so it ends with this run of Mousse. */
  unkept?: true
}

/** Local windows only. `owner`: whose Groups these are, as for `groups.unsent.save`. */
export type GroupChangeCalls = {
  /**
   * An edit takes the place of an earlier one of that message which did not get through, a choice of an answer that of an
   * earlier choice, and a removal that of both.
   * `hold`: the window still reads the files of a message to be removed. It goes out when the same is asked without
   * `hold`, or by itself after `GROUP_CHANGE_HOLD_MS`.
   */
  'groups.changes.make': [GroupChangeRequest & { owner: string; hold?: true }, Record<string, never>]
  'groups.changes.list': [{ owner: string }, { changes: GroupChange[] }]
  /** The person lets go of one that was refused. */
  'groups.changes.drop': [{ owner: string; opId: string }, Record<string, never>]
}
export type GroupChangeMethod = keyof GroupChangeCalls
export const GROUP_CHANGE_METHODS = ['groups.changes.make', 'groups.changes.list', 'groups.changes.drop'] as const satisfies readonly GroupChangeMethod[]
/** How long a removal waits for the window to read the files it takes away. */
export const GROUP_CHANGE_HOLD_MS = 10_000
