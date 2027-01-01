/**
 * One owner approval for a whole Group setup: a personal bot proposes a plan, its owner reads all of it on one card, and
 * Mousse then does exactly that plan as the owner. The bot never holds a right to change a Group: it can only propose.
 *
 * The plan names things by a `key` of its own (`lead`, `design`), because nothing it makes has an ID before the owner
 * agreed. `GroupSetupSection` is how each part of a setup (channels, tools, schedules, ...) takes part.
 */

/** A name inside one plan. Lower case, digits and dashes, at most 40. Never shown in place of a name. */
export type SetupKey = string
export const isSetupKey = (value: unknown): value is SetupKey => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(value)

export type SetupChannel = {
  key: SetupKey
  /** An existing channel of an existing Group. Left out: a new one, which only the owner can read at first. */
  channelId?: string
  /** The Group's own channel that everyone in it reads (`general`). It has no `channelId` here, also in an existing Group. */
  general?: true
  name: string
}
export type SetupBot = {
  key: SetupKey
  /** A personal bot of this owner that exists already. A plan never makes or copies one. */
  mousseBotId?: string
  /** Or a new bot of this Group alone, which runs on the owner's computer and account. Exactly one of the two. */
  make?: { name: string; instanceId: string; model: string }
  /** The channel it is added in: a bot answers in one channel of a Group. */
  channel: SetupKey
  /** What it is for in this Group, as everyone there reads it. Of a new bot: its instructions. */
  about: string
  /** Who can ask it there. Everyone: whoever reads its channel, also who joins later. */
  askedBy: 'owner' | 'everyone'
}

/** What a personal bot proposes. `sections`: the parts other than the Group, its channels and its bots, by section ID. */
export type GroupSetupPlan = {
  version: 1
  group: { groupId: string } | { name: string }
  channels: SetupChannel[]
  bots: SetupBot[]
  sections: Record<string, unknown>
}

/** One line of the owner's card. `grants`: it lets somebody do something they could not do before, and is shown as that. */
export type SetupLine = { text: string; grants?: true }
export type SetupLines = { title: string; lines: SetupLine[] }

/**
 * A setup's steps, in order. `uncertain`: it was sent, and whether it took effect is not known; the same step with the same
 * operation ID settles it. `refused`: the Group said no, and only a new plan can change that.
 */
export type SetupStepState = 'waiting' | 'running' | 'done' | 'uncertain' | 'refused'
export type SetupStep = { id: string; text: string; state: SetupStepState; reason?: string }

/**
 * `proposed`: waits for the owner. `stopped`: something is left to do, and only the owner's Try again goes on. `ended`: the
 * owner said no or gave it up; what was done stays, and is listed.
 */
export type GroupSetupState = 'proposed' | 'running' | 'stopped' | 'done' | 'ended'
export type GroupSetup = {
  setupId: string
  /** The personal bot that proposed it. */
  mousseBotId: string
  botName: string
  state: GroupSetupState
  /** While `running`: it does nothing until the Group can be reached or its owner presses Try again. */
  waits?: true
  /** Covers the plan, every line shown and the account: a yes counts for exactly this. While `running`, that of the yes it has. */
  digest: string
  groupName: string
  groupId?: string
  lines: SetupLines[]
  steps: SetupStep[]
  createdAt: number
}
/** Refusals of a setup that a window has words for: what was shown is not what it is now. */
export const SETUP_CHANGED = 'setup_changed'

/** For a local window alone. A bot, an agent's thread and another device reach none of these. */
export type GroupSetupCalls = {
  /** Of one personal bot, newest first. */
  'groups.setup.list': [{ mousseBotId: string }, { setups: GroupSetup[] }]
  /** The owner's yes to what `digest` covers. After `stopped`, or while it `waits`, the same call goes on with what is left, never with more. */
  'groups.setup.approve': [{ setupId: string; digest: string }, GroupSetup]
  'groups.setup.end': [{ setupId: string }, GroupSetup]
}
/** The tools a personal bot reads the choices with and proposes a plan with. Neither changes a Group. */
export const GROUP_SETUP_READ_TOOL = 'group_setup_read'
export const GROUP_SETUP_PROPOSE_TOOL = 'group_setup_propose'
export type GroupSetupMethod = keyof GroupSetupCalls
export const GROUP_SETUP_METHODS = [
  'groups.setup.list', 'groups.setup.approve', 'groups.setup.end'
] as const satisfies readonly GroupSetupMethod[]
