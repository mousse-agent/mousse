import { createHash } from 'node:crypto'
import type { Responder, ResponderCalls, ResponderChange, ResponderModel, ResponderPlace, ResponderSettings } from '../../../shared/groupResponders'
import { groupMessageTooLong, isGroupMessageText, type ChannelInfo, type GroupInfo, type GroupWatchEvent } from '../../../shared/groups'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'
import type { GroupSendGuard, GroupService } from '../GroupService'
import type { ResponderModels } from './responderModel'
import { ResponderStore } from './responderStore'
import { mentionsPage, posted, refusal, registered, runHere, validChange, validPause, validPlace, type Kept, type Mention, type Mentions } from './responderWire'

export interface GroupRespondersDeps {
  groups: Pick<GroupService, 'call' | 'managed' | 'watch' | 'unwatch'>
  /** A folder of its own for the bots kept on this computer. */
  root: string
  profileId: string
  /** Whose Groups the client holds now (`ManagedHosted.groupsOwner`). Undefined while that can't be told. */
  owner: () => string | undefined
  models: ResponderModels
  codec?: () => SecretCodec
}

type Bot = Kept & { botId: string }
type Access = { info: GroupInfo; channel: ChannelInfo }

/** One bot with one version of its settings. A save or pause replaces it, and nothing of the old one goes on. */
type Run = {
  kept: Bot
  /** Its name on the Group's watch. */
  connection: string
  over: AbortController
  /** Grows with each word that can change who may do what. An answer checked before it is checked again. */
  seen: number
  /** The `seen` its access was last read at. */
  checked?: number
  watching: boolean
  /** The Group's server tells of new messages in this channel. */
  covered: boolean
  /** Its mentions were read, so any from now on is answered. */
  listening: boolean
  /** Only admins may post in the channel. */
  closed: boolean
  /** The last answer could not be made or was refused. */
  failed: boolean
  trouble?: 'connecting' | 'unavailable'
  asking?: { memberId: string; stop: AbortController }
  turn?: Promise<void>
  again: boolean
  timer?: NodeJS.Timeout
  wait: number
  /** Settled once it listens or could not. */
  begun: Promise<void>
  begin: () => void
}

/** This account lost the Group or the channel, or the bot has no place there. */
class Lost extends Error {}
/** The Group no longer has the bot. */
class Gone extends Error {}
/** Its model can't be used now. */
class NoModel extends Error {}

const RETRY_MS = 3_000
const LONGEST_RETRY_MS = 5 * 60_000
const ANSWER_MS = 5 * 60_000
/** Once more after Mousse stopped during an answer, and then no more. */
const ASKS = 2
const TRIES = 5
/** The Group took no new bot. */
const NOT_MADE = new Set<unknown>(['stale_revision', 'invalid_request', 'id_conflict'])
/** The Group refused this answer. Asking again changes nothing. */
const REFUSED = new Set<unknown>(['access_denied', 'invalid_request', 'id_conflict', 'limit'])
const UNREADABLE = new Set<unknown>(['storage_unavailable', 'unprotected'])

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code
const operation = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const isAt = (kept: ResponderPlace, place: ResponderPlace) =>
  kept.groupId === place.groupId && kept.channelId === place.channelId && kept.memberId === place.memberId
const mayAsk = ({ info, channel }: Access, memberId: string) =>
  !channel.adminsOnly && channel.memberIds.includes(memberId) && info.members.some((member) => member.memberId === memberId)

/** The answer as a Group takes it: cut at a whole character when it is too long. */
function fitted(answer: string): string {
  const text = Buffer.from(answer.trim(), 'utf8').toString('utf8')
  if (!groupMessageTooLong(text)) return text
  const cut = new TextDecoder().decode(Buffer.from(text, 'utf8').subarray(0, 16 * 1024 - 8), { stream: true })
  return `${cut.trimEnd()}…`
}

function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(refusal('withdrawn'))
    if (signal.aborted) stop()
    signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject)
  })
}

/**
 * The bots this computer runs in Groups. Each was made here for one channel, and answers only the people chosen for it.
 *
 * - A bot gets the words of one mention and its own settings. It has no conversation, notes or tools.
 * - Who asks is the member ID the client verified. That person, the owner, the bot and the channel are read again before
 *   the model is asked and before the answer is posted. A change meanwhile stops the answer or has it checked again.
 * - Mentions are answered in order, one at a time. What was written before a bot was saved or resumed is never answered.
 *   What came while this computer was away is.
 * - An answer is kept before it is posted, and posted under one operation. After a lost reply or a restart the client
 *   finds it by that and does not post it twice.
 */
export class GroupResponders {
  /** By bot ID, for `account`. */
  private readonly runs = new Map<string, Run>()
  private readonly store: ResponderStore
  private account?: string
  private started = false
  /** Another one after each link change: what was asked before it does nothing after it. */
  private life = {}
  private connections = 0
  private reload?: NodeJS.Timeout

  constructor(private readonly deps: GroupRespondersDeps) {
    this.store = new ResponderStore(deps.root, deps.profileId, deps.codec ?? createSecretCodec)
  }

  /** At startup, and after a link changed. */
  start(): void {
    this.release()
    this.started = true
    this.wake()
  }

  /** Stops every answer at once. What is kept stays for this account. */
  stop(): void {
    this.started = false
    this.release()
  }

  /** The Groups changed, or can be reached again: bots that wait try now. */
  wake(): void {
    if (!this.started) return
    const account = this.owner()
    if (!account) return
    if (account !== this.account) {
      this.release()
      try {
        for (const kept of this.store.load(account)) if (kept.botId) this.adopt(kept as Bot)
        this.account = account
      } catch {
        // The keyring can be locked for a while after a start.
        this.release()
        this.reload = setTimeout(() => this.wake(), 60_000)
        this.reload.unref?.()
      }
      return
    }
    for (const run of this.runs.values()) if (run.kept.enabled && !run.turn && (run.trouble || !run.watching)) void this.kick(run)
  }

  /** This profile left or deleted that Group. */
  left(groupId: string): void {
    for (const run of [...this.runs.values()]) if (run.kept.groupId === groupId) this.drop(run)
    try {
      this.store.deleteGroup(groupId)
    } catch {
      // What stays can only run in a Group this profile no longer has.
    }
  }

  async list(place: ResponderPlace): Promise<ResponderCalls['groups.responders.list'][1]> {
    if (!validPlace(place)) throw refusal('invalid_params')
    const at = structuredClone(place)
    const { account, still } = this.mine()
    // Not those made while the Group is read.
    const known = [...this.runs.values()].filter((run) => run.kept.groupId === at.groupId)
    const { info, channel } = await this.read(at)
    if (!still()) throw refusal('unavailable')
    if (info.myMemberId !== at.memberId) throw refusal('access_denied')
    for (const run of known) if (this.current(run) && !info.bots.some((bot) => bot.botId === run.kept.botId)) this.forget(run)
    const bots = [...this.runs.values()].filter((run) => isAt(run.kept, at)).map((run): Responder => {
      const { botId, name, instructions, instanceId, model, allowed } = run.kept
      return {
        botId,
        name,
        instructions,
        instanceId,
        model,
        allowed: allowed.filter((id) => channel.memberIds.includes(id)),
        state: this.stateOf(run)
      }
    })
    return { account, models: this.deps.models.list().map(({ instanceId, model, label }) => ({ instanceId, model, label })), bots }
  }

  /**
   * Makes a new bot, or changes or resumes one that was made here. Answers once the bot listens, or could not yet
   * (`connecting`). Repeated with the same `opId`, also after a lost answer or a restart, it is the same bot.
   */
  async save(input: ResponderChange): Promise<ResponderCalls['groups.responders.save'][1]> {
    if (!validChange(input) || !input.allowed.includes(input.memberId)) throw refusal('invalid_params')
    const change = structuredClone(input)
    const { still } = this.mine(change.account)
    if (!this.offered(change)) throw refusal('unsupported')
    const made = change.botId
      ? this.runs.get(change.botId)
      : [...this.runs.values()].find((run) => run.kept.opId === change.opId && isAt(run.kept, change))
    if (change.botId && (!made || !isAt(made.kept, change))) throw refusal('not_found')
    if (made && made.kept.name !== change.name) throw refusal('invalid_params')
    const begun = made ? undefined : this.unfinished(change)

    const { info, channel } = await this.read(change)
    if (!still()) throw refusal('unavailable')
    if (info.myMemberId !== change.memberId) throw refusal('access_denied')
    const repeated = !!begun || (!!made && !change.botId)
    if (!repeated && info.revision !== change.expectedRevision) throw refusal('stale_revision')
    if (channel.adminsOnly || !channel.memberIds.includes(change.memberId)) throw refusal('access_denied')
    if (!change.allowed.every((id) => mayAsk({ info, channel }, id))) throw refusal('invalid_params')
    if (!channel.isGeneral && !channel.canManage && !(made && channel.botIds.includes(made.kept.botId))) throw refusal('access_denied')

    // It stays off until it is in the channel.
    const run = made ?? this.adopt({ ...(await this.register(change, begun, still)), enabled: false })
    const { botId } = run.kept
    await this.join(change, botId, still)
    // Paused, changed again, removed or signed out meanwhile.
    if (!still() || this.runs.get(botId) !== run) throw refusal('stale_revision')
    const { instructions, instanceId, model, allowed } = change
    const next: Bot = { ...run.kept, instructions, instanceId, model, allowed, enabled: true }
    delete next.cursor
    delete next.pending
    this.store.save(next)
    await this.adopt(next).begun
    return { botId }
  }

  /** Stops the bot before anything else, also without a connection. */
  async pause(input: ResponderCalls['groups.responders.pause'][0]): Promise<Record<string, never>> {
    if (!validPause(input)) throw refusal('invalid_params')
    this.mine(input.account)
    const run = this.runs.get(input.botId)
    if (!run || !isAt(run.kept, input)) throw refusal('not_found')
    const next: Bot = { ...run.kept, enabled: false }
    delete next.pending
    this.adopt(next)
    this.store.save(next)
    return {}
  }

  // ---------- making a bot ----------

  /** A new bot of that name whose registration was never answered: it is asked about again instead of making a second. */
  private unfinished(change: ResponderChange): Kept | undefined {
    const waiting = this.store.load(change.account).filter((kept) => !kept.botId && isAt(kept, change) && kept.name === change.name)
    return waiting.find((kept) => kept.opId === change.opId) ?? waiting[0]
  }

  private async register(change: ResponderChange, begun: Kept | undefined, still: () => boolean): Promise<Bot> {
    const { groupId, name } = change
    const { botId: _, ...rest } = change
    const fresh: Kept = { ...rest, v: 1, profile: this.deps.profileId, enabled: false }
    for (let kept = begun ?? fresh; ; kept = fresh) {
      // Kept first: without it a lost answer would leave a bot nobody runs.
      this.store.save(kept)
      try {
        const { botId } = registered(
          await this.deps.groups.managed('groups.bots.register', { groupId, opId: kept.opId, expectedRevision: kept.expectedRevision, name }, { still })
        )
        if (runHere(await this.deps.groups.managed('groups.bots.list', { groupId }, { still }), groupId).includes(botId)) {
          if (!still()) throw refusal('unavailable')
          const bot: Bot = { ...kept, botId }
          this.store.save(bot)
          return bot
        }
      } catch (error) {
        if (!NOT_MADE.has(codeOf(error))) throw error
        this.store.delete(kept)
        if (kept === fresh) throw error
        continue
      }
      // The earlier attempt made a bot that was removed since.
      this.store.delete(kept)
      if (kept === fresh) throw refusal('not_found')
    }
  }

  /** Adds the bot to its channel. Only the revision the roster was read at can be replaced. */
  private async join({ groupId, channelId, opId }: ResponderChange, botId: string, still: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { isGeneral, canManage, name, memberIds, botIds, revision } = await this.deps.groups.call('groups.channels.info', { groupId, channelId })
      if (isGeneral || botIds.includes(botId)) return
      if (!canManage) throw refusal('access_denied')
      try {
        await this.deps.groups.call(
          'groups.channels.update',
          { groupId, channelId, opId: operation(opId, botId, revision), expectedRevision: revision, name, memberIds, botIds: [...botIds, botId] },
          undefined,
          false,
          { still }
        )
        return
      } catch (error) {
        if (codeOf(error) !== 'stale_revision') throw error
      }
    }
    throw refusal('stale_revision')
  }

  // ---------- running ----------

  private owner(): string | undefined {
    try {
      return this.deps.owner()
    } catch {
      return undefined
    }
  }

  private mine(asked?: string): { account: string; still: () => boolean } {
    const account = this.owner()
    if (!this.started || !account) throw refusal('unavailable')
    if (asked !== undefined && asked !== account) throw refusal('stale_revision')
    if (account !== this.account) this.wake()
    if (account !== this.account) throw refusal('storage_unavailable')
    const { life } = this
    return { account, still: () => this.life === life && this.owner() === account }
  }

  private offered({ instanceId, model }: ResponderModel): boolean {
    return this.deps.models.list().some((offer) => offer.instanceId === instanceId && offer.model === model)
  }

  private stateOf(run: Run): Responder['state'] {
    if (!run.kept.enabled) return 'paused'
    if (run.trouble) return run.trouble
    if (run.closed || run.failed || !this.offered(run.kept)) return 'unavailable'
    return run.listening && run.watching && run.covered ? 'ready' : 'connecting'
  }

  /** The bot goes on with these settings, and the ones before are over. */
  private adopt(kept: Bot): Run {
    const old = this.runs.get(kept.botId)
    if (old) this.retire(old)
    let begin = () => {}
    const begun = new Promise<void>((resolve) => (begin = resolve))
    const run: Run = {
      kept,
      connection: `group-responder:${++this.connections}`,
      over: new AbortController(),
      seen: 0,
      watching: false,
      covered: false,
      listening: false,
      closed: false,
      failed: false,
      again: false,
      wait: RETRY_MS,
      begun,
      begin
    }
    this.runs.set(kept.botId, run)
    if (kept.enabled) void this.kick(run)
    return run
  }

  private retire(run: Run): void {
    run.over.abort()
    clearTimeout(run.timer)
    this.deps.groups.unwatch(run.kept.groupId, run.connection)
    run.begin()
  }

  private drop(run: Run): void {
    this.retire(run)
    this.runs.delete(run.kept.botId)
  }

  private forget(run: Run): void {
    this.drop(run)
    this.store.delete(run.kept)
  }

  private release(): void {
    this.life = {}
    clearTimeout(this.reload)
    for (const run of [...this.runs.values()]) this.drop(run)
    this.account = undefined
  }

  private current(run: Run): boolean {
    return this.started && !run.over.signal.aborted && this.runs.get(run.kept.botId) === run
  }

  /** Whether it may still do something. Asked right before each request is written. */
  private alive(run: Run): boolean {
    return this.current(run) && run.kept.enabled && this.owner() === run.kept.account
  }

  private mustLive(run: Run): void {
    if (!this.alive(run)) throw refusal('withdrawn')
  }

  /** Has the bot read its mentions, again after the read that runs now. */
  private kick(run: Run): Promise<void> {
    clearTimeout(run.timer)
    run.again = true
    return (run.turn ??= this.work(run))
  }

  private async work(run: Run): Promise<void> {
    await undefined
    while (run.again && this.alive(run)) {
      run.again = false
      try {
        await this.turn(run)
        run.trouble = undefined
        if (run.covered) run.wait = RETRY_MS
        else this.later(run)
      } catch (error) {
        this.stumbled(run, error)
      }
      run.begin()
    }
    run.turn = undefined
    run.begin()
    if (run.again) this.later(run)
  }

  private later(run: Run, wait = run.wait): void {
    if (!this.current(run)) return
    clearTimeout(run.timer)
    run.timer = setTimeout(() => void this.kick(run), wait)
    run.timer.unref?.()
    run.wait = Math.min(run.wait * 2, LONGEST_RETRY_MS)
  }

  private stumbled(run: Run, error: unknown): void {
    if (!this.current(run)) return
    if (error instanceof Gone) return this.forget(run)
    run.trouble = error instanceof Lost || error instanceof NoModel || UNREADABLE.has(codeOf(error)) ? 'unavailable' : 'connecting'
    // Nothing tells when a lost place is given back.
    this.later(run, error instanceof Lost ? LONGEST_RETRY_MS : run.wait)
  }

  private async turn(run: Run): Promise<void> {
    if (run.checked !== run.seen || run.trouble) await this.access(run)
    if (!run.watching) await this.watch(run)
    if (run.kept.cursor === undefined) this.commit(run, { cursor: (await this.mentions(run)).head, pending: undefined })
    for (;;) {
      if (run.kept.pending?.reply !== undefined) await this.post(run)
      const page = await this.mentions(run, run.kept.cursor)
      // Written from here on is answered.
      run.listening = true
      run.begin()
      // The server was put back to an earlier state: it counts from there.
      if (BigInt(page.head) < BigInt(run.kept.cursor!)) this.commit(run, { cursor: page.head, pending: undefined })
      if (!page.mentions.length) return
      let passed = false
      for (const mention of page.mentions) {
        const answered = await this.answer(run, mention)
        if (!answered) run.kept = { ...run.kept, cursor: mention.cursor, pending: undefined }
        passed = !answered
      }
      if (passed) this.commit(run, {})
    }
  }

  private async watch(run: Run): Promise<void> {
    const { groupId, channelId } = run.kept
    run.watching = true
    try {
      const { notLive } = await this.deps.groups.watch({ groupId, channelIds: [channelId] }, run.connection, (event) => this.heard(run, event), run.over.signal)
      run.covered = !notLive?.channelIds.includes(channelId)
    } catch (error) {
      run.watching = false
      throw error
    }
    if (this.alive(run)) return
    this.deps.groups.unwatch(groupId, run.connection)
    throw refusal('withdrawn')
  }

  private heard(run: Run, event: GroupWatchEvent): void {
    if (!this.current(run)) return
    const { botId, channelId } = run.kept
    switch (event.reason) {
      case 'message':
        // Without a list it can't be told whom the message mentions.
        if (event.channelId === channelId && (!event.mentions || event.mentions.includes(botId))) void this.kick(run)
        return
      case 'coverage':
        run.covered = event.channelIds.includes(channelId)
        void this.kick(run)
        return
      case 'revision':
        run.seen++
        void this.recheck(run)
        void this.kick(run)
        return
      case 'ended':
        run.seen++
        run.watching = false
        run.trouble ??= 'connecting'
        if (event.error === 'access_denied') run.asking?.stop.abort()
        this.later(run)
    }
  }

  /** Stops the model when the person it answers, or the bot, lost their place meanwhile. */
  private async recheck(run: Run): Promise<void> {
    const { asking } = run
    if (!asking) return
    try {
      if ((await this.permitted(run, asking.memberId)) === undefined) asking.stop.abort()
    } catch (error) {
      if (error instanceof Lost || error instanceof Gone) asking.stop.abort()
    }
  }

  private async read({ groupId, channelId }: ResponderPlace): Promise<Access> {
    const info = await this.deps.groups.call('groups.info', { groupId })
    return { info, channel: await this.deps.groups.call('groups.channels.info', { groupId, channelId }) }
  }

  /** Reads whether the owner and the bot still have their place there. */
  private async access(run: Run): Promise<Access> {
    const { botId, memberId } = run.kept
    this.mustLive(run)
    const { seen } = run
    let found: Access
    try {
      found = await this.read(run.kept)
    } catch (error) {
      throw codeOf(error) === 'access_denied' ? new Lost() : error
    }
    this.mustLive(run)
    const { info, channel } = found
    if (info.myMemberId !== memberId) throw new Lost()
    const bot = info.bots.find((one) => one.botId === botId)
    if (!bot || bot.ownerMemberId !== memberId) throw new Gone()
    if (bot.inactive || !channel.memberIds.includes(memberId) || !(channel.isGeneral || channel.botIds.includes(botId))) throw new Lost()
    run.closed = channel.adminsOnly
    run.checked = seen
    return found
  }

  /** The `seen` at which that person may be answered, or undefined when they may not. */
  private async permitted(run: Run, memberId: string): Promise<number | undefined> {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const { seen } = run
      const access = await this.access(run)
      if (run.seen === seen) return run.kept.allowed.includes(memberId) && mayAsk(access, memberId) ? seen : undefined
    }
    throw refusal('unavailable')
  }

  private async mentions(run: Run, after?: string): Promise<Mentions> {
    const { groupId, botId } = run.kept
    const guard: GroupSendGuard = { still: () => this.alive(run) }
    let reply: unknown
    try {
      reply = await this.deps.groups.managed('groups.bots.mentions', { groupId, botId, ...(after === undefined ? {} : { after }) }, guard)
    } catch (error) {
      // Mousse Plus may not know a new bot yet, which passes. A key that is not here does not.
      if (codeOf(error) === 'access_denied' && !runHere(await this.deps.groups.managed('groups.bots.list', { groupId }, guard), groupId).includes(botId)) throw new Lost()
      throw error
    }
    this.mustLive(run)
    return mentionsPage(reply, groupId, botId, after)
  }

  /** Saves how far the bot has come. */
  private commit(run: Run, patch: Pick<Kept, 'cursor' | 'pending'>): void {
    this.mustLive(run)
    const next: Bot = { ...run.kept, ...patch }
    if (!next.pending) delete next.pending
    this.store.save(next)
    run.kept = next
  }

  /** False when the mention is passed over: nothing is saved then. */
  private async answer(run: Run, mention: Mention): Promise<boolean> {
    this.mustLive(run)
    const { cursor, messageId, memberId, text } = mention
    const { pending, channelId, allowed, name, instructions, instanceId, model } = run.kept
    const asks = pending?.messageId === messageId ? pending.asks : 0
    if (mention.channelId !== channelId || !allowed.includes(memberId) || !isGroupMessageText(text) || asks >= ASKS) return false
    if ((await this.permitted(run, memberId)) === undefined) return false
    if (!this.offered({ instanceId, model })) throw new NoModel()
    const current = { cursor, messageId, memberId, asks: asks + 1 }
    this.commit(run, { pending: current })

    const settings: ResponderSettings = { name, instructions, instanceId, model, allowed: [...allowed] }
    const stop = new AbortController()
    const signal = AbortSignal.any([run.over.signal, stop.signal, AbortSignal.timeout(ANSWER_MS)])
    run.asking = { memberId, stop }
    let reply = ''
    try {
      reply = fitted(await untilStopped((async () => this.deps.models.reply(settings, text, signal))(), signal))
    } catch (error) {
      this.mustLive(run)
      if (!stop.signal.aborted) console.warn('[groups] a bot could not answer', { code: codeOf(error) ?? (error as Error)?.name })
    } finally {
      run.asking = undefined
    }
    if (!isGroupMessageText(reply)) {
      run.failed = !stop.signal.aborted
      this.commit(run, { cursor, pending: undefined })
      return true
    }
    this.commit(run, { pending: { ...current, reply } })
    await this.post(run)
    return true
  }

  /** Posts the answer that is kept, once whoever asked is checked again. */
  private async post(run: Run): Promise<void> {
    const { groupId, channelId, botId, pending } = run.kept
    const { cursor, messageId, memberId, reply } = pending!
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const seen = await this.permitted(run, memberId)
      if (seen === undefined) return this.commit(run, { cursor, pending: undefined })
      try {
        posted(
          await this.deps.groups.managed(
            'groups.bots.reply',
            { groupId, botId, opId: operation(botId, messageId), channelId, text: reply },
            { still: () => this.alive(run) && run.seen === seen }
          )
        )
        run.failed = false
      } catch (error) {
        const code = codeOf(error)
        if (code === 'withdrawn' && this.alive(run)) continue
        if (!REFUSED.has(code)) throw error
        run.failed = true
        console.warn('[groups] a bot answer was refused', { code })
      }
      return this.commit(run, { cursor, pending: undefined })
    }
    throw refusal('unavailable')
  }
}
