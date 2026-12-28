import type { AbilityResource, GroupMessageMark, ApprovalCard, BotRights, GroupAudience, GroupCalendarProvider, GroupPermissionCalls, GroupPermissionMethod, GroupReader, GroupReplier, GroupRequest, GroupRoles, PendingAgreement, PhoneBotReview, PrivateConversation } from '../../../src/shared/groupPermissions'
import { GROUP_PERMISSION_METHODS } from '../../../src/shared/groupPermissions'
import type { PrivateDraft, PrivateDraftEdit } from '../../../src/shared/groupPrivateDrafts'
import type { GroupPage } from '../../../src/shared/groups'
import type { atlas } from './atlas'
import type { SampleMessage } from './chat'

/**
 * The people of the plan's tabletop runs (section 13): Ana owns the Group, Finance is Priya and Leo, Design is Sam and
 * Priya, Kim has no role. Scout is Sam's own bot, Ledger the Group's. A stand-in for the service, never a policy: each
 * answer is what a run says, and it gives each person only what is theirs.
 */
export const PEOPLE = { ana: 'Ana', priya: 'Priya', leo: 'Leo', sam: 'Sam', kim: 'Kim' } as const
export type Person = keyof typeof PEOPLE
const BOTS = { scout: 'Scout', ledger: 'Ledger' } as const
const coded = (code: string) => Object.assign(new Error(code), { code })
const HOUR = 3_600_000

export const permissionLog = (now: number): SampleMessage[] => [
  { memberId: 'leo', text: 'The supplier call is moved to Friday.', at: new Date(now - 30 * 60_000).toISOString(), messageId: 'm1', sequence: '1' },
  { memberId: 'priya', text: '@Ledger what does the new supplier charge?', mentions: ['ledger'], at: new Date(now - 20 * 60_000).toISOString(), messageId: 'm2', sequence: '2' },
  { memberId: 'priya', text: '@Scout are you around on Thursday?', mentions: ['scout'], at: new Date(now - 10 * 60_000).toISOString(), messageId: 'm3', sequence: '3' },
  { memberId: 'kim', text: 'I can take the notes on Friday.', at: new Date(now - 4 * 60_000).toISOString(), messageId: 'm4', sequence: '4' }
]

export function permissions(api: ReturnType<typeof atlas>, me: Person, now = Date.now()) {
  Object.assign(api.group, {
    myMemberId: me,
    role: me === 'ana' ? 'owner' : 'member',
    members: Object.entries(PEOPLE).map(([memberId, name]) => ({ memberId, name, role: memberId === 'ana' ? 'owner' : 'member' })),
    bots: [
      { botId: 'scout', name: BOTS.scout, ownerMemberId: 'sam', online: true, look: 'v1|teal|glasses|mousse|round|white' },
      { botId: 'ledger', name: BOTS.ledger, ownerMemberId: 'ana', online: true, look: 'v1|orange|none|mouse|pill|black' }
    ]
  })
  for (const c of api.group.channels) c.unread = 0
  let version = 1
  const reader = (memberId: string, why: GroupReader['why'], botId?: string): GroupReader => ({
    memberId, name: PEOPLE[memberId as Person], why: memberId === me ? 'you' : why, ...(botId ? { botId } : {})
  })
  /** Who reads a private conversation: who is in it, the owner of each personal bot, and the Group owner. */
  function audience(memberIds: string[], botIds: string[], everyone = false): GroupAudience {
    const readers = new Map<string, GroupReader>()
    const add = (r: GroupReader) => void (readers.has(r.memberId) || readers.set(r.memberId, r))
    for (const id of memberIds) add(reader(id, everyone ? 'member' : 'chosen'))
    if (botIds.includes('scout')) add(reader('sam', 'bot_owner', 'scout'))
    add(reader('ana', 'group_owner'))
    return { version, everyone, readers: [...readers.values()], bots: botIds.map((botId) => ({ botId, name: BOTS[botId as keyof typeof BOTS] })), laterReadEarlier: everyone }
  }
  const everyone = () => audience(Object.keys(PEOPLE), ['scout', 'ledger'], true)
  type Held = { conversation: PrivateConversation; members: string[]; messages: GroupPage['messages'] }
  const held = new Map<string, Held>()
  function hold(id: string, under: string | undefined, members: string[], botIds: string[], lines: [string, string, GroupMessageMark?][]) {
    const messages = lines.map(([who, text, mark], i) => ({
      messageId: `${id}-${i + 1}`, sequence: String(i + 1), memberId: who === 'ledger' ? 'ana' : who === 'scout' ? 'sam' : who,
      ...(who in BOTS ? { botId: who } : {}), text, at: new Date(now - (9 - i) * 60_000).toISOString(), ...(mark ? { mark } : {})
    }))
    const a = audience(members, botIds)
    const entry: Held = {
      members: a.readers.map((r) => r.memberId), messages,
      conversation: { groupId: 'atlas', channelId: 'design', conversationId: id, ...(under ? { under } : {}), startedBy: members[0], audience: a, head: String(messages.length), count: messages.length, unread: 0 }
    }
    held.set(id, entry)
    return entry
  }
  hold('p-prices', 'm2', ['priya'], ['ledger'], [['ledger', 'The new supplier charges 4.20 a unit, and 3.90 from 500 units on.'], ['priya', 'Thanks. And for 1000?'], ['ledger', '3.60 a unit.']])

  const roles: GroupRoles = {
    groupId: 'atlas', version: 4, canEdit: me === 'ana',
    roles: [{ roleId: 'design', name: 'Design', memberIds: ['priya', 'sam'] }, { roleId: 'finance', name: 'Finance', memberIds: ['leo', 'priya'] }]
  }
  /** Two sign-ins of one tool, set up for Group work. */
  const calendars = (on: boolean): AbilityResource[] => [
    { id: 'cal-work', name: 'Work', on, tool: { name: 'Calendar', account: 'sam@bakery.example', digest: 'work-1' } },
    { id: 'cal-family', name: 'Family', on: false, tool: { name: 'Calendar', account: 'sam@home.example', digest: 'family-1' } }
  ]
  const rights = new Map<string, BotRights>([
    ['scout', {
      groupId: 'atlas', botId: 'scout', version: 7, personal: true, about: 'Finding a time with me, and questions about the design files.', groupOwner: 'ana', canEdit: me === 'sam',
      skills: [{ id: 'plan', name: 'Plan a meeting', on: true }, { id: 'review', name: 'Review a design', on: false }],
      abilities: [
        { abilityId: 'answer', name: 'Answer questions', about: 'From what is said in this Group', kind: 'answer', version: 1, to: [{ kind: 'everyone' }] },
        { abilityId: 'free_busy', name: 'See when I’m free', about: 'Start, end, free or busy. Never what it is', kind: 'read', version: 1, to: [{ kind: 'role', roleId: 'design' }], scope: calendars(true),
          fields: { input: ['calendar', 'start', 'end'], output: ['start', 'end', 'free or busy'] } },
        { abilityId: 'create_event', name: 'Create events', about: 'Title, time and invited people', kind: 'act', version: 2, to: [], alone: false }
      ],
      privateAnswers: [{ kind: 'person', memberId: 'priya' }],
      agreements: me === 'sam' ? [{ agreementId: 'kim-design', kind: 'joined_role', memberId: 'kim', roleId: 'design', abilityIds: ['free_busy'] }] : []
    }],
    ['ledger', {
      groupId: 'atlas', botId: 'ledger', version: 2, personal: false, about: 'Prices and orders.', groupOwner: 'ana', canEdit: me === 'ana', skills: [], agreements: [],
      abilities: [
        { abilityId: 'answer', name: 'Answer questions', about: 'From what is said in this Group', kind: 'answer', version: 1, to: [{ kind: 'everyone' }] },
        { abilityId: 'files', name: 'Read chosen files', about: 'File name and text', kind: 'read', version: 3, to: [{ kind: 'role', roleId: 'finance' }], scope: [{ id: 'prices', name: 'Prices', on: true }], paused: 'changed' }
      ]
    }]
  ])
  const cards: ApprovalCard[] = me !== 'sam' ? [] : [{
    groupId: 'atlas', channelId: 'design', approvalId: 'a1', botId: 'scout', botName: 'Scout', messageId: 'm3', askerId: 'priya', askerName: 'Priya', question: 'Are you around on Thursday?',
    state: 'open', text: 'Yes, from 3 to 5. I’m at the clinic before that.', files: [{ name: 'map.png', bytes: 84_000, hiddenDetails: true }],
    audience: audience(['priya'], ['scout']), conversationId: undefined, digest: 'd1', expires: now + 24 * HOUR, canToday: true
  }]
  const requests: GroupRequest[] = [
    { groupId: 'atlas', channelId: 'design', requestId: 'r-prices', version: 1, messageId: 'm2', botId: 'ledger', askerId: 'priya', state: 'notice', notice: 'answered_privately', opens: 'p-prices', can: [] },
    { groupId: 'atlas', channelId: 'design', requestId: 'r-thu', version: 1, messageId: 'm3', botId: 'scout', askerId: 'priya', owner: 'sam', state: 'notice', notice: 'waiting_for_owner', can: ['cancel'] }
  ]
  /** This person's locked drafts, as every device of theirs edited them, in order. */
  const edits: PrivateDraftEdit[] = []
  const drafts = (): PrivateDraft[] => {
    const active = new Map<string, PrivateDraft>()
    const seen = new Map<string, boolean>()
    for (const { opId, replaces, draft } of edits) {
      // As the service: a version that was never there, or was thrown away, can't be replaced.
      if (replaces !== null && !seen.get(replaces)) throw coded('cannot_check')
      if (replaces !== null) active.delete(replaces)
      seen.set(opId, !!draft)
      if (draft) active.set(opId, { id: opId, draft })
    }
    return [...active.values()]
  }
  const opIds = new Map<string, unknown>()
  const calls: { method: string; input: unknown }[] = []
  const sample = {
    calls, held, edits, drafts, roles, rights, cards, requests,
    offered: [...GROUP_PERMISSION_METHODS] as GroupPermissionMethod[],
    /** What this person asked for on their phone. The service ends or adds it as told. */
    reviews: [] as PhoneBotReview[],
    /** The calendars this person can sign in to for Group work. `signing` holds an answer until it is called. */
    providers: [] as GroupCalendarProvider[],
    signing: undefined as undefined | (() => Promise<void>),
    /** This Group's private conversations were stopped for good, as after a handover. */
    stopped: false,
    /** The next call of a method fails with this code; `lost`: it is done, and only its answer does not come. */
    fail: new Map<string, { code: string; lost?: true }>(),
    /** Somebody else reads private conversations from now on. */
    addReader(id: Person) {
      version++
      for (const entry of held.values()) entry.conversation = { ...entry.conversation, audience: { ...entry.conversation.audience, version, readers: [...entry.conversation.audience.readers, reader(id, 'chosen')] } }
      extra.push(id)
    },
    async request(method: string, input: unknown): Promise<unknown> {
      calls.push({ method, input: structuredClone(input) })
      const fault = sample.fail.get(method)
      if (fault) sample.fail.delete(method)
      if (fault && !fault.lost) throw coded(fault.code)
      const { opId } = input as { opId?: string }
      const done = opId !== undefined && opIds.has(opId) ? opIds.get(opId) : await answer(method as GroupPermissionMethod, input as never)
      if (opId !== undefined) opIds.set(opId, done)
      if (fault) throw coded(fault.code)
      return structuredClone(done)
    }
  }
  const extra: string[] = []
  /** Each author once, by their first message. A bot is itself. */
  const repliers = (messages: GroupPage['messages']): GroupReplier[] => {
    const once = new Map<string, GroupReplier>()
    for (const { memberId, botId } of messages) {
      const id = botId ?? memberId
      if (once.has(id)) continue
      once.set(id, { memberId, ...(botId ? { botId } : {}) })
    }
    return [...once.values()]
  }
  /** Somebody who can't change a bot's rights is told only what they can use themselves. */
  const toldTo = (all: BotRights): BotRights => {
    if (all.canEdit) return all
    const mine = (h: BotRights['abilities'][number]['to'][number]) =>
      h.kind === 'everyone' || (h.kind === 'person' ? h.memberId === me : roles.roles.some((r) => r.roleId === h.roleId && r.memberIds.includes(me)))
    const { privateAnswers: _, ...rest } = all
    return { ...rest, agreements: [], abilities: all.abilities.filter((a) => a.to.some(mine)).map(({ scope: __, ...a }) => ({ ...a, to: [] })) }
  }
  const mine = (id: string) => {
    const entry = held.get(id)
    if (!entry || !entry.members.includes(me)) throw coded('not_available')
    return entry
  }
  const sent = new Map<string, unknown>()
  function write(entry: Held, text: string, clientMessageId: string) {
    const sequence = String(entry.messages.length + 1)
    entry.messages = [...entry.messages, { messageId: 'w-' + clientMessageId.slice(0, 8), sequence, memberId: me, text, ...{ at: new Date().toISOString() } }]
    entry.conversation = { ...entry.conversation, head: sequence, count: entry.messages.length }
    return { groupId: 'atlas', channelId: 'design', clientMessageId, messageId: entry.messages.at(-1)!.messageId, sequence }
  }
  async function answer(method: GroupPermissionMethod, input: never): Promise<unknown> {
    const as = <M extends GroupPermissionMethod>(_: M) => input as GroupPermissionCalls[M][0]
    switch (method) {
      case 'groups.features':
        return { methods: sample.offered, ...(sample.stopped ? { private: false } : {}) }
      case 'groups.audience': {
        const { conversationId, proposed, channelId } = as('groups.audience')
        if (proposed) return { ...audience(proposed.memberIds, proposed.botIds), laterReadEarlier: true }
        if (conversationId) return mine(conversationId).conversation.audience
        return channelId === 'general' || channelId === 'design' ? everyone() : audience([me], [])
      }
      case 'groups.private.preview': {
        const { memberIds, botIds } = as('groups.private.preview')
        return audience([me, ...memberIds, ...extra], botIds)
      }
      case 'groups.private.list': {
        const { groupId, channelId } = as('groups.private.list')
        const here = ({ conversation: c }: Held) => c.groupId === groupId && (channelId === undefined || c.channelId === channelId)
        return { conversations: [...held.values()].filter((h) => here(h) && h.members.includes(me)).map((h) => ({ ...h.conversation, last: h.messages.at(-1), repliers: repliers(h.messages) })) }
      }
      case 'groups.private.start': {
        const { memberIds, botIds, audienceVersion, clientMessageId, text, under } = as('groups.private.start')
        if (sent.has(clientMessageId)) return sent.get(clientMessageId)
        if (audienceVersion !== version) throw coded('readers_changed')
        const entry = hold('p-' + clientMessageId.slice(0, 8), under, [me, ...memberIds], botIds, [])
        const receipt = write(entry, text, clientMessageId)
        const reply = { conversation: entry.conversation, receipt }
        sent.set(clientMessageId, reply)
        return reply
      }
      case 'groups.private.open': {
        const entry = mine(as('groups.private.open').conversationId)
        return { groupId: 'atlas', channelId: 'design', head: entry.conversation.head, messages: entry.messages }
      }
      case 'groups.private.send': {
        const { conversationId, audienceVersion, clientMessageId, text } = as('groups.private.send')
        if (sent.has(clientMessageId)) return sent.get(clientMessageId)
        const entry = mine(conversationId)
        if (audienceVersion !== entry.conversation.audience.version) throw coded('readers_changed')
        const receipt = write(entry, text, clientMessageId)
        sent.set(clientMessageId, receipt)
        return receipt
      }
      case 'groups.private.people': {
        const { conversationId, memberIds, botIds, audienceVersion } = as('groups.private.people')
        const entry = mine(conversationId)
        const currentBots = entry.conversation.audience.bots.map((b) => b.botId).sort()
        if ([...botIds].sort().join(',') !== currentBots.join(',')) throw coded('unsupported')
        if (audienceVersion !== entry.conversation.audience.version) throw coded('readers_changed')
        version++
        const fixed = new Set([me, entry.conversation.startedBy, 'ana', ...currentBots.flatMap((id) => (id === 'scout' ? ['sam'] : []))])
        const members = [...new Set([...memberIds, ...fixed])]
        entry.members = members
        entry.conversation = { ...entry.conversation, audience: audience(members, currentBots) }
        return entry.conversation.audience
      }
      case 'groups.private.drafts.list':
        return { drafts: drafts() }
      case 'groups.private.drafts.save':
        edits.push(as('groups.private.drafts.save'))
        return { drafts: drafts() }
      case 'groups.requests.list': {
        const { conversationId } = as('groups.requests.list')
        // To those who can read the answer, and nobody else.
        return { requests: requests.filter((r) => r.conversationId === conversationId && (r.askerId === me || (r.notice === 'answered_privately' && me === 'ana'))) }
      }
      case 'groups.requests.cancel':
        requests.splice(requests.findIndex((r) => r.requestId === as('groups.requests.cancel').requestId), 1)
        return {}
      case 'groups.requests.confirm': {
        const { requestId, yes } = as('groups.requests.confirm')
        const r = requests.find((one) => one.requestId === requestId)!
        Object.assign(r, { state: yes ? 'working' : 'cancelled', notice: undefined, confirm: undefined, can: [] })
        return {}
      }
      case 'groups.roles.list':
        return roles
      case 'groups.roles.save': {
        const { roleId, name, memberIds, expectedVersion } = as('groups.roles.save')
        if (expectedVersion !== roles.version) throw coded('stale_revision')
        roles.version++
        roles.roles = [...roles.roles.filter((r) => r.roleId !== roleId), { roleId: roleId ?? 'role-' + roles.version, name, memberIds }]
        return roles
      }
      case 'groups.roles.remove':
        roles.version++
        roles.roles = roles.roles.filter((r) => r.roleId !== as('groups.roles.remove').roleId)
        return roles
      case 'groups.rights.read':
        return toldTo(rights.get(as('groups.rights.read').botId)!)
      case 'groups.rights.save': {
        const change = as('groups.rights.save')
        const now = rights.get(change.botId)!
        if (change.expectedVersion !== now.version) throw coded('stale_revision')
        for (const { abilityId, scope, tools } of change.abilities) {
          const before = now.abilities.find((a) => a.abilityId === abilityId)!.scope
          if (tools && !tools.every((t) => scope?.includes(t.id))) throw coded('invalid_params')
          // Kept without a yes only what was chosen before.
          if (tools && scope!.some((id) => !tools.some((t) => t.id === id) && !before?.find((s) => s.id === id)?.on)) throw coded('invalid_params')
          if (tools?.some((t) => before?.find((s) => s.id === t.id)?.tool?.digest !== t.digest)) throw coded('stale_revision')
        }
        const next: BotRights = {
          ...now, version: now.version + 1, about: change.about,
          skills: now.skills.map((s) => ({ ...s, on: change.skills.includes(s.id) })),
          abilities: now.abilities.map(({ paused: _, ...a }) => {
            const { to, scope, alone, tools } = change.abilities.find((c) => c.abilityId === a.abilityId)!
            return { ...a, to, ...(a.scope ? { scope: a.scope.map(({ tool, ...s }) => ({ ...s, on: !!scope?.includes(s.id), ...(tool ? { tool: { ...tool, changed: tool.changed && !tools?.some((t) => t.id === s.id) ? (true as const) : undefined } } : {}) })) } : {}), ...(alone === undefined ? {} : { alone }) }
          }),
          ...(change.privateAnswers ? { privateAnswers: change.privateAnswers } : {})
        }
        rights.set(change.botId, next)
        return next
      }
      case 'groups.rights.agree': {
        const { botId, agreementId } = as('groups.rights.agree')
        const now = rights.get(botId)!
        rights.set(botId, { ...now, version: now.version + 1, agreements: now.agreements.filter((a) => a.agreementId !== agreementId) })
        return rights.get(botId)
      }
      case 'groups.personal.list': {
        const { botId: _, version: __, ...template } = rights.get('scout')!
        return {
          snapshotId: roles.version.toString(16).padStart(64, '0'), rolesVersion: roles.version,
          bots: [
            { mousseBotId: 'scout', name: 'Scout', look: 'v1|teal|glasses|mousse|round|white', about: '', joined: true },
            { mousseBotId: 'own', name: 'Travel planner', look: 'v1|blue|none|mousse|pill|white', about: 'Finding trips and times that suit me.', joined: false },
            { mousseBotId: 'notes', name: 'Study notes', look: 'v1|coral|none|mouse|pill|black', about: '', joined: false }
          ],
          template: { ...template, about: '', canEdit: true, agreements: [], abilities: template.abilities.map((a) => ({ ...a, to: [], ...(a.scope ? { scope: calendars(false) } : {}) })), privateAnswers: [] }
        }
      }
      case 'groups.tools.list':
        return { providers: sample.providers }
      case 'groups.tools.signIn': {
        const { toolId } = as('groups.tools.signIn')
        await sample.signing?.()
        const provider = sample.providers.find((one) => one.toolId === toolId)!
        Object.assign(provider, { state: 'ready', account: 'sam@bakery.example' })
        // Its calendars are there now, and nobody chose one.
        const now = rights.get('scout')!
        const more: AbilityResource = { id: 'cal-new', name: 'Deliveries', on: false, tool: { name: provider.name, account: provider.account, digest: 'new-1' } }
        rights.set('scout', { ...now, abilities: now.abilities.map((a) => (a.abilityId === 'free_busy' ? { ...a, scope: [...a.scope!, more] } : a)) })
        return provider
      }
      case 'groups.tools.cancel':
        return {}
      case 'groups.tools.remove': {
        const provider = sample.providers.find((one) => one.toolId === as('groups.tools.remove').toolId)!
        Object.assign(provider, { state: 'needs_sign_in', account: undefined })
        return {}
      }
      case 'groups.phone.review.list':
        return { requests: sample.reviews }
      case 'groups.phone.review.confirm':
      case 'groups.phone.review.end': {
        const { reviewId } = as('groups.phone.review.end')
        const review = sample.reviews.find((r) => r.reviewId === reviewId)
        if (!review) throw coded('not_available')
        if (review.now.state === 'confirm_on_computer')
          review.now = method === 'groups.phone.review.confirm' ? { state: 'added', botId: 'own' } : { state: 'refused', code: 'not_confirmed' }
        return review.now
      }
      case 'groups.personal.add':
        return { botId: 'own' }
      case 'groups.approvals.list': {
        const agreements: PendingAgreement[] = [...rights.values()].flatMap((r) => r.agreements.map((a) => ({ ...a, groupId: r.groupId, botId: r.botId, expectedVersion: r.version })))
        return { cards, agreements }
      }
      case 'groups.approvals.decide': {
        const { approvalId, digest, decision } = as('groups.approvals.decide')
        const card = cards.find((c) => c.approvalId === approvalId)!
        if (card.digest !== digest) throw coded('approval_void')
        Object.assign(card, decision === 'reject' ? { state: 'rejected' } : decision === 'today' ? { state: 'today', sentAs: card.messageId, until: new Date(now).setHours(24, 0, 0, 0) } : { state: 'sent' })
        return card
      }
      case 'groups.approvals.revise': {
        const { approvalId, text, memberIds } = as('groups.approvals.revise')
        const card = cards.find((c) => c.approvalId === approvalId)!
        Object.assign(card, {
          state: 'open', digest: card.digest + '+', ...(text === undefined ? {} : { text, changed: ['text'] }),
          ...(memberIds ? { changed: ['readers'], audience: { ...card.audience, readers: card.audience.readers.filter((r) => memberIds.includes(r.memberId)) } } : {})
        })
        return card
      }
      case 'groups.approvals.end': {
        const card = cards.find((c) => c.approvalId === as('groups.approvals.end').approvalId)!
        card.state = 'ended'
        return card
      }
      case 'groups.receipts.list':
        return { receipts: [
          { id: '1', at: now - HOUR, askerId: 'priya', botIds: ['scout'], ability: 'See when I’m free', result: 'read' },
          { id: '2', at: now - 2 * HOUR, askerId: 'kim', botIds: ['scout'], ability: 'See when I’m free', result: 'refused' }
        ] }
      default:
        throw coded('unavailable')
    }
  }
  return sample
}
