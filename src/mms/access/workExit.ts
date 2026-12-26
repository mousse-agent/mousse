import type { Starter } from '../../shared/access'
import type { NodeId } from '../../shared/net'
import type { BotCarrier } from '../bridge/routed/BotCarrier'
import { DomainRpcError } from '../protocol/domainRegistry'
import { OtherComputerBotRefusal, type OtherComputersBotsPort } from '../protocol/otherComputersBotsPort'
import type { RemoteComputersPort } from '../protocol/remoteComputersPort'
import type { StarterAccess } from './AccessGate'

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
  /** Why work of `starter` stays on this computer; undefined while it may leave. */
  refusal(starter: Starter): DomainRpcError | undefined
  /** The devices its calls name to another computer, by what every computer knows each by; undefined while it stays here. */
  namesOf(starter: Starter): readonly string[] | undefined
  /** What a phone asks of this computer's speech, passed on to the one chosen under "Run on". */
  speechLeaves(node: NodeId): boolean
}

/** The code of the refusal, the same for a thread, a subagent, a bot and a Stop. */
export const STAYS_HERE = 'stays_here'

/**
 * `clientsFor`: the clients whose calls name the devices `startedFrom` answers, asked at each call. `identityOf`: what
 * every computer knows a device by. `nameOf`: what this one calls it.
 */
export function workExit(
  clientsFor: (startedFrom: () => readonly string[]) => WorkClients,
  access: StarterAccess,
  { identityOf, nameOf }: { identityOf(node: NodeId): string | undefined; nameOf(node: NodeId): string }
): WorkExit {
  const stays = (starter: Starter): { refusal: DomainRpcError } | { startedFrom: string[] } => {
    const why = (message: string) => ({ refusal: new DomainRpcError(STAYS_HERE, `${message} Nothing was sent.`) })
    if (starter === 'unknown') return why("Mousse can't tell which device this work came from, so it stays on this computer. The user can start it again with a message of their own.")
    if (!access.mayLeave(starter)) return why('A device this work came from no longer has Full on this computer, so it stays here.')
    const startedFrom: string[] = []
    for (const node of access.namedFrom(starter)) {
      const identity = identityOf(node)
      if (identity === undefined) return why(`Other computers can't be told that this work came from ${nameOf(node)}, so it stays on this computer.`)
      startedFrom.push(identity)
    }
    return { startedFrom: startedFrom.sort() }
  }
  const refusal: WorkExit['refusal'] = (starter) => {
    const answer = stays(starter)
    return 'refusal' in answer ? answer.refusal : undefined
  }
  return {
    refusal,
    namesOf: (starter) => {
      const answer = stays(starter)
      return 'refusal' in answer ? undefined : answer.startedFrom
    },
    speechLeaves: (node) => access.mayLeave(node),
    forStarter: (starter) => {
      const clients = clientsFor(() => {
        const answer = stays(starter)
        if ('refusal' in answer) throw answer.refusal
        return answer.startedFrom
      })
      const ask = (): void => {
        const refused = refusal(starter)
        if (refused) throw refused
      }
      const botsStay = (): OtherComputerBotRefusal | undefined => {
        const refused = refusal(starter)
        return refused && new OtherComputerBotRefusal(STAYS_HERE, refused.message)
      }
      const askBots = (): void => {
        const refused = botsStay()
        if (refused) throw refused
      }
      const { bots } = clients
      return {
        computers: guarded(clients.computers, ask),
        bots: {
          ...bots,
          list: () => (botsStay() ? { bots: [], computers: [] } : bots.list()),
          stays: botsStay,
          send: async (...message) => { askBots(); return bots.send(...message) },
          ...(bots.news ? { news: async (...news) => { askBots(); return bots.news!(...news) } } : {}),
          ...(bots.threadMessage ? { threadMessage: async (...message) => { askBots(); return bots.threadMessage!(...message) } } : {})
        },
        carry: async (input) => { ask(); return clients.carry(input) }
      }
    }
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
