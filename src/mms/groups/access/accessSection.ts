import { createHash } from 'node:crypto'
import type { AccessPerson, SetupAccess, SetupChannelPeople, SetupChannelReads } from '../../../shared/groupAccess'
import { isSetupKey, type GroupSetupPlan, type SetupKey } from '../../../shared/groupSetup'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { refusal } from '../bots/responderWire'
import type { GroupCreators } from '../creator/GroupCreators'
import type { GroupService } from '../GroupService'
import { NOT_NOW, type GroupSetupSection, type SetupStepRun } from '../setup/section'
import { mustBe, type ChannelReads } from './ChannelReads'

export interface ChannelAccessSectionDeps {
  groups: Pick<GroupService, 'call'>
  reads: Pick<ChannelReads, 'approve' | 'carriedOut'>
  creators: Pick<GroupCreators, 'made' | 'giveReads' | 'carriedOut'>
}

const TRIES = 3
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code

const person = {
  type: 'object',
  additionalProperties: false,
  required: ['memberId', 'name'],
  properties: {
    memberId: { type: 'string', pattern: '^[a-f0-9]{32}$' },
    name: { type: 'string', maxLength: 120, description: 'Exactly as the Group shows it. The owner reads this name.' }
  }
} as const

const schema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    people: {
      type: 'array',
      description: 'People of an existing Group who get access to a channel. The owner is in every channel already.',
      items: { ...person, required: ['channel', ...person.required], properties: { channel: { type: 'string' }, ...person.properties } }
    },
    everyChannel: {
      const: true,
      description: 'Only for you, and only if you made this Group for your owner: you read every channel your owner can read there, when they ask you something themselves. Leave it out if you read them already.'
    },
    reads: {
      type: 'array',
      description: 'Bots that read other channels than their own, one entry for each bot.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['bot', 'channels'],
        properties: {
          bot: { type: 'string', description: 'The key of a bot of this plan.' },
          channels: {
            description: 'Keys of channels, or "all" for every other channel of this plan.',
            anyOf: [{ const: 'all' }, { type: 'array', minItems: 1, items: { type: 'string' } }]
          },
          also: { type: 'array', description: 'People in the bot’s own channel who can’t read those channels, and may learn of them through it.', items: person }
        }
      }
    }
  }
}

const fail = (why: string): never => {
  throw new Error(why)
}
function object(value: unknown, what: string, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(`${what} must be an object.`)
  const unknown = Object.keys(value).find((key) => !keys.includes(key))
  if (unknown !== undefined) fail(`${what} has an unknown field "${unknown}".`)
  return value as Record<string, unknown>
}
const list = (value: unknown, what: string): unknown[] => value === undefined ? [] : Array.isArray(value) ? value : fail(`${what} must be a list.`)

/** The owner reads this name on the card: nothing in it may be hidden, turn the line around or break it. A joiner inside an emoji stays. */
function readPerson({ memberId, name }: Record<string, unknown>, what: string): AccessPerson {
  if (typeof memberId !== 'string' || !/^[a-f0-9]{32}$/.test(memberId)) return fail(`${what} needs the memberId of someone in the Group.`)
  if (typeof name !== 'string' || !name.trim() || [...name].length > 120 || /[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/u.test(name.replace(/\u200d/g, ''))) return fail(`${what} needs a name, exactly as the Group shows it.`)
  return { memberId, name }
}
function once<T>(rows: T[], key: (row: T) => string, what: string): T[] {
  if (new Set(rows.map(key)).size !== rows.length) fail(`${what} names the same one twice.`)
  return rows
}

function read(part: unknown, plan: Pick<GroupSetupPlan, 'group' | 'channels' | 'bots'>): SetupAccess {
  const given = object(part, 'access', ['people', 'reads', 'everyChannel'])
  if (given.everyChannel !== undefined && given.everyChannel !== true) fail('access.everyChannel is true or left out.')
  const channels = new Map(plan.channels.map((one) => [one.key, one]))
  const channelOf = (key: unknown, what: string): SetupKey =>
    isSetupKey(key) && channels.has(key) ? key : fail(`${what} names a channel that is not in this plan: ${JSON.stringify(key)}.`)

  const people = once(list(given.people, 'access.people').map((row): SetupChannelPeople => {
    const { channel, ...rest } = object(row, 'Each of access.people', ['channel', 'memberId', 'name'])
    return { channel: channelOf(channel, 'access.people'), ...readPerson(rest, 'Each of access.people') }
  }), (row) => row.channel + row.memberId, 'access.people')
  const reads = once(list(given.reads, 'access.reads').map((row): SetupChannelReads => {
    const { bot: key, channels: named, also } = object(row, 'Each of access.reads', ['bot', 'channels', 'also'])
    const bot = plan.bots.find((one) => one.key === key) ?? fail(`access.reads names a bot that is not in this plan: ${JSON.stringify(key)}.`)
    // Written out here, so that the card names each one: it is never every channel there will be.
    const which = named === 'all' ? plan.channels.map((one) => one.key).filter((one) => one !== bot.channel)
      : once(list(named, 'channels').map((one) => channelOf(one, 'access.reads')), (one) => one, 'access.reads')
    if (!which.length) fail(`access.reads gives ${bot.key} no channel to read.`)
    if (which.includes(bot.channel)) fail(`${bot.key} reads its own channel already. Leave it out of access.reads.`)
    const informed = once(list(also, 'also').map((one) => readPerson(object(one, 'Each of also', ['memberId', 'name']), 'Each of also')), (one) => one.memberId, 'also')
    // Only the owner is in a new channel but for the people of this plan, so what is missing is known already.
    for (const { channel, memberId, name } of people) {
      if (channel !== bot.channel || informed.some((one) => one.memberId === memberId)) continue
      const closed = which.find((one) => !channels.get(one)!.channelId && !people.some((other) => other.channel === one && other.memberId === memberId))
      if (closed) fail(`${name} would read in ${bot.channel} what ${bot.key} learns in ${closed}. Add them to ${closed} in access.people, or to also.`)
    }
    return { bot: bot.key, own: bot.channel, channels: which, also: informed }
  }), (row) => row.bot, 'access.reads')
  if ('name' in plan.group && (people.length || reads.some((row) => row.also.length))) fail('A new Group has nobody but its owner yet. Leave out access.people and also.')
  if ('name' in plan.group && given.everyChannel) fail('Whether you can read every channel is only known once the Group is there. Leave out everyChannel, and propose it then.')
  return { people, reads, ...(given.everyChannel ? { everyChannel: true as const } : {}) }
}

/** The step that gives `everyChannel`. */
const EVERY = 'every-channel'
const and = (names: string[]) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

/** Who reads each channel of a setup, and which bots read other channels than their own. */
export function createChannelAccessSection(deps: ChannelAccessSectionDeps): GroupSetupSection<SetupAccess> {
  const section: GroupSetupSection<SetupAccess> = {
    id: 'access',
    title: 'Who can read what',
    schema,
    read,
    async refusal({ everyChannel }, { groupId, mousseBotId }, done) {
      if (!everyChannel || done.has(EVERY)) return undefined
      const proof = await deps.creators.made(groupId, mousseBotId)
      if (!proof?.still()) return 'Only the bot that made this Group for its owner, and still has their say there, can read every channel. Leave out everyChannel.'
      // Also at the yes: another card can have given it meanwhile.
      return proof.reads ? 'You read every channel of this Group already. Leave out everyChannel.' : undefined
    },
    lines({ people, reads, everyChannel }, names) {
      const those = (channels: SetupKey[]) => and(channels.map((key) => `#${names.channel(key)}`))
      return [
        ...people.map(({ channel, name }) => ({ text: `${name} can read #${names.channel(channel)}, with everything written there before.`, grants: true as const })),
        ...reads.flatMap(({ bot, own, channels, also }) => [
          { text: `${names.bot(bot)} can read ${those(channels)}, and use what it reads in its answers in #${names.channel(own)}.`, grants: true as const },
          ...also.map(({ name }) => ({ text: `${name} can learn what is in ${those(channels)} through ${names.bot(bot)}, without access to it.`, grants: true as const })),
          { text: `Answers for which ${names.bot(bot)} gets other channels’ messages use none of your connected tools and skills. People who join #${names.channel(own)} later can read those answers.` }
        ]),
        ...(everyChannel ? [
          { text: 'The bot that proposes this made the Group for you. When you ask it something there, it reads every channel you can read, also later ones, and decides what it tells in its own channel. That can be something from a channel that people there can’t read. It doesn’t ask you each time.', grants: true as const },
          { text: 'Your other bots get none of this. You can end it in Group settings.' }
        ] : [])
      ]
    },
    steps({ people, reads, everyChannel }, names) {
      const channels = [...new Set(people.map((one) => one.channel))]
      return [
        ...channels.map((channel) => ({
          id: `people:${channel}`,
          text: `Give people access to #${names.channel(channel)}`,
          run: (at: SetupStepRun) => admit(deps.groups, at, at.channelId(channel), people.filter((one) => one.channel === channel))
        })),
        ...reads.map(({ bot, own, channels: which, also }) => ({
          id: `reads:${bot}`,
          text: `Let ${names.bot(bot)} read other channels`,
          run: (at: SetupStepRun) => deps.reads.approve({
            account: at.account, groupId: at.groupId, memberId: at.memberId, botId: at.botId(bot), channelId: at.channelId(own),
            channelIds: which.map((key) => at.channelId(key)), also, opId: at.opId
          }, () => at.still() && !at.signal.aborted)
        })),
        ...(everyChannel ? [{
          id: EVERY,
          text: 'Let the bot that made this Group read every channel',
          run: ({ account, groupId, mousseBotId, opId, signal, still }: SetupStepRun) => deps.creators.giveReads({ account, groupId, mousseBotId, opId }, () => still() && !signal.aborted)
        }] : [])
      ]
    },
    carriedOut: ({ account, groupId, opId }) => deps.reads.carriedOut(account, groupId, opId) || deps.creators.carriedOut(account, groupId, opId),
    asleep: ({ reads, everyChannel }, names, now, done) => now.reads ? [] : [
      ...reads.filter(({ bot }) => done.has(`reads:${bot}`)).map(({ bot }) => ({
        text: `${names.bot(bot)} doesn’t read other channels right now. ${NOT_NOW} Channel info shows what you allowed, and Stop ends it.`
      })),
      ...(everyChannel && done.has(EVERY) ? [{ text: `The bot that made this Group doesn’t read other channels right now. ${NOT_NOW}` }] : [])
    ],
    offering({ reads }, fresh, done = new Set()) {
      if (reads) return section
      const { reads: _, everyChannel: __, ...properties } = schema.properties
      const given = ({ bot }: SetupChannelReads) => done.has(`reads:${bot}`)
      const possible = (part: SetupAccess): SetupAccess => ({ people: part.people, reads: part.reads.filter(given), ...(part.everyChannel && done.has(EVERY) ? { everyChannel: true as const } : {}) })
      return {
        ...section,
        schema: { ...schema, properties },
        read(part, plan) {
          const all = read(part, plan)
          if (fresh && (all.reads.length || all.everyChannel)) fail('Bots can’t read other channels here yet. Leave out reads and everyChannel.')
          return all
        },
        // What is left out needs nobody's leave.
        refusal: (part, at, done) => section.refusal!(possible(part), at, done),
        lines: (part, names) => [
          ...section.lines(possible(part), names),
          ...part.reads.filter((one) => !given(one)).map(({ bot, channels }) => ({
            text: `Left out: ${names.bot(bot)} can’t read ${and(channels.map((key) => `#${names.channel(key)}`))}. That doesn’t work with this version of Mousse or this Group’s server yet.`
          })),
          ...(part.everyChannel && !done.has(EVERY) ? [{ text: 'Left out: the bot that made this Group can’t read every channel. That doesn’t work with this version of Mousse or this Group’s server yet.' }] : [])
        ],
        steps: (part, names) => section.steps(possible(part), names)
      }
    }
  }
  return section
}

/** Adds people to a channel. The Group takes it only at the revision its members were read at, so nobody else changes. */
async function admit(groups: Pick<GroupService, 'call'>, at: SetupStepRun, channelId: string, people: AccessPerson[]): Promise<void> {
  const { groupId, opId } = at
  const guard = { still: () => at.still() && !at.signal.aborted }
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const info = await groups.call('groups.info', { groupId }, undefined, false, guard)
    const channel = await groups.call('groups.channels.info', { groupId, channelId }, undefined, false, guard)
    if (info.revision !== channel.revision) continue
    if (info.myMemberId !== at.memberId) throw refusal('access_denied')
    const missing = people.filter((one) => !channel.memberIds.includes(one.memberId))
    if (!missing.length) return
    for (const one of missing) mustBe(info, one)
    if (!channel.canManage || channel.isGeneral) throw new DomainRpcError('access_denied', `You can’t change who reads #${channel.name}.`)
    const { name, memberIds, botIds, revision } = channel
    try {
      await groups.call('groups.channels.update', {
        groupId, channelId, name, botIds, memberIds: [...memberIds, ...missing.map((one) => one.memberId)], expectedRevision: revision,
        opId: createHash('sha256').update(JSON.stringify([opId, revision])).digest('hex').slice(0, 32)
      }, undefined, false, guard)
      return
    } catch (error) {
      if (codeOf(error) !== 'stale_revision') throw error
    }
  }
  throw refusal('unavailable')
}
