import type {
  ChannelInfo,
  GroupInfo,
  GroupCreationAdapter,
  GroupCreateRequest,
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
  const roster = [group, other]
  const source = (id: string) => {
    const entry = roster.find((g) => g.groupId === id)
    if (!entry) throw { code: 'access_denied' }
    return entry
  }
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
    'groups.list': async () => structuredClone({ groups: roster.map(summary) }),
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
  function enableCreation() {
    const operations = new Map<string, { request: GroupCreateRequest; group: GroupInfo }>()
    const creation: GroupCreationAdapter = {
      recoveryScope: crypto.randomUUID(),
      displayName: 'Mina',
      servers: true,
      addsAgents: true,
      protectInput: () => crypto.randomUUID(),
      'groups.prepare': async () => ({ state: 'ready' }),
      'groups.connect': async () => ({
        candidateId: 'review',
        host: 'spaces.atlas.example',
        fingerprint: 'AB12 CD34 EF56 7890',
        trust: 'verified',
        capabilities: ['create']
      }),
      'groups.confirm': async (input) => {
        if (input.decision === 'connect') return { state: 'ready', serverHandle: 'atlas-server' }
        if (input.decision === 'sign_in') creation.signedIn = true
        if (input.decision === 'add_agents') {
          const op = operations.get(input.operationId)!
          op.group.bots = (op.request.agentIds ?? []).map((botId) => ({
            botId,
            name: botId,
            online: true,
            ownerMemberId: 'mina'
          }))
          op.group.revision = '2'
        }
        return { state: 'ready' }
      },
      'groups.cancel': async () => ({ state: 'cancelled' }),
      'groups.create': async (request) => {
        if (!operations.has(request.opId)) {
          const entry: GroupInfo = {
            ...structuredClone(other),
            name: request.name,
            groupId: 'created-' + roster.length,
            revision: '1'
          }
          roster.push(entry)
          operations.set(request.opId, { request, group: entry })
        }
        return {
          state: 'created',
          groupId: operations.get(request.opId)!.group.groupId,
          channelId: 'general'
        }
      },
      'groups.status': async ({ operationId }) => {
        const op = operations.get(operationId)
        return op
          ? { state: 'created', groupId: op.group.groupId, channelId: 'general' }
          : { state: 'failed', errorCode: 'not_found' }
      }
    }
    api.creation = creation
    return creation
  }
  function enableInvitations() {
    // A public, non-redeemable example. The QR encodes the exact displayed text.
    const invite: NonNullable<GroupsAdapter['groups.invite']> = async (request) => {
      const current = source(request.groupId)
      if (request.action === 'invite.revoke') return { revision: current.revision }
      return {
        groupId: current.groupId,
        purpose: 'member',
        inviteId: 'example-' + request.opId,
        locator: 'mousse://spaces/join#msj2_ZXhhbXBsZS1vbmx5',
        expires: request.expires
      }
    }
    api['groups.invite'] = invite
    return invite
  }
  return Object.assign(api, {
    group,
    other,
    enableCreation,
    enableInvitations,
    changed: () => notify.forEach((fn) => fn())
  })
}

/** Saved agents, as `agentDefinitions.list` answers them: each draft was renamed after it was published. */
export const savedAgents = ['Pip', 'Scout', 'Olive'].map((name) => ({ id: name, name: `${name} draft`, publishedName: name, enabled: true, publishedRevision: '1' }))
