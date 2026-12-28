import { createHash } from 'node:crypto'
import type { Responder, ResponderCalls, ResponderChange, ResponderModel, ResponderPlace, ResponderSettings } from '../../../shared/groupResponders'
import { groupMessageTooLong, isGroupMessageText, type ChannelInfo, type GroupInfo, type GroupWatchEvent } from '../../../shared/groups'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'
import type { GroupSendGuard, GroupService } from '../GroupService'
import type { GroupRights } from '../permissions/rights'
import type { ResponderModels } from './responderModel'
import { ResponderStore } from './responderStore'
import { mentionsPage, posted, refusal, registered, runHere, settledReply, validChange, validPause, validPlace, type Kept, type Mention, type Mentions, type SavedAs } from './responderWire'

type CheckedSession = {
  mode: 'checked'
  still(): boolean
  call(method: 'groups.rights.read', input: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>
}
type Authority = GroupRights | 'legacy' | CheckedSession
const checked = (value?: Authority): value is CheckedSession => !!value && value !== 'legacy' && 'mode' in value && value.mode === 'checked'

export interface GroupRespondersDeps {
  groups: Pick<GroupService, 'call' | 'managed' | 'watch' | 'unwatch'>
  /** A folder of its own for the bots kept on this computer. */
  root: string
  profileId: string
  /** Whose Groups the client holds now (`ManagedHosted.groupsOwner`). Undefined while that can't be told. */
  owner: () => string | undefined
  models: ResponderModels
  codec?: () => SecretCodec
  /** A missing proof holds work. Checked Groups retain local limits only until the first explicit grant. */
  rights?: (groupId: string) => Authority | undefined | Promise<Authority | undefined>
}

type Bot = Kept & { botId: string }
type Pending = NonNullable<Kept['pending']>
type Access = { info: GroupInfo; channel: ChannelInfo }

/** A posted answer that another bot of the same person may follow up, and the person whose mention it answered. */
type Handed = { from: Run; memberId: string; messageId: string; answer: string }

/** One bot with one version of its settings. A save or pause replaces it, and nothing of the old one goes on. */
type Run = {
  kept: Bot
  /** Its name on the Group's watch. */
  connection: string
  over: AbortController
  /** Grows with each word that can change who may do what. An answer checked before it is checked again. */
  seen: number
  authority?: Authority
  /** Never use a roster older than one the bot has already seen. */
  revision: bigint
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
  asking?: { pending: Pending; stop: AbortController }
  /** The follow-up this bot writes now, beside its own answers, and those after it. Never kept on disk. */
  following?: { handed: Handed; stop: AbortController }
  handed: Handed[]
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
const FOLLOW_UP_MS = 2 * 60_000
/** Answers that wait for one bot to follow up. Any more are passed over. */
const HANDED = 3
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
/** What a save asks for. Its revision only says when. */
const requestOf = ({ groupId, channelId, memberId, account, botId, name, instructions, instanceId, model, allowed, everyone, followUp }: ResponderChange) =>
  operation(groupId, channelId, memberId, account, botId ?? '', name, instructions, instanceId, model, ...[...allowed].sort(), ...(everyone ? ['everyone'] : []), ...(followUp ? [`follow-up:${followUp}`] : []))
const savedBy = (kept: Kept | undefined, opId: string) => kept?.saves.find((one) => one.opId === opId)
/** All that made the bot, and the latest of the others. */
const recent = (saves: SavedAs[]) => {
  const edits = saves.filter((one) => one.edit).slice(-32)
  return saves.filter((one) => !one.edit || edits.includes(one))
}
const isAt = (kept: ResponderPlace, place: ResponderPlace) =>
  kept.groupId === place.groupId && kept.channelId === place.channelId && kept.memberId === place.memberId
const mayAsk = ({ info, channel }: Access, memberId: string) =>
  !channel.adminsOnly && channel.memberIds.includes(memberId) && info.members.some((member) => member.memberId === memberId)

/** Whom the owner lets ask. Whether they are in the channel now is `mayAsk`. */
const letsAsk = ({ allowed, everyone }: Kept, memberId: string) => !!everyone || allowed.includes(memberId)

/** What the model is told of one bot. */
const settingsOf = ({ name, instructions, instanceId, model, allowed, everyone }: Kept): ResponderSettings =>
  ({ name, instructions, instanceId, model, allowed: [...allowed], ...(everyone ? { everyone } : {}) })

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
 * - A bot can hand its posted answers to one other bot its owner chose here (`followUp`). That one may post one message
 *   more. It gets the answer alone, and only for a person both bots answer. This is tried once, kept nowhere, and never
 *   holds up an answer to a person. A follow-up is not a mention and is not handed on, so no two bots go on together.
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
  /** The last save of each channel. */
  private readonly saving = new Map<string, Promise<void>>()
  /** By bot, the changes that were asked for and are not done. */
  private readonly open = new Map<string, Map<string, string>>()
  /** Pauses the disk does not say yet, by bot ID. They hold until Mousse closes. */
  private readonly unkept = new Map<string, Bot>()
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
        for (const kept of this.store.load(account)) if (kept.botId) this.adopt(this.unkept.get(kept.botId) ?? (kept as Bot))
        this.account = account
      } catch {
        // The keyring can be locked for a while after a start.
        this.release()
        this.reload = setTimeout(() => this.wake(), 60_000)
        this.reload.unref?.()
      }
    }
    for (const run of this.runs.values()) if (this.unkept.has(run.kept.botId)) this.tryKeep(run.kept)
    for (const run of this.runs.values()) if (run.kept.enabled && !run.turn && (run.trouble || !run.watching)) void this.kick(run)
  }

  /** This profile left or deleted that Group. */
  left(groupId: string): void {
    for (const run of [...this.runs.values()]) if (run.kept.groupId === groupId) this.forget(run)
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
      const { botId, name, instructions, instanceId, model, allowed, everyone, followUp } = run.kept
      return {
        botId,
        name,
        instructions,
        instanceId,
        model,
        allowed: allowed.filter((id) => channel.memberIds.includes(id)),
        ...(everyone ? { everyone } : {}),
        // One that is gone reads as none, so the next save drops it.
        ...(followUp && this.follower(run, info) ? { followUp } : {}),
        state: this.stateOf(run)
      }
    })
    return { account, models: this.deps.models.list().map(({ instanceId, model, label }) => ({ instanceId, model, label })), bots }
  }

  /**
   * Makes a new bot, or changes or resumes one that was made here. Answers once the bot listens, or could not yet
   * (`connecting`). An `opId` stands for one request: repeated, also after a lost answer or a restart, it answers with
   * the same bot and changes nothing that was done since. A new request goes on with a bot that was never finished.
   */
  async save(input: ResponderChange): Promise<ResponderCalls['groups.responders.save'][1]> {
    if (!validChange(input) || !input.allowed.includes(input.memberId)) throw refusal('invalid_params')
    const change = structuredClone(input)
    const { still } = this.mine(change.account)
    const { botId, opId } = change
    if (botId && this.runs.has(botId)) this.open.set(botId, (this.open.get(botId) ?? new Map<string, string>()).set(opId, requestOf(change)))
    // One at a time in a channel: the next one sees the bot this one makes.
    const at = operation(change.groupId, change.channelId)
    const done = (this.saving.get(at) ?? Promise.resolve()).then(() => this.apply(change, still))
    const last = done.then(
      () => undefined,
      () => undefined
    )
    this.saving.set(at, last)
    void last.then(() => {
      if (this.saving.get(at) === last) this.saving.delete(at)
    })
    return done
  }

  /** Stops the bot before anything else, also without a connection. When this fails it is not yet kept as paused. */
  async pause(input: ResponderCalls['groups.responders.pause'][0]): Promise<Record<string, never>> {
    if (!validPause(input)) throw refusal('invalid_params')
    this.mine(input.account)
    const run = this.runs.get(input.botId)
    if (!run || !isAt(run.kept, input)) throw refusal('not_found')
    const { botId, saves } = run.kept
    // What was asked before and is not done must not turn it on again.
    const over = [...(this.open.get(botId) ?? [])].map(([opId, request]): SavedAs => ({ opId, request, edit: true, over: true }))
    this.open.delete(botId)
    const next: Bot = { ...run.kept, enabled: false, saves: recent([...saves, ...over.filter(({ opId }) => !saves.some((one) => one.opId === opId))]) }
    delete next.pending
    // Its owner decided about it: it is no longer one that waits to be finished.
    delete next.unfinished
    this.unkept.set(botId, next)
    this.adopt(next)
    this.keep(next)
    return {}
  }

  // ---------- making a bot ----------

  private async apply(change: ResponderChange, still: () => boolean): Promise<{ botId: string }> {
    if (!still()) throw refusal('unavailable')
    const { opId } = change
    const asked: SavedAs = { opId, request: requestOf(change), ...(change.botId ? { edit: true as const } : {}) }
    const here = [...this.runs.values()].filter((run) => isAt(run.kept, change))
    const repeats = here.find((run) => savedBy(run.kept, opId))
    let made = change.botId ? here.find((run) => run.kept.botId === change.botId) : (repeats ?? here.find((run) => run.kept.unfinished && run.kept.name === change.name))
    if (change.botId && !made) throw refusal('not_found')
    if (repeats && repeats !== made) throw refusal('id_conflict')
    if (made && made.kept.name !== change.name) throw refusal(repeats ? 'id_conflict' : 'invalid_params')
    let begun = made ? undefined : this.unanswered(change)
    const before = savedBy(made?.kept ?? begun, opId)
    if (before && before.request !== asked.request) throw refusal('id_conflict')
    if (before?.over) throw refusal('stale_revision')

    const { info, channel } = await this.read(change)
    if (!still()) throw refusal('unavailable')
    if (info.myMemberId !== change.memberId) throw refusal('access_denied')
    if (made && !info.bots.some((bot) => bot.botId === made!.kept.botId && bot.ownerMemberId === change.memberId)) {
      if (this.current(made)) this.forget(made)
      if (change.botId || before) throw refusal('not_found')
      made = undefined
      begun = this.unanswered(change)
    }
    if (made && before && !made.kept.unfinished) return { botId: made.kept.botId }
    if (!this.offered(change)) throw refusal('unsupported')
    if (!before && info.revision !== change.expectedRevision) throw refusal('stale_revision')
    if (channel.adminsOnly || !channel.memberIds.includes(change.memberId)) throw refusal('access_denied')
    if (!change.allowed.every((id) => mayAsk({ info, channel }, id))) throw refusal('invalid_params')
    if (!channel.isGeneral && !channel.canManage && !(made && channel.botIds.includes(made.kept.botId))) throw refusal('access_denied')
    if (change.followUp && (change.followUp === made?.kept.botId || !this.follower({ kept: change }, info))) throw refusal('invalid_params')
    // Paused or replaced while the Group was read.
    if (made && !this.current(made)) throw refusal('stale_revision')

    // It stays off until it is in the channel. Until then each request for it is noted before it goes on.
    if (made?.kept.unfinished && !before) {
      const noted: Bot = { ...made.kept, saves: [...made.kept.saves, asked] }
      this.keep(noted)
      made.kept = noted
    }
    const run = made ?? this.adopt(await this.register(change, asked, begun, still))
    const { botId } = run.kept
    await this.join(change, botId, still)
    // Paused, changed again, removed or signed out meanwhile.
    if (!still() || this.runs.get(botId) !== run) throw refusal('stale_revision')
    const { instructions, instanceId, model, allowed, everyone, followUp } = change
    const saves = savedBy(run.kept, opId) ? run.kept.saves : recent([...run.kept.saves, asked])
    const next: Bot = { ...run.kept, instructions, instanceId, model, allowed, saves, enabled: true }
    if (everyone) next.everyone = true
    else delete next.everyone
    if (followUp) next.followUp = followUp
    else delete next.followUp
    delete next.unfinished
    delete next.cursor
    delete next.pending
    this.keep(next)
    this.open.get(botId)?.delete(opId)
    await this.adopt(next).begun
    return { botId }
  }

  /** A new bot whose registration was never answered: it is asked about again instead of making a second. */
  private unanswered(change: ResponderChange): Kept | undefined {
    const waiting = this.store.load(change.account).filter((kept) => !kept.botId && isAt(kept, change))
    return waiting.find((kept) => savedBy(kept, change.opId)) ?? waiting.find((kept) => kept.name === change.name)
  }

  private async register(change: ResponderChange, asked: SavedAs, begun: Kept | undefined, still: () => boolean): Promise<Bot> {
    const { groupId, name, opId } = change
    const { botId: _, ...rest } = change
    const fresh: Kept = { ...rest, v: 1, profile: this.deps.profileId, saves: [asked], unfinished: true, enabled: false }
    let kept = fresh
    if (begun) kept = savedBy(begun, opId) ? begun : { ...begun, saves: [...begun.saves, asked] }
    for (; ; kept = fresh) {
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
        // No bot came of the earlier requests: they mean this one from now on.
        fresh.saves = kept.saves
        continue
      }
      // The earlier attempt made a bot that was removed since.
      this.store.delete(kept)
      if (kept === fresh) throw refusal('not_found')
    }
  }

  private tryKeep(bot: Bot): void {
    try {
      this.keep(bot)
    } catch {
      // Tried again at the next word about the Groups.
    }
  }

  /** On disk, and with it any pause that could not be saved before. */
  private keep(bot: Bot): void {
    this.store.save(bot)
    this.unkept.delete(bot.botId)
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
    if (!run.kept.enabled) return this.unkept.has(run.kept.botId) ? 'unavailable' : 'paused'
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
      revision: 0n,
      watching: false,
      covered: false,
      listening: false,
      closed: false,
      failed: false,
      handed: [],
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
    run.handed = []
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
    this.unkept.delete(run.kept.botId)
    this.open.delete(run.kept.botId)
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

  private async authority(run: Run) {
    this.mustLive(run)
    const { seen } = run
    const value = this.deps.rights ? await this.deps.rights(run.kept.groupId) : 'legacy'
    this.mustLive(run)
    if (run.seen !== seen) throw refusal('withdrawn')
    run.authority = value
    if (!value || (checked(value) && !value.still()) || (value === 'legacy' && (run.kept.enrolled || run.kept.pending?.proof))) throw refusal('cannot_check')
    if (value !== 'legacy' && !run.kept.enrolled) this.commit(run, { enrolled: true })
    return value
  }

  private async turn(run: Run): Promise<void> {
    await this.authority(run)
    if (run.checked !== run.seen || run.trouble) await this.access(run)
    if (!run.watching) await this.watch(run)
    if (run.kept.cursor === undefined) this.commit(run, { cursor: (await this.mentions(run)).head, pending: undefined })
    for (;;) {
      if (run.kept.pending?.reply !== undefined) await this.post(run, true)
      const page = await this.mentions(run, run.kept.cursor)
      // Written from here on is answered.
      run.listening = true
      run.begin()
      // Only the legacy feed may start over at an older position.
      if (BigInt(page.head) < BigInt(run.kept.cursor!)) {
        if (await this.authority(run) !== 'legacy') throw refusal('cannot_check')
        this.commit(run, { cursor: page.head, pending: undefined })
      }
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
      const { notLive, revision } = await this.deps.groups.watch({ groupId, channelIds: [channelId] }, run.connection, (event) => this.heard(run, event), run.over.signal)
      if (revision && BigInt(revision) > run.revision) run.revision = BigInt(revision)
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
      case 'permissions':
      case 'revision':
        if (event.reason === 'revision' && BigInt(event.revision) > run.revision) run.revision = BigInt(event.revision)
        run.seen++
        void this.recheck(run)
        void this.recheckFollowUp(run)
        void this.kick(run)
        return
      case 'ended':
        run.seen++
        run.watching = false
        run.trouble ??= 'connecting'
        if (run.kept.enrolled || event.error === 'access_denied') {
          run.asking?.stop.abort()
          run.following?.stop.abort()
        }
        this.later(run)
    }
  }

  /** Stops the model when the person it answers, or the bot, lost their place meanwhile. */
  private async recheck(run: Run): Promise<void> {
    const { asking } = run
    if (!asking) return
    try {
      if ((await this.permitted(run, asking.pending)) === undefined) asking.stop.abort()
    } catch (error) {
      if (run.kept.enrolled || error instanceof Lost || error instanceof Gone) asking.stop.abort()
    }
  }

  private async read({ groupId, channelId }: ResponderPlace): Promise<Access> {
    const info = await this.deps.groups.call('groups.info', { groupId })
    return { info, channel: await this.deps.groups.call('groups.channels.info', { groupId, channelId }) }
  }

  /** Reads whether the owner and the bot still have their place there. */
  private async access(run: Run): Promise<Access> {
    this.mustLive(run)
    const { seen } = run
    let found: Access
    try {
      found = await this.read(run.kept)
    } catch (error) {
      throw codeOf(error) === 'access_denied' ? new Lost() : error
    }
    this.mustLive(run)
    if (found.info.groupId !== run.kept.groupId || found.channel.groupId !== run.kept.groupId ||
        found.channel.channelId !== run.kept.channelId) throw refusal('cannot_check')
    const revision = BigInt(found.info.revision)
    const channelRevision = BigInt(found.channel.revision)
    if (channelRevision > run.revision) run.revision = channelRevision
    if (revision > run.revision) run.revision = revision
    if (revision < run.revision || found.info.revision !== found.channel.revision) throw refusal('cannot_check')
    this.placed(run, found)
    run.closed = found.channel.adminsOnly
    run.checked = seen
    return found
  }

  /** Throws when the owner or the bot has no place there any more. */
  private placed({ kept: { botId, memberId } }: Run, { info, channel }: Access): void {
    if (info.myMemberId !== memberId) throw new Lost()
    const bot = info.bots.find((one) => one.botId === botId)
    if (!bot || bot.ownerMemberId !== memberId) throw new Gone()
    if (bot.inactive || !channel.memberIds.includes(memberId) || !(channel.isGeneral || channel.botIds.includes(botId))) throw new Lost()
  }

  /** A saved or interrupted answer must still have the exact grant it started with. */
  private async permitted(run: Run, question: Pick<Mention, 'memberId' | 'messageId' | 'cursor'>, textDigest?: string) {
    const { memberId, messageId } = question
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const { seen } = run
      const access = await this.access(run)
      if (run.seen !== seen) continue
      if (!mayAsk(access, memberId)) return
      const authority = await this.authority(run)
      const { groupId, channelId, botId, memberId: hostId, pending } = run.kept
      const old = pending?.messageId === messageId ? pending : undefined
      const still = () => this.alive(run) && run.seen === seen && run.authority === authority && (!checked(authority) || authority.still())
      if (!still()) continue
      if (authority === 'legacy') {
        if (!letsAsk(run.kept, memberId)) return
        return { still, proof: undefined, publish: undefined }
      }
      if (!run.watching) throw refusal('cannot_check')
      if (old && (!old.proof || old.cursor !== question.cursor || old.memberId !== memberId || (textDigest && textDigest !== old.proof.textDigest))) return
      const hash = textDigest ?? old?.proof?.textDigest
      if (!hash) return
      if (checked(authority)) {
        // A notification (or a saved answer) is no proof. Re-read the signed question
        // between the roster and rights reads, both at the same Group revision.
        const page = await this.mentions(run, run.kept.cursor)
        if (!still()) continue
        const row = page.mentions.find(m => m.cursor === question.cursor)
        if (!row || row.channelId !== channelId || row.messageId !== messageId || row.memberId !== memberId ||
            row.truncated || createHash('sha256').update(row.text).digest('hex') !== hash) return
        if (!row.allowed) return
        const rights = await authority.call('groups.rights.read', { groupId, botId }, run.over.signal)
        if (!still()) continue
        if (rights.groupId !== groupId || rights.botId !== botId || rights.personal !== false ||
            typeof rights.set !== 'boolean' || !Number.isSafeInteger(rights.version) ||
            String(rights.version) !== access.info.revision) throw refusal('cannot_check')
        if (!rights.set && !letsAsk(run.kept, memberId)) return
        const grant = operation('checked', groupId, channelId, botId, messageId, memberId, access.info.revision, String(rights.set))
        if (old && old.proof?.grant !== grant) return
        return {
          still, proof: { grant, textDigest: hash },
          publish: (opId: string, text: string, current: () => boolean) =>
            this.deps.groups.managed('groups.bots.reply', { groupId, botId, opId, channelId, text, replyTo: messageId }, { still: current })
        }
      }
      const permit = await authority.permit({ groupId, channelId, botId, hostId, memberId, messageId, textDigest: hash }, run.over.signal)
      this.mustLive(run)
      if (!still()) continue
      if (!permit || (old && old.proof?.grant !== permit.grant)) return
      return { still, proof: { grant: permit.grant, textDigest: hash }, publish: permit.publish }
    }
    throw refusal('unavailable')
  }

  private async mentions(run: Run, after?: string): Promise<Mentions> {
    const { groupId, botId } = run.kept
    const { authority } = run
    const guard: GroupSendGuard = { still: () => this.alive(run) && (!checked(authority) || authority.still()) }
    let reply: unknown
    try {
      reply = await this.deps.groups.managed('groups.bots.mentions', { groupId, botId, ...(after === undefined ? {} : { after }) }, guard)
    } catch (error) {
      // Mousse Plus may not know a new bot yet, which passes. A key that is not here does not.
      if (codeOf(error) === 'access_denied' && !runHere(await this.deps.groups.managed('groups.bots.list', { groupId }, guard), groupId).includes(botId)) throw new Lost()
      throw error
    }
    this.mustLive(run)
    const page = mentionsPage(reply, groupId, botId, after)
    if (!guard.still() || page.mentions.some(row => (row.allowed !== undefined) !== checked(authority))) throw refusal('cannot_check')
    return page
  }

  /** Saves how far the bot has come. */
  private commit(run: Run, patch: Pick<Kept, 'cursor' | 'pending' | 'enrolled'>): void {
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
    const { pending, channelId } = run.kept
    const asks = pending?.messageId === messageId ? pending.asks : 0
    if (mention.channelId !== channelId || mention.allowed === false || mention.truncated || !isGroupMessageText(text) || asks >= ASKS) return false
    const permit = await this.permitted(run, mention, createHash('sha256').update(text).digest('hex'))
    if (!permit) return false
    if (!permit.still()) throw refusal('withdrawn')
    if (!this.offered(run.kept)) throw new NoModel()
    const current = { cursor, messageId, memberId, asks: asks + 1, proof: permit.proof }
    this.commit(run, { pending: current })

    const stop = new AbortController()
    const signal = AbortSignal.any([run.over.signal, stop.signal, AbortSignal.timeout(ANSWER_MS)])
    run.asking = { pending: current, stop }
    let reply = ''
    try {
      reply = fitted(await untilStopped((async () => this.deps.models.reply(settingsOf(run.kept), text, signal))(), signal))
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
    // Not for an answer that had to be posted again later, or after a restart: it may have been there for a while.
    if (await this.post(run) && !permit.proof) this.handOver({ from: run, memberId, messageId, answer: reply })
    return true
  }

  /** Posts the answer that is kept, once whoever asked is checked again. False when it was dropped instead. */
  private async post(run: Run, recovering = false): Promise<boolean> {
    const { groupId, channelId, botId, pending } = run.kept
    const { cursor, messageId, reply } = pending!
    const opId = operation(botId, messageId)
    const { authority } = run
    if (recovering && checked(authority) && pending?.proof) {
      try {
        const status = await this.deps.groups.managed('groups.bots.reply.status', { groupId, botId, opId }, { still: () => this.alive(run) && authority.still() })
        if (!authority.still()) throw refusal('cannot_check')
        if (settledReply(status)) {
          this.commit(run, { cursor, pending: undefined })
          return false
        }
      } catch (error) {
        if (codeOf(error) !== 'unknown_operation') throw error
      }
    }
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const permit = await this.permitted(run, pending!)
      if (!permit) {
        this.commit(run, { cursor, pending: undefined })
        return false
      }
      let done = true
      try {
        if (!permit.still()) continue
        posted(permit.publish
          ? await permit.publish(opId, reply!, permit.still)
          : await this.deps.groups.managed('groups.bots.reply', { groupId, botId, opId, channelId, text: reply }, { still: permit.still }))
        run.failed = false
      } catch (error) {
        const code = codeOf(error)
        if ((code === 'withdrawn' || code === 'stale_revision') && this.alive(run)) continue
        if (!REFUSED.has(code)) throw error
        run.failed = true
        done = false
        console.warn('[groups] a bot answer was refused', { code })
      }
      this.commit(run, { cursor, pending: undefined })
      return done
    }
    throw refusal('unavailable')
  }

  // ---------- following up ----------

  /** The bot chosen to follow this one up: another one of the same person, run here, in this channel. */
  private follower({ kept }: { kept: ResponderPlace & Pick<Kept, 'account' | 'followUp'> & { botId?: string } }, info?: GroupInfo): Run | undefined {
    const to = kept.followUp ? this.runs.get(kept.followUp) : undefined
    if (!to || to.kept.botId === kept.botId || to.kept.account !== kept.account || !isAt(to.kept, kept)) return undefined
    return !info || info.bots.some((bot) => bot.botId === to.kept.botId && bot.ownerMemberId === kept.memberId) ? to : undefined
  }

  /** Called only with an answer to a person. It never waits, so the bot that answered goes on. */
  private handOver(handed: Handed): void {
    const to = this.follower(handed.from)
    if (!to || !this.alive(to) || to.handed.length >= HANDED) return
    to.handed.push(handed)
    if (!to.following) void this.followUps(to)
  }

  /** One at a time. Whatever goes wrong, the follow-up is left out: it is never tried again. */
  private async followUps(to: Run): Promise<void> {
    for (let handed = to.handed.shift(); handed; handed = to.handed.shift()) {
      const stop = new AbortController()
      to.following = { handed, stop }
      try {
        await this.followUp(to, handed, stop)
      } catch (error) {
        if (codeOf(error) !== 'withdrawn') console.warn('[groups] a bot could not follow up', { code: codeOf(error) ?? (error as Error)?.name })
      }
    }
    to.following = undefined
  }

  private async followUp(to: Run, handed: Handed, stop: AbortController): Promise<void> {
    const { from, messageId, answer } = handed
    if (!(await this.bothLet(to, handed)) || !to.listening || !to.watching || !this.offered(to.kept)) return
    const signal = AbortSignal.any([from.over.signal, to.over.signal, stop.signal, AbortSignal.timeout(FOLLOW_UP_MS)])
    const text = `Another Group bot, “${from.kept.name}”, just posted the answer below. Add one short follow-up in its language.\n\n${answer}`
    const reply = fitted(await untilStopped((async () => this.deps.models.reply(settingsOf(to.kept), text, signal))(), signal))
    if (!isGroupMessageText(reply)) return
    const { groupId, channelId, botId } = to.kept
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const still = await this.bothLet(to, handed)
      if (!still) return
      try {
        posted(
          await this.deps.groups.managed(
            'groups.bots.reply',
            { groupId, botId, opId: operation('follow-up', from.kept.botId, botId, messageId), channelId, text: reply },
            { still: () => !stop.signal.aborted && still() }
          )
        )
        return
      } catch (error) {
        // Not written: something changed just before, so it is checked again.
        if (codeOf(error) !== 'withdrawn') throw error
      }
    }
  }

  /** Whether both bots still have their place and answer that person, and how to tell that nothing changed since. */
  private async bothLet(to: Run, { from, memberId }: Handed): Promise<(() => boolean) | undefined> {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const seen = [from.seen, to.seen]
      const still = () => this.alive(from) && this.alive(to) && from.seen === seen[0] && to.seen === seen[1] &&
        from.authority === 'legacy' && to.authority === 'legacy'
      this.mustLive(from)
      if (await this.authority(from) !== 'legacy' || await this.authority(to) !== 'legacy') return
      const access = await this.access(to)
      this.mustLive(from)
      if (BigInt(access.info.revision) < from.revision) throw refusal('cannot_check')
      this.placed(from, access)
      if (still()) return [from, to].every(({ kept }) => letsAsk(kept, memberId)) && mayAsk(access, memberId) ? still : undefined
    }
    return undefined
  }

  /** Stops the model when the person or either bot lost their place meanwhile. */
  private async recheckFollowUp(to: Run): Promise<void> {
    const { following } = to
    if (!following) return
    try {
      if (!(await this.bothLet(to, following.handed))) following.stop.abort()
    } catch (error) {
      if (error instanceof Lost || error instanceof Gone) following.stop.abort()
    }
  }
}
