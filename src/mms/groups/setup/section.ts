import type { GroupSetupPlan, SetupKey, SetupLine } from '../../../shared/groupSetup'

/** Said of what was given and can't be done now. */
export const NOT_NOW = 'That doesn’t work with this version of Mousse or this Group’s server now. It works again by itself once both can.'

/**
 * What can be done here now. Two come from what the Groups client here can hold to who was checked, which reading other channels needs. `reads`: bots' answers
 * (`groups.bots.reply.guarded`). `sums`: summaries of other channels (`groups.send.guarded`). `work`: bots can give work to other channels (`HANDOFFS_ON`).
 */
export type SetupOffers = { reads: boolean; sums: boolean; work: boolean }

/** Names for the owner's card: what the plan's keys stand for. */
export interface SetupNames {
  channel(key: SetupKey): string
  bot(key: SetupKey): string
}

/** What exists by the time a section's steps run. Asking for a key the plan does not have throws. */
export interface SetupPlace {
  /** Whose Groups these are (`ManagedHosted.groupsOwner`), the same from the owner's yes to the last step. */
  account: string
  groupId: string
  /** The personal bot that proposed it. */
  mousseBotId: string
  memberId: string
  channelId(key: SetupKey): string
  /** The bot's ID in this Group, never its `mousseBotId`. */
  botId(key: SetupKey): string
}

export interface SetupStepRun extends SetupPlace {
  /**
   * This step's operation ID: 32 hex digits made from the setup and the step's ID, so a repeat after a lost answer or a
   * restart is the same operation. A step with several writes derives one ID for each from it.
   */
  opId: string
  signal: AbortSignal
  /** Whether the owner's yes, their sign-in and this Mousse still stand. Look again right before each write. */
  still(): boolean
}

export interface SectionStep {
  /** Unique in the section, and the same each time the plan is read: `task:launch`. */
  id: string
  /** What it does, for the owner's progress list. */
  text: string
  /**
   * Does it, or finds it done: it may run again with the same `opId`. Throws `DomainRpcError`: a code of
   * `GROUP_SEND_PASSING` or `cannot_check` leaves it to be tried again, any other refuses it for good.
   */
  run(at: SetupStepRun): Promise<void>
}

/**
 * One part of a setup. Pure until a step runs: `read`, `lines` and `steps` ask nobody and write nothing.
 * Every right it gives is a line with `grants`; a step that would give more than its lines say is a bug.
 */
export interface GroupSetupSection<T = unknown> {
  /** Its key in `GroupSetupPlan.sections`. */
  id: string
  title: string
  /** The JSON schema of its part, for the tool a bot proposes a plan with. */
  schema: Record<string, unknown>
  /** The checked part, with nothing unknown left in it. Throws an `Error` whose words tell the bot what to fix. */
  read(part: unknown, plan: Pick<GroupSetupPlan, 'group' | 'channels' | 'bots'>): T
  /**
   * Why this bot may not have that part now, in words for it. Asked as it proposes (`fresh`) and again at its owner's yes, for
   * what is not in `done`. It asks the Group and writes nothing. The step checks for itself. Absent: any bot of the owner may.
   */
  refusal?(part: T, at: Pick<SetupPlace, 'groupId' | 'mousseBotId'>, fresh: boolean, done: ReadonlySet<string>): Promise<string | undefined>
  lines(part: T, names: SetupNames): SetupLine[]
  steps(part: T, names: SetupNames): SectionStep[]
  /**
   * The same part where not all of it can be done. `fresh`: a new plan, which may not ask for the rest. One that was proposed
   * before says what is left out, and has no step for it. What is in `done`, by step ID, was given already and stays as its
   * card said it. Absent: nothing of this part depends on that.
   */
  offering?(offers: SetupOffers, fresh: boolean, done?: ReadonlySet<string>): GroupSetupSection<T>
  /**
   * Whether the step with that operation ID was carried out, from what is kept here. Mousse can end before the setup notes it,
   * and then it is as given as what is in `done`. Absent: only `done` says so.
   */
  carriedOut?(at: Pick<SetupStepRun, 'account' | 'groupId' | 'opId'>): boolean
  /** What was given already and does nothing now. It is shown with the lines and is no part of a yes, as it gives nothing. */
  asleep?(part: T, names: SetupNames, now: SetupOffers, done: ReadonlySet<string>): SetupLine[]
}
