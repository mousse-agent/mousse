import type {
  ChannelInfo,
  GroupInfo,
  GroupsAdapter,
  GroupSummary
} from '../../../src/shared/groups'

/** Controlled renderer data. Never used as a source of production authority. */
export function atlas() {
  const group: GroupInfo = {
    groupId: 'atlas',
    name: 'Atlas',
    role: 'owner',
    myMemberId: 'mina',
    revision: '9007199254740993',
    membersCanAddChannels: true,
    membersCanInvite: false,
    retentionDays: 30,
    channels: [
      { channelId: 'design', name: 'design', isGeneral: false, unread: 2 },
      { channelId: 'general', name: 'general', isGeneral: true, unread: 0 }
    ],
    members: [
      { memberId: 'mina', name: 'Mina', role: 'owner' },
      { memberId: 'jo', name: 'Jo', role: 'member' },
      { memberId: 'sam', name: 'Sam', role: 'member' }
    ],
    bots: [
      { botId: 'build', name: 'Build', ownerMemberId: 'jo', online: false },
      { botId: 'notes', name: 'Notes', ownerMemberId: 'mina', online: true }
    ]
  }
  const other: GroupInfo = {
    ...group,
    groupId: 'second',
    channels: group.channels.slice(1),
    members: group.members.slice(0, 1),
    bots: []
  }
  const channels = new Map<string, Pick<ChannelInfo, 'memberIds' | 'botIds'>>([
    ['atlas/design', { memberIds: ['mina', 'jo'], botIds: ['notes'] }]
  ])
  const muted = new Set<string>(),
    posting = new Set<string>()
  const source = (id: string) => (id === 'atlas' ? group : other)
  const summary = ({ members, bots, retentionDays, ...rest }: GroupInfo): GroupSummary => rest
  const notify = new Set<() => void>()
  const update = (id: string, expected: string) => {
    const g = source(id)
    if (g.revision !== expected) throw { code: 'stale_revision' }
    g.revision = (BigInt(expected) + 1n).toString()
    return { revision: g.revision }
  }
  const api: GroupsAdapter = {
    online: () => true,
    subscribe(fn) {
      notify.add(fn)
      return () => notify.delete(fn)
    },
    'groups.list': async () => structuredClone({ groups: [summary(group), summary(other)] }),
    'groups.info': async ({ groupId }) => structuredClone(source(groupId)),
    'groups.channels.info': async ({ groupId, channelId }) => {
      const g = source(groupId)
      const c = g.channels.find((item) => item.channelId === channelId)
      if (!c) throw { code: 'access_denied' }
      const key = groupId + '/' + channelId
      return structuredClone({
        ...c,
        groupId,
        revision: g.revision,
        ...(c.isGeneral
          ? { memberIds: g.members.map((m) => m.memberId), botIds: g.bots.map((b) => b.botId) }
          : channels.get(key)!),
        canManage: !c.isGeneral && g.role !== 'member',
        adminsOnly: posting.has(key),
        muted: muted.has(key)
      })
    },
    'groups.channels.create': async ({ groupId, expectedRevision, name, memberIds, botIds }) => {
      const g = source(groupId)
      if (g.channels.some((c) => c.name === name)) throw { code: 'name_unavailable' }
      const saved = update(groupId, expectedRevision)
      const channelId = 'channel-' + saved.revision
      channels.set(groupId + '/' + channelId, { memberIds, botIds })
      g.channels.push({ channelId, name, isGeneral: false, unread: 0 })
      return { ...saved, channelId }
    },
    'groups.channels.update': async ({
      groupId,
      channelId,
      expectedRevision,
      name,
      memberIds,
      botIds
    }) => {
      const saved = update(groupId, expectedRevision)
      source(groupId).channels.find((c) => c.channelId === channelId)!.name = name
      channels.set(groupId + '/' + channelId, { memberIds, botIds })
      return { ...saved, channelId }
    },
    'groups.permissions': async ({
      groupId,
      expectedRevision,
      membersCanAddChannels,
      membersCanInvite
    }) => {
      const saved = update(groupId, expectedRevision)
      Object.assign(source(groupId), { membersCanAddChannels, membersCanInvite })
      return saved
    },
    'groups.channels.posting': async ({ groupId, expectedRevision, channelId, adminsOnly }) => {
      const saved = update(groupId, expectedRevision)
      const id = groupId + '/' + channelId
      if (adminsOnly) posting.add(id)
      else posting.delete(id)
      return saved
    },
    'groups.channels.mute': async ({ groupId, channelId, muted: next }) => {
      const id = groupId + '/' + channelId
      if (next) muted.add(id)
      else muted.delete(id)
      return { muted: next }
    },
    'groups.moderate': async ({ groupId, expectedRevision, memberId }) => {
      const saved = update(groupId, expectedRevision)
      const g = source(groupId)
      g.members = g.members.filter((m) => m.memberId !== memberId)
      g.bots = g.bots.filter((b) => b.ownerMemberId !== memberId)
      for (const channel of g.channels) {
        const grants = channels.get(groupId + '/' + channel.channelId)
        if (!grants) continue
        grants.memberIds = grants.memberIds.filter((id) => id !== memberId)
        grants.botIds = grants.botIds.filter((id) => g.bots.some((b) => b.botId === id))
      }
      return saved
    },
    'groups.bots': async ({ groupId, expectedRevision, botId }) => {
      const saved = update(groupId, expectedRevision)
      const g = source(groupId)
      g.bots = g.bots.filter((b) => b.botId !== botId)
      for (const channel of g.channels) {
        const grants = channels.get(groupId + '/' + channel.channelId)
        if (grants) grants.botIds = grants.botIds.filter((id) => id !== botId)
      }
      return saved
    },
    'groups.rename': async ({ groupId, expectedRevision, name }) => {
      const saved = update(groupId, expectedRevision)
      source(groupId).name = name
      return saved
    },
    'groups.policy.set': async ({ groupId, expectedRevision, retentionDays }) => {
      const saved = update(groupId, expectedRevision)
      source(groupId).retentionDays = retentionDays
      return saved
    }
  }
  return Object.assign(api, { group, other, changed: () => notify.forEach((fn) => fn()) })
}
