/** A Group's server with the client in front of it, as the bots that this computer runs meet them. */
import { createHash } from 'node:crypto'
import type { GroupRespondersDeps } from '../../../src/mms/groups/bots/GroupResponders'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import type { GroupMessageFile } from '../../../src/shared/groupFiles'
import type { GroupMessage } from '../../../src/shared/groupMessages'
import type { GroupWatchEvent } from '../../../src/shared/groups'
import { wireEvent, wireMessage, wirePage } from '../../fixtures/groups/messages'

export const hex = (n: number) => n.toString(16).padStart(32, '0')
export const GROUP = hex(1)
export const GENERAL = hex(2)
export const HELP = hex(3)
export const ME = hex(10)
export const ANN = hex(11)
// Another person who is called Ann too.
export const OTHER_ANN = hex(12)
export const no = (code: string) => new DomainRpcError(code, code)
/** Lets everything that waits for no one finish: the Group below answers at once. */
export const settled = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

type Row = {
  cursor: string; channelId: string; messageId: string; memberId: string; sequence: string; text: string; version: string; parentId?: string; from?: string; askerId?: string
  files?: GroupMessageFile[]; fallback?: true
  /** What the server keeps with it: an edit took the bot out, it was removed, the version that a check passed with, and the first message of the answer. */
  kept: { dropped?: true; removed?: true; passed?: string; answer?: string }
}

/** With the rules of mousse-spaces ecf3ba93. */
export class FakeGroup {
  revision = 5
  role = 'owner'
  rightsSet = true
  allowed: boolean | undefined = true
  // Server grants are independent of the runner's saved preferences.
  granted = new Set([ME, ANN])
  everyone = false
  permits(memberId: string) {
    return this.allowed === true && (this.everyone || this.granted.has(memberId))
  }
  rightsRevision?: number
  session = 0
  checked() {
    const { session } = this
    const still = () => session === this.session
    return {
      mode: 'checked' as const, still,
      call: async (op: string, input: Record<string, unknown>) => await this.run(op, input, still) as Record<string, unknown>
    }
  }
  members = new Map([[ME, 'Me'], [ANN, 'Ann'], [OTHER_ANN, 'Ann']])
  help = { memberIds: [ME, ANN, OTHER_ANN], botIds: [] as string[], canManage: true, adminsOnly: false }
  bots = new Map<string, string>()
  /** Whose a bot is, when it is not mine. */
  owners = new Map<string, string>()
  inactive = new Set<string>()
  looks = new Map<string, string>()
  journal = new Map<string, { botId: string; request: string }>()
  feed: (Row & { botId: string })[] = []
  /** What was written before the first mention, in the order of its sequence. */
  history: { channelId: string; memberId: string; botId?: string; text: string; version?: string; parentId?: string; removed?: GroupMessage['removed'] }[] = []
  /** The client passes on what one bot asks another. */
  asks = false
  asksKnown = true
  started = new Set<string>()
  sends = new Map<string, { text: string; messageId: string }>()
  /** Whether the server can take a message at one revision of the Group only. */
  guards = true
  posted = new Map<string, { channelId: string; text: string; mentions?: string[] }>()
  /** Replies the client keeps, as it can't tell whether they were posted. The same operation with anything else is refused. */
  kept = new Map<string, { text: string; mentions?: string[] }>()
  /** The ID of each message that was posted, by its operation. */
  ids = new Map<string, string>()
  /** Whether the server takes more than 32 mentions in one message. */
  takesMany = true
  asked: { op: string; input: Record<string, unknown> }[] = []
  windows = new Map<string, (event: GroupWatchEvent) => void>()
  /** Runs before an operation is written, and after it was done: a throw there loses the answer. */
  before: (op: string) => unknown = () => undefined
  after: (op: string) => unknown = () => undefined

  tell(event: GroupWatchEvent) {
    for (const deliver of [...this.windows.values()]) deliver(event)
  }
  /** A message told live. */
  told(sequence: string, channelId = HELP, more: Partial<GroupMessage> = {}) {
    this.tell({ ...wireEvent({ groupId: GROUP, channelId }, wireMessage({ sequence, ...more })), known: '0' })
  }
  changed() {
    this.tell({ groupId: GROUP, reason: 'revision', revision: String(++this.revision) })
  }
  mention(botId: string, memberId: string, text: string, channelId = HELP, by: { from?: string; askerId?: string; parentId?: string } = {}) {
    const n = this.feed.length + 1
    const sequence = String(this.history.length + n)
    const messageId = hex(1000 + ++this.made)
    this.feed.push({ botId, cursor: String(n), channelId, messageId, memberId, sequence, text, version: '0', ...by, kept: {} })
    this.told(sequence, channelId, { messageId, memberId, text, mentions: [botId], ...(by.parentId ? { parentId: by.parentId } : {}) })
    return messageId
  }
  private made = 0
  private life = { run: 0, from: 0 }
  /** The server is restored from a backup that has the first `n` questions. The next ones get their numbers again. */
  restore(n: number) {
    this.feed.length = n
    this.life = { run: this.life.run + 1, from: n }
  }
  /** What a bot keeps of how far it has read. */
  placeOf = (cursor: string | number) => Buffer.from(`${this.life.run}:${cursor}`).toString('hex')
  /** The number to go on after: from another run of the server, the last one that both know. */
  private goOn(after = '0') {
    if (/^\d{1,3}$/.test(after)) return { after: Number(after) }
    const [run, cursor] = Buffer.from(after, 'hex').toString().split(':').map(Number) as [number, number]
    return run === this.life.run ? { after: cursor } : { after: Math.min(cursor, this.life.from), reset: true as const }
  }
  private edits = 0
  /** Its writer edits a question. `names`: the new words still name the bot. */
  edit(messageId: string, text: string, names = true) {
    const row = this.feed.find((one) => one.messageId === messageId)!
    row.text = text
    row.version = hex(7000 + ++this.edits)
    if (!names) row.kept.dropped = true
    this.told(row.sequence, row.channelId, { messageId, memberId: row.memberId, text, version: row.version, edited: 1, ...(names ? { mentions: [row.botId] } : {}) })
  }
  remove(messageId: string) {
    const row = this.feed.find((one) => one.messageId === messageId)!
    row.kept.removed = true
    this.told(row.sequence, row.channelId, { messageId, memberId: row.memberId, text: '', removed: { by: row.memberId, at: 1 } })
  }
  /** An earlier message is edited, or removed. */
  change(at: number, text?: string) {
    const row = this.history[at]!
    if (text === undefined) Object.assign(row, { text: '', removed: { by: row.memberId, at: 1 } })
    else Object.assign(row, { text, version: hex(7000 + ++this.edits) })
    this.told(String(at + 1), row.channelId, { messageId: hex(5000 + at), memberId: row.memberId, text: row.text, version: row.version ?? '0', ...(text === undefined ? { removed: row.removed } : { edited: 1 }) })
  }
  private rootOf = (row: Row) => this.feed.find((one) => one.messageId === this.roots.get(row.messageId)) ?? row
  /** The question a reply or a check names, as the server lets the bot answer it now. */
  private question(input: Record<string, any>, act: boolean): Row {
    const row = this.feed.find((one) => one.botId === input.botId && one.channelId === input.channelId && one.messageId === input.replyTo)
    if (!row || this.help.adminsOnly) throw no('access_denied')
    const root = this.rootOf(row)
    if (row.kept.removed || root.kept.removed) throw no('question_removed')
    if (input.first !== row.kept.answer) throw no(input.first ? 'invalid_request' : 'question_answered')
    if (!(!row.kept.dropped && input.version === root.version) && (act || !(input.first || input.version === row.kept.passed))) throw no('question_changed')
    if (!this.rightsSet || !this.permits(row.memberId)) throw no('access_denied')
    return row
  }
  bytes: Buffer[] = []
  /** A mention with files: `[name, type, content]`. */
  attach(botId: string, memberId: string, text: string, files: [string, string, string][]) {
    this.bytes = files.map(([, , content]) => Buffer.from(content))
    this.mention(botId, memberId, text || 'Sent a file. Update Mousse to see it.')
    Object.assign(this.feed.at(-1)!, {
      files: files.map(([name, type], index) => ({ index, name, type, size: String(this.bytes[index]!.length), sha256: createHash('sha256').update(this.bytes[index]!).digest('hex') })),
      ...(text ? {} : { fallback: true })
    })
  }
  removeBot(botId: string) {
    this.bots.delete(botId)
    this.help.botIds = this.help.botIds.filter((id) => id !== botId)
    this.changed()
  }

  private async run(op: string, input: Record<string, unknown>, still?: () => boolean): Promise<unknown> {
    await this.before(op)
    if (still && !still()) throw no('withdrawn')
    this.asked.push({ op, input })
    const answer = this.answer(op, input)
    await this.after(op)
    return structuredClone(answer)
  }

  private answer(op: string, input: Record<string, any>): unknown {
    const general = input.channelId === GENERAL
    const botIds = general ? [...this.bots.keys()] : this.help.botIds
    switch (op) {
      case 'groups.list':
        return { groups: [{ groupId: GROUP, myMemberId: ME }] }
      case 'groups.info':
        return {
          groupId: GROUP, revision: String(this.revision), myMemberId: ME,
          members: [...this.members].map(([memberId, name]) => ({ memberId, name, role: 'member' })), role: this.role,
          channels: [{ channelId: GENERAL, name: 'general', isGeneral: true, unread: 0 }, { channelId: HELP, name: 'help', isGeneral: false, unread: 0 }],
          bots: [...this.bots].map(([botId, name]) => ({
            botId, name, ownerMemberId: this.owners.get(botId) ?? ME, online: true, ...(this.inactive.has(botId) ? { inactive: true } : {}), ...(input.includeLook && this.looks.has(botId) ? { look: this.looks.get(botId) } : {})
          }))
        }
      case 'groups.channels.info':
        return {
          groupId: GROUP, channelId: input.channelId, revision: String(this.revision), name: general ? 'general' : 'help',
          isGeneral: general, muted: false, unread: 0, ...this.help, botIds, ...(general ? { canManage: false } : {})
        }
      case 'groups.channels.update':
        if (input.expectedRevision !== String(this.revision)) throw no('stale_revision')
        this.help.memberIds = input.memberIds
        this.help.botIds = input.botIds
        this.revision++
        return { revision: String(this.revision), channelId: HELP }
      case 'groups.bots.register': {
        const request = JSON.stringify([input.expectedRevision, input.name])
        const kept = this.journal.get(input.opId)
        if (kept && kept.request !== request) throw no('id_conflict')
        if (kept) return { revision: String(this.revision), botId: kept.botId }
        if (input.expectedRevision !== String(this.revision)) throw no('stale_revision')
        const botId = hex(100 + this.journal.size)
        this.journal.set(input.opId, { botId, request })
        this.bots.set(botId, input.name)
        this.revision++
        return { revision: String(this.revision), botId }
      }
      case 'groups.bots.look':
        if (!this.bots.has(input.botId)) throw no('access_denied')
        if (input.expectedRevision !== String(this.revision)) throw no('stale_revision')
        this.looks.set(input.botId, input.look)
        return { revision: String(++this.revision) }
      case 'groups.bots.list':
        return { groupId: GROUP, bots: [...this.bots].map(([botId, name]) => ({ botId, name })) }
      case 'groups.rights.read':
        return { groupId: GROUP, botId: input.botId, version: this.rightsRevision ?? this.revision, personal: false, set: this.rightsSet }
      case 'groups.bots.mentions': {
        if (!this.bots.has(input.botId)) throw no('access_denied')
        const head = String(this.feed.length)
        const { after, ...reset } = this.goOn(input.after as string | undefined)
        const page = { groupId: GROUP, botId: input.botId, start: '0', head, place: this.placeOf(head), ...reset, mentions: [] as unknown[] }
        if (!this.started.has(input.botId)) return this.started.add(input.botId), page
        page.mentions = this.feed
          .filter((row) => (input.bots || !row.from) && row.botId === input.botId && Number(row.cursor) > after && !row.kept.dropped && !row.kept.removed && !this.rootOf(row).kept.removed)
          .slice(0, 12)
          .map((one) => {
            const { botId: _, from, kept, ...rest } = one
            const row = { ...rest, place: this.placeOf(one.cursor), version: this.rootOf(one).version, created: 1, committed: 1, ...(from ? { botId: from } : {}), ...(kept.answer ? { answered: true } : {}) }
            return this.allowed === undefined ? row : { ...row, allowed: this.permits(row.memberId) && this.permits(row.askerId ?? row.memberId) }
          })
        return page
      }
      case 'groups.history': {
        if (!this.help.memberIds.includes(ME)) throw no('access_denied')
        const before = BigInt((input.before as string | undefined) ?? String(0x7fffffffffffffffn))
        const { parentId } = input
        const all = this.written(input.channelId)
        const earlier = all.filter((message) => message.parentId === parentId && BigInt(message.sequence) < before)
        const parent = parentId && (all.find(({ messageId }) => messageId === parentId) ?? { messageId: parentId, expired: true as const })
        return wirePage({ groupId: GROUP, channelId: input.channelId as string }, earlier.slice(-12), { ...(earlier.length > 12 ? { older: true } : {}), ...(parentId ? { parentId, parent } : {}) }, { before: String(before) })
      }
      case 'groups.messages.get': {
        const messages = this.written(input.channelId).filter(({ messageId }) => input.messageIds.includes(messageId))
        return { groupId: GROUP, channelId: input.channelId, clock: '9', messages, gone: input.messageIds.filter((id: string) => !messages.some(({ messageId }) => messageId === id)) }
      }
      case 'groups.files.read': {
        const row = this.feed.find((one) => one.messageId === input.messageId && one.channelId === input.channelId)
        if (!row || !this.help.memberIds.includes(ME) || !this.help.botIds.includes(input.botId)) throw no('access_denied')
        const bytes = this.bytes[input.index]!
        const at = Number(input.offset)
        const data = bytes.subarray(at, at + 4)
        return { offset: input.offset, size: String(bytes.length), sha256: row.files![input.index]!.sha256, data: data.toString('base64'), more: at + data.length < bytes.length }
      }
      case 'groups.send': {
        // The person's own message, as the client sends it: the same one again under the same ID.
        const before = this.sends.get(input.clientMessageId)
        if (before && before.text !== input.text) throw no('id_conflict')
        if (!before) {
          if (input.expectedRevision !== undefined && input.expectedRevision !== String(this.revision)) throw no('stale_revision')
          for (const to of input.mentions) this.mention(to, ME, input.text, input.channelId)
          this.sends.set(input.clientMessageId, { text: input.text, messageId: this.feed.at(-1)!.messageId })
        }
        return { messageId: this.sends.get(input.clientMessageId)!.messageId, sequence: '1' }
      }
      case 'groups.bots.reply.status':
        if (!this.posted.has(input.opId) && this.kept.has(input.opId)) return { state: 'not_committed', messageId: hex(9000) }
        if (!this.posted.has(input.opId)) throw no('unknown_operation')
        return { state: 'committed', messageId: this.ids.get(input.opId) ?? hex(9000), sequence: '1' }
      case 'groups.bots.check':
        this.question(input, true).kept.passed = input.version
        return { current: true }
      case 'groups.bots.reply': {
        const before = this.posted.get(input.opId) ?? this.kept.get(input.opId)
        if (before && (before.text !== input.text || JSON.stringify(before.mentions) !== JSON.stringify(input.mentions))) throw no('id_conflict')
        if (!this.posted.has(input.opId)) {
          const row = this.question(input, false)
          if (input.parentId !== row.parentId) throw no('invalid_request')
          if (!before && !this.takesMany && input.mentions?.length > 32) throw no('update_required')
          if (!before && input.expectedRevision !== undefined) {
            if (!this.guards) throw no('unsupported')
            if (input.expectedRevision !== String(this.revision)) throw no('stale_revision')
          }
          this.posted.set(input.opId, { channelId: input.channelId, text: input.text, mentions: input.mentions })
          this.ids.set(input.opId, hex(9000 + this.ids.size))
          row.kept.answer ??= this.ids.get(input.opId)
          if (!before) this.pass(input)
        }
        return { messageId: this.ids.get(input.opId), sequence: '1' }
      }
    }
    throw no('unsupported')
  }

  private written = (channelId: string) => this.history.flatMap(({ channelId: at, ...row }, n) => at === channelId ? [wireMessage({ messageId: hex(5000 + n), sequence: String(n + 1), ...row })] : [])

  /** Which bots each person's message reached, by that message: the server starts none of them twice for it. */
  private reached = new Map<string, Set<string>>()
  private roots = new Map<string, string>()
  private pass({ botId, channelId, replyTo, text, mentions = [] }: Record<string, any>) {
    const asked = this.feed.find((row) => row.messageId === replyTo)!
    const root = this.roots.get(replyTo) ?? replyTo
    const reached = this.reached.get(root) ?? new Set<string>([botId])
    this.reached.set(root, reached)
    for (const to of mentions as string[]) {
      if (reached.has(to)) continue
      reached.add(to)
      this.roots.set(hex(1001 + this.feed.length), root)
      this.mention(to, ME, text, channelId, { from: botId, askerId: asked.askerId ?? asked.memberId })
    }
  }

  readonly service = {
    call: (method: string, input: any, _signal?: unknown, _chat?: boolean, guard?: { still(): boolean }) => this.run(method, input, guard?.still),
    managed: (op: string, input: any, guard?: { still(): boolean }) => this.run(op, input, guard?.still),
    watch: async (input: { channelIds: string[] }, connection: string, deliver: (event: GroupWatchEvent) => void) => {
      await this.before('groups.watch')
      this.windows.set(connection, deliver)
      return { groupId: GROUP, channels: input.channelIds.map((channelId) => ({ channelId, place: 'p', head: '0' })) }
    },
    unwatch: (_groupId: string, connection: string) => void this.windows.delete(connection)
  } as unknown as GroupRespondersDeps['groups']

  count = (op: string) => this.asked.filter((one) => one.op === op).length
  texts = () => [...this.posted.values()].map((one) => one.text)
}
