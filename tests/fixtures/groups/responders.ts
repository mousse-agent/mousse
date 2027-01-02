import type { Responder, ResponderCalls, ResponderComputer, ResponderComputerCalls } from '../../../src/shared/groupResponders'
import type { LlmProviderOption } from '../../../src/shared/settings'
import { ROLLUP_CREATE, type Rollup, type RollupRequest } from '../../../src/shared/groupRollups'
import type { atlas } from './atlas'

const coded = (code: string) => Object.assign(new Error(code), { code })

/** Stands in for the service that runs a person's Group bots: accounts, revisions and one bot per operation. */
export function responders(api: ReturnType<typeof atlas>) {
  const done = new Map<string, string>()
  const state = {
    account: 'account-mina',
    models: [
      { instanceId: 'claude', model: 'sonnet', label: 'Claude Sonnet' },
      { instanceId: 'openai', model: 'mini', label: 'GPT mini' }
    ],
    /** What each computer offers ('' is this one), and the others there are. */
    providers: new Map<string, LlmProviderOption[]>([['', [
      { id: 'claude', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'sonnet', label: 'Claude Sonnet' }] },
      { id: 'openai', instanceId: 'openai', label: 'OpenAI', models: [{ id: 'mini', label: 'GPT mini' }] }
    ]]]),
    computers: [] as ResponderComputer[],
    /** Bots that another computer runs, by bot. */
    elsewhere: new Map<string, Responder>(),
    /** By channel: a bot answers where it was set up. */
    bots: new Map<string, Responder[]>(),
    saves: [] as ResponderComputerCalls['groups.responders.save'][0][],
    rollup: async (_request: RollupRequest): Promise<Rollup> => ({ text: '- Jo ships the poster on Friday.\n- Decided: the blue version.\n- Open: who prints it?', through: '42', messages: 42 }),
    /** The next save is kept and its answer lost. */
    loseAnswer: false,
    /** Which personal bot of this person each of these Group bots is, for those this computer runs, and where it answers. */
    personal: [] as { botId: string; mousseBotId: string; channelId: string }[]
  }
  const here = (channelId: string) => state.bots.get(channelId) ?? []
  const request = async (method: string, input: never): Promise<unknown> => {
    if (method === 'groups.responders.list') {
      const { channelId } = input as ResponderCalls['groups.responders.list'][0]
      return structuredClone({ account: state.account, models: state.models, bots: here(channelId), ...(state.personal.length ? { personal: state.personal } : {}) })
    }
    if (method === 'groups.responders.computers') return structuredClone({ computers: state.computers })
    if (method === 'groups.responders.choices') {
      const { node } = input as ResponderComputerCalls['groups.responders.choices'][0]
      const providers = state.providers.get(node ?? '')
      if (!providers) throw coded('not_available')
      const first = providers[0]
      return structuredClone({
        ...(node ? { node } : {}), account: state.account, providers,
        ...(first ? { suggested: { instanceId: first.instanceId!, model: first.models[0].id } } : {})
      })
    }
    if (method === 'groups.responders.find') {
      const bot = state.elsewhere.get((input as ResponderComputerCalls['groups.responders.find'][0]).botId)
      const home = bot && state.computers.find((one) => one.node === bot.computer!.id)
      if (bot && home && !home.unavailable) return structuredClone({ bot, providers: state.providers.get(home.node) ?? [] })
      return structuredClone({ unchecked: state.computers.filter((one) => one.unavailable) })
    }
    if (method === 'groups.responders.pause') {
      const { channelId, botId, account, node } = input as ResponderComputerCalls['groups.responders.pause'][0]
      if (account !== state.account) throw coded('stale_revision')
      if (node) {
        state.elsewhere.get(botId)!.state = 'paused'
        return {}
      }
      here(channelId).find((bot) => bot.botId === botId)!.state = 'paused'
      return {}
    }
    if (method === ROLLUP_CREATE) return structuredClone(await state.rollup(input as RollupRequest))
    if (method !== 'groups.responders.save') throw coded('method_not_available')
    const change = structuredClone(input as ResponderComputerCalls['groups.responders.save'][0])
    state.saves.push(change)
    if (change.account !== state.account) throw coded('stale_revision')
    let botId = done.get(change.opId)
    if (!botId) {
      if (change.expectedRevision !== api.group.revision) throw coded('stale_revision')
      if (change.node && !change.resume && state.elsewhere.get(change.botId ?? '')?.state === 'paused') throw coded('stale_revision')
      const { name, instanceId, model, instructions, allowed, everyone, followUp, look } = change
      botId = change.botId ?? 'made-' + (done.size + 1)
      done.set(change.opId, botId)
      const away = change.node ? state.elsewhere.get(botId) : undefined
      const bot: Responder = { botId, name, instanceId, model, instructions, allowed, ...(everyone ? { everyone } : {}), ...(followUp ? { followUp } : {}), ...(look ? { look } : {}), state: 'connecting' }
      if (away) state.elsewhere.set(botId, { ...bot, state: 'ready', computer: away.computer })
      else state.bots.set(change.channelId, [...here(change.channelId).filter((b) => b.botId !== botId), bot])
      if (!change.botId) {
        await api['groups.channels.info']({ groupId: change.groupId, channelId: change.channelId })
        api.group.bots.push({ botId, name, ownerMemberId: change.memberId, online: true, ...(look ? { look } : {}) })
        api.group.revision = String(BigInt(api.group.revision) + 1n)
      }
    }
    if (state.loseAnswer) {
      state.loseAnswer = false
      throw coded('timeout')
    }
    return { botId }
  }
  return { state, request }
}
