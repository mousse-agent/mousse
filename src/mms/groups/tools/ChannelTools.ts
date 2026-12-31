import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import type { ChannelInfo, GroupInfo } from '../../../shared/groups'
import { MAX_GROUP_TOOLS, type GrantedGroupTool, type GroupToolsCalls, type GroupToolsChange } from '../../../shared/groupTools'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import { canonicalJson } from '../../integrations/revision'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'
import type { GroupService } from '../GroupService'
import type { GroupToolCatalogue } from './mcpTools'

/** Asked for a turn that a bot began: whether the lines of who reports to whom let this bot use its tools. It only narrows. */
export interface ToolsAuthority {
  permit(ask: { groupId: string; by: string; power: 'tools'; begun: undefined }): Promise<{ decision: { do: string }; still(): boolean }>
}
/** A bot this computer runs in a channel. `mousseBotId`: which personal bot of the owner it is. */
export type ToolsBot = { account: string; groupId: string; channelId: string; memberId: string; botId: string; mousseBotId: string }
type Access = { info: GroupInfo; channel: ChannelInfo }

export interface ChannelToolsDeps {
  /** A folder of its own. */
  root: string
  profileId: string
  /** Whose Groups the client holds now. Undefined while that can't be told. */
  owner(): string | undefined
  groups: Pick<GroupService, 'call'>
  catalogue: GroupToolCatalogue
  /** The personal bot this computer runs there now. */
  bot(groupId: string, channelId: string, botId: string): ToolsBot | undefined
  /** Absent: no turn that a bot began gets a tool. */
  reporting?: ToolsAuthority
  codec?: () => SecretCodec
}

type Seat = { botId: string; channelId: string }
/**
 * Whose words a message under the owner's name holds, as this computer kept it when it posted the message. `none`: the
 * owner's own. `delegated`: the bot at `origin` gave them to the bot at `to`. `unknown`: neither is proven. Only `none` is ever
 * the owner's authority, whoever's account carried the message.
 */
export type MessageOrigin = { kind: 'none' } | { kind: 'unknown' } | { kind: 'delegated'; origin: Seat; to: Seat }
export interface MessageOrigins {
  originOf(message: { groupId: string; messageId: string; text: string }): MessageOrigin
}

/** What one turn may use beyond what every turn in a Group has. Read at each call, so what is taken away is gone at once. */
export interface GroupTurnTools {
  holds(serverId: string, tool: string): boolean
  /** Whether these people still are the readers the owner agreed to. */
  fits(access: Access): boolean
  /** Whether the servers were read, so a tool that isn't held is one that is gone. */
  ready(): boolean
}

type Granted = GroupToolsChange['tools'][number]
type Kept = ToolsBot & {
  v: 1
  profile: string
  version: string
  readers: string
  tools: Granted[]
  /** The latest changes, by what each asked for. A repeat of one changes nothing, also after a later change. */
  changes: { opId: string; request: string; version: string }[]
}

const refusal = (code: string, message = 'The tools of this bot could not be changed.') => new DomainRpcError(code, message)
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')
const FILE = /^[0-9a-f]{32}\.sealed$/
const nameOf = (tool: Pick<Granted, 'serverId' | 'tool'>) => `${tool.serverId}::${tool.tool}`

/** Everybody who reads the channel: its members, whoever owns the Group, and the owners of the bots there. */
export function readersOf({ info, channel }: Access): string[] {
  return [...new Set([
    ...channel.memberIds,
    ...info.members.filter(({ role }) => role === 'owner').map(({ memberId }) => memberId),
    ...info.bots.filter(({ botId }) => channel.isGeneral || channel.botIds.includes(botId)).map(({ ownerMemberId }) => ownerMemberId)
  ])].sort()
}
export const readersDigest = (memberIds: readonly string[]) => digest([...new Set(memberIds)].sort())

/**
 * Which of the owner's MCP tools a personal bot may use in its channel beyond its owner's own question while nobody else is
 * there: when another of the owner's bots asks it, and while other people read along. Nothing is given by default.
 *
 * - Only the owner gives them: through a local window, or by approving a Group setup. No bot reaches this.
 * - It never gives a tool the bot does not have: a turn holds what both this and the bot's own permissions give.
 * - One counts only while the tool is the one the owner saw and the same people read the channel.
 * - Sealed by the OS vault, so nothing a bot writes on this computer can add one.
 */
export class ChannelTools {
  private readonly read = new Map<string, Kept>()

  constructor(private readonly deps: ChannelToolsDeps) {}

  /** Another one after each change of what the bot was given there. An answer rests on it. Undefined when nothing ever was. */
  version(bot: ToolsBot): string | undefined {
    return this.kept(bot)?.version
  }

  /** What the bot may use in one turn. `byBot`: a bot's words began the turn, so who reports to whom counts too. */
  async forTurn(bot: ToolsBot, access: Access, byBot: boolean): Promise<GroupTurnTools | undefined> {
    const kept = this.kept(bot)
    if (!kept?.tools.length || kept.readers !== readersDigest(readersOf(access))) return undefined
    let permitted = () => true
    if (byBot) {
      if (!this.deps.reporting) return undefined
      try {
        const permit = await this.deps.reporting.permit({ groupId: bot.groupId, by: bot.botId, power: 'tools', begun: undefined })
        if (permit.decision.do !== 'go') return undefined
        permitted = () => permit.still()
      } catch (error) {
        console.warn('[groups] a bot answers without its tools: who it reports to can not be read', { code: (error as { code?: unknown })?.code })
        return undefined
      }
    }
    const digests = new Map(kept.tools.map((tool) => [nameOf(tool), tool.digest]))
    return {
      ready: () => this.deps.catalogue.ready(),
      fits: (now) => readersDigest(readersOf(now)) === kept.readers,
      holds: (serverId, tool) => {
        const agreed = digests.get(nameOf({ serverId, tool }))
        if (!agreed) return false
        try {
          return permitted() && this.deps.owner() === bot.account && this.kept(bot)?.version === kept.version &&
            this.deps.catalogue.find(serverId, tool)?.digest === agreed
        } catch {
          return false
        }
      }
    }
  }

  async list(input: GroupToolsCalls['groups.channelTools.list'][0]): Promise<GroupToolsCalls['groups.channelTools.list'][1]> {
    const { bot, access } = await this.at(input)
    const kept = this.kept(bot)
    const readerIds = readersOf(access)
    const readers = readersDigest(readerIds)
    const now = new Map(this.deps.catalogue.list().map((tool) => [nameOf(tool), tool]))
    return {
      account: bot.account, readerIds, readers, available: [...now.values()],
      bot: {
        botId: bot.botId,
        ...(kept ? { version: kept.version } : {}),
        ...(kept?.tools.length && kept.readers !== readers ? { readersChanged: true as const } : {}),
        tools: (kept?.tools ?? []).map((tool): GrantedGroupTool => {
          const live = now.get(nameOf(tool))
          return { ...tool, serverName: live?.serverName ?? tool.serverId, state: !live ? 'away' : live.digest === tool.digest ? 'on' : 'changed' }
        })
      }
    }
  }

  /** The owner's choice in a local window. */
  async save(change: GroupToolsChange): Promise<{ version: string }> {
    const still = () => this.deps.owner() === change.account
    // What stays keeps the readers it was given for, whoever reads now.
    if (change.removing) return this.change(change, still, (kept) => ({ readers: kept?.readers ?? change.readers, tools: change.tools, expected: change.expectedVersion }), true)
    return this.change(change, still, () => ({ readers: change.readers, tools: change.tools, expected: change.expectedVersion }))
  }

  /**
   * Adds the tools of a setup its owner approved, keeping what was given for the same readers. The card can't name other
   * people, so it is refused unless the owner is the channel's only reader.
   */
  async add(at: Omit<GroupToolsChange, 'expectedVersion' | 'readers' | 'tools'>, tools: Granted[], still: () => boolean): Promise<{ version: string }> {
    const readers = readersDigest([at.memberId])
    return this.change({ ...at, tools }, still, (kept) => ({
      readers,
      tools: [...new Map([...(kept?.readers === readers ? kept.tools : []), ...tools].map((tool) => [nameOf(tool), tool])).values()],
      expected: kept?.version ?? null
    }))
  }

  private async change(
    asked: Pick<GroupToolsChange, 'groupId' | 'channelId' | 'memberId' | 'botId' | 'account' | 'opId' | 'tools'>,
    still: () => boolean,
    next: (kept: Kept | undefined) => { readers: string; tools: Granted[]; expected: string | null },
    removing = false
  ): Promise<{ version: string }> {
    const { bot, access } = removing ? { bot: this.here(asked), access: undefined } : await this.at(asked)
    if (bot.account !== asked.account) throw refusal('access_denied')
    // Nothing waits from here to the write, so what is checked is what is kept.
    const kept = this.kept(bot)
    const { opId, ...rest } = asked
    const request = digest(rest)
    const before = kept?.changes.find((one) => one.opId === opId)
    if (before) {
      if (before.request !== request) throw refusal('id_conflict')
      return { version: before.version }
    }
    const { readers, tools, expected } = next(kept)
    if (expected !== (kept?.version ?? null)) throw refusal('stale_revision')
    if (tools.length > MAX_GROUP_TOOLS || new Set(tools.map(nameOf)).size !== tools.length) throw refusal('invalid_params')
    // Taking tools away is never held up by who reads now or by a server that is away.
    const agreed = new Set(kept?.readers === readers ? kept.tools.map((tool) => `${nameOf(tool)}::${tool.digest}`) : [])
    const added = tools.filter((tool) => !agreed.has(`${nameOf(tool)}::${tool.digest}`))
    if (added.length) {
      if (!access) throw refusal('invalid_params')
      if (readers !== readersDigest(readersOf(access))) throw refusal('readers_changed', 'Other people read this channel. Choose its tools in the bot’s settings.')
      for (const tool of added) {
        const live = this.deps.catalogue.find(tool.serverId, tool.tool)
        if (!live) throw refusal(this.deps.catalogue.ready() ? 'not_available' : 'cannot_check')
        if (live.digest !== tool.digest) throw refusal('stale_revision')
      }
    }
    if (!still() || this.deps.owner() !== bot.account) throw refusal('withdrawn')
    const version = randomBytes(16).toString('hex')
    this.write({
      ...bot, v: 1, profile: this.deps.profileId, version, readers, tools: structuredClone(tools),
      changes: [...(kept?.changes ?? []), { opId, request, version }].slice(-32)
    })
    return { version }
  }

  /** This profile left or deleted that Group. */
  deleteGroup(groupId: string): void {
    for (const file of this.files()) {
      try {
        if (this.open(file)?.groupId !== groupId) continue
        fs.rmSync(join(this.deps.root, file), { force: true, maxRetries: 3, retryDelay: 20 })
        this.read.delete(file)
      } catch (error) {
        // What stays counts only for a bot that still answers in that Group.
        console.warn('[groups] the tools of a bot could not be deleted', { code: (error as NodeJS.ErrnoException)?.code ?? 'vault' })
      }
    }
  }

  /** The bot and its channel as they are now, for the owner alone. */
  private async at({ groupId, channelId, memberId, botId }: Pick<GroupToolsChange, 'groupId' | 'channelId' | 'memberId' | 'botId'>): Promise<{ bot: ToolsBot; access: Access }> {
    const account = this.deps.owner()
    if (!account) throw refusal('unavailable')
    const info = await this.deps.groups.call('groups.info', { groupId })
    const channel = await this.deps.groups.call('groups.channels.info', { groupId, channelId })
    if (this.deps.owner() !== account) throw refusal('unavailable')
    if (info.groupId !== groupId || channel.groupId !== groupId || channel.channelId !== channelId || info.revision !== channel.revision) throw refusal('cannot_check')
    const listed = info.bots.find((one) => one.botId === botId)
    if (info.myMemberId !== memberId || listed?.ownerMemberId !== memberId) throw refusal('access_denied')
    if (!(channel.isGeneral || channel.botIds.includes(botId))) throw refusal('not_found')
    return { bot: this.here({ groupId, channelId, memberId, botId }), access: { info, channel } }
  }

  /** The bot as this computer runs it, without asking the Group. */
  private here({ groupId, channelId, memberId, botId }: Pick<GroupToolsChange, 'groupId' | 'channelId' | 'memberId' | 'botId'>): ToolsBot {
    const bot = this.deps.bot(groupId, channelId, botId)
    // Just added, it may not run here yet.
    if (!bot) throw refusal('cannot_check')
    if (bot.account !== this.deps.owner() || bot.memberId !== memberId) throw refusal('access_denied')
    return bot
  }

  private fileOf({ account, groupId, channelId, botId }: ToolsBot): string {
    return `${digest([this.deps.profileId, account, groupId, channelId, botId]).slice(0, 32)}.sealed`
  }

  /** Throws when it can't be read now: that is not the same as nothing given. */
  private kept(bot: ToolsBot): Kept | undefined {
    const file = this.fileOf(bot)
    const kept = this.read.get(file) ?? this.open(file)
    // Another personal bot in its place was given nothing.
    return kept && kept.mousseBotId === bot.mousseBotId && kept.memberId === bot.memberId ? kept : undefined
  }

  private open(file: string): Kept | undefined {
    let sealed: Buffer
    try {
      sealed = fs.readFileSync(join(this.deps.root, file))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw refusal('storage_unavailable')
    }
    const text = this.vault('storage_unavailable').decrypt(sealed)
    if (text === null) throw refusal('storage_unavailable')
    let kept: Kept
    try {
      kept = JSON.parse(text) as Kept
    } catch {
      throw refusal('storage_unavailable')
    }
    // A file put under another name is not that bot's.
    if (kept?.v !== 1 || kept.profile !== this.deps.profileId || this.fileOf(kept) !== file) return undefined
    this.read.set(file, kept)
    return kept
  }

  private write(kept: Kept): void {
    const codec = this.vault('unprotected')
    const file = this.fileOf(kept)
    try {
      const sealed = codec.encrypt(JSON.stringify(kept))
      if (!sealed) throw new Error('not encrypted')
      ensurePrivateDirectory(this.deps.root)
      atomicWriteFileSync(join(this.deps.root, file), sealed, { mode: 0o600 })
    } catch (error) {
      // Which of the two is on disk is not known, so it is read again.
      this.read.delete(file)
      console.warn('[groups] the tools of a bot could not be saved', { code: (error as NodeJS.ErrnoException)?.code ?? 'vault' })
      throw refusal('storage_unavailable')
    }
    this.read.set(file, kept)
  }

  private files(): string[] {
    try {
      return fs.readdirSync(this.deps.root).filter((name) => FILE.test(name))
    } catch {
      return []
    }
  }

  private vault(code: string): SecretCodec {
    const codec = (this.deps.codec ?? createSecretCodec)()
    if (!codec.osProtected?.()) throw refusal(code)
    return codec
  }
}
