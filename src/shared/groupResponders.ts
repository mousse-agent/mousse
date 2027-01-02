import type { LlmProviderOption } from './settings'

/** Local controls for bots this computer runs. The keys, feed and posting operations stay in the service. */
export type ResponderPlace = { groupId: string; channelId: string; memberId: string }
export type ResponderModel = { instanceId: string; model: string }
export type ResponderSettings = ResponderModel & {
  name: string
  instructions: string
  /** Member IDs, including the owner. Nobody else can cause a model request. */
  allowed: string[]
  /** Everyone in the bot's channel, also who joins it later. `allowed` is then only the owner. */
  everyone?: true
  /** Another bot this person runs in the same channel. It gets this bot's posted answers, and may follow each up once. */
  followUp?: string
  /**
   * How it looks in the Group, as `wireBotLook` writes it. The Group keeps it, and everyone there sees it: a list gives the
   * one the Group has now. Left out of a save, the look stays.
   */
  look?: string
}
export type Responder = ResponderSettings & {
  botId: string
  state: 'ready' | 'connecting' | 'paused' | 'unavailable' | 'not_set_up'
  /** The other computer that runs it. Left out: this one. Read only. */
  computer?: { id: string; name: string; offline?: true }
}
export type ResponderChange = ResponderPlace & ResponderSettings & {
  /** Omitted only for a new Group bot. */
  botId?: string
  opId: string
  expectedRevision: string
  account: string
}
export type ResponderCalls = {
  'groups.responders.list': [ResponderPlace, {
    account: string
    models: (ResponderModel & { label: string })[]
    /** The same models by provider entry, as the model picker takes them. Absent from an older service. */
    providers?: LlmProviderOption[]
    bots: Responder[]
    /** Which bot of this person each personal bot in the Group is, for those of this computer, and the channel it answers in. */
    personal?: { botId: string; mousseBotId: string; channelId: string }[]
  }]
  'groups.responders.save': [ResponderChange, { botId: string }]
  'groups.responders.pause': [ResponderPlace & { botId: string; account: string }, Record<string, never>]
}
/** One of the person's other computers. `unavailable` says why no Group bot can run there. */
export type ResponderComputer = { node: string; name: string; offline?: true; unavailable?: string }
/**
 * Running a new bot on another of the person's computers. That computer checks the person and the Group itself, offers
 * its own models and runs the bot. Nothing of it falls back to this computer.
 */
export type ResponderComputerCalls = {
  'groups.responders.computers': [ResponderPlace, { computers: ResponderComputer[] }]
  /**
   * What one computer can run a Group bot on. Without `node`: this one, read without asking the Group's server.
   * `suggested` is never billed by use, and left out when that isn't known at once.
   */
  'groups.responders.choices': [ResponderPlace & { node?: string }, { node?: string; account: string; providers: LlmProviderOption[]; suggested?: ResponderModel }]
  /**
   * The bot of this person that another of their computers runs, and what it can run on there. `unchecked`: those that
   * could not be asked, and why, while it is not found.
   */
  'groups.responders.find': [ResponderPlace & { botId: string }, { bot?: Responder; providers?: LlmProviderOption[]; unchecked?: ResponderComputer[] }]
  'groups.responders.pause': [ResponderPlace & { botId: string; account: string; node?: string }, Record<string, never>]
  /** As `groups.responders.save`, on `node`, which with a `botId` runs that bot already. A repeat keeps its `opId` and `node`.
   * There a paused bot is turned on only with `resume`: the person may not see yet that it was paused. */
  'groups.responders.save': [ResponderChange & { node?: string; resume?: true }, { botId: string }]
}
export const RESPONDER_METHODS = [
  'groups.responders.list', 'groups.responders.save', 'groups.responders.pause',
  'groups.responders.computers', 'groups.responders.choices', 'groups.responders.find'
] as const satisfies readonly (keyof ResponderCalls | keyof ResponderComputerCalls)[]
