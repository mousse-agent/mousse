import { type Starter } from '../../shared/accessByPerson'
import type { NodeId } from '../../shared/net'
import type { BotCarrier } from '../bridge/routed/BotCarrier'
import { DomainRpcError } from '../protocol/domainRegistry'
import { OtherComputerBotRefusal, type OtherComputersBotsPort } from '../protocol/otherComputersBotsPort'
import type { RemoteComputersPort } from '../protocol/remoteComputersPort'
import type { StarterAccess } from './PersonAccess'

/** What work may use to reach another computer. */
export interface WorkClients {
  /** The agents' port, with the copies of the other computers' lists. */
  computers: RemoteComputersPort
  /** The bots' port. */
  bots: OtherComputersBotsPort
  /** Hands on what a bot of one other computer wrote for a bot of a third. */
  carry: BotCarrier['carry']
}

/** The one way out. Only the place that puts the bridge together holds a client without a starter. */
export interface WorkExit {
  /** What work of `starter` reaches other computers with. Each call asks when it is made, and throws `refusal`. */
  forStarter(starter: Starter): WorkClients
  /** Why work of `starter` stays on this computer; undefined while it may leave, or while `node` is where it came from. */
  refusal(starter: Starter, node?: string): DomainRpcError | undefined
  /** What a phone asks of this computer's speech, passed on to the one its owner chose under "Run on". */
  speechLeaves(node: NodeId): boolean
}

/** The code of the refusal, the same for a thread, a subagent, a bot and a Stop. */
export const STAYS_HERE = 'stays_here'

/** `nameOf`: what this computer calls the device a piece of work came from. */
export function workExit(clients: WorkClients, access: StarterAccess, nameOf: (node: NodeId) => string): WorkExit {
  const refusal: WorkExit['refusal'] = (starter, node) => {
    if (access.mayLeave(starter) || (node !== undefined && access.sameStarter(starter, node as NodeId))) return undefined
    if (starter === 'unknown' || starter === 'local')
      return new DomainRpcError(STAYS_HERE, "Mousse can't tell who started this work, so it stays on this computer. Nothing was sent. The user can start it again with a message of their own.")
    const name = nameOf(starter)
    return new DomainRpcError(STAYS_HERE, `This work was started from ${name}, so it stays on this computer and reaches no other one. Nothing was sent. Start this from a thread on ${name}.`)
  }
  const ask = (starter: Starter): void => {
    const refused = refusal(starter)
    if (refused) throw refused
  }
  const botsFor = (starter: Starter): OtherComputersBotsPort => {
    const { bots } = clients
    // An answer goes back to the computer whose bot asked.
    const reaches = (node: string): boolean => refusal(starter, node) === undefined
    const stays = (node: string): OtherComputerBotRefusal | undefined => {
      const refused = refusal(starter, node)
      return refused && new OtherComputerBotRefusal(STAYS_HERE, refused.message)
    }
    const askFor = (node: string): void => {
      const refused = stays(node)
      if (refused) throw refused
    }
    return {
      list: () => {
        const { bots: listed, computers } = bots.list()
        return { bots: listed.filter((bot) => reaches(bot.node)), computers: computers.filter((computer) => reaches(computer.node)) }
      },
      computerName: (node) => bots.computerName(node),
      computerVersion: (node) => bots.computerVersion?.(node),
      stays,
      send: async (node, ...rest) => { askFor(node); return bots.send(node, ...rest) },
      ...(bots.news ? { news: async (node, ...rest) => { askFor(node); return bots.news!(node, ...rest) } } : {}),
      ...(bots.threadMessage ? { threadMessage: async (node, ...rest) => { askFor(node); return bots.threadMessage!(node, ...rest) } } : {})
    }
  }
  return {
    refusal,
    speechLeaves: (node) => access.mayLeave(node),
    forStarter: (starter) => ({
      computers: guarded(clients.computers, () => ask(starter)),
      bots: botsFor(starter),
      carry: async (input) => { ask(starter); return clients.carry(input) }
    })
  }
}

/** `client` with every method asking first, so one added later asks too. */
function guarded<T extends object>(client: T, ask: () => void): T {
  return new Proxy(client, {
    get: (target, key) => {
      const value: unknown = Reflect.get(target, key)
      return typeof value === 'function' ? (...args: unknown[]) => { ask(); return value.apply(target, args) } : value
    }
  })
}
