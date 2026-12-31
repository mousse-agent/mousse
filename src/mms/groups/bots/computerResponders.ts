import type { ComputerResponderMethod } from '../../../shared/bridge/computerGroups'
import type { RoutedReply } from '../../../shared/bridge/routed'
import type { Responder, ResponderCalls, ResponderChange, ResponderComputer, ResponderComputerCalls, ResponderModel, ResponderPlace } from '../../../shared/groupResponders'
import type { ReportingCopy } from '../../../shared/groupReporting'
import type { LlmProviderOption } from '../../../shared/settings'
import type { ComputerGroupPeer, ComputerResponderService } from '../../bridge/routed/computerGroups'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { validComputerResponder } from '../validation'
import type { GroupResponders } from './GroupResponders'
import { refusal } from './responderWire'

/**
 * A Group bot on another of the person's computers. The computer that runs it makes and changes it: it checks the person,
 * the access and the Group by itself, registers the bot with a key of its own and uses its own models. The asking computer
 * sends only what was typed and chosen. Nothing ever runs on the asking computer instead.
 */

/** What goes to the other computer. Its Group is named by `spaceId`: a `groupId` holds on one computer only. */
type WirePlace = { spaceId: string; channelId: string; memberId: string }
type WireSave = WirePlace & Pick<ResponderChange, 'name' | 'instructions' | 'instanceId' | 'model' | 'opId' | 'expectedRevision' | 'look'>
type WireBot = WirePlace & { botId: string }
/** A bot that is there keeps its name and its people. */
type WireChange = WireBot & Omit<WireSave, 'name'> & { resume?: true }
/** What is told of a bot. Whom it once let in is not. */
type WireShown = Pick<Responder, 'name' | 'instructions' | 'instanceId' | 'model' | 'look' | 'state'>

const CHOICES_MS = 15_000
const SAVE_MS = 60_000
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code

// ---------- on the computer that runs the bot ----------

export class ServedResponders implements ComputerResponderService {
  constructor(
    private readonly deps: {
      responders: Pick<GroupResponders, 'available' | 'choicesAt' | 'list' | 'save' | 'pause'>
      /** This computer's own Group for a Space (`GroupService.joinedHere`). It never joins one for this. */
      joined(spaceId: string): { groupId?: string; joining: boolean }
      /** Whose bots this computer runs. */
      account(): string | undefined
      /** Who reports to whom, as set on this computer (`ReportingLines.told`). */
      reporting?(groupId: string): ReportingCopy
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
    const { spaceId, ...asked } = structuredClone(raw) as WirePlace | WireSave | WireChange
    const { groupId, joining } = this.deps.joined(spaceId)
    if (!groupId) throw new DomainRpcError('not_in_group', 'This computer is not in this Group.', { joining })
    if (method === 'groups.computer.responders.reporting') {
      if (!this.deps.reporting) throw refusal('not_available')
      return this.deps.reporting(groupId)
    }
    const place = { groupId, channelId: asked.channelId, memberId: asked.memberId }
    if (method === 'groups.computer.responders.choices') {
      const choices = await this.deps.responders.choicesAt(place)
      if (!still()) throw refusal('not_available')
      return choices
    }
    if (method !== 'groups.computer.responders.save') return this.ofBot(method, place, asked as Omit<WireBot, 'spaceId'>, account, still)
    // Only its owner is on the list, and that grants nothing: who may ask it is chosen in the Group.
    return this.deps.responders.save({ ...(asked as Omit<WireSave, 'spaceId'>), ...place, account, allowed: [asked.memberId] }, still)
  }

  /** A bot this computer runs already, for its owner alone: the list has no other, and no personal bot. */
  private async ofBot(method: ComputerResponderMethod, place: ResponderPlace, asked: Omit<WireBot, 'spaceId'>, account: string, still: () => boolean) {
    const { responders } = this.deps
    const { botId } = asked
    if (method === 'groups.computer.responders.pause') return responders.pause({ ...place, botId, account })
    const { bots, providers = [] } = await responders.list(place)
    if (!still()) throw refusal('not_available')
    const bot = bots.find((one) => one.botId === botId)
    if (method === 'groups.computer.responders.read') {
      if (!bot) return {}
      const { name, instructions, instanceId, model, look, state } = bot
      const shown: WireShown = { name, instructions, instanceId, model, state, ...(look ? { look } : {}) }
      return { bot: shown, providers }
    }
    if (!bot) throw refusal('not_found')
    const { name, allowed, everyone, followUp } = bot
    const { opId, expectedRevision, instructions, instanceId, model, look, resume } = asked as Omit<WireChange, 'spaceId'>
    return responders.save({
      ...place, account, botId, opId, expectedRevision, name, instructions, instanceId, model, allowed,
      ...(everyone ? { everyone } : {}), ...(followUp ? { followUp } : {}), ...(look ? { look } : {})
    }, still, resume === true)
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
/** The other computer takes no such request from this one. Also only before a change was sent. */
const NOT_LET_IN = new Set<unknown>(['computer_forbidden', 'unknown_computer', 'computer_outdated'])
/** These say that this try did nothing, not what became of an earlier one. */
const NOT_ASKED = new Set<unknown>(['peer_offline', 'not_available', 'not_in_group'])
/** The other computer said no, and made nothing. Any other answer leaves it open. */
const REFUSED = new Set<unknown>(['not_found', 'access_denied', 'forbidden', 'stale_revision', 'invalid_params', 'invalid_request', 'name_unavailable', 'limit', 'id_conflict', 'unsupported'])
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

const STATES = new Set<unknown>(['ready', 'connecting', 'paused', 'unavailable', 'not_set_up'] satisfies Responder['state'][])
const words = (value: unknown, most: number): value is string => typeof value === 'string' && value.length <= most
/** The bot as that computer has it, or undefined where it doesn't run it. */
function shown(value: unknown, botId: string, memberId: string, computer: NonNullable<Responder['computer']>): Responder | undefined {
  const { bot } = (value ?? {}) as { bot?: WireShown }
  if (bot === undefined) return
  const { name, instructions, instanceId, model, look, state } = bot ?? {}
  if (!text(name) || !words(instructions, 2000) || !words(instanceId, 512) || !words(model, 512) || !STATES.has(state) ||
      (look !== undefined && !words(look, 64))) throw refusal('not_available')
  return { botId, name, instructions, instanceId, model, state, allowed: [memberId], ...(look ? { look } : {}), computer }
}

export class ComputerResponders {
  /** Requests whose outcome is not known, and the computer each went to. */
  private readonly uncertain = new Map<string, string>()

  constructor(private readonly deps: ComputerRespondersDeps) {}

  list(place: ResponderPlace): Promise<ResponderCalls['groups.responders.list'][1]> {
    return this.deps.local.list(place)
  }

  /** Repeated, it changes nothing, so a lost answer only means to look again. */
  async pause(input: Input<'groups.responders.pause'>): Promise<Record<string, never>> {
    const { node, ...asked } = input
    if (!node) return this.deps.local.pause(asked)
    const { account, wire } = this.bound(node, asked)
    if (asked.account !== account) throw refusal('stale_revision')
    await this.ask(node, 'groups.computer.responders.pause', { ...wire, botId: asked.botId }, CHOICES_MS)
    return {}
  }

  /**
   * Which of the person's other computers runs a bot. All are asked at once and none is waited for once one says that it
   * does. One that has the bot's key but was never set up counts only when no other runs it.
   */
  async find({ botId, ...place }: Input<'groups.responders.find'>): Promise<Output<'groups.responders.find'>> {
    const { computers } = await this.computers(place)
    const unchecked: ResponderComputer[] = []
    let found: { bot: Responder; providers: LlmProviderOption[] } | undefined
    await new Promise<void>((done) => {
      let left = computers.length
      if (!left) done()
      for (const computer of computers)
        void this.lookOn(computer, place, botId).then((there) => {
          if (there && 'unavailable' in there) unchecked.push(there)
          else if (there && (!found || found.bot.state === 'not_set_up')) found = there
          if (!--left || (found && found.bot.state !== 'not_set_up')) done()
        })
    })
    return found ? { ...found } : unchecked.length ? { unchecked: [...unchecked] } : {}
  }

  private async lookOn(computer: ResponderComputer, place: ResponderPlace, botId: string) {
    const { node, name, unavailable } = computer
    if (unavailable) return { ...computer, unavailable }
    try {
      const { wire, same } = this.bound(node, place)
      const reply = await this.ask(node, 'groups.computer.responders.read', { ...wire, botId }, CHOICES_MS)
      if (!same()) throw refusal('stale_revision')
      const bot = shown(reply, botId, place.memberId, { id: node, name })
      return bot && { bot, providers: offered(reply).providers }
    } catch (error) {
      const code = codeOf(error)
      if (code === 'not_in_group') return
      return code === 'peer_offline'
        ? { node, name, offline: true as const, unavailable: `${name} is offline.` }
        : { node, name, unavailable: `${name} can’t be asked now. It may need an update.` }
    }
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
    const { node, resume, ...change } = input
    const { opId } = change
    const went = this.uncertain.get(opId)
    if (went !== undefined && went !== node) throw refusal('id_conflict')
    if (!node) return this.deps.local.save(change)
    // With nobody but its owner on the list. That computer keeps the name and the people of a bot it runs already.
    if (change.followUp || change.everyone || change.allowed.length !== 1 || change.allowed[0] !== change.memberId) throw refusal('invalid_params')
    const { account, wire, same } = this.bound(node, change, went !== undefined)
    if (change.account !== account) throw refusal('stale_revision')
    const { botId: changed, name, instructions, instanceId, model, expectedRevision, look } = change
    const set = { ...wire, instructions, instanceId, model, opId, expectedRevision, ...(look ? { look } : {}) }
    if (resume && !changed) throw refusal('invalid_params')
    const [method, sent]: [ComputerResponderMethod, WireSave | WireChange] = changed
      ? ['groups.computer.responders.change', { ...set, botId: changed, ...(resume ? { resume } : {}) }]
      : ['groups.computer.responders.save', { ...set, name }]
    this.uncertain.set(opId, node)
    let botId: unknown
    try {
      botId = ((await this.ask(node, method, sent, SAVE_MS)) as { botId?: unknown } | null)?.botId
    } catch (error) {
      const code = codeOf(error)
      if (!REFUSED.has(code) && !SEALED.has(code) && (went !== undefined || !NOT_ASKED.has(code))) throw refusal('outcome_uncertain')
      if (!SEALED.has(code)) this.uncertain.delete(opId)
      throw error
    }
    if (typeof botId !== 'string' || !/^[a-f0-9]{32}$/.test(botId) || (changed && botId !== changed)) throw refusal('outcome_uncertain')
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
      const code = codeOf(error)
      throw AWAY.has(code) ? refusal('peer_offline') : NOT_LET_IN.has(code) ? refusal('not_available') : error
    }
    if (reply.ok) return reply.result
    throw new DomainRpcError(reply.error.code, reply.error.message, reply.error.details)
  }
}
