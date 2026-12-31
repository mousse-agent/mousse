import { createRoot } from 'react-dom/client'
import '../../../src/renderer/styles/global.css'
import '../../../src/renderer/styles/compact-shell.css'
import '../../../src/renderer/styles/polish.css'
import '../../../src/renderer/styles/modal-surface.css'
import '../../../src/renderer/styles/geist-fonts.css'
import '../../../src/renderer/styles/app.css'
import '../../../src/renderer/styles/settings.css'
import '../../../src/renderer/styles/specular.css'
import { ChatsSidebar } from '../../../src/renderer/components/chats/ChatsSidebar'
import {
  ChatDialogsHost,
  ChatWorkspace
} from '../../../src/renderer/components/chats/ChatWorkspace'
import { useChatsStore } from '../../../src/renderer/stores/chatsStore'
import { useGroupsStore, type Panel } from '../../../src/renderer/stores/groupsStore'
import { useAppStore } from '../../../src/renderer/stores/appStore'
import { useProfileGroups } from '../../../src/renderer/stores/profileGroups'
import type { BotReads } from '../../../src/shared/groupAccess'
import { atlas } from './atlas'
import { responders } from './responders'
import { schedules } from './schedules'
import { channelTools } from './channelTools'
import { openBotSheet } from '../../../src/renderer/components/groups/GroupBotSheet'
import { phoneBotReview } from './phoneBot'
import { useGroupSection, type GroupSection } from '../../../src/renderer/components/groups/groupSection'
import { atlasChat, posterChat, posterReplies } from './chat'
import { ReplyWorkspace, sampleReplies } from './replies'
import { permissionLog, permissions, type Person } from './permissions'
import { enableJoin, exampleInvite } from './join'
import { sampleSetup } from './setup'
import { BotGroupSetupCard } from '../../../src/renderer/components/bots/BotGroupSetupCard'

const params = new URLSearchParams(location.search)
const mode = params.get('view') ?? 'channel'
document.documentElement.dataset.theme = params.get('theme') ?? 'dark'
const api = atlas()
api.other.name = 'Studio'
api.online = () => mode !== 'offline' && mode !== 'join-offline'
const joining = [
  'join',
  'join-offline',
  'join-private',
  'join-managed',
  'join-expired',
  'join-signin',
  'join-name',
  'join-pending',
  'join-denied',
  'join-returning',
  'join-approved'
].includes(mode)
if (joining) enableJoin(api, mode)
// Join requests waiting for this owner: a client that offers approvals.
if (mode === 'requests') {
  const requests = [
    { requestId: 'r'.repeat(32), displayName: 'Sam Park', comparison: '7f3a91c2b04e', expires: Date.now() + 864e5 },
    { requestId: 's'.repeat(32), displayName: 'Lee', comparison: 'c81d220fa9b3', expires: Date.now() + 864e5 }
  ]
  api['groups.pending.list'] = async ({ groupId }) => ({ groupId, requests: groupId === 'atlas' ? requests : [] })
  api['groups.pending.decide'] = async () => ({ revision: api.group.revision })
  api['groups.commands.status'] = async ({ opId }) => ({ opId, state: 'committed', result: { revision: '1' } })
}
// A conversation in #design through the app's own store and outbox. `times=none` as a real Group sends it today;
// `sending=waits` (each until a `sampleChat.release()`) or `fails` for a message written here.
const sending = params.get('sending')
const now = Date.now()
const timed = (messages: ReturnType<typeof posterChat>) =>
  messages.map(({ at, ...message }) => (params.get('times') === 'none' ? message : { ...message, at }))
// Who can ask and who can read, as one of the plan's people: `view=permissions&as=priya` (ana, leo, sam or kim).
const allowed = mode === 'permissions'
const chat = allowed
  ? atlasChat(api, { messages: permissionLog(now) })
  : mode === 'chat'
  ? atlasChat(api, { messages: timed(posterChat(now)), sending: sending === 'waits' || sending === 'fails' ? sending : 'ok' })
  : undefined
const asked = allowed ? permissions(api, (params.get('as') ?? 'priya') as Person, now) : undefined
// `ask=passing`: Leo’s own question waits for a yes before Sam’s bot is asked. `ask=other`: a draft from another device.
if (asked && params.get('ask') === 'passing')
  Object.assign(asked.requests[1], {
    botId: 'ledger', owner: undefined, notice: 'confirm_passing_on', can: ['confirm', 'cancel'],
    confirm: {
      digest: 'step-1', ability: 'See when I’m free', toBotId: 'scout', expires: now + 864e5, as: 'asker',
      input: [{ label: 'From', value: 'Thursday 31 December' }, { label: 'To', value: 'Friday 1 January' }],
      receivers: [{ memberId: 'sam', name: 'Sam', why: 'bot_owner', botId: 'scout' }, { memberId: 'ana', name: 'Ana', why: 'group_owner' }]
    }
  })
if (asked && params.get('ask') === 'other')
  for (const [opId, text, botId] of [['d-1', 'What would the new price mean for my budget?', 'ledger'], ['d-2', 'Can we talk before Thursday?', 'scout']])
    asked.edits.push({ groupId: 'atlas', channelId: 'design', opId, replaces: null, draft: { locked: true, text, mentions: [], memberIds: [], botIds: [botId], audienceVersion: 1 } })
// `nobots=1`: a new Group, where nobody has added a bot yet.
if (asked && params.has('nobots')) api.group.bots = []
// `unread=2`: private messages that were not read yet.
// `phone=1`: this person asked for one of their bots on their phone.
if (asked && params.has('phone')) asked.reviews.push(phoneBotReview(asked, now + 9 * 60_000))
if (asked && params.has('unread')) asked.held.get('p-prices')!.conversation.unread = Number(params.get('unread'))
const replies = chat && !allowed && sampleReplies(chat, timed(posterReplies(now)))
// The sample service of Group bots: `bots` shows each state, `bot-add` and `bot-edit` open the dialog, `many=1` fills it.
// `bot-add` with step=about shows its second step, and with computers=1 another computer to run it on.
const sampleBots = responders(api)
// `view=bots`: schedules in each state. The plus beside the heading opens the dialog.
const sampleSchedules = schedules()
if (mode.startsWith('bot')) {
  const at = (hours: number) => new Date(now + hours * 36e5).toISOString()
  const base = { revision: '1', botId: 'bot-0', paused: false }
  sampleSchedules.state.byChannel.set('general', [
    { ...base, id: 's-1', text: 'Which release steps are still open today?', when: { days: [1, 2, 3, 4, 5], time: '09:00', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }, nextAt: at(15) },
    { ...base, id: 's-2', text: 'Summarize what shipped this week.', when: { days: [5], time: '17:00', timeZone: 'America/New_York' }, paused: true, pausedReason: 'Its bot is no longer in this channel.' },
    { ...base, id: 's-3', text: 'Any new bug reports?', when: { days: [0, 1, 2, 3, 4, 5, 6], time: '18:30', timeZone: 'Europe/Berlin' }, nextAt: at(20), skipped: { at: at(-4), reason: 'The Group could not be reached.' } }
  ])
}
if (mode.startsWith('bot'))
  sampleSchedules.state.rollups.set('general', [
    { id: 'r-1', revision: '1', instanceId: 'openai', model: 'mini', when: { days: [1, 2, 3, 4, 5], time: '17:00', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }, paused: false, nextAt: new Date(now + 23 * 36e5).toISOString() }
  ])
if (params.has('computers')) {
  sampleBots.state.computers = [{ node: 'nod_laptop', name: 'Laptop' }, { node: 'nod_studio', name: 'Studio', offline: true }]
  sampleBots.state.providers.set('nod_laptop', [{ id: 'claude', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'opus', label: 'Claude Opus' }] }])
}
// `view=permissions&as=sam&tools=`: the Tools page of Sam's own bot. `on`: two are given. `empty`: none. `changed`: one is
// another tool now, one is gone. `readers`: somebody else reads the channel since. `refused`: the system's check says no.
const toolsShown = asked ? params.get('tools') : null
const sampleTools = channelTools('sam', toolsShown === 'on' ? ['ana', 'sam'] : ['sam'])
if (toolsShown) {
  sampleBots.state.bots.set('design', [{ botId: 'scout', name: 'Scout', instanceId: 'claude', model: 'sonnet', instructions: '', allowed: ['sam'], state: 'ready' }])
  if (toolsShown !== 'empty') sampleTools.give('search_mail', 'read_sheet')
  if (toolsShown === 'changed') {
    sampleTools.state.available = sampleTools.state.available.filter(({ tool }) => tool !== 'read_sheet')
    sampleTools.state.available[0]!.digest = 'mail-search_mail-2'
  }
  if (toolsShown === 'readers') sampleTools.state.readerIds = ['ana', 'sam']
  if (toolsShown === 'refused') sampleTools.state.confirms = false
}
// `reporting=…` or `creator=1` in settings: enough bots of this person for everyone's place.
if (mode === 'settings' && (params.has('reporting') || params.has('creator')))
  ['Atlas', 'Iris', 'Otto', 'Nova'].forEach((name, i) => api.group.bots.push({ botId: 'own-' + i, name, ownerMemberId: 'mina', online: true }))
useGroupSection.setState({ section: (params.get('part') ?? 'general') as GroupSection })
// `settings` with part=people, bots, permissions or advanced opens that part, with every control offered.
if (mode === 'settings') {
  api['groups.leave'] = api['groups.delete'] = async () => ({ revision: '1' })
  api['groups.invite'] = api.enableInvitations()
  const waiting = [{ requestId: 'r'.repeat(32), displayName: 'Sam Park', comparison: '7f3a91c2b04e', expires: Date.now() + 864e5 }]
  api['groups.pending.list'] = async ({ groupId }) => ({ groupId, requests: groupId === 'atlas' ? waiting : [] })
  api['groups.pending.decide'] = async () => ({ revision: api.group.revision })
  api['groups.commands.status'] = async ({ opId }) => ({ opId, state: 'committed', result: { revision: '1' } })
}
if (mode.startsWith('bot')) {
  api.group.bots = api.group.bots.filter((b) => b.botId !== 'notes')
  const states = ['ready', 'connecting', 'paused', 'unavailable'] as const
  states.forEach((state, i) =>
    api.group.bots.push({ botId: 'bot-' + i, name: ['Release helper', 'Notes', 'Docs', 'Triage'][i], ownerMemberId: 'mina', online: true })
  )
  sampleBots.state.bots.set('general', states.map((state, i) => ({
    botId: 'bot-' + i, name: api.group.bots[i + 1].name, instanceId: 'claude', model: 'sonnet',
    instructions: 'Answer questions about our release steps.', allowed: ['mina', 'jo'], state
  })))
  if (params.has('many'))
    for (let i = 0; i < 40; i++)
      api.group.members.push({ memberId: (i * 7919 + 4096).toString(16).padStart(8, 'a'), name: i % 9 ? 'Person ' + i : 'Sam', role: 'member' })
}
// `view=bots&reads=1`: a bot of this channel that reads another one, and one elsewhere that reads this one.
let crossReads: BotReads[] | undefined = params.has('reads') ? [
  { botId: 'bot-0', channelId: 'general', reads: [{ channelId: 'design', also: ['sam'] }] },
  { botId: 'bot-1', channelId: 'design', reads: [{ channelId: 'general', also: [] }] }
] : undefined
Object.assign(window, {
  sampleChat: chat,
  samplePermissions: asked,
  sampleBots,
  mousse: {
    platformRequest: {
      async request(method: string, input: never) {
        if (asked && method === 'groups.hosted.state') return { available: false, linked: false, groupsOwner: 'sample', recoveryScope: '', displayName: '' }
        if (asked && method === 'groups.capabilities') return { capabilities: ['groups.list', ...asked.offered] }
        if (asked?.offered.includes(method as never)) return asked.request(method, input)
        if (method.startsWith('groups.channelTools.')) return sampleTools.request(method, input)
        if (method === 'groups.access.list' && crossReads) return structuredClone({ account: 'account-mina', bots: crossReads })
        if (method === 'groups.access.revoke' && crossReads) {
          const { botId, channelId } = input as { botId: string; channelId: string }
          crossReads = crossReads.map((bot) => bot.botId === botId ? { ...bot, reads: bot.reads.filter((read) => read.channelId !== channelId) } : bot)
          return {}
        }
        if (method.startsWith('groups.schedules.') || method.startsWith('groups.rollups.schedule')) return sampleSchedules.request(method, input)
        if (method === 'groups.responders.list' && asked) return sampleBots.request(method, input)
        if (chat && method.startsWith('groups.')) return chat.request(method, input)
        if (method === 'groups.bots.notes') return { bots: [] }
        if (method === 'groups.handoffs.read') return { routes: [], requests: [] }
        if (method === 'groups.creator.read') return { account: 'sample', ...(params.has('creator') ? { creator: { botId: api.group.bots.find((bot) => bot.ownerMemberId === 'mina')?.botId, since: 0 } } : {}) }
        if (method === 'groups.setup.list') return { setups: mode === 'setup' ? [sampleSetup(params.get('state') === 'stopped' ? 'stopped' : 'ask')] : [] }
        if (method === 'groups.reporting.read') return params.has('reporting') ? sampleReporting(params.get('reporting')) : {}
        if (method.startsWith('groups.responders.') || method.startsWith('groups.rollups.')) return sampleBots.request(method, input)
        if (method === 'bots.personal.list') return { bots: [] }
        if (method === 'bots.remote.list') return { bots: [], computers: [] }
        if (method === 'bots.marks.list') return { marks: {} }
        throw new Error('Unavailable in this layout preview')
      }
    }
  }
})

/** With `reporting=lines`, or `removed`: who reports to whom among the bots of `bots-group`. */
function sampleReporting(which: string | null) {
  const [a, b, c, d] = api.group.bots.filter((bot) => bot.ownerMemberId === 'mina').map(({ botId }) => botId)
  if (which === 'removed') return { account: 'sample', held: [a, b, c, d] }
  return {
    account: 'sample',
    lines: {
      groupId: 'atlas', memberId: 'mina', version: 1,
      seats: [
        { botId: a, channelId: 'general', kind: 'ceo', powers: ['delegate', 'targets', 'schedule'] },
        { botId: b, channelId: 'design', kind: 'department', reportsTo: a, powers: 'inherit' },
        { botId: c, channelId: 'general', kind: 'project', reportsTo: b, powers: ['schedule'] },
        { botId: d, channelId: 'general', kind: 'department', reportsTo: a, powers: [] }
      ]
    }
  }
}

const panels: Record<string, Panel> = {
  create: 'create',
  group: 'group',
  channel: 'channel',
  access: 'access',
  offline: 'channel',
  requests: 'group',
  'invite-settings': 'group'
}
useChatsStore.getState().activate('preview')
const creating = [
  'new-group',
  'join-side',
  'zero',
  'ready',
  'server',
  'review',
  'connected',
  'signin',
  'pending',
  'pending-slow',
  'failed',
  'remove',
  'full',
  'refused',
  'latency',
  'invite-created'
].includes(mode)
const inviting = [
  'invite',
  'invite-qr',
  'invite-expired',
  'invite-error',
  'invite-revoked',
  'invite-settings',
  'invite-created'
].includes(mode)
if (inviting) {
  let failOnce = true
  const invite = api.enableInvitations()
  if (mode === 'invite-error')
    api['groups.invite'] = async (input) => {
      if (input.action === 'invite.issue' && failOnce) {
        failOnce = false
        throw { code: 'timeout' }
      }
      return invite(input)
    }
  if (mode === 'invite-expired')
    api['groups.invite'] = async (input) => {
      const result = await invite(input)
      return 'locator' in result ? { ...result, expires: Date.now() - 1 } : result
    }
}
if (creating) {
  const creation = api.enableCreation()
  if (mode === 'new-group' || mode === 'join-side') enableJoin(api)
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  if (mode === 'signin') creation.signedIn = false
  if (mode === 'pending' || mode === 'pending-slow') creation['groups.create'] = () => new Promise(() => {})
  if (mode === 'failed' || mode === 'remove') creation['groups.create'] = async () => ({ state: 'failed', errorCode: 'no_capacity' })
  if (mode === 'full') creation.usage = async () => ({ used: 3, limit: 3 })
  if (mode === 'refused') creation['groups.create'] = async () => ({ state: 'failed', errorCode: 'limit' })
  // Made-up service times: ?view=latency&prepare=600&create=4000&read=300
  if (mode === 'latency') {
    const ms = (name: string) => Number(params.get(name) ?? 0)
    const { 'groups.prepare': prepare, 'groups.create': create } = creation
    creation['groups.prepare'] = async (input) => (await wait(ms('prepare')), prepare(input))
    creation['groups.create'] = async (input) => (await wait(ms('create')), create(input))
    for (const method of ['groups.info', 'groups.channels.info'] as const) {
      const read = api[method] as unknown as (input: never) => Promise<never>
      api[method] = (async (input: never) => (await wait(ms('read')), read(input))) as never
    }
  }
  useAppStore.setState({
    projects: [{ id: 'project', name: 'Atlas', path: '', createdAt: '', order: 0 }]
  })
}
const open = () =>
  useChatsStore.getState().openGroup('atlas', mode === 'general' || mode.startsWith('bot') ? 'general' : 'design', mode === 'bots-group' || mode === 'settings' ? 'group' : mode.startsWith('bot') ? 'channel' : (panels[mode] ?? null))
if (!chat) {
  await useGroupsStore.getState().connect('preview', api)
  if (mode === 'settings') useGroupsStore.setState({ edits: new Set(['groups.channels.create', 'groups.channels.update', 'groups.permissions', 'groups.moderate', 'groups.bots', 'groups.rename', 'groups.policy.set', 'groups.channels.posting', 'groups.channels.mute', 'groups.leave', 'groups.delete']) })
  await open()
}
if (mode === 'collapsed') useGroupsStore.getState().toggle('atlas')

/** Connects the window to the sample chat, as App does for a profile. */
function SampleChat() {
  useProfileGroups('preview', true)
  return null
}

createRoot(document.getElementById('root')!).render(
  <div className="app" style={{ flexDirection: 'row', background: 'var(--surface-base)' }}>
    <div style={{ width: 264, overflow: 'auto', borderRight: '1px solid var(--ui-line)' }}>
      <ChatsSidebar />
    </div>
    {chat && <SampleChat />}
    {/* `view=setup`: the card for a whole Group, alone. `state=stopped`: halfway, at a refusal. */}
    {mode === 'setup' ? <main style={{ flex: 1, padding: 32, maxWidth: 760 }}><BotGroupSetupCard botId="atlas" botName="Atlas" /></main>
      : replies ? <ReplyWorkspace replies={replies} /> : <ChatWorkspace />}
    <ChatDialogsHost />
  </div>
)

if (chat) {
  while (!useGroupsStore.getState().connected) await new Promise((resolve) => setTimeout(resolve, 20))
  await open()
}
// `page=settings` stops at the bot's Agent settings, where Tools is a line.
if (toolsShown) openBotSheet({ groupId: 'atlas', botId: 'scout', ...(params.get('page') === 'settings' ? {} : { page: 'tools' as const }) })

if (mode === 'bot-add' || mode === 'bot-edit') {
  for (const wanted of mode === 'bot-add' ? ['Add a bot', 'Create group bot', ...(params.get('step') === 'about' ? ['Next'] : [])] : ['Agent settings of Release helper']) {
    const control = () => [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === wanted && !b.disabled && b.ariaDisabled !== 'true')
    while (!control()) await new Promise((resolve) => setTimeout(resolve, 20))
    control()!.click()
  }
}

// Drive the actual controls. No alternate step or draft props in the renderer.
if (creating || inviting || joining) {
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  const find = async (selector: string) => {
    for (let i = 0; i < 90; i++) {
      const node = document.querySelector<HTMLElement>(selector)
      if (node) return node
      await frame()
    }
    throw new Error('Preview control missing: ' + selector)
  }
  const click = async (selector: string) => {
    const control = await find(selector)
    control.focus()
    control.click()
    await frame()
  }
  const type = async (label: string, value: string) => {
    const input = await find('input[aria-label="' + label + '"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await frame()
  }
  const primary = '.group-creation .modal-footer .settings-btn:last-child'
  if (creating) await click('[aria-label="Create or Join"]')
  if (mode === 'join-side') await click('#group-entry-join-tab')
  if (mode === 'invite-created') {
    await type('Group name', 'atlas-launch')
    await click(primary)
  } else if (creating && !['new-group', 'join-side', 'zero', 'latency', 'full'].includes(mode)) {
    await type('Group name', 'atlas-launch')
    await click('.group-creation [aria-label="Project"]')
    await click('[role="option"][data-value="project"]')
    if (['server', 'review', 'connected'].includes(mode)) {
      await click('.group-selfhost')
      if (mode !== 'server') {
        await type('Server link', crypto.randomUUID())
        await click(primary)
        if (mode === 'connected') await click(primary)
      }
    }
    if (['signin', 'pending', 'pending-slow', 'failed', 'remove', 'refused'].includes(mode)) await click(primary)
    if (mode === 'remove') await click('.group-pending-actions .settings-btn')
  }
  if (inviting) {
    if (mode === 'invite-settings') await find('.group-info-actions')
    else {
      if (mode !== 'invite-created') {
        await click('[aria-label="Group info for Atlas"]')
        await click('.group-info-actions button')
      }
      if (mode === 'invite-error' || mode === 'invite-expired')
        await find('.group-invitation [role="alert"]')
      else await find('.group-invitation input')
      if (mode === 'invite-qr') await click('.group-invitation [aria-pressed]')
      if (mode === 'invite-revoked') await click('.group-invitation .danger')
    }
  }
  if (joining) {
    const next = '.group-join .ui-btn-primary'
    await click('[aria-label="Create or Join"]')
    if (mode !== 'join') {
      await type('Group invitation', exampleInvite)
      await click(next)
    }
    if (
      [
        'join-signin',
        'join-name',
        'join-pending',
        'join-denied',
        'join-returning',
        'join-approved'
      ].includes(mode)
    ) {
      await click(next)
      if (mode !== 'join-signin') {
        await type('Display name', 'Jo')
        if (mode !== 'join-name') await click(next)
        if (mode === 'join-approved') await click(next)
      }
    }
  }
  if (mode === 'pending-slow') {
    const { useGroupCreations } = await import('../../../src/renderer/stores/groupCreations')
    useGroupCreations.setState((s) => ({ items: s.items.map((item) => ({ ...item, slow: true as const })) }))
  }
  document.body.dataset.preview = mode
}
