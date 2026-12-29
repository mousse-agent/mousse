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
}
export type Responder = ResponderSettings & {
  botId: string
  state: 'ready' | 'connecting' | 'paused' | 'unavailable' | 'not_set_up'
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
    bots: Responder[]
  }]
  'groups.responders.save': [ResponderChange, { botId: string }]
  'groups.responders.pause': [ResponderPlace & { botId: string; account: string }, Record<string, never>]
}
export const RESPONDER_METHODS = [
  'groups.responders.list', 'groups.responders.save', 'groups.responders.pause'
] as const satisfies readonly (keyof ResponderCalls)[]
