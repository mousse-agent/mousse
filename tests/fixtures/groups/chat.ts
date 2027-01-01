import { World, newChannel } from '../../../scripts/groups-bench/world.mjs'
import { MessageChanges } from '../../../src/mms/groups/messageChanges'
import type { GroupMessage } from '../../../src/shared/groupMessages'
import type { GroupPictureCalls } from '../../../src/shared/groupPictures'
import type { GroupMethod, GroupSend, GroupWatchEvent } from '../../../src/shared/groups'
import type { atlas } from './atlas'

/** A message as its server holds it. Its number and its clock come with its place in the channel. */
export type SampleMessage = Pick<GroupMessage, 'messageId' | 'memberId' | 'text'> & Partial<Omit<GroupMessage, 'sequence' | 'clock' | 'replies' | 'answer' | 'question'>>

const asRead = ({ at, ...message }: SampleMessage) => ({ ...message, ...(at === undefined ? {} : { committed: Date.parse(at) }) })

const MINUTE = 60_000
/** Who wrote it, when (minutes before the last message of its day), and the words. */
type Line = [who: 'jo' | 'sam' | 'lee', before: number, text: string]
const YESTERDAY: Line[] = [
  ['sam', 6, 'I put two poster drafts in the folder: one with the big paper crane, one with just the title.'],
  ['sam', 6, 'Both have the new room number.'],
  ['lee', 3, 'The crane caught my eye first. The date is a bit small though.'],
  ['jo', 0, 'Agreed. I can make the date bigger tonight.']
]
const TODAY: Line[] = [
  ['jo', 29, 'Morning! The date is bigger now, and the address sits right under it.'],
  ['sam', 26, 'Much easier to read from across the room.'],
  ['lee', 23, 'Cream paper would suit the crane. I’ll ask what 30 copies cost.'],
  ['lee', 5, '30 copies can be ready on Friday afternoon. They need the file by tomorrow.'],
  ['sam', 2, 'Good to know, thanks.'],
  ['sam', 2, 'Which poster should we use for Saturday?'],
  ['lee', 0, 'I can put them up on Friday evening once we have picked one.']
]

/** The poster talk in Atlas #design: yesterday from 16:38, today until three minutes before `now`. */
export function posterChat(now: number): SampleMessage[] {
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  const days: [number, Line[]][] = [
    [yesterday.setHours(16, 44, 20, 0), YESTERDAY],
    [now - 3 * MINUTE, TODAY]
  ]
  return days
    .flatMap(([end, lines]) => lines.map(([memberId, before, text]) => ({ memberId, text, created: end - before * MINUTE })))
    .map((message, index) => ({ ...message, messageId: 'poster-' + (index + 1) }))
}

/**
 * Atlas with a chat that works: Jo (you), Sam and Lee in #design. Answers the Group calls the window makes from the
 * stand-in's world, so its real store, outbox and components run. `sending`: what becomes of a message sent here; those
 * that wait go through one by one on `release`.
 */
export function atlasChat(
  api: ReturnType<typeof atlas>,
  { messages = posterChat(Date.now()), sending = 'ok', page }: { messages?: SampleMessage[]; sending?: 'ok' | 'waits' | 'fails'; page?: number } = {}
) {
  Object.assign(api.group, {
    myMemberId: 'jo',
    members: [
      { memberId: 'jo', name: 'Jo', role: 'owner' },
      { memberId: 'sam', name: 'Sam', role: 'member' },
      { memberId: 'lee', name: 'Lee', role: 'member' }
    ],
    bots: []
  })
  for (const channel of api.group.channels) channel.unread = 0
  const world = new World(undefined, { page })
  for (const group of [api.group, api.other])
    world.state.groups.push({
      groupId: group.groupId,
      get revision() { return group.revision },
      get members() { return group.members },
      get bots() { return group.bots },
      channels: group.channels.map((channel) => newChannel(channel.channelId, channel.name))
    })
  const place = (groupId: string, channelId: string) => [world.group(groupId), world.channel(groupId, channelId)] as const
  for (const { created = Date.now(), ...message } of messages) world.write(...place('atlas', 'design'), { created, committed: created, version: '0', ...message })
  // Jo read all of it before.
  const talk = world.channel('atlas', 'design')
  talk.read.jo = { '': { to: talk.head, at: 1 } }
  /** This person's ID in a Group, whichever one is open. */
  const me = (groupId: string) => (groupId === api.other.groupId ? api.other : api.group).myMemberId
  /** Messages on their way, the longest waiting first. A channel and its replies each send one at a time. */
  const waiting: (() => void)[] = []
  const watches = new Map<string, () => void>()
  const unsent = new Map<string, GroupSend>()
  /** What the server counts as unread in each channel. */
  const counted = <G extends { groupId: string; channels: { channelId: string }[] }>(group: G): G => ({
    ...group,
    channels: group.channels.map((c) => ({ ...c, ...world.unread(world.channel(group.groupId, c.channelId), me(group.groupId)) }))
  })
  const become = async (what: string) => {
    if (what === 'waits') await new Promise<void>((resolve) => waiting.push(resolve))
    else if (what !== 'ok') throw Object.assign(new Error(), { code: what })
  }
  let live = (_event: GroupWatchEvent) => {}
  let changed = (_what: { profileId: string }) => {}
  let saying = 0
  // What this computer keeps of edits, removals and chosen answers, as the service does it. Nothing is written to a disk here.
  const changes = new MessageChanges(
    '/nowhere',
    'sample',
    () => 'jo',
    async ({ kind, input }) => {
      await become(sample.changing)
      return structuredClone(world.ask(me(input.groupId), `groups.messages.${kind}`, input))
    },
    () => changed({ profileId: sample.profileId }),
    () => ({ osProtected: () => false }) as never
  )
  const sample = {
    sending,
    /** What becomes of an edit, a removal or a choice made here, or the code it is refused with. */
    changing: 'ok' as 'ok' | 'waits' | (string & {}),
    /** The pictures of people, by the name their row has for it, and what becomes of reading one and of choosing one's own. */
    pictures: { data: {} as Record<string, string>, reading: 'ok' as 'ok' | 'waits' | (string & {}), choosing: 'ok' as 'ok' | 'waits' | (string & {}), main: undefined as GroupPictureCalls['groups.pictures.main'][1] | undefined, asked: [] as string[] },
    profileId: '',
    changes,
    /** Whether a message can be kept on this computer before it is sent. Undefined: the service does not keep any. */
    keeping: undefined as 'ok' | 'fails' | undefined,
    world,
    /** Lets the message that waits longest through. */
    release: () => waiting.shift()?.(),
    /** The main list of a channel, as this person sees it. */
    messages: (groupId: string, channelId: string): GroupMessage[] => world.page(world.channel(groupId, channelId), me(groupId), { groupId, channelId }).messages,
    /** One emoji of one person, from any of their devices. */
    react: (messageId: string, memberId: string, emoji: string, on = true) => world.ask(memberId, 'groups.react', { groupId: 'atlas', channelId: 'design', messageId, emoji, on }),
    /** The live updates of a Group end, and nobody asked for that. */
    interrupt(groupId: string) {
      watches.get(groupId)?.()
      live({ groupId, reason: 'ended', error: 'unavailable' })
    },
    /** What the window hears of. */
    chats: {
      onGroupWatch: (listener: typeof live) => ((live = listener), () => { live = () => {} }),
      onGroupChanges: (listener: typeof changed) => ((changed = listener), () => { changed = () => {} })
    },
    /** What somebody else writes in #design, from another device. */
    say: (memberId: string, text: string, more: { parentId?: string; alsoInChannel?: true } = {}) =>
      world.write(...place('atlas', 'design'), { messageId: `said-${++saying}`, memberId, text, created: Date.now(), committed: Date.now(), version: '0', ...more }) as SampleMessage & { sequence: number },
    async request(method: string, input: never): Promise<unknown> {
      const { groupId, channelId, channelIds } = input as { groupId: string; channelId: string; channelIds: string[] }
      switch (method as GroupMethod | keyof GroupPictureCalls | 'groups.hosted.state' | 'groups.away' | 'groups.capabilities' | 'groups.watch' | 'groups.unwatch') {
        case 'groups.away':
          return {}
        case 'groups.capabilities':
          return { capabilities: ['groups.list', 'groups.watch', 'groups.history', ...(sample.keeping ? ['groups.send.recoverable'] : [])] }
        case 'groups.hosted.state':
          if (!sample.keeping) break
          return { available: false, linked: false, groupsOwner: 'jo', recoveryScope: '', displayName: '' }
        case 'groups.unsent.list':
          return { messages: [], unreadable: [] }
        case 'groups.unsent.save': {
          if (sample.keeping === 'fails') throw Object.assign(new Error(), { code: 'storage_unavailable' })
          const kept = (input as { input: GroupSend }).input
          unsent.set(kept.clientMessageId, kept)
          return { order: unsent.size }
        }
        case 'groups.changes.make':
          changes.make(structuredClone(input))
          return {}
        case 'groups.changes.list':
          return structuredClone({ changes: changes.list((input as { owner: string }).owner) })
        case 'groups.changes.drop':
          changes.drop(input)
          return {}
        case 'groups.pictures.main':
          if (!sample.pictures.main) throw Object.assign(new Error(), { code: 'unsupported' })
          return sample.pictures.main
        case 'groups.pictures.read': {
          const { picture } = input as GroupPictureCalls['groups.pictures.read'][0]
          sample.pictures.asked.push(picture)
          await become(sample.pictures.reading)
          return { data: sample.pictures.data[picture] }
        }
        case 'groups.pictures.choose': {
          const { picture } = input as GroupPictureCalls['groups.pictures.choose'][0]
          await become(sample.pictures.choosing)
          const { main, data } = sample.pictures
          const chosen = picture === 'none' ? undefined : picture === 'main' ? main!.data! : picture.data
          if (chosen) data['p:' + chosen] = chosen
          api.group.members = api.group.members.map(({ picture: _picture, follows: _follows, ...m }) =>
            m.memberId !== me(groupId) ? { ...m, ...(_picture ? { picture: _picture } : {}) } : { ...m, ...(chosen ? { picture: 'p:' + chosen } : {}), ...(picture === 'main' ? { follows: main!.mark! } : {}) })
          api.group.revision = (BigInt(api.group.revision) + 1n).toString()
          return { revision: api.group.revision, picture: chosen ? 'p:' + chosen : null }
        }
        case 'groups.unsent.send':
          return sample.request('groups.send', unsent.get((input as GroupSend).clientMessageId) as never)
        case 'groups.list': {
          const { groups, ...rest } = await api['groups.list'](input)
          return { ...rest, groups: groups.map(counted) }
        }
        case 'groups.info':
          return counted(await api['groups.info'](input))
        case 'groups.channels.info': {
          const { members, bots } = await api['groups.info']({ groupId })
          return { ...(await api['groups.channels.info'](input)), memberIds: members.map((m) => m.memberId), botIds: bots.map((b) => b.botId) }
        }
        case 'groups.watch': {
          watches.get(groupId)?.()
          // As the service tells it: what is watched first, then each change with the newest number it knew before.
          const heads = new Map<string, string>()
          const { ack, stop } = world.watch(me(groupId), { groupId, channelIds }, (event) => {
            const known = heads.get(event.channelId)
            heads.set(event.channelId, String(world.channel(groupId, event.channelId).head))
            live(structuredClone({ ...event, ...(event.reason === 'messages' ? { known } : {}) }))
          })
          for (const { channelId, head } of ack.channels) heads.set(channelId, head)
          watches.set(groupId, stop)
          queueMicrotask(() => live({ groupId, reason: 'coverage', channels: ack.channels }))
          return ack
        }
        case 'groups.unwatch':
          watches.get(groupId)?.()
          return {}
        case 'groups.send':
          if (sample.sending === 'waits') await new Promise<void>((resolve) => waiting.push(resolve))
          if (sample.sending === 'fails') throw Object.assign(new Error(), { code: 'invalid_request' })
          return structuredClone(world.ask(me(groupId), method, input as GroupSend))
        case 'groups.open':
        case 'groups.history':
        case 'groups.messages.get':
        case 'groups.messages.read':
        case 'groups.react':
          return structuredClone(world.ask(me(groupId), method, input))
      }
      throw Object.assign(new Error('Unavailable in this sample'), { code: 'unavailable' })
    }
  }
  return sample
}
