import { createHash } from 'node:crypto'
import type { SetupKey } from '../../../shared/groupSetup'
import { refusal } from '../bots/responderWire'
import type { GroupService } from '../GroupService'
import type { GroupSetupSection, SetupStepRun } from './section'

/** What a plan can set of a Group itself. Left out: it stays as it is. Nothing here deletes anything or takes anybody out. */
export type SettingsPart = {
  membersCanAddChannels?: boolean
  membersCanInvite?: boolean
  /** Channels where only the Group's admins may write, or where everyone may again. */
  posting: { channel: SetupKey; adminsOnly: boolean }[]
}
/** Reads of a Group that changes meanwhile. */
const CHANGES = 4
const flag = (value: unknown): value is boolean => typeof value === 'boolean'
/** One for each state it is changed from, so a repeat after a lost answer is the same one and a new try is not. */
const operation = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)

export function createSettingsSection({ groups }: { groups: Pick<GroupService, 'call'> }): GroupSetupSection<SettingsPart> {
  /** Until it is as agreed: what is so already is not sent, also when the answer to an earlier try was lost. */
  async function settle(at: SetupStepRun, change: (revision: string, opId: string) => Promise<(() => Promise<unknown>) | undefined>) {
    for (let left = CHANGES; left; left--) {
      if (!at.still()) throw refusal('withdrawn')
      const { revision } = await groups.call('groups.info', { groupId: at.groupId })
      const send = await change(revision, operation(at.opId, revision))
      if (!send) return
      if (!at.still()) throw refusal('withdrawn')
      try {
        await send()
        return
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== 'stale_revision') throw error
      }
    }
    throw refusal('busy')
  }
  return {
    id: 'settings',
    title: 'Group settings',
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        membersCanAddChannels: { type: 'boolean', description: 'Whether members can make channels. Left out: as it is.' },
        membersCanInvite: { type: 'boolean', description: 'Whether members can invite people. Left out: as it is.' },
        posting: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false, required: ['channel', 'adminsOnly'],
            properties: { channel: { type: 'string', description: 'The key of a channel of this plan.' }, adminsOnly: { type: 'boolean', description: 'Only admins write there. No bot answers in such a channel.' } }
          }
        }
      }
    },
    read(part, plan) {
      const row = part as Record<string, unknown> | null
      if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some((key) => !['membersCanAddChannels', 'membersCanInvite', 'posting'].includes(key)))
        throw new Error('settings has only membersCanAddChannels, membersCanInvite and posting.')
      const { membersCanAddChannels, membersCanInvite, posting = [] } = row
      if ([membersCanAddChannels, membersCanInvite].some((value) => value !== undefined && !flag(value)) || !Array.isArray(posting))
        throw new Error('settings takes true or false, and posting a list.')
      const seen = new Set<string>()
      const channels = posting.map((one: unknown) => {
        const { channel, adminsOnly, ...more } = (one ?? {}) as Record<string, unknown>
        if (Object.keys(more).length || !flag(adminsOnly) || !plan.channels.some((c) => c.key === channel)) throw new Error('posting names a channel of this plan and adminsOnly, true or false.')
        if (seen.has(channel as string)) throw new Error(`posting names ${String(channel)} twice.`)
        seen.add(channel as string)
        if (adminsOnly && plan.bots.some((bot) => bot.channel === channel)) throw new Error(`A bot of this plan answers in ${String(channel)}, and none can where only admins write.`)
        return { channel: channel as SetupKey, adminsOnly }
      })
      return { ...(flag(membersCanAddChannels) ? { membersCanAddChannels } : {}), ...(flag(membersCanInvite) ? { membersCanInvite } : {}), posting: channels }
    },
    lines: ({ membersCanAddChannels, membersCanInvite, posting }, names) => [
      ...(membersCanAddChannels === undefined ? [] : [membersCanAddChannels ? { text: 'Members can make channels.', grants: true as const } : { text: 'Only the owner and admins can make channels.' }]),
      ...(membersCanInvite === undefined ? [] : [membersCanInvite ? { text: 'Members can invite people.', grants: true as const } : { text: 'Only the owner and admins can invite people.' }]),
      ...posting.map(({ channel, adminsOnly }) => adminsOnly ? { text: `Only the owner and admins can write in #${names.channel(channel)}.` } : { text: `Everyone in #${names.channel(channel)} can write there.`, grants: true as const })
    ],
    steps: (part, names) => [
      ...(part.membersCanAddChannels === undefined && part.membersCanInvite === undefined ? [] : [{
        id: 'permissions', text: 'Set what members can do',
        run: (at: SetupStepRun) => settle(at, async (revision, opId) => {
          const info = await groups.call('groups.info', { groupId: at.groupId })
          const want = { membersCanAddChannels: part.membersCanAddChannels ?? info.membersCanAddChannels, membersCanInvite: part.membersCanInvite ?? info.membersCanInvite }
          if (want.membersCanAddChannels === info.membersCanAddChannels && want.membersCanInvite === info.membersCanInvite) return undefined
          return () => groups.call('groups.permissions', { groupId: at.groupId, opId, expectedRevision: revision, ...want }, at.signal, false, { still: at.still })
        })
      }]),
      ...part.posting.map(({ channel, adminsOnly }) => ({
        id: `posting:${channel}`, text: `Set who writes in #${names.channel(channel)}`,
        run: (at: SetupStepRun) => settle(at, async (revision, opId) => {
          const channelId = at.channelId(channel)
          if ((await groups.call('groups.channels.info', { groupId: at.groupId, channelId })).adminsOnly === adminsOnly) return undefined
          return () => groups.call('groups.channels.posting', { groupId: at.groupId, channelId, opId, expectedRevision: revision, adminsOnly }, at.signal, false, { still: at.still })
        })
      }))
    ]
  }
}
