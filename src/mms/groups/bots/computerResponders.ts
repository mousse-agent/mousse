import type { ComputerResponderMethod } from '../../../shared/bridge/computerGroups'
import type { RoutedReply } from '../../../shared/bridge/routed'
import type { ResponderCalls, ResponderChange, ResponderComputer, ResponderComputerCalls, ResponderModel, ResponderPlace } from '../../../shared/groupResponders'
import type { LlmProviderOption } from '../../../shared/settings'
import type { ComputerGroupPeer, ComputerResponderService } from '../../bridge/routed/computerGroups'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { validComputerResponder } from '../validation'
import type { GroupResponders } from './GroupResponders'
import { refusal } from './responderWire'

/**
 * A new Group bot on another of the person's computers. The computer that will run it makes it: it checks the person, the
 * access and the Group by itself, registers the bot with a key of its own and uses its own models. The asking computer
 * sends only what was typed and chosen. Nothing ever runs on the asking computer instead.
 */

/** What goes to the other computer. Its Group is named by `spaceId`: a `groupId` holds on one computer only. */
type WirePlace = { spaceId: string; channelId: string; memberId: string }
type WireSave = WirePlace & Pick<ResponderChange, 'name' | 'instructions' | 'instanceId' | 'model' | 'opId' | 'expectedRevision' | 'look'>

const CHOICES_MS = 15_000
const SAVE_MS = 60_000
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code

// ---------- on the computer that runs the bot ----------

export class ServedResponders implements ComputerResponderService {
  constructor(
    private readonly deps: {
      responders: Pick<GroupResponders, 'available' | 'choicesAt' | 'save'>
      /** This computer's own Group for a Space (`GroupService.joinedHere`). It never joins one for this. */
      joined(spaceId: string): { groupId?: string; joining: boolean }
      /** Whose bots this computer runs. */
      account(): string | undefined
    }
  ) {}

  available(): boolean {
    return this.deps.responders.available()
  }

  async request(method: ComputerResponderMethod, raw: unknown, peer: ComputerGroupPeer): Promise<unknown> {
    if (!validComputerResponder(method, raw)) throw refusal('invalid_params')
    const account = this.deps.account()
    const still = () => !peer.lifetime.aborted && !!peer.evidence() && this.deps.account() === account
    if (!account || peer.agent !== false || peer.caller.starter !== peer.caller.node || !still()) throw refusal('not_available')
    const { spaceId, ...asked } = structuredClone(raw) as WirePlace | WireSave
    const { groupId, joining } = this.deps.joined(spaceId)
    if (!groupId) throw new DomainRpcError('not_in_group', 'This computer is not in this Group.', { joining })
    const place = { groupId, channelId: asked.channelId, memberId: asked.memberId }
    if (method === 'groups.computer.responders.choices') {
      const choices = await this.deps.responders.choicesAt(place)
      if (!still()) throw refusal('not_available')
      return choices
    }
    // Only its owner is on the list, and that grants nothing: who may ask it is chosen in the Group.
    return this.deps.responders.save({ ...(asked as Omit<WireSave, 'spaceId'>), ...place, account, allowed: [asked.memberId] }, still)
  }
}

// ---------- on the computer that asks ----------

export interface ComputerRespondersDeps {
  local: Pick<GroupResponders, 'choices' | 'list' | 'save' | 'pause'>
  account(): string | undefined
  computers(): { node: string; name: string; online: boolean; fullBotAccess?: boolean }[]
  /** Its proven pairing, while it is signed in to the same Mousse ID. */
  paired(node: string): { device: string; pairing: string } | undefined
  spaceOf(groupId: string): string | undefined
  call(node: string, method: ComputerResponderMethod, params: Record<string, unknown>, options: { deadlineMs: number }): Promise<RoutedReply>
}

type Input<M extends keyof ResponderComputerCalls> = ResponderComputerCalls[M][0]
type Output<M extends keyof ResponderComputerCalls> = ResponderComputerCalls[M][1]

/** The other computer could not be reached. Once a save was sent, that is `outcome_uncertain` instead. */
const AWAY = new Set<unknown>(['computer_offline', 'computer_connecting', 'computer_slow', 'peer_offline', 'route_unreachable', 'deadline_exceeded'])
/** These say that this try did nothing, not what became of an earlier one. */
const NOT_ASKED = new Set<unknown>(['peer_offline', 'not_available', 'not_in_group'])
/** The other computer said no, and made nothing. Any other answer leaves it open. */
const REFUSED = new Set<unknown>(['access_denied', 'forbidden', 'stale_revision', 'invalid_params', 'invalid_request', 'name_unavailable', 'limit', 'id_conflict', 'unsupported'])
/** Its secure storage failed, perhaps after the Group took the bot. The same request finishes it. */
const SEALED = new Set<unknown>(['unprotected', 'storage_unavailable'])

const text = (value: unknown): value is string => typeof value === 'string' && !!value && value.length <= 512
/** Only what the picker shows. */
function offered(value: unknown): { providers: LlmProviderOption[]; suggested?: ResponderModel } {
  const { providers, suggested } = (value ?? {}) as { providers?: unknown; suggested?: ResponderModel }
  if (!Array.isArray(providers)) throw refusal('not_available')
  const listed = providers.map((one): LlmProviderOption => {
    const { id, instanceId, label, models } = (one ?? {}) as LlmProviderOption
    if (!text(id) || !text(instanceId) || !text(label) || !Array.isArray(models) || !models.every((m) => text(m?.id) && text(m?.label)))
      throw refusal('not_available')
    return { id, instanceId, label, models: models.map((m) => ({ id: m.id, label: m.label })) }
  })
  const start = listed.some((one) => one.instanceId === suggested?.instanceId && one.models.some((m) => m.id === suggested?.model))
  return { providers: listed, ...(suggested && start ? { suggested: { instanceId: suggested.instanceId, model: suggested.model } } : {}) }
}

export class ComputerResponders {
  /** Requests whose outcome is not known, and the computer each went to. */
  private readonly uncertain = new Map<string, string>()

  constructor(private readonly deps: ComputerRespondersDeps) {}

  list(place: ResponderPlace): Promise<ResponderCalls['groups.responders.list'][1]> {
    return this.deps.local.list(place)
  }

  pause(input: ResponderCalls['groups.responders.pause'][0]): Promise<Record<string, never>> {
    return this.deps.local.pause(input)
  }

  /** The person's other computers, as New bot lists them. None for a self-hosted Group: each computer is its own member there. */
  async computers({ groupId }: Input<'groups.responders.computers'>): Promise<Output<'groups.responders.computers'>> {
    if (!this.deps.spaceOf(groupId)) return { computers: [] }
    return {
      computers: this.deps.computers().map(({ node, name, online, fullBotAccess }): ResponderComputer => {
        if (!online) return { node, name, offline: true, unavailable: `${name} is offline.` }
        if (!this.deps.paired(node)) return { node, name, unavailable: `${name} is not signed in to your Mousse ID.` }
        return fullBotAccess ? { node, name } : { node, name, unavailable: `Needs Full on ${name}.` }
      })
    }
  }

  async choices(input: Input<'groups.responders.choices'>): Promise<Output<'groups.responders.choices'>> {
    const { node, ...place } = input
    if (!node) return this.deps.local.choices()
    const { account, wire, same } = this.bound(node, place)
    const reply = await this.ask(node, 'groups.computer.responders.choices', wire, CHOICES_MS)
    if (!same()) throw refusal('stale_revision')
    return { node, account, ...offered(reply) }
  }

  /**
   * On `node`, or here without one. The same request goes only to the computer it first went to. While it is not known
   * whether that one made the bot, not reaching it now does not make it a no.
   */
  async save(input: Input<'groups.responders.save'>): Promise<{ botId: string }> {
    const { node, ...change } = input
    const { opId } = change
    const went = this.uncertain.get(opId)
    if (went !== undefined && went !== node) throw refusal('id_conflict')
    if (!node) return this.deps.local.save(change)
    // Only a new bot, with nobody but its owner on the list. One that is there is changed on the computer that runs it.
    if (change.botId || change.followUp || change.everyone || change.allowed.length !== 1 || change.allowed[0] !== change.memberId) throw refusal('invalid_params')
    const { account, wire, same } = this.bound(node, change, went !== undefined)
    if (change.account !== account) throw refusal('stale_revision')
    const { name, instructions, instanceId, model, expectedRevision, look } = change
    const sent: WireSave = { ...wire, name, instructions, instanceId, model, opId, expectedRevision, ...(look ? { look } : {}) }
    this.uncertain.set(opId, node)
    let botId: unknown
    try {
      botId = ((await this.ask(node, 'groups.computer.responders.save', sent, SAVE_MS)) as { botId?: unknown } | null)?.botId
    } catch (error) {
      const code = codeOf(error)
      if (!REFUSED.has(code) && !SEALED.has(code) && (went !== undefined || !NOT_ASKED.has(code))) throw refusal('outcome_uncertain')
      if (!SEALED.has(code)) this.uncertain.delete(opId)
      throw error
    }
    if (typeof botId !== 'string' || !/^[a-f0-9]{32}$/.test(botId)) throw refusal('outcome_uncertain')
    this.uncertain.delete(opId)
    // It was made for whoever asked. Another person who signed in here meanwhile is told nothing of it.
    if (!same()) throw refusal('stale_revision')
    return { botId }
  }

  private bound(node: string, { groupId, channelId, memberId }: ResponderPlace, sentBefore = false) {
    const account = this.deps.account()
    const spaceId = this.deps.spaceOf(groupId)
    const peer = this.deps.paired(node)
    if (!account || !spaceId || !peer) throw refusal(sentBefore ? 'outcome_uncertain' : 'not_available')
    const wire: WirePlace = { spaceId, channelId, memberId }
    const same = () => {
      const now = this.deps.paired(node)
      return this.deps.account() === account && now?.device === peer.device && now.pairing === peer.pairing
    }
    return { account, wire, same }
  }

  private async ask(node: string, method: ComputerResponderMethod, params: Record<string, unknown>, deadlineMs: number): Promise<unknown> {
    let reply: RoutedReply
    try {
      reply = await this.deps.call(node, method, params, { deadlineMs })
    } catch (error) {
      throw AWAY.has(codeOf(error)) ? refusal('peer_offline') : error
    }
    if (reply.ok) return reply.result
    throw new DomainRpcError(reply.error.code, reply.error.message, reply.error.details)
  }
}
