import { createHash } from 'node:crypto'
import type { Responder, ResponderCalls, ResponderChange, ResponderComputerCalls, ResponderModel, ResponderPlace, ResponderSettings } from '../../../shared/groupResponders'
import { wireBotLook } from '../../../shared/bots/personal/look'
import { faceFromBotId } from '../../../shared/groupBotFace'
import { GROUP_SEND_MENTIONS, isGroupMessageText, type ChannelInfo, type GroupInfo, type GroupWatchEvent } from '../../../shared/groups'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'
import type { GroupQuestion } from '../../bots/activation/BotEngine'
import type { GroupSendGuard, GroupService } from '../GroupService'
import { filesDigest, questionWithFiles } from '../files/questionFiles'
import type { ChannelHandoffs, HandoffPermit, HandoffQuestion } from '../handoffs/ChannelHandoffs'
import { isHandoffText, WRITING } from '../handoffs/words'
import type { ChannelTools, ToolsBot } from '../tools/ChannelTools'
import { askable, askNote, notAsked, tagsMany, written, type Asked as AsksBots } from './botAsks'
import { EARLIER_UNREAD, earlierMessages, withEarlier, type Earlier } from './earlierMessages'
import { fitted, messagesOf, NEXT_MESSAGE } from './replyMessages'
import { CREATOR_GOES_ON } from '../creator/creatorNote'
import { validFileBytes } from '../validation'
import type { ResponderModels } from './responderModel'
import type { ChannelReads, ReadAsCreator, ReadWords } from '../access/ChannelReads'
import type { CreatorProof, GroupCreators } from '../creator/GroupCreators'
import { ResponderStore } from './responderStore'
import { isScheduledSummary } from '../rollups/summaryFormat'
import { mentionsPage, operation, posted, refusal, registered, runHere, settledReply, validChange, validPause, validPlace, type Kept, type Mention, type Mentions, type ReadElsewhere, type SavedAs } from './responderWire'

/** The Group's own word on who may ask, which holds while `still`. */
type Authority = {
  mode: 'checked'
  still(): boolean
  call(method: 'groups.rights.read', input: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>
}

export interface GroupRespondersDeps {
  groups: Pick<GroupService, 'call' | 'managed' | 'watch' | 'unwatch'>
  /** A folder of its own for the bots kept on this computer. */
  root: string
  profileId: string
  /** Whose Groups the client holds now (`ManagedHosted.groupsOwner`). Undefined while that can't be told. */
  owner: () => string | undefined
  models: ResponderModels
  /** A model a new bot can start on, never one that may bill by use. */
  suggested?: () => Promise<ResponderModel | undefined>
  route?: (id: string) => Pick<ResponderSettings, 'instanceId' | 'model'> | undefined
  personal?: (binding: NonNullable<Kept['personal']>, asker: string, signal: AbortSignal) =>
    Promise<{ pin: string; instructions: string; version?: number } | undefined>
  /** A turn of the personal bot with its tools (`BotEngine.answerInGroup`). Only for what its owner asked, or a bot of theirs for them. */
  turn?: (question: GroupQuestion, signal: AbortSignal) => Promise<string>
  /** The MCP tools the owner gave a bot for its channel. Absent: none. */
  tools?: Pick<ChannelTools, 'version' | 'forTurn'>
  /**
   * Whether who reports to whom lets bot `by` ask bot `to` for the tools its owner gave `to` (`power: 'tools'`). Only `go`
   * counts. Absent, refused or unreadable: a turn another bot asks for has no tools.
   */
  permit?: (ask: { groupId: string; by: string; power: 'tools'; to: string }) => Promise<HandoffPermit>
  /** Mousse's own Group tools that this bot has a part for, by name. */
  ownTools?: (groupId: string, botId: string) => readonly string[]
  /** Whether the model of such a turn takes these pictures with the question. */
  turnPictures?: ResponderModels['pictures']
  /** How a personal bot looks in Mousse now, as `wireBotLook` writes it. */
  look?: (mousseBotId: string) => string | undefined
  recoverPersonal?: (groupId: string, botId: string, signal: AbortSignal) => Promise<NonNullable<Kept['personal']> | undefined>
  codec?: () => SecretCodec
  /** Whether the client passes on what one bot asks another. Throws while that can't be told. */
  asks?: () => Promise<boolean>
  /** What its owner lets a bot read besides its own channel. */
  reads?: Pick<ChannelReads, 'pin' | 'words'>
  /** Which bot made a Group for its owner. Asked only for what its owner asks it in their own words. */
  creators?: Pick<GroupCreators, 'check'>
  /** Whether the client and that Group's server post only at the revision an answer was checked at. Without that nothing of other channels is read. */
  guarded?: (groupId: string) => Promise<boolean>
  /** As many bots as one message can ask in that Group now. Undefined: any number. */
  mostAsked?: (groupId: string) => number | undefined
  /**
   * Work that its bots give to bots of other channels, and what comes back. It alone tells the owner's own questions from
   * those a bot asks under the owner's name. Absent: none is known as the owner's own.
   */
  handoffs?: Pick<ChannelHandoffs, 'note' | 'take' | 'done' | 'originOf'> & {
    /**
     * Whether a message is the result of work that this very bot gave, in a chain its owner's words or their approved schedule
     * began. `pin`: the same for the same chain after a restart. Undefined: it is not. Throws while that can't be told.
     */
    continues?(result: { groupId: string; messageId: string; text: string; botId: string }): Continues | undefined
  }
  /** The bots this computer runs in that Group are not as they were: a window that shows them reads them again. */
  changed?: (groupId: string) => void
  /** `listensAt` can give another answer than `later` now, in that Group or, without one, in any. */
  listens?: (groupId?: string) => void
  /** A missing proof holds work. Runner preferences never establish authority. */
  rights?: (groupId: string) => Authority | undefined | Promise<Authority | undefined>
}

type Bot = Kept & { botId: string }
type Pending = NonNullable<Kept['pending']>
type Access = { info: GroupInfo; channel: ChannelInfo }
/** A question and which of its words. */
type Asked = Pick<Mention, 'messageId' | 'version'>

/** One bot with one version of its settings. A save or pause replaces it, and nothing of the old one goes on. */
type Run = {
  kept: Bot
  /** A restored personal cursor must first be matched to the native owner. */
  restoreOwner?: boolean
  /** Where its feed ended when it first reached the server after that login. Whatever is asked from then on is answered, however long the rest takes. */
  startsAt?: string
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
  /**
   * The version of a personal bot's permissions that an answer rested on, and the newest question of anyone when it held.
   * Each edit makes a new version, so a later question was asked under this one if it is still the version now.
   */
  since?: { version: number; head?: string }
  /** The question for which it can't be told now whether it is allowed, and until when that is asked again. */
  doubt?: { messageId: string; until: number }
  /** The question whose earlier messages could not be read. A read that hangs ends the client, so it is not tried twice. */
  unread?: string
  /** The words that the Group said are others by now. */
  refused?: Asked
  /** What the last permission rested on (`changedSince`). */
  facts?: Record<string, string>
  /** The last trouble that was logged. */
  why?: string
  asking?: { pending: Pending; stop: AbortController }
  /** The follow-up this bot writes now, beside its own answers, and those after it. Never kept on disk. */
  turn?: Promise<void>
  again: boolean
  /** The question whose answer was thrown away last, in these words, and how often. */
  renewed?: { messageId: string; version?: string; times: number }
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
/** The bot read other words than there are now: its draft is thrown away, and it reads the question again. */
class Changed extends Error {}
/** Whether the bot may still answer could not be told while it did: it asks its model again once that can be told. */
class Untold extends Error {}

const RETRY_MS = 3_000
const LONGEST_RETRY_MS = 5 * 60_000
/** As long as it is asked again whether a question is allowed, when that can't be told. */
const DOUBT_MS = 30_000
const ANSWER_MS = 5 * 60_000
/** One that may use tools takes longer. */
const TURN_MS = 10 * 60_000
/** Once more after Mousse stopped during an answer, and then no more. */
const ASKS = 2
/** As often as one question is answered anew because a message the bot was given with it is another now. */
const RENEWALS = 5
/** A window that opens waits no longer for a suggestion. */
const SUGGEST_MS = 300
const TRIES = 5
/** The Group took no new bot. */
const NOT_MADE = new Set<unknown>(['stale_revision', 'invalid_request', 'id_conflict'])
/** The Group or its client is from before looks. */
const NO_LOOKS = new Set<unknown>(['unsupported', 'method_not_available', 'update_required'])
/** The Group refused this answer. Asking again changes nothing. */
const REFUSED = new Set<unknown>(['access_denied', 'invalid_request', 'id_conflict', 'limit'])
const UNREADABLE = new Set<unknown>(['storage_unavailable', 'unprotected'])

const ELSEWHERE_UNREAD: ReadWords = { text: 'The other channels you can read could not be read this time. If they matter to the answer, say so.', others: false, people: false, carries: false, read: [] }
/** The question is over for this bot: it was removed, or the bot answered it before. */
const OVER = new Set<unknown>(['question_removed', 'question_answered'])

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code
/** What message `n` of the answer to these words is sent under. Other words get another answer. */
const answerOp = (botId: string, { messageId, version }: Asked, n = 0) => operation(botId, messageId, version, ...(n ? [String(n)] : []))
/** The same of a Mousse from before a question could be edited. */
const earlierOp = (botId: string, messageId: string, n = 0) => operation(botId, messageId, ...(n ? [String(n)] : []))
/** Whether that is the question being answered, in the same words. One kept by an earlier Mousse is in the words it always had. */
const isOf = (pending: Pending | undefined, { messageId, version }: Asked): boolean =>
  pending?.messageId === messageId && (pending.version ?? version) === version
/** What a save asks for. Its revision only says when. */
const requestOf = ({ groupId, channelId, memberId, account, botId, name, instructions, instanceId, model, allowed, everyone, followUp, look }: ResponderChange) =>
  operation(groupId, channelId, memberId, account, botId ?? '', name, instructions, instanceId, model, ...[...allowed].sort(), ...(everyone ? ['everyone'] : []), ...(followUp ? [`follow-up:${followUp}`] : []), ...(look ? [`look:${look}`] : []))
const savedBy = (kept: Kept | undefined, opId: string) => kept?.saves.find((one) => one.opId === opId)
/** All that made the bot, and the latest of the others. */
const recent = (saves: SavedAs[]) => {
  const edits = saves.filter((one) => one.edit).slice(-32)
  return saves.filter((one) => !one.edit || edits.includes(one))
}
const lookOf = (info: GroupInfo, botId: string) => info.bots.find((bot) => bot.botId === botId)?.look
const isAt = (kept: ResponderPlace, place: ResponderPlace) =>
  kept.groupId === place.groupId && kept.channelId === place.channelId && kept.memberId === place.memberId
const mayAsk = ({ info, channel }: Access, memberId: string) =>
  !channel.adminsOnly && channel.memberIds.includes(memberId) && info.members.some((member) => member.memberId === memberId)

/** Whether nobody else is in the Group. Anyone who joins changes its revision, which ends an answer under way. */
const onlyReader = ({ info, channel }: Access, memberId: string) =>
  info.members.length === 1 && info.members[0]!.memberId === memberId && channel.memberIds.every((id) => id === memberId)

type Continues = { pin: string; still(): boolean }
/** Whose words began a question under the owner's name (`GroupTurnBegun`), as far as Mousse can prove it. */
type Began = { by: 'owner' } | ({ by: 'continued' } & Continues)

/** A bot of that person that is in the Group now. */
function ownBot(info: GroupInfo, botId: string, memberId: string): { botId: string; name: string } | undefined {
  const bot = info.bots.find((one) => one.botId === botId && one.ownerMemberId === memberId && !one.inactive)
  return bot && { botId: bot.botId, name: bot.name }
}

const questionOf = ({ kept }: Run, { messageId, memberId, text, botId }: Mention): HandoffQuestion => ({
  groupId: kept.groupId, channelId: kept.channelId, botId: kept.botId, ownerId: kept.memberId, memberId, messageId, text,
  ...(botId ? { fromBot: botId } : {})
})

/** What the model is told of one bot. */
const settingsOf = ({ name, instructions, instanceId, model, allowed, everyone }: Kept): ResponderSettings =>
  ({ name, instructions, instanceId, model, allowed: [...allowed], ...(everyone ? { everyone } : {}) })

function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(refusal('withdrawn'))
    if (signal.aborted) stop()
    signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

/**
 * The bots this computer runs in Groups. Each was made here for one channel, and answers only the people chosen for it.
 *
 * - A bot gets the words of one mention, its own settings and, when a person asks, the latest messages of its channel
 *   before that (`earlier`). It has no notes, and no tools but for a personal bot that its owner asks, or that another
 *   bot of its owner asks for them and that was given some for this (`turn`).
 * - Who asks is the member ID the client verified. That person, the owner, the bot and the channel are read again before
 *   the model is asked and before the answer is posted. A change meanwhile stops the answer or has it checked again.
 * - Mentions are answered in order, one at a time. What was written before a bot was saved or resumed is never answered.
 *   What came while this computer was away is.
 * - An answer is kept before it is posted, and posted under one operation. After a lost reply or a restart the client
 *   finds it by that and does not post it twice.
 * - A bot can ask another one by naming it in its answer (`botAsks`). The server passes that on once for each person's
 *   message, so bots never go round in circles. The other bot answers only while both the person it all began with and
 *   the owner of the bot that asks may ask it.
 * - A saved follow-up preference never authorizes disclosure to another bot.
 * - Work from another channel (`ChannelHandoffs`) comes as its owner's message, in a bot's words.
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
  /** By bot ID, the look it was given or asked to be given. What was refused is not asked for again. */
  private readonly worn = new Map<string, string>()
  /** One look after the other: each changes the revision the next one needs. */
  private dressing: Promise<void> = Promise.resolve()
  private reload?: NodeJS.Timeout
  private discovering?: AbortController
  /** How each bot was when the windows were last told, by bot ID. */
  private told = new Map<string, { groupId: string; as: string }>()
  private telling = false

  constructor(private readonly deps: GroupRespondersDeps) {
    this.store = new ResponderStore(deps.root, deps.profileId, deps.codec ?? createSecretCodec)
  }

  async admitted(personal: NonNullable<Kept['personal']>) {
    const { groupId, channelId, memberId, botId, admission, mousseBotId } = personal
    const { account } = this.mine()
    const existing = this.runs.get(botId)
    if (existing) {
      // A phone status replay may arrive while startup is waiting for the
      // same owner record. Wake that run without resetting its cursor.
      const saved = existing.kept.personal
      if (saved && isAt(existing.kept, personal) && saved.owner === personal.owner &&
          saved.mousseBotId === mousseBotId && saved.opId === personal.opId && existing.trouble)
        void this.kick(existing)
      return
    }
    // Establish the feed cursor even if this device has no model yet.
    const route = this.deps.route?.(mousseBotId) ?? { instanceId: '', model: '' }
    const opId = operation('personal', botId)
    const bot: Bot = {
      v: 1, profile: this.deps.profileId, account, groupId, channelId, memberId, botId, opId,
      personal, name: admission.name, instructions: '', allowed: [memberId], instanceId: route.instanceId, model: route.model,
      enrolled: true, expectedRevision: '0', enabled: true, saves: [{ opId, request: opId }]
    }
    this.keep(bot)
    await this.adopt(bot).begun
  }

  /** The Group bot that this operation made, when it is there. */
  madeBy(groupId: string, opId: string): string | undefined {
    for (const { kept } of this.runs.values()) if (kept.groupId === groupId && savedBy(kept, opId)) return kept.botId
    return undefined
  }

  /** Which personal bot runs here as that bot of that Group. */
  personalOf(groupId: string, botId: string): string | undefined {
    const kept = this.runs.get(botId)?.kept
    return kept?.groupId === groupId ? kept.personal?.mousseBotId : undefined
  }

  /** Where a personal bot of the signed-in owner is in that Group, when this computer runs it there. */
  personalIn(groupId: string, mousseBotId: string): { botId: string; channelId: string } | undefined {
    for (const { kept } of this.runs.values())
      if (kept.groupId === groupId && kept.personal?.mousseBotId === mousseBotId) return { botId: kept.botId, channelId: kept.channelId }
    return undefined
  }

  /** At startup, and after a link changed. */
  start(): void {
    this.release()
    this.started = true
    this.wake()
  }

  /** A rights-only update can arrive before the ordinary Group revision. */
  permissionsChanged(groupId: string): void {
    for (const run of this.runs.values()) {
      if (run.kept.groupId !== groupId || !this.alive(run)) continue
      this.heard(run, { groupId, reason: 'permissions', what: 'rights' })
    }
  }

  /** A personal bot changed in Mousse, perhaps how it looks. */
  lookChanged(mousseBotId: string): void {
    for (const run of this.runs.values()) if (run.kept.personal?.mousseBotId === mousseBotId) this.wear(run)
  }

  /** The bots this computer runs for whoever is signed in, and their Groups. */
  here(): { groupId: string; botId: string; channelId: string }[] {
    return [...this.runs.values()].map(({ kept: { groupId, botId, channelId } }) => ({ groupId, botId, channelId }))
  }

  /** The personal bot that runs here in that channel (`ChannelTools`). */
  personalAt(groupId: string, channelId: string, botId: string): ToolsBot | undefined {
    const run = this.runs.get(botId)
    if (run?.kept.groupId !== groupId || run.kept.channelId !== channelId || this.account !== this.owner()) return undefined
    return this.toolsBot(run)
  }

  private toolsBot({ kept: { personal, account, groupId, channelId, memberId, botId } }: Run): ToolsBot | undefined {
    return personal && { account, groupId, channelId, memberId, botId, mousseBotId: personal.mousseBotId }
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
        for (const kept of this.store.load(account)) if (kept.botId)
          this.adopt(this.unkept.get(kept.botId) ?? (kept as Bot), true)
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
    if (this.deps.recoverPersonal && !this.discovering) {
      const scan = this.discovering = new AbortController()
      void this.discover(account, scan.signal).catch(() => {
        // A lost session or unavailable list can be retried on the next wake.
      }).finally(() => {
        if (this.discovering !== scan) return
        this.discovering = undefined
        this.deps.listens?.()
      })
    }
  }

  /** The server of this Group answers again, after it did not: its bots try at once, and wait no longer than at first. */
  reached(groupId: string): void {
    for (const run of this.runs.values()) {
      if (run.kept.groupId !== groupId || !this.alive(run)) continue
      run.wait = RETRY_MS
      if (!run.turn && (run.trouble || !run.watching)) void this.kick(run)
    }
  }

  /** A committed add can outlive both the request and this process. Only
   * look up bots whose key is here and for which no runner was restored. */
  private async discover(account: string, signal: AbortSignal) {
    const still = () => !signal.aborted && this.started && this.account === account && this.owner() === account
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await this.deps.groups.call('groups.list', cursor ? { cursor } : {}, signal, true, { still })
      for (const group of page.groups) {
        if (!still()) return
        if (group.discovered || group.unreachable || group.joinedId) continue
        const { groupId } = group
        try {
          const bots = runHere(await this.deps.groups.managed('groups.bots.list', { groupId }, { still }), groupId)
          for (const botId of bots) {
            if (!still()) return
            if (this.runs.has(botId)) continue
            const binding = await this.deps.recoverPersonal?.(groupId, botId, signal).catch(() => undefined)
            if (still() && binding?.groupId === groupId && binding.botId === botId && binding.memberId === group.myMemberId)
              await this.admitted(binding)
          }
        } catch {
          // One inaccessible Group must not prevent recovery in the next.
        }
      }
      cursor = page.next
      if (!cursor || seen.has(cursor)) return
      seen.add(cursor)
    } while (still())
  }

  /** This profile left or deleted that Group. */
  left(groupId: string): void {
    this.discovering?.abort()
    for (const run of [...this.runs.values()]) if (run.kept.groupId === groupId) this.forget(run)
    try {
      this.store.deleteGroup(groupId)
    } catch {
      // What stays can only run in a Group this profile no longer has.
    }
  }

  /** Whether bots can be set up here now. */
  available(): boolean {
    try {
      return !!this.mine()
    } catch {
      return false
    }
  }

  /** The same for another of the person's computers, once this one has seen that the person may have a bot there. */
  async choicesAt(place: ResponderPlace) {
    const { still } = this.mine()
    const { info, channel } = await this.read(place)
    if (!still()) throw refusal('unavailable')
    if (info.myMemberId !== place.memberId || channel.adminsOnly || !channel.memberIds.includes(place.memberId) ||
        !(channel.isGeneral || channel.canManage)) throw refusal('access_denied')
    const { providers, suggested } = await this.choices()
    return { providers, ...(suggested ? { suggested } : {}) }
  }

  /** What a new bot can run on here. Asks the Group's server nothing. */
  async choices({ node }: { node?: string } = {}): Promise<ResponderComputerCalls['groups.responders.choices'][1]> {
    // Another computer is never answered for with what this one has.
    if (node) throw refusal('not_available')
    const { account, still } = this.mine()
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), SUGGEST_MS)))
    const suggested = await Promise.race([this.deps.suggested?.().catch(() => undefined), late])
    clearTimeout(timer)
    if (!still()) throw refusal('unavailable')
    return {
      account, providers: this.deps.models.providers?.() ?? [],
      ...(suggested && this.offered(suggested) ? { suggested: { instanceId: suggested.instanceId, model: suggested.model } } : {})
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
    const bots = [...this.runs.values()].filter((run) => !run.kept.personal && isAt(run.kept, at)).map((run): Responder => {
      const { botId, name, instructions, instanceId, model, allowed, everyone, followUp } = run.kept
      const look = lookOf(info, botId)
      return {
        botId,
        name,
        instructions,
        instanceId,
        model,
        allowed: allowed.filter((id) => channel.memberIds.includes(id)),
        ...(everyone ? { everyone } : {}),
        ...(look ? { look } : {}),
        // One that is gone reads as none, so the next save drops it.
        ...(followUp && this.follower(run, info) ? { followUp } : {}),
        state: this.stateOf(run)
      }
    })
    const unrun = await this.unrun(at, account, info, channel, still)
    if (!still()) throw refusal('unavailable')
    bots.push(...unrun)
    const personal = [...this.runs.values()].flatMap(({ kept }) => (kept.personal && kept.groupId === at.groupId ? { botId: kept.botId, mousseBotId: kept.personal.mousseBotId, channelId: kept.channelId } : []))
    const providers = this.deps.models.providers?.()
    return {
      account,
      models: this.deps.models.list().map(({ instanceId, model, label }) => ({ instanceId, model, label })),
      ...(providers ? { providers } : {}),
      bots,
      ...(personal.length ? { personal } : {})
    }
  }

  /** Owned active bots in this channel whose key is here but that have no kept responder yet. */
  private async unrun(at: ResponderPlace, account: string, info: GroupInfo, channel: ChannelInfo, still: () => boolean): Promise<Responder[]> {
    const candidates = info.bots.filter((bot) =>
      bot.ownerMemberId === at.memberId &&
      !bot.inactive &&
      !this.runs.has(bot.botId) &&
      (channel.isGeneral || channel.botIds.includes(bot.botId))
    )
    if (!candidates.length) return []
    let kept: Kept[]
    let local: string[]
    try {
      kept = this.store.forGroup(at.groupId)
      local = runHere(await this.deps.groups.managed('groups.bots.list', { groupId: at.groupId }, { still }), at.groupId)
    } catch {
      return []
    }
    if (!still()) throw refusal('unavailable')
    const unkept = candidates.filter((bot) => local.includes(bot.botId) && !this.runs.has(bot.botId) &&
      !kept.some((one) => one.botId === bot.botId || (!one.botId && one.account === account && isAt(one, at) && one.name === bot.name)))
    const out: Responder[] = []
    for (const bot of unkept) {
      // One after the other: the client answers so anyway, and refuses more than a few that wait.
      if (await this.isPersonalBot(at.groupId, bot.botId)) continue
      if (!still()) throw refusal('unavailable')
      if (this.runs.has(bot.botId)) continue
      out.push({
        botId: bot.botId,
        name: bot.name,
        instructions: '',
        instanceId: '',
        model: '',
        allowed: [at.memberId],
        ...(bot.look ? { look: bot.look } : {}),
        state: 'not_set_up'
      })
    }
    return out
  }

  private async isPersonalBot(groupId: string, botId: string): Promise<boolean> {
    if (this.deps.recoverPersonal) {
      const binding = await this.deps.recoverPersonal(groupId, botId, new AbortController().signal).catch(() => undefined)
      if (binding) return true
    }
    try {
      const authority = await this.deps.rights?.(groupId)
      if (authority?.still()) {
        const rights = await authority.call('groups.rights.read', { groupId, botId })
        if (rights.personal === true) return true
      }
    } catch {
      // Without a readable rights record, rely on the personal binding check above.
    }
    return false
  }

  private async adoptable(change: ResponderChange, info: GroupInfo, channel: ChannelInfo, still: () => boolean): Promise<boolean> {
    const bot = info.bots.find((one) => one.botId === change.botId)
    if (!bot || bot.ownerMemberId !== change.memberId || bot.inactive) return false
    if (bot.name !== change.name) throw refusal('invalid_params')
    if (!(channel.isGeneral || channel.botIds.includes(change.botId!))) return false
    if (this.store.forGroup(change.groupId).some((kept) => kept.botId === change.botId)) return false
    const local = runHere(await this.deps.groups.managed('groups.bots.list', { groupId: change.groupId }, { still }), change.groupId)
    if (!local.includes(change.botId!)) return false
    if (await this.isPersonalBot(change.groupId, change.botId!)) return false
    return true
  }

  /**
   * Makes a new bot, or changes or resumes one that was made here. A new bot is answered for once it is in the channel
   * and kept here, and starts to listen behind it (`connecting`); a changed one once it listens or
   * could not yet. An `opId` stands for one request: repeated, also after a lost answer or a restart, it answers with the
   * same bot and changes nothing that was done since. A new request goes on with a bot that was never finished.
   * `allowed`: whether whoever asks still may, checked before each step. `resumes`: whether it may turn on a paused bot.
   * Another computer may not know of the pause yet, also of one that comes while this is on its way.
   */
  async save(input: ResponderChange, allowed: () => boolean = () => true, resumes = true): Promise<ResponderCalls['groups.responders.save'][1]> {
    if (!validChange(input) || !input.allowed.includes(input.memberId)) throw refusal('invalid_params')
    const change = structuredClone(input)
    const { still: mine } = this.mine(change.account)
    const still = () => mine() && allowed()
    const { botId, opId } = change
    if (botId && this.runs.has(botId)) this.open.set(botId, (this.open.get(botId) ?? new Map<string, string>()).set(opId, requestOf(change)))
    // One at a time in a channel: the next one sees the bot this one makes.
    const at = operation(change.groupId, change.channelId)
    const done = (this.saving.get(at) ?? Promise.resolve()).then(() => this.apply(change, still, resumes))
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
    if (!run || run.kept.personal || !isAt(run.kept, input)) throw refusal('not_found')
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

  private async apply(change: ResponderChange, still: () => boolean, resumes: boolean): Promise<{ botId: string }> {
    if (!still()) throw refusal('unavailable')
    const { opId } = change
    const here = [...this.runs.values()].filter((run) => !run.kept.personal && isAt(run.kept, change))
    const repeats = here.find((run) => savedBy(run.kept, opId))
    let made = change.botId ? here.find((run) => run.kept.botId === change.botId) : (repeats ?? here.find((run) => run.kept.unfinished && run.kept.name === change.name))
    if (change.botId && !made && this.runs.has(change.botId)) throw refusal('not_found')
    const adopting = !!change.botId && !made
    if (repeats && repeats !== made) throw refusal('id_conflict')
    if (made && made.kept.name !== change.name) throw refusal(repeats ? 'id_conflict' : 'invalid_params')
    const asked: SavedAs = { opId, request: requestOf(change), ...(made ? { edit: true as const } : {}) }
    let begun = made || adopting ? undefined : this.unanswered(change)
    const before = savedBy(made?.kept ?? begun, opId)
    if (before && before.request !== asked.request) throw refusal('id_conflict')
    if (before?.over) throw refusal('stale_revision')

    const { info, channel } = await this.read(change)
    if (!still()) throw refusal('unavailable')
    if (info.myMemberId !== change.memberId) throw refusal('access_denied')
    if (adopting && !(await this.adoptable(change, info, channel, still))) throw refusal('not_found')
    if (!still()) throw refusal('unavailable')
    if (made && !info.bots.some((bot) => bot.botId === made!.kept.botId && bot.ownerMemberId === change.memberId)) {
      if (this.current(made)) this.forget(made)
      if (change.botId || before) throw refusal('not_found')
      made = undefined
      begun = this.unanswered(change)
    }
    if (made && before && !made.kept.unfinished) return { botId: made.kept.botId }
    if (made && !resumes && !made.kept.enabled && !made.kept.unfinished) throw refusal('stale_revision')
    if (!this.offered(change)) throw refusal('unsupported')
    if (!before && info.revision !== change.expectedRevision) throw refusal('stale_revision')
    if (channel.adminsOnly || !channel.memberIds.includes(change.memberId)) throw refusal('access_denied')
    if (!change.allowed.every((id) => mayAsk({ info, channel }, id))) throw refusal('invalid_params')
    const targetBotId = made?.kept.botId ?? (adopting ? change.botId : undefined)
    if (!channel.isGeneral && !channel.canManage && !(targetBotId && channel.botIds.includes(targetBotId))) throw refusal('access_denied')
    if (change.followUp && (change.followUp === targetBotId || !this.follower({ kept: change }, info))) throw refusal('invalid_params')
    // Paused or replaced while the Group was read.
    if (made && !this.current(made)) throw refusal('stale_revision')
    if (adopting && this.runs.has(change.botId!)) throw refusal('stale_revision')

    if (adopting) {
      const botId = change.botId!
      await this.join(change, botId, still)
      await this.dress(change, botId, still)
      if (!still() || this.runs.has(botId)) throw refusal('stale_revision')
      const { botId: _, look: _look, ...rest } = change
      const next: Bot = { ...rest, v: 1, profile: this.deps.profileId, botId, saves: [asked], enabled: true, enrolled: true }
      if (change.everyone) next.everyone = true
      else delete next.everyone
      if (change.followUp) next.followUp = change.followUp
      else delete next.followUp
      this.keep(next)
      this.open.get(botId)?.delete(opId)
      await this.adopt(next).begun
      return { botId }
    }

    // It stays off until it is in the channel. Until then each request for it is noted before it goes on.
    if (made?.kept.unfinished && !before) {
      const noted: Bot = { ...made.kept, saves: [...made.kept.saves, asked] }
      this.keep(noted)
      made.kept = noted
    }
    const run = made ?? this.adopt(await this.register(change, asked, begun, still))
    const { botId } = run.kept
    // Everyone's bots are in #general: there is nothing to add it to.
    if (!channel.isGeneral) await this.join(change, botId, still)
    await this.dress(change, botId, still)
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
    const { begun: listens } = this.adopt(next)
    // Its watch and first read can take long on a slow connection. The bot is made either way.
    if (change.botId) await listens
    return { botId }
  }

  /** A new bot whose registration was never answered: it is asked about again instead of making a second. */
  private unanswered(change: ResponderChange): Kept | undefined {
    const waiting = this.store.load(change.account).filter((kept) => !kept.botId && isAt(kept, change))
    return waiting.find((kept) => savedBy(kept, change.opId)) ?? waiting.find((kept) => kept.name === change.name)
  }

  private async register(change: ResponderChange, asked: SavedAs, begun: Kept | undefined, still: () => boolean): Promise<Bot> {
    const { groupId, name, opId } = change
    const { botId: _, look: _look, ...rest } = change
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
    if (this.unkept.delete(bot.botId)) this.tell()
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

  /**
   * Gives the bot its look, which the Group keeps for everyone. Before the bot is on, so a request whose answer was lost
   * gives it again. The look it already has is not sent, also one whose word was lost. `bare`: only if it has none.
   */
  private async dress({ groupId, opId, look }: Pick<ResponderChange, 'groupId' | 'opId' | 'look'>, botId: string, still: () => boolean, bare = false): Promise<void> {
    if (!look) return
    for (let attempt = 0; attempt < 3; attempt++) {
      const info = await this.deps.groups.call('groups.info', { groupId, includeLook: true })
      if (!still()) throw refusal('unavailable')
      const has = lookOf(info, botId)
      if (has === look || (bare && has)) return
      const { revision } = info
      try {
        await this.deps.groups.managed('groups.bots.look', { groupId, opId: operation(opId, botId, 'look', revision), expectedRevision: revision, botId, look }, { still })
        return
      } catch (error) {
        // The bot works without one.
        if (NO_LOOKS.has(codeOf(error))) return
        if (codeOf(error) !== 'stale_revision') throw error
      }
    }
    throw refusal('stale_revision')
  }

  /**
   * A bot this computer runs has a face in its Group: a personal bot the one it has in Mousse, any other the one of its ID
   * if it was given none. Asked for once for each look, beside its answers, which never wait for it. `info`: the Group as
   * just read.
   */
  private wear({ kept: { groupId, botId, personal } }: Run, info?: GroupInfo): void {
    const look = personal ? this.deps.look?.(personal.mousseBotId) : wireBotLook(faceFromBotId(botId))
    if (!look || this.worn.get(botId) === look) return
    this.worn.set(botId, look)
    const has = info && lookOf(info, botId)
    if (has && (!personal || has === look)) return
    const { life } = this
    const still = () => this.life === life && this.runs.has(botId)
    this.dressing = this.dressing
      .then(() => this.dress({ groupId, opId: look, look }, botId, still, !personal))
      .catch((error) => console.warn('[groups] a bot was not given its look', { code: codeOf(error) }))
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

  /** The models here changed: a bot may be able to answer now, or no more. */
  modelsChanged(): void {
    this.tell()
  }

  /** After each change of what `stateOf` reads. Once what runs now is done, tells of each Group where a bot came, went, was changed or is in another state. */
  private tell(): void {
    if (this.telling || !this.deps.changed) return
    this.telling = true
    queueMicrotask(() => {
      this.telling = false
      const models = JSON.stringify(this.deps.models.list())
      // Of a personal one only which bot it is can be read here.
      const now = new Map([...this.runs.values()].map((run) =>
        [run.kept.botId, { groupId: run.kept.groupId, as: run.kept.personal?.mousseBotId ?? JSON.stringify([this.stateOf(run), run.kept.saves.at(-1)?.opId, models]) }]))
      const before = this.told
      this.told = now
      const groups = new Set([...before, ...now].flatMap(([botId, { groupId }]) =>
        before.get(botId)?.as === now.get(botId)?.as ? [] : [groupId]))
      for (const groupId of groups) this.deps.changed!(groupId)
    })
  }

  /** The bot goes on with these settings, and the ones before are over. */
  private adopt(kept: Bot, restored = false): Run {
    const old = this.runs.get(kept.botId)
    if (old) this.retire(old)
    let begin = () => {}
    const begun = new Promise<void>((resolve) => (begin = resolve))
    const run: Run = {
      kept,
      restoreOwner: restored && !!kept.personal && !!this.deps.recoverPersonal,
      connection: `group-responder:${++this.connections}`,
      over: new AbortController(),
      seen: 0,
      revision: 0n,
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
    this.tell()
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
    this.tell()
  }

  private forget(run: Run): void {
    this.drop(run)
    this.unkept.delete(run.kept.botId)
    this.open.delete(run.kept.botId)
    this.store.delete(run.kept)
  }

  private release(): void {
    this.discovering?.abort()
    this.discovering = undefined
    this.life = {}
    clearTimeout(this.reload)
    for (const run of [...this.runs.values()]) this.drop(run)
    this.worn.clear()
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
        run.trouble = run.why = undefined
        if (run.covered) run.wait = RETRY_MS
        else this.later(run)
      } catch (error) {
        this.stumbled(run, error)
      }
      run.begin()
      this.tell()
    }
    run.turn = undefined
    run.begin()
    if (run.again) this.later(run)
  }

  private later(run: Run, wait = run.wait): void {
    if (!this.current(run)) return
    clearTimeout(run.timer)
    run.timer = setTimeout(() => {
      // Only a pause that ran out makes the next one longer: a server that comes back has a bot try several times at once.
      run.wait = Math.min(run.wait * 2, LONGEST_RETRY_MS)
      void this.kick(run)
    }, wait)
    run.timer.unref?.()
  }

  private stumbled(run: Run, error: unknown): void {
    if (!this.current(run)) return
    if (error instanceof Gone) return this.forget(run)
    // What it was doing and the code, never a word of the Group. Said once for each new trouble.
    const why = `${run.kept.pending?.reply !== undefined ? 'post' : 'read'} ${String(codeOf(error) ?? (error as Error)?.name)}`
    if (run.why !== why) console.warn('[groups] a bot waits to go on', { why })
    run.why = why
    run.trouble = error instanceof Lost || error instanceof NoModel || UNREADABLE.has(codeOf(error)) ? 'unavailable' : 'connecting'
    // Nothing tells when a lost place is given back.
    this.later(run, error instanceof Lost ? LONGEST_RETRY_MS : run.doubt && Date.now() < run.doubt.until ? Math.min(run.wait, RETRY_MS) : run.wait)
  }

  private async authority(run: Run) {
    this.mustLive(run)
    const { seen } = run
    const value = await this.deps.rights?.(run.kept.groupId)
    this.mustLive(run)
    if (run.seen !== seen) throw refusal('withdrawn')
    if (value?.mode !== 'checked' || !value.still()) throw refusal('cannot_check')
    run.authority = value
    if (!run.kept.enrolled) this.commit(run, { enrolled: true })
    return value
  }

  private async turn(run: Run): Promise<void> {
    await this.authority(run)
    // Also while another bot or a window changes the live connection, which ends what it was just told it may do.
    if (run.restoreOwner) run.startsAt ??= (await this.mentions(run, undefined, { still: () => this.alive(run) })).place
    if (run.checked !== run.seen || run.trouble) this.wear(run, (await this.access(run)).info)
    if (!run.watching) {
      await this.watch(run)
      // Opening the first watch changes the scope of the permission session.
      if (!run.authority?.still()) await this.authority(run)
    }
    if (run.restoreOwner) await this.restoreOwner(run)
    if (run.kept.cursor === undefined) this.commit(run, { cursor: run.startsAt ?? (await this.mentions(run)).place, pending: undefined })
    run.startsAt = undefined
    for (;;) {
      try {
        if (!(await this.answers(run))) return
      } catch (error) {
        if (!(error instanceof Changed)) throw error
        // The question is not done with: it is read again after the last one that is, as it stands now.
        const { pending } = run.kept
        if (pending) {
          const { messageId, version } = pending
          const { renewed } = run
          run.renewed = { messageId, version, times: renewed?.messageId === messageId && renewed.version === version ? renewed.times + 1 : 1 }
        }
        this.commit(run, { pending: undefined })
      }
    }
  }

  /** Posts what waits, and answers the next page of questions. False when there are none. */
  private async answers(run: Run): Promise<boolean> {
    if (run.kept.pending?.reply !== undefined) await this.post(run, true)
    const from = run.kept.cursor
    const page = await this.mentions(run, from)
    // Written from here on is answered.
    if (!run.listening) {
      run.listening = true
      this.deps.listens?.(run.kept.groupId)
    }
    run.begin()
    this.tell()
    // Numbers from before the server was restored say nothing of those after it.
    if (run.since) run.since.head = page.reset ? page.head : (run.since.head ?? page.head)
    if (!page.mentions.length) {
      // Kept without a question too: the number that an earlier Mousse kept can't tell that the server was restored.
      if (page.place !== from) this.commit(run, { cursor: page.place })
      return false
    }
    let passed = false
    for (const mention of page.mentions) {
      const answered = await this.answer(run, mention)
      if (!answered) {
        run.kept = { ...run.kept, cursor: mention.place, pending: undefined }
        this.deps.handoffs?.done(questionOf(run, mention), [])
      }
      passed = !answered
    }
    if (passed) this.commit(run, {})
    return run.kept.cursor !== from
  }

  private async restoreOwner(run: Run) {
    const { personal, groupId, botId, channelId, memberId } = run.kept
    const { authority, seen } = run
    if (!personal || !authority) throw refusal('cannot_check')
    const fresh = await this.deps.recoverPersonal?.(groupId, botId, run.over.signal)
    this.mustLive(run)
    if (!fresh || seen !== run.seen || !authority.still() || fresh.groupId !== groupId ||
        fresh.channelId !== channelId || fresh.botId !== botId || fresh.memberId !== memberId ||
        fresh.mousseBotId !== personal.mousseBotId || fresh.owner !== personal.owner ||
        fresh.opId !== personal.opId || fresh.admission.owner !== personal.admission.owner)
      throw refusal('cannot_check')
    const next = { ...run.kept, personal: fresh, name: fresh.admission.name }
    if (fresh.epoch !== personal.epoch) {
      // No pending response or unread question crosses the login boundary.
      // Re-prime from the live head even if the earlier watch stayed online.
      delete next.pending
      delete next.cursor
      run.since = run.doubt = undefined
    }
    this.keep(next)
    run.kept = next
    run.restoreOwner = false
  }

  private async watch(run: Run): Promise<void> {
    const { groupId, channelId } = run.kept
    run.watching = true
    try {
      const { revision } = await this.deps.groups.watch({ groupId, channelIds: [channelId] }, run.connection, (event) => this.heard(run, event), run.over.signal)
      if (revision && BigInt(revision) > run.revision) run.revision = BigInt(revision)
      run.covered = true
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
      case 'messages':
        if (event.channelId !== channelId) return
        // An edit starts no bot, but the list of what it has to answer reads otherwise then.
        if (event.messages.some((m) => m.mentions?.includes(botId) || m.partial?.includes('text'))) void this.kick(run)
        // It may be the question, the one it all began with, or one of the messages before it.
        if (event.messages.some((m) => m.edited || m.removed)) void this.recheck(run, true)
        return
      case 'coverage':
        run.covered = event.channels.some((c) => c.channelId === channelId)
        this.tell()
        void this.kick(run)
        return
      case 'permissions':
      case 'revision':
        if (event.reason === 'revision' && BigInt(event.revision) > run.revision) run.revision = BigInt(event.revision)
        run.seen++
        void this.recheck(run)
        void this.kick(run)
        return
      case 'ended':
        run.seen++
        run.watching = false
        run.trouble ??= 'connecting'
        this.tell()
        if (event.error === 'access_denied') run.asking?.stop.abort()
        else if (run.kept.enrolled) run.asking?.stop.abort(new Untold())
        this.later(run)
    }
  }

  /**
   * Stops the model when the person it answers, or the bot, lost their place meanwhile, or the words it was given are
   * others. `words`: only those can have changed. What can't be told then is asked again before the answer is posted.
   */
  private async recheck(run: Run, words = false): Promise<void> {
    const { asking } = run
    if (!asking) return
    try {
      if ((await this.permitted(run, asking.pending)) === undefined) asking.stop.abort()
    } catch (error) {
      if (error instanceof Changed) asking.stop.abort(error)
      else if (!words && (run.kept.enrolled || error instanceof Lost || error instanceof Gone)) {
        console.warn('[groups] a bot stops answering', { code: codeOf(error) ?? (error as Error)?.name })
        asking.stop.abort(error instanceof Lost || error instanceof Gone ? undefined : new Untold())
      }
    }
  }

  /** The channel after the Group, so a change between them shows in their revisions. The client answers one at a time. */
  private async read({ groupId, channelId }: ResponderPlace): Promise<Access> {
    const info = await this.deps.groups.call('groups.info', { groupId, includeLook: true })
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
    this.tell()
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

  /**
   * A saved or interrupted answer must still have the exact grant it started with. Throws `Changed` when the words that it
   * answers, or the earlier ones that the bot was given, are others by now.
   */
  private async permitted(run: Run, question: Pick<Mention, 'memberId' | 'messageId' | 'botId' | 'askerId' | 'parentId'> & { version?: string }, textDigest?: string, files = filesDigest((question as Mention).files)) {
    const { memberId, messageId, version, parentId, botId: from, askerId = memberId } = question
    if (version === undefined) throw refusal('cannot_check')
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const { seen } = run
      const access = await this.access(run)
      if (run.seen !== seen) continue
      if (!mayAsk(access, memberId) || !mayAsk(access, askerId)) return this.passed('not in the channel')
      // A bot that was removed, or taken out of the channel, asks nothing any more.
      if (from && !askable(access, run.kept.botId).some((bot) => bot.botId === from && bot.ownerMemberId === memberId)) return this.passed('the asking bot is gone')
      const authority = await this.authority(run)
      const { groupId, channelId, botId, memberId: hostId, pending } = run.kept
      const old = isOf(pending, { messageId, version }) ? pending : undefined
      const reads = this.deps.reads?.pin(groupId, botId)
      const still = () => this.alive(run) && run.seen === seen && run.authority === authority && authority.still() &&
        this.deps.reads?.pin(groupId, botId) === reads
      // An answer that holds words of other channels keeps this one, so it is known as that after a restart too. It goes out
      // only with the same approval, and only if the Group is at the same revision still when it takes the message.
      const carryingOf = (grant: string) => (reads ? operation('elsewhere', grant, reads) : undefined)
      const carries = (grant: string) => !!old && !!reads && old.proof?.grant === carryingOf(grant)
      if (!still()) continue
      if (!run.watching) throw refusal('cannot_check')
      if (old && (!old.proof || old.memberId !== memberId || old.botId !== from || old.askerId !== question.askerId || (textDigest && textDigest !== old.proof.textDigest))) return this.passed('another question')
      const hash = textDigest ?? old?.proof?.textDigest
      if (!hash) return this.passed('no question')
      // Asked again for a kept answer, the question is known by what was kept of it.
      const attached = textDigest ? files : old?.proof?.filesDigest
      if (old && textDigest && old.proof?.filesDigest !== attached) return this.passed('other files')
      const proofOf = (grant: string) => ({ grant, textDigest: hash, ...(attached ? { filesDigest: attached } : {}) })
      // A notification (or a saved answer) is no proof. Re-read the signed question
      // between the roster and rights reads, both at the same Group revision.
      const page = await this.mentions(run, run.kept.cursor)
      if (!still()) continue
      const row = page.mentions.find((one) => one.messageId === messageId)
      const edited = !!row && row.version !== version
      // The Group takes the answer whatever its question says by now: the bot acted for these words, or began to answer.
      const goesOn = old?.acted || old?.first
      if (edited && !goesOn) throw new Changed()
      if (row ? !edited && (row.channelId !== channelId || row.memberId !== memberId ||
          row.botId !== from || row.askerId !== question.askerId || row.parentId !== parentId ||
          row.truncated || createHash('sha256').update(row.text).digest('hex') !== hash || filesDigest(row.files) !== attached) : !goesOn) return this.passed(row ? 'the question changed' : 'the question is not listed')
      if (row && row.allowed === undefined) return this.unsure(run, row, !!old)
      if (row && row.allowed !== true) return this.passed('not allowed')
      if ((old?.read || old?.elsewhere) && !goesOn) {
        await this.sameWords(run, old)
        if (!still()) continue
      }
      const { personal } = run.kept
      // The words that are answered. Where the answer goes on although they are others now, what was kept of them counts.
      const said = row && !edited ? row : undefined
      // Words of a bot from another channel, or that only may be, ask nobody here: they have none of the owner's say.
      const passedOn = said ? this.passedOn(run, said) : old?.delegated === true
      // The say of the bot that made the Group is there for its owner's own words, and for what comes back of work it gave
      // for them. That it made the Group is what lets it go on with the latter at all.
      let creator: CreatorProof | undefined
      let began: Began | undefined
      let untold = false
      if (personal && memberId === hostId && askerId === hostId) {
        try {
          if (said) began = this.begunBy(run, said)
          else if (!passedOn) began = from ? undefined : { by: 'owner' }
          else untold = true
          if (began) creator = await this.deps.creators?.check(groupId, botId)
        } catch {
          // Never a yes. An answer that was made with it waits until it can be told.
          untold = true
        }
        if (!still()) continue
        if (began?.by === 'continued' && !creator) began = undefined
      }
      const chain = began?.by === 'continued' ? began : undefined
      const asks = (!passedOn || !!chain) && (await this.asks())
      if (!still()) continue
      const live = () => still() && (!creator || creator.still()) && (!chain || chain.still())
      // Only where its owner's yes covered reading, and only for their own words: else, as when it goes on with what another
      // bot said, it reads what was approved, as any bot.
      const everyChannel = creator?.reads && !chain ? creator : undefined
      const asCreator = (grant: string) => (everyChannel ? operation('elsewhere', grant, 'creator', String(everyChannel.version)) : undefined)
      const checkedAs = (grant: string) => {
        const kept = asCreator(grant)
        const as = carries(grant) || (!!old && kept !== undefined && old.proof?.grant === kept)
        if (untold && old && !as && old.proof?.grant !== grant) throw refusal('cannot_check')
        return as
      }
      // The bot that made the Group holds another bot's words when it goes on with a result, so then it asks nobody else's bots.
      const at = chain ? { ...access, only: new Set(access.info.bots.filter((bot) => bot.ownerMemberId === hostId).map((bot) => bot.botId)) } : access
      let guarded = false
      const publish = (opId: string, reply: string, current: () => boolean, asked?: AsksBots, first?: string) => {
        const { text, mentions, left } = written(reply, at, botId, asks, passedOn && !chain ? 'none' : asked)
        if (left) console.warn('[groups] a bot answer names more bots than it can ask', { left })
        return this.deps.groups.managed('groups.bots.reply', {
          groupId, botId, opId, channelId, text: fitted(text, notAsked(left)), replyTo: messageId, version,
          ...(parentId ? { parentId } : {}), ...(first ? { first } : {}), ...(mentions.length ? { mentions } : {}),
          ...(guarded ? { expectedRevision: access.info.revision } : {})
        }, { still: current })
      }
      const note = [
        chain ? CREATOR_GOES_ON : '',
        asks ? askNote(at, botId, from, this.deps.mostAsked ? this.deps.mostAsked(groupId) : GROUP_SEND_MENTIONS) : ''
      ].filter(Boolean).join('\n')
      if (personal) {
        const selected = this.deps.route?.(personal.mousseBotId)
        if (!selected || !this.offered(selected)) throw new NoModel()
        const { instanceId, model } = selected
        const route = () => {
          const current = this.deps.route?.(personal.mousseBotId)
          return current?.instanceId === instanceId && current.model === model && this.offered(selected)
        }
        const proof = await this.deps.personal?.(personal, askerId, run.over.signal)
        if (!still()) continue
        if (!proof) return this.passed('no proof of the personal bot')
        // The owner of the bot that asks needs the same yes as the person it asks for.
        const caller = from ? await this.deps.personal?.(personal, memberId, run.over.signal) : undefined
        if (!still()) continue
        if (from && !caller) return this.passed('no proof for the asking bot')
        if (!route()) throw new NoModel()
        // An answer made while the bot had other tools here is not posted.
        const tools = this.deps.tools?.version(this.toolsBot(run)!)
        const facts = { revision: access.info.revision, proof: proof.pin, model: instanceId + ' ' + model, caller: caller?.pin ?? '', reads: reads ?? '', creator: String(creator?.version ?? ''), chain: chain?.pin ?? '', tools: tools ?? '' }
        const grant = operation('personal', groupId, channelId, botId, messageId, memberId, access.info.revision, proof.pin, instanceId, model, ...(from ? [from, askerId, caller!.pin] : []), ...(tools ? ['tools', tools] : []), ...(chain ? ['creator', String(creator!.version), 'continued', chain.pin] : []))
        guarded = checkedAs(grant)
        if (old && old.proof?.grant !== grant && !guarded) return this.passed(this.changedSince(run, facts))
        if (run.doubt?.messageId === messageId) {
          // A yes that came with an edit made after the question is none for it.
          const same = old || (proof.version !== undefined && proof.version === run.since?.version)
          run.doubt = undefined
          if (!same) return this.passed('allowed is not known for when it was asked')
        }
        if (proof.version !== undefined && proof.version !== run.since?.version) run.since = { version: proof.version }
        run.facts = facts
        run.kept = { ...run.kept, instanceId, model }
        return {
          still: () => live() && route(), proof: proofOf(grant), carrying: asCreator(grant) ?? carryingOf(grant),
          began, creator: everyChannel && { memberId: hostId, channelId, still: everyChannel.still }, guarded, instructions: proof.instructions, note, publish, info: access.info, channel: access.channel,
          alone: onlyReader(access, hostId), place: [access.info.name, `#${access.channel.name}`].filter(Boolean).join(' · ')
        }
      }
      const rights = await authority.call('groups.rights.read', { groupId, botId }, run.over.signal)
      if (!still()) continue
      if (rights.groupId !== groupId || rights.botId !== botId || rights.personal !== false ||
          typeof rights.set !== 'boolean' || !Number.isSafeInteger(rights.version) ||
          String(rights.version) !== access.info.revision) throw refusal('cannot_check')
      if (!rights.set) return this.passed('no rights set')
      const facts = { revision: access.info.revision, reads: reads ?? '' }
      const grant = operation('checked', groupId, channelId, botId, messageId, memberId, access.info.revision, String(rights.set), ...(from ? [from, askerId] : []))
      guarded = carries(grant)
      if (old && old.proof?.grant !== grant && !guarded) return this.passed(this.changedSince(run, facts))
      run.facts = facts
      return { still, proof: proofOf(grant), carrying: carryingOf(grant), guarded, note, publish, info: access.info, channel: access.channel }
    }
    throw refusal('unavailable')
  }

  /** Throws `Changed` when one of these messages was edited or removed since. One that is no longer kept was not. */
  private async sameWords(run: Run, { read = [], elsewhere = [] }: Pick<Pending, 'read' | 'elsewhere'>): Promise<void> {
    const { groupId, channelId: own } = run.kept
    const channels = new Map<string, Map<string, string>>()
    for (const [channelId, id, version] of [...read.map(([id, version]): ReadElsewhere => [own, id, version]), ...elsewhere])
      channels.set(channelId, (channels.get(channelId) ?? new Map<string, string>()).set(id, version))
    for (const [channelId, was] of channels) {
      const { messages } = await this.deps.groups.call('groups.messages.get', { groupId, channelId, messageIds: [...was.keys()] }, undefined, false, this.guard(run))
        // A channel its owner can't open any more gives nothing either: the question is answered anew, without it.
        .catch((error: unknown) => { throw channelId !== own && (codeOf(error) === 'access_denied' || codeOf(error) === 'not_found') ? new Changed() : error })
      if (messages.some(({ messageId, version, removed }) => removed || version !== was.get(messageId))) throw new Changed()
    }
  }

  /**
   * Whether the owner who asked this bot may still ask it, still is the only reader and still says the same, for a call that
   * waited for their Send. The question itself is answered by then. Undefined when that is over; rejects when it can't be
   * checked now. `lent`: a bot's words began the turn, so that bot and the owner's grant of this tool must hold too.
   */
  async stillAlone(
    { groupId, groupBotId, memberId, ...question }: Asked & { groupId: string; groupBotId: string; memberId: string },
    lent?: { byBot: string; serverId: string; tool: string }
  ): Promise<{ still(): boolean } | undefined> {
    if (!this.started || !this.account || this.account !== this.owner()) throw refusal('unavailable')
    const run = this.runs.get(groupBotId)
    if (!run?.kept.personal || run.kept.groupId !== groupId || run.kept.memberId !== memberId || !this.alive(run)) return undefined
    // Without the watch nothing would tell of a change after this.
    if (!run.watching || run.restoreOwner) throw refusal('cannot_check')
    const { seen } = run
    try {
      const access = await this.access(run)
      if (!onlyReader(access, memberId) || !mayAsk(access, memberId)) return undefined
      const authority = await this.authority(run)
      const proof = await this.deps.personal?.(run.kept.personal, memberId, run.over.signal)
      const line = lent && ownBot(access.info, lent.byBot, memberId) ? await this.toolsLine(groupId, lent.byBot, groupBotId) : undefined
      const tools = line ? await this.deps.tools?.forTurn(this.toolsBot(run)!, access) : undefined
      const holds = () => !lent || (line?.still() === true && tools?.holds(lent.serverId, lent.tool) === true)
      const still = () => this.alive(run) && run.watching && run.seen === seen && authority.still()
      if (!still() || (tools && !tools.ready())) throw refusal('cannot_check')
      if (!proof || !holds()) return undefined
      // Answered by this Mousse, or by one from before the update.
      const first = (await this.held(run, answerOp(groupBotId, question))).messageId ?? (await this.held(run, earlierOp(groupBotId, question.messageId))).messageId
      await this.check(run, question, first)
      return { still: () => still() && holds() }
    } catch (error) {
      if (error instanceof Lost || error instanceof Gone || codeOf(error) === 'question_changed' || codeOf(error) === 'question_removed') return undefined
      throw error
    }
  }

  /**
   * Whether a question of a personal bot is allowed can't be told now, as while the Group changes. Rejects, so it is asked
   * again soon, for a short time and only when the answer can count for the moment it was asked: `asked` before with a yes,
   * or asked under a version that is known. Passed over otherwise. Nothing reaches the model or the Group meanwhile.
   */
  private unsure(run: Run, { messageId, cursor }: Pick<Mention, 'messageId' | 'cursor'>, asked: boolean): undefined {
    // The model is at work: what it says is checked again before it is posted.
    if (run.asking) throw refusal('cannot_check')
    if (run.doubt?.messageId !== messageId) run.doubt = { messageId, until: Date.now() + DOUBT_MS }
    const known = asked || (run.since?.head !== undefined && BigInt(cursor) > BigInt(run.since.head))
    if (known && Date.now() < run.doubt.until) throw refusal('cannot_check')
    run.doubt = undefined
    return this.passed('allowed is not known')
  }

  /** A question or an answer is passed over: why goes to the log, never a word of the Group or who it is about. */
  private passed(why: string): undefined {
    console.warn('[groups] a bot passes a question over', { why })
    return undefined
  }

  /** What an answer rested on that is another now, by name only. */
  private changedSince({ facts }: Run, now: Record<string, string>): string {
    if (!facts) return 'the grant is another since a restart'
    return 'changed since it was asked: ' + Object.keys(now).filter((key) => facts[key] !== now[key]).join(', ')
  }

  /** Asked each time: the client can be replaced by another version while Mousse runs. */
  private async asks(): Promise<boolean> {
    return (await this.deps.asks?.()) ?? false
  }

  /** For one request: it is written only while the bot may act under what the Group said last. */
  private guard(run: Run, more: () => boolean = () => true): GroupSendGuard {
    const { authority } = run
    return { still: () => this.alive(run) && !!authority?.still() && more() }
  }

  private async mentions(run: Run, after?: string, guard = this.guard(run)): Promise<Mentions> {
    const { groupId, botId } = run.kept
    const bots = await this.asks()
    this.mustLive(run)
    let reply: unknown
    try {
      reply = await this.deps.groups.managed('groups.bots.mentions', { groupId, botId, ...(after === undefined ? {} : { after }), ...(bots ? { bots } : {}) }, guard)
    } catch (error) {
      // Mousse Plus may not know a new bot yet, which passes. A key that is not here does not.
      if (codeOf(error) === 'access_denied' && !runHere(await this.deps.groups.managed('groups.bots.list', { groupId }, guard), groupId).includes(botId)) throw new Lost()
      throw error
    }
    this.mustLive(run)
    const page = mentionsPage(reply, groupId, botId, bots)
    if (!guard.still()) throw refusal('cannot_check')
    // A personal row without a decision cannot become a fresh question if
    // a grant is added later. Other rows in this page can still be answered.
    if (!run.kept.personal && page.mentions.some((row) => row.allowed === undefined)) throw refusal('cannot_check')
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
    const { place: cursor, messageId, version, memberId, botId, askerId, parentId, text, files } = mention
    const { pending, channelId } = run.kept
    // What it did outside for the words of before was a try too.
    const asks = isOf(pending, mention) || (pending?.messageId === messageId && pending.acted) ? pending!.asks : 0
    // Of another channel: that is no question for it. One it replied to already is done.
    if (mention.channelId !== channelId || mention.answered) return false
    const unknown = !!run.kept.personal && mention.allowed === undefined
    const doubt = run.doubt?.messageId === messageId ? run.doubt : undefined
    const why = mention.allowed === false ? 'not allowed' : run.refused?.messageId === messageId && run.refused.version === version ? 'refused in the words it is listed with' : mention.truncated || !isGroupMessageText(text) ? 'not read whole'
      : asks >= ASKS ? 'asked too often' : run.renewed?.messageId === messageId && run.renewed.version === version && run.renewed.times > RENEWALS ? 'what it was given keeps changing' : doubt && Date.now() >= doubt.until ? 'allowed is not known' : undefined
    if (why) {
      if (doubt) run.doubt = undefined
      this.passed(why)
      return false
    }
    if (unknown) return !!this.unsure(run, mention, false)
    const digest = createHash('sha256').update(text).digest('hex')
    let permit = await this.permitted(run, mention, digest)
    if (!permit) return false
    if (!permit.still()) throw refusal('withdrawn')
    // The bot's tools are its owner's: nobody else's question ever reaches them, whoever may ask it. Another bot's does only
    // when it is the owner's too and asks for them, and then only those the owner gave this bot for it.
    const mine = this.deps.turn && memberId === run.kept.memberId && (askerId ?? memberId) === memberId ? this.toolsBot(run) : undefined
    // Once known not to be the owner's own, a question stays that: also after a restart, whatever is still kept of it.
    const by = mine && this.askedBy(mine, mention, permit.info)
    const delegated = by !== 'owner' || (pending?.messageId === messageId && pending.delegated === true)
    // A question whose first answer could not be held to its readers stays without other channels, whatever is known by now.
    const apart = pending?.messageId === messageId && pending.apart === true
    // The bot whose words they are, when that is proven. Without it, no tool.
    const byBot = delegated && by !== 'owner' ? by : undefined
    // A try that was cut off may have acted: the second one can only read the web.
    let alone = permit.alone === true && !asks
    const lone = alone
    // The result of work this bot gave goes on for its owner, in another bot's words: only what is of the Group opens for it.
    const began = permit.began?.by
    const goesOn = began === 'continued'
    // Work from another channel gets nothing it reads elsewhere: its result is shown where the owner never agreed to that.
    const passedOn = this.passedOn(run, mention)
    // What it read elsewhere holds for this check of the question only: any change since has both done again.
    const elsewhere = botId || (!goesOn && (passedOn || (mine && delegated))) || !run.authority ? undefined : await untilStopped(this.elsewhere(run, mention, permit, apart), run.over.signal)
    // The owner's private tools never run in a turn that others' words can steer.
    if (elsewhere?.others) alone = false
    // Who reports to whom must let that bot ask for them too. While that is missing or can't be read, it has none.
    const line = mine && byBot && !asks ? await untilStopped(this.toolsLine(mine.groupId, byBot.botId, mine.botId), run.over.signal) : undefined
    const lent = !!mine && !asks && (!delegated || !!line)
    const granted = lent && !elsewhere?.others ? await untilStopped(this.deps.tools?.forTurn(mine, permit) ?? Promise.resolve(undefined), run.over.signal) : undefined
    // Never in a turn that holds what other people wrote, nor in one that goes on with what another bot said of work it gave:
    // the Group's own tools are for its owner's words.
    const ownTools = mine && lent && !elsewhere?.people ? this.deps.ownTools?.(mine.groupId, mine.botId) ?? [] : []
    // One that goes on has none of them, so it is answered as any bot without tools is.
    const turn = mine && (!delegated || granted || ownTools.length) ? this.deps.turn : undefined
    // Read before the question counts as asked: when the connection ends meanwhile, it is asked again and not lost.
    // What one bot asks another is all that one gets. Nobody else's words come to a turn that has more than the web.
    const own = !!turn && (alone || !!granted || ownTools.length > 0)
    const earlier = botId ? undefined : await untilStopped(this.earlier(run, mention, permit.info, own), run.over.signal)
    // Words of other channels leave through no web: not when others wrote them, nor when some who read this turn may not read them.
    const noWeb = !!elsewhere && (elsewhere.others || (elsewhere.carries && !own))
    if (!permit.still()) {
      if (elsewhere) throw refusal('withdrawn')
      // Something changed during that read. Whoever asks must be allowed now, or nothing reaches the model.
      permit = await this.permitted(run, mention, digest)
      if (!permit) return false
      // Which messages it may get depends on who reads the channel.
      if (!permit.still() || (permit.alone === true && !asks) !== lone || permit.began?.by !== began || granted?.fits(permit) === false || (line && !line.still())) throw refusal('withdrawn')
    }
    const allowed = permit
    if (!this.offered(run.kept)) throw new NoModel()
    const current: Pending = {
      cursor, messageId, version, memberId, ...(botId ? { botId, askerId } : {}), ...(parentId ? { parentId } : {}), ...((mine && delegated) || passedOn ? { delegated: true as const } : {}), ...(apart ? { apart } : {}),
      asks: asks + 1, proof: elsewhere?.carries && allowed.carrying ? { ...allowed.proof, grant: allowed.carrying } : allowed.proof,
      ...(earlier?.read.length ? { read: earlier.read } : {}), ...(elsewhere?.read.length ? { elsewhere: elsewhere.read } : {})
    }
    this.commit(run, { pending: current })

    const { personal, groupId, name } = run.kept
    const stop = new AbortController()
    const signal = AbortSignal.any([run.over.signal, stop.signal, AbortSignal.timeout(turn ? TURN_MS : ANSWER_MS)])
    run.asking = { pending: current, stop }
    const question = questionOf(run, mention)
    const begins = (): boolean => {
      try {
        const now = allowed.still() ? this.begunBy(run, mention) : undefined
        return now !== undefined && now.by === began && (now.by === 'owner' || now.still())
      } catch {
        return false
      }
    }
    let reply = ''
    try {
      const work = await this.deps.handoffs?.note(question, allowed.info)
      const settings = { ...settingsOf(run.kept), instructions: [allowed.instructions ?? run.kept.instructions, allowed.note, work].filter(Boolean).join('\n') }
      reply = await untilStopped((async () => {
        const attached = files && await this.withFiles(run, mention, files, allowed.still, signal, (images) => (turn ? this.deps.turnPictures : this.deps.models.pictures)?.(settings, images) === true)
        const before = [elsewhere?.text, earlier?.text].filter(Boolean).join('\n\n')
        const given = before ? { text: withEarlier(before, attached?.text ?? text), images: attached?.images ?? [] } : attached
        if (!turn) return this.deps.models.reply(settings, given?.text ?? text, signal, given?.images)
        return turn({
          botId: personal!.mousseBotId, groupId, groupBotId: run.kept.botId, memberId, messageId, version, text, name, instructions: settings.instructions,
          ...(given ? { given } : {}), act: () => this.act(run, mention, stop, allowed.still),
          alone, ...(began ? { begun: { by: began, still: begins } } : {}),
          ...(byBot ? { byBot, stands: () => {
            // Read again at each call: whose words they are, and all that let it be asked.
            const now = allowed.still() ? this.askedBy(mine!, mention, allowed.info) : undefined
            return now !== undefined && now !== 'owner' && now.botId === byBot.botId && line?.still() === true
          } } : goesOn ? { stands: begins } : {}), ...(granted ? { granted } : {}), ...(ownTools.length ? { ownTools } : {}), ...(noWeb ? { noWeb: true as const } : {}),
          ...(allowed.place ? { place: byBot ? `${allowed.place} · asked by ${byBot.name}` : allowed.place } : {}), ...(asks ? { again: true as const } : {})
        }, signal)
      })(), signal)
    } catch (error) {
      this.mustLive(run)
      if (!stop.signal.aborted) console.warn('[groups] a bot could not answer', { code: codeOf(error) ?? (error as Error)?.name })
    } finally {
      run.asking = undefined
    }
    if (stop.signal.reason instanceof Changed || stop.signal.reason instanceof Untold) throw stop.signal.reason
    if (!messagesOf(reply).length) {
      run.failed = !stop.signal.aborted
      this.tell()
      this.deps.handoffs?.done(question, [])
      this.commit(run, { cursor, pending: undefined })
      return true
    }
    reply = this.deps.handoffs?.take(question, reply, allowed.info) ?? reply
    // `asked` tells it from an answer that an earlier version kept.
    this.commit(run, { pending: { ...run.kept.pending!, reply, ...(messagesOf(reply).some(tagsMany) ? { asked: {} } : {}) } })
    await this.post(run)
    return true
  }

  /**
   * Right before the turn of a personal bot does something outside the Group: whether the question still stands as the bot
   * read it. What it says instead is told to the bot, and nothing is done. The Group takes the answer to these words after
   * a yes, also when they are edited then. A no ends the turn, unless it did something for them before: then it says so.
   */
  private async act(run: Run, question: Asked, stop: AbortController, still: () => boolean): Promise<string | undefined> {
    const unknown = "Nothing was sent: Mousse can't check the Group now."
    if (stop.signal.aborted || !still()) return unknown
    const { acted, read, elsewhere } = run.kept.pending!
    try {
      if (!acted) await this.sameWords(run, { read, elsewhere })
      await this.check(run, question)
    } catch (error) {
      const changed = error instanceof Changed || codeOf(error) === 'question_changed'
      if (!changed && !OVER.has(codeOf(error))) return unknown
      if (!acted) stop.abort(changed ? new Changed() : undefined)
      return 'Nothing was sent: the message you answer was edited or removed since. Do nothing more, and say what you did before that.'
    }
    if (stop.signal.aborted || !still()) return unknown
    if (!acted) this.commit(run, { pending: { ...run.kept.pending!, acted: true } })
    return undefined
  }

  /** Asks the Group whether an answer to these words would be taken now. `first`: the answer's first message, when it is there. */
  private async check(run: Run, { messageId, version }: Asked, first?: string): Promise<void> {
    const { groupId, botId, channelId } = run.kept
    await this.deps.groups.managed('groups.bots.check', { groupId, botId, channelId, replyTo: messageId, version, ...(first ? { first } : {}) }, this.guard(run))
  }

  /**
   * The latest messages of the bot's channel before the question, as its owner, who is in the channel, reads them. Everyone
   * who can read the answer can read them too. `own`: only the owner's and the bot's, as the turn may hold the owner's
   * private tools and must not be steered by anybody else. A failed read never costs the answer: the bot is told of it.
   */
  private async earlier(run: Run, { sequence, messageId, parentId }: Mention, info: GroupInfo, own: boolean): Promise<Earlier | undefined> {
    const unread: Earlier = { text: EARLIER_UNREAD, read: [] }
    if (run.unread === messageId) return unread
    const { groupId, channelId, memberId, botId } = run.kept
    const guard = this.guard(run)
    try {
      return await earlierMessages({ groupId, channelId, before: sequence, ...(parentId ? { parentId } : {}) }, info, botId,
        (input) => this.deps.groups.call('groups.history', input, undefined, false, guard),
        // A scheduled summary is posted as the owner's message, with what others said, and work between channels with a bot's words.
        own ? (message) => (message.botId ? message.botId === botId : message.memberId === memberId && !isScheduledSummary(message.text) && !isHandoffText(message.text)) : undefined)
    } catch (error) {
      run.unread = messageId
      console.warn('[groups] a bot answers without the earlier messages', { code: codeOf(error) ?? (error as Error)?.name })
      return unread
    }
  }

  /** What it may read in other channels, as its owner reads them. As with `earlier`, a failed read never costs the answer. */
  private async elsewhere(run: Run, { messageId }: Mention, permit: { still(): boolean; info: GroupInfo; creator?: ReadAsCreator }, apart: boolean): Promise<ReadWords | undefined> {
    const { reads } = this.deps
    const { groupId, botId } = run.kept
    if (!reads || (!permit.creator && !reads.pin(groupId, botId))) return undefined
    if (run.unread === messageId) return ELSEWHERE_UNREAD
    try {
      // Where an answer with them could not be held to who was checked, nothing of them is given, not even that they are there.
      if (apart || !(await this.deps.guarded?.(groupId))) return undefined
      return await reads.words(groupId, botId, permit.info.revision, permit.still, permit.creator)
    } catch (error) {
      if (codeOf(error) === 'withdrawn' || !permit.still()) throw refusal('withdrawn')
      run.unread = messageId
      console.warn('[groups] a bot answers without other channels', { code: codeOf(error) ?? (error as Error)?.name })
      return ELSEWHERE_UNREAD
    }
  }

  /** Whether who reports to whom lets bot `by` ask bot `to` for its tools now (`permit` with `tools`). Undefined when not, or while that can't be read. */
  private async toolsLine(groupId: string, by: string, to: string): Promise<{ still(): boolean } | undefined> {
    try {
      const permit = await this.deps.permit?.({ groupId, by, power: 'tools', to })
      return permit?.decision.do === 'go' && permit.still() ? permit : undefined
    } catch (error) {
      console.warn('[groups] a bot answers without its tools: whether the bot that asks may have them is not known', { code: codeOf(error) ?? (error as Error)?.name })
      return undefined
    }
  }

  /** Whose words a question under the owner's name holds: the owner's own, or those of a bot of theirs. Undefined when neither is proven. */
  private askedBy({ groupId, botId, channelId, memberId }: ToolsBot, { botId: from, messageId, text }: Mention, info: GroupInfo): 'owner' | { botId: string; name: string } | undefined {
    try {
      const said = from ? undefined : this.deps.handoffs?.originOf({ groupId, messageId, text })
      if (said?.kind === 'none') return 'owner'
      const work = said?.kind === 'delegated' ? said : undefined
      const origin = from ?? (work?.to.botId === botId && work.to.channelId === channelId ? work.origin.botId : undefined)
      return origin === undefined || origin === botId ? undefined : ownBot(info, origin, memberId)
    } catch (error) {
      console.warn('[groups] a bot answers without its tools: whose words it was asked in is not known', { code: codeOf(error) ?? (error as Error)?.name })
      return undefined
    }
  }

  /**
   * Whose words began a question, when it is proven to be the owner's own or the result of work this bot gave for them. One
   * that was once taken for a bot's words is never the owner's again. Throws while the second can't be told.
   */
  private begunBy({ kept: { groupId, botId: self, pending } }: Run, { botId, messageId, text }: Mention): Began | undefined {
    const { handoffs } = this.deps
    if (botId || !handoffs) return undefined
    if (handoffs.originOf({ groupId, messageId, text }).kind === 'none')
      return pending?.messageId === messageId && pending.delegated ? undefined : { by: 'owner' }
    const chain = handoffs.continues?.({ groupId, messageId, text, botId: self })
    return chain?.still() === true ? { by: 'continued', pin: chain.pin, still: () => chain.still() } : undefined
  }

  /**
   * Whether a question under the owner's name is a bot's words from another channel, or may be. One that was taken for that
   * before stays it, also after a restart that lost what was kept of the handoff. Without a ledger to ask, each may be.
   */
  private passedOn({ kept: { groupId, pending } }: Run, { botId, messageId, text }: Mention): boolean {
    if (botId) return false
    if (pending?.messageId === messageId && pending.delegated) return true
    try {
      return this.deps.handoffs?.originOf({ groupId, messageId, text }).kind !== 'none'
    } catch {
      return true
    }
  }

  /** The question with its files. They are read only while the answer is allowed, and nothing is given once it is not. */
  private async withFiles(run: Run, mention: Mention, files: NonNullable<Mention['files']>, allowed: () => boolean, signal: AbortSignal, pictures: Parameters<typeof questionWithFiles>[3]) {
    const { groupId, botId, channelId } = run.kept
    const { messageId } = mention
    // The server checks for each piece that the bot, not only its owner, reads the channel.
    const guard: GroupSendGuard = { still: () => !signal.aborted && allowed() }
    const read = async (index: number, offset: string) => {
      const piece: unknown = await this.deps.groups.managed('groups.files.read', { groupId, botId, channelId, messageId, index, offset }, guard)
      if (!validFileBytes(piece, offset)) throw refusal('unavailable')
      return piece
    }
    const question = await questionWithFiles(mention.fallback ? '' : mention.text, files, read, pictures, signal)
    if (!guard.still()) throw refusal('withdrawn')
    return question
  }

  /**
   * Posts the messages of the answer that is kept, in order, each once whoever asked is checked again. After a lost reply
   * or a restart those that are there already are passed over, and the first one that may not be posted ends the rest. All
   * after the first name it, so the Group takes them as the same answer.
   */
  private async post(run: Run, recovering = false): Promise<void> {
    const { cursor, messageId: answers } = run.kept.pending!
    if (run.kept.pending!.version === undefined && !(await this.takeOver(run))) return this.commit(run, { cursor, pending: undefined })
    const { reply } = run.kept.pending!
    const messages = messagesOf(reply!)
    let there = 0
    for (const [n, text] of messages.entries()) {
      const messageId = await this.postMessage(run, text, recovering, n)
      if (messageId === undefined) break
      there++
      if (!run.kept.pending!.first && messages.length > 1) this.commit(run, { pending: { ...run.kept.pending!, first: messageId } })
    }
    // Before the answer is forgotten: after a stop in between it is told again.
    this.deps.handoffs?.done({ groupId: run.kept.groupId, botId: run.kept.botId, messageId: answers }, messages.slice(0, there), there === messages.length)
    this.commit(run, { cursor, pending: undefined })
  }

  /**
   * An answer that was on its way when Mousse was updated knows no version, and was sent under another operation. When the
   * Group has it, that was the answer, and what is missing of it is still posted (false: nothing is). Otherwise the question
   * is answered anew: it is not done with, so it is read again.
   */
  private async takeOver(run: Run): Promise<boolean> {
    const { botId, cursor, pending } = run.kept
    const { messageId, reply } = pending!
    const messages = messagesOf(reply!)
    const there: string[] = []
    for (let id; there.length < messages.length && (id = (await this.held(run, earlierOp(botId, messageId, there.length))).messageId); ) there.push(id)
    if (!there.length) throw new Changed()
    if (there.length === messages.length) return false
    const row = (await this.mentions(run, cursor)).mentions.find((mention) => mention.messageId === messageId)
    if (!row) return false
    this.commit(run, { pending: { ...pending!, version: row.version, first: there[0], asked: {}, reply: messages.slice(there.length).join(`\n${NEXT_MESSAGE}\n`) } })
    return true
  }

  /** What the client has of a message: its ID once it was posted, that it may be on its way (`kept`), or nothing. */
  private async held(run: Run, opId: string, live: { still(): boolean } = this.guard(run)): Promise<{ messageId?: string; kept: boolean }> {
    const { groupId, botId } = run.kept
    try {
      const status = await this.deps.groups.managed('groups.bots.reply.status', { groupId, botId, opId }, { still: () => this.alive(run) && live.still() })
      if (!live.still()) throw refusal('cannot_check')
      return { messageId: settledReply(status), kept: true }
    } catch (error) {
      if (codeOf(error) !== 'unknown_operation') throw error
      return { kept: false }
    }
  }

  /** The ID of the message once it is there. Undefined when it may not be: nothing after it is posted either. */
  private async postMessage(run: Run, text: string, recovering: boolean, n: number): Promise<string | undefined> {
    const { botId } = run.kept
    const pending = run.kept.pending!
    const question = { messageId: pending.messageId, version: pending.version! }
    const opId = answerOp(botId, question, n)
    const there = recovering && pending.proof ? (await this.held(run, opId)).messageId : undefined
    if (there) return there
    // Kept before the message is sent: tried again after a lost answer, it must be the same. It starts with all of them, and
    // only the server's refusal makes it fewer: what is known of its limits is missing while the connection comes back.
    const choose = (which: AsksBots) => this.commit(run, { pending: { ...run.kept.pending!, asked: { ...run.kept.pending!.asked, [n]: which } } })
    if (tagsMany(text) && !pending.asked?.[n]) choose((await this.asks()) ? 'all' : 'none')
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const permit = await this.permitted(run, pending)
      if (!permit) return undefined
      try {
        if (!permit.still()) continue
        const { asked, first } = run.kept.pending!
        const { messageId } = posted(await permit.publish(opId, text, permit.still, asked?.[n], first))
        run.failed = false
        this.tell()
        return messageId
      } catch (error) {
        const code = codeOf(error)
        if ((code === 'withdrawn' || code === 'stale_revision') && this.alive(run)) continue
        if (code === 'question_changed') {
          run.refused = question
          throw new Changed()
        }
        if (OVER.has(code)) return this.passed(String(code))
        // The server takes the shorter list only. The same operation can go with that, but only while nothing is kept of
        // this one: the same refusal can come before the client looks at what it keeps of an earlier try.
        if (code === 'update_required' && run.kept.pending!.asked?.[n] === 'all') {
          const { messageId, kept } = await this.held(run, opId)
          if (messageId) return messageId
          if (kept) throw refusal('unavailable')
          choose('first')
          continue
        }
        // This Group's server can't promise who reads the message, so it is not posted, now or later. The client
        // can say it can for a moment after the server changed. The bot is asked once more, without what must not go out here.
        // For the next question both are asked again, so nothing stays off after an upgrade.
        if (code === 'unsupported' && permit.guarded && !n) {
          const { reply: _reply, asked: _asked, ...unanswered } = run.kept.pending!
          this.commit(run, { pending: { ...unanswered, apart: true } })
          run.again = true
          throw refusal('withdrawn')
        }
        if (!REFUSED.has(code) && !(code === 'unsupported' && permit.guarded)) throw error
        run.failed = true
        this.tell()
        console.warn('[groups] a bot answer was refused', { code })
        return undefined
      }
    }
    throw refusal('unavailable')
  }

  /** Whether that bot of this account listens in that channel here. `later`: it may, once it was read or can be reached. */
  listensAt(groupId: string, { botId, channelId }: { botId: string; channelId: string }): 'yes' | 'no' | 'later' {
    if (!this.started || !this.account || this.account !== this.owner()) return 'later'
    const run = this.runs.get(botId)
    if (!run) return this.discovering ? 'later' : 'no'
    if (!run.kept.enabled || run.kept.groupId !== groupId || run.kept.channelId !== channelId) return 'no'
    return this.alive(run) && run.listening ? 'yes' : 'later'
  }

  /**
   * A bot's own yes or no to something Mousse asks it for its owner: no tools, nothing of any channel, and nothing posted
   * or kept. Undefined when it says anything else or can't be asked.
   */
  async decide(groupId: string, botId: string, question: string, signal: AbortSignal): Promise<'yes' | 'no' | undefined> {
    const said = await this.apart(groupId, botId, (own) => own, question, signal)
    const word = /^\s*(yes|no)[.!]?\s*$/i.exec(said ?? '')?.[1]?.toLowerCase()
    return word === 'yes' || word === 'no' ? word : undefined
  }

  /**
   * Has the bot's model write words for another channel from `prompt` and nothing else: not even the bot's instructions,
   * as they can hold what that channel may not read. Undefined when it can't now.
   */
  async write(groupId: string, botId: string, prompt: string, signal: AbortSignal): Promise<string | undefined> {
    const said = await this.apart(groupId, botId, () => WRITING, prompt, signal)
    return said === undefined ? undefined : messagesOf(said).join('\n\n')
  }

  /** One request to a personal bot's model beside its answers: no tools, no session, nothing of a channel but what is given. */
  private async apart(groupId: string, botId: string, instructions: (own: string) => string, prompt: string, signal: AbortSignal): Promise<string | undefined> {
    const run = this.runs.get(botId)
    if (!run?.kept.personal || run.kept.groupId !== groupId || !this.alive(run) || !run.listening) return undefined
    const { personal, memberId, name } = run.kept
    const { seen } = run
    const over = AbortSignal.any([run.over.signal, signal])
    const proof = await this.deps.personal?.(personal, memberId, over)
    const route = this.deps.route?.(personal.mousseBotId)
    if (!proof || !route || !this.offered(route) || !this.alive(run) || run.seen !== seen) return undefined
    const settings: ResponderSettings = { name, instructions: instructions(proof.instructions), instanceId: route.instanceId, model: route.model, allowed: [memberId] }
    const said = await untilStopped(this.deps.models.reply(settings, prompt, over), over)
    return this.alive(run) && run.seen === seen ? said : undefined
  }

  // ---------- following up ----------

  /** The bot chosen to follow this one up: another one of the same person, run here, in this channel. */
  private follower({ kept }: { kept: ResponderPlace & Pick<Kept, 'account' | 'followUp'> & { botId?: string } }, info?: GroupInfo): Run | undefined {
    const to = kept.followUp ? this.runs.get(kept.followUp) : undefined
    if (!to || to.kept.personal || to.kept.botId === kept.botId || to.kept.account !== kept.account || !isAt(to.kept, kept)) return undefined
    return !info || info.bots.some((bot) => bot.botId === to.kept.botId && bot.ownerMemberId === kept.memberId) ? to : undefined
  }
}
