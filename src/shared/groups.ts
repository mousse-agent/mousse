export type ChannelSummary = {
  channelId: string
  name: string
  isGeneral: boolean
  unread: number
}
export type GroupSummary = {
  groupId: string
  name: string
  revision: string
  myMemberId: string
  role: 'owner' | 'admin' | 'member'
  membersCanAddChannels: boolean
  membersCanInvite: boolean
  channels: ChannelSummary[]
}
export type GroupInfo = GroupSummary & {
  retentionDays: number
  members: { memberId: string; name: string; role: GroupSummary['role'] }[]
  bots: { botId: string; name: string; ownerMemberId: string; online: boolean }[]
}
export type ChannelInfo = ChannelSummary & {
  groupId: string
  revision: string
  memberIds: string[]
  botIds: string[]
  canManage: boolean
  adminsOnly: boolean
  muted: boolean
}

type Group = { groupId: string }
type Channel = Group & { channelId: string }
type Operation = { opId: string }
type Revision = { revision: string }
type Edit = Group & Operation & { expectedRevision: string }
type ChannelEdit = Edit & Pick<ChannelInfo, 'name' | 'memberIds' | 'botIds'>
type SavedChannel = Revision & { channelId: string }
type Method<Input, Output> = (input: Input) => Promise<Output>

/**
 * One negotiated session for the active profile. The transport owns operation
 * reconciliation (including lost replies) and signals invalidation on reconnect,
 * access changes and loss of connectivity. No fallback to local chat methods.
 */
export interface GroupsAdapter {
  online(): boolean
  subscribe(invalidate: () => void): () => void
  'groups.list': Method<{ cursor?: string }, { groups: GroupSummary[]; next?: string }>
  'groups.info': Method<Group, GroupInfo>
  'groups.channels.info': Method<Channel, ChannelInfo>
  'groups.channels.create': Method<ChannelEdit, SavedChannel>
  'groups.channels.update': Method<ChannelEdit & Channel, SavedChannel>
  'groups.moderate': Method<Edit & { action: 'member.remove'; memberId: string }, Revision>
  'groups.bots': Method<Edit & { action: 'bot.remove'; botId: string }, Revision>
  'groups.rename': Method<Edit & { name: string }, Revision>
  'groups.policy.set': Method<Edit & { retentionDays: number }, Revision>
  'groups.permissions': Method<
    Edit & Pick<GroupSummary, 'membersCanAddChannels' | 'membersCanInvite'>,
    Revision
  >
  'groups.channels.posting': Method<Edit & Channel & { adminsOnly: boolean }, Revision>
  'groups.channels.mute': Method<Channel & Operation & { muted: boolean }, { muted: boolean }>
}
