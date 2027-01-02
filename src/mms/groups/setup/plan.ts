import { createHash } from 'node:crypto'
import { isSetupKey, type SetupKey, type GroupSetupPlan, type SetupBot, type SetupChannel, type SetupLines } from '../../../shared/groupSetup'
import { canonicalJson } from '../../integrations/revision'
import type { GroupSetupSection, SectionStep, SetupNames } from './section'

/** What is wrong with a proposed plan, in words the bot that wrote it can act on. */
export class SetupPlanError extends Error {}

const fail = (why: string): never => {
  throw new SetupPlanError(why)
}
const ID = /^[a-f0-9]{32}$/
const MOUSSE_BOT = /^[A-Za-z0-9_:.-]{1,128}$/
/** Far above any real plan: a card longer than this could not be read by anybody. */
const MAX_PLAN = 256 * 1024
const ABOUT = 2000

function fields(value: unknown, where: string, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(`${where} must be an object.`)
  const row = value as Record<string, unknown>
  for (const key of Object.keys(row)) if (!required.includes(key) && !optional.includes(key)) fail(`${where} has no field "${key.slice(0, 40)}".`)
  for (const key of required) if (row[key] === undefined) fail(`${where} needs "${key}".`)
  return row
}

/** As the Group keeps names, and without marks that could make one look like another or turn the card's lines around. */
function nameOf(value: unknown, where: string): string {
  if (typeof value !== 'string') return fail(`${where} must be text.`)
  const name = value.normalize().trim()
  if (!name || [...name].length > 80) return fail(`${where} must have 1 to 80 characters.`)
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(name)) return fail(`${where} must be one line of ordinary characters.`)
  return name
}

/** Lines of text with no mark that is not shown, or that could turn the card's words around. A joiner inside an emoji stays. */
export const isPlainText = (text: string) => !/[\p{Cs}\p{Cn}\p{Co}\p{Cf}]|[^\P{Cc}\n]/u.test(text.replace(/\u200d/g, ''))

function rows(value: unknown, where: string): unknown[] {
  return Array.isArray(value) ? value : fail(`${where} must be a list.`)
}

function unique<T>(items: T[], key: (item: T) => string | undefined, what: string) {
  const seen = new Set<string>()
  for (const item of items) {
    const value = key(item)
    if (value === undefined) continue
    if (seen.has(value)) fail(`${what} "${value}" is there twice.`)
    seen.add(value)
  }
}

/** The plan with nothing in it that the owner's card would not show. */
export function readPlan(value: unknown, sections: readonly GroupSetupSection[]): GroupSetupPlan {
  if ((JSON.stringify(value) ?? '').length > MAX_PLAN) return fail('This plan is too long for one card. Split it.')
  const row = fields(value, 'The plan', ['group', 'channels', 'bots'], ['sections'])
  const place = fields(row.group, 'group', [], ['groupId', 'name'])
  if ((place.groupId === undefined) === (place.name === undefined)) return fail('group is either { "name" } for a new Group or { "groupId" } for one that exists.')
  const group = place.groupId !== undefined
    ? { groupId: typeof place.groupId === 'string' && ID.test(place.groupId) ? place.groupId : fail('group.groupId is not a Group ID from group_setup_read.') }
    : { name: nameOf(place.name, 'group.name') }

  const channels = rows(row.channels, 'channels').map((item, at): SetupChannel => {
    const where = `channels[${at}]`
    const { key, name, channelId, general } = fields(item, where, ['key', 'name'], ['channelId', 'general'])
    if (!isSetupKey(key)) return fail(`${where}.key must be lower case letters, digits and dashes.`)
    if (general !== undefined && general !== true) return fail(`${where}.general is true or left out.`)
    if (channelId !== undefined && (general || !('groupId' in group) || typeof channelId !== 'string' || !ID.test(channelId)))
      return fail(`${where}.channelId is only for a channel of the Group in group.groupId, from group_setup_read.`)
    return { key, name: nameOf(name, `${where}.name`), ...(channelId ? { channelId: channelId as string } : {}), ...(general ? { general: true } : {}) }
  })
  if (!channels.length) fail('channels needs at least one channel.')
  unique(channels, (c) => c.key, 'The channel key')
  unique(channels, (c) => c.name.toLowerCase(), 'The channel name')
  unique(channels, (c) => c.channelId, 'The channel')
  if (channels.filter((c) => c.general).length > 1) fail('Only one channel can be general.')

  const bots = rows(row.bots, 'bots').map((item, at): SetupBot => {
    const where = `bots[${at}]`
    const { key, mousseBotId, make, channel, about, askedBy } = fields(item, where, ['key', 'channel', 'about'], ['mousseBotId', 'make', 'askedBy'])
    if ((mousseBotId === undefined) === (make === undefined)) return fail(`${where} is either { "mousseBotId" } for a bot your owner has, or { "make" } for a new one of this Group alone.`)
    if (!isSetupKey(key)) return fail(`${where}.key must be lower case letters, digits and dashes.`)
    if (mousseBotId !== undefined && (typeof mousseBotId !== 'string' || !MOUSSE_BOT.test(mousseBotId))) return fail(`${where}.mousseBotId is not a bot ID from group_setup_read.`)
    if (!channels.some((c) => c.key === channel)) return fail(`${where}.channel must be the key of a channel in this plan.`)
    if (typeof about !== 'string' || about.length > ABOUT || !isPlainText(about))
      return fail(`${where}.about must be plain text of at most ${ABOUT} characters.`)
    if (askedBy !== undefined && askedBy !== 'owner' && askedBy !== 'everyone') return fail(`${where}.askedBy is "owner" or "everyone".`)
    let made: SetupBot['make']
    if (make !== undefined) {
      const { name, instanceId, model } = fields(make, `${where}.make`, ['name', 'instanceId', 'model'])
      if (typeof instanceId !== 'string' || typeof model !== 'string' || !instanceId || !model) return fail(`${where}.make needs an instanceId and a model from group_setup_read.`)
      made = { name: nameOf(name, `${where}.make.name`), instanceId, model }
    }
    return { key, ...(made ? { make: made } : { mousseBotId: mousseBotId as string }), channel: channel as string, about: about.trim(), askedBy: askedBy ?? 'owner' }
  })
  unique(bots, (b) => b.key, 'The bot key')
  // A personal bot is in a Group once, and answers in one channel of it.
  unique(bots, (b) => b.mousseBotId, 'The bot')
  unique(bots, (b) => b.make?.name.toLowerCase(), 'The new bot')

  const parts: Record<string, unknown> = {}
  const base = { group, channels, bots }
  const given = row.sections === undefined ? {} : fields(row.sections, 'sections', [], sections.map((s) => s.id))
  for (const section of sections) {
    if (given[section.id] === undefined) continue
    try {
      parts[section.id] = section.read(given[section.id], base)
    } catch (error) {
      if (error instanceof SetupPlanError) throw error
      fail(`sections.${section.id}: ${error instanceof Error ? error.message : 'it could not be read.'}`)
    }
  }
  return { version: 1, ...base, sections: parts }
}

/** Everything the owner agrees to, in the order it happens. */
export const CREATOR_TITLE = 'The bot that makes this Group'
/** How a model is called for people. */
export type ModelName = (route: { instanceId: string; model: string }) => string

export function planLines(plan: GroupSetupPlan, groupName: string, names: SetupNames, sections: readonly GroupSetupSection[], there: readonly string[] = [], creator?: { key: SetupKey; reads: boolean; work: boolean }, model: ModelName = ({ model }) => model): SetupLines[] {
  const fresh = 'name' in plan.group
  const lines: SetupLines[] = [
    { title: 'Group', lines: [{ text: fresh ? `Make the Group “${groupName}” on Mousse Plus. You own it.` : `Change the Group “${groupName}”.` }] },
    {
      title: 'Channels',
      lines: plan.channels.map((c) => ({
        text: c.general ? `#${c.name}: everyone in the Group reads it.`
          : c.channelId ? `#${c.name}: is there already.`
            : `#${c.name}: new. Only you read it, unless this card says otherwise.`
      }))
    }
  ]
  if (plan.bots.length)
    lines.push({
      title: 'Bots',
      lines: plan.bots.flatMap((b) => there.includes(b.key) ? [
        // Nothing about it changes: who can ask it and what it is told are set in the Group.
        { text: `${names.bot(b.key)} is in #${names.channel(b.channel)} already, and stays as it is.` }
      ] : [
        {
          text: b.make ? `${b.make.name}: a new bot of this Group alone. It answers in #${names.channel(b.channel)} with ${model(b.make)}, on your account. ${b.askedBy === 'everyone' ? 'Everyone who reads that channel can ask it.' : 'Only you can ask it.'}`
            : `${names.bot(b.key)} joins #${names.channel(b.channel)} and answers there. ${b.askedBy === 'everyone' ? 'Everyone who reads that channel can ask it, on your model account.' : 'Only you can ask it.'}`,
          grants: true as const
        },
        ...(b.about ? [{ text: `What it is told it is for there: ${b.about}` }] : [])
      ])
    })
  if (creator) {
    const name = names.bot(creator.key)
    lines.push({
      title: CREATOR_TITLE,
      lines: [
        { text: `${name} makes this Group for you. When you ask it something there, it can propose changes to this Group. Each of them still needs your yes.`, grants: true },
        ...(creator.reads ? [{ text: `When you ask it something, it reads every channel you can read, also later ones, and decides what it tells in its own channel. That can be something from a channel that people there can’t read. It doesn’t ask you each time.`, grants: true as const }] : []),
        ...(creator.work ? [{ text: `It decides which of your bots in other channels gets work, and what it writes to them there. That can be something from a channel that people there can’t read. It doesn’t ask you each time.`, grants: true as const }] : []),
        ...(creator.reads ? [] : [{ text: 'It reads its own channel only. Before that ever changes, you are asked.' }]),
        ...(creator.work ? [] : [{ text: 'It can’t give work to your bots in other channels. Before that ever changes, you are asked.' }]),
        { text: `It gets nothing outside this Group, and your other bots get none of this. You stay in charge and can end it in Group settings.` }
      ]
    })
  }
  for (const section of sections) {
    if (plan.sections[section.id] === undefined) continue
    const own = section.lines(plan.sections[section.id], names)
    if (own.length) lines.push({ title: section.title, lines: own })
  }
  return lines
}

export const sectionSteps = (plan: GroupSetupPlan, names: SetupNames, sections: readonly GroupSetupSection[]): SectionStep[] =>
  sections.flatMap((section) =>
    plan.sections[section.id] === undefined ? []
      : section.steps(plan.sections[section.id], names).map((step) => ({ ...step, id: `${section.id}:${step.id}` })))

const sha = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')
/** What a yes covers. Another account, plan, name or line is another setup to agree to. */
export const setupDigest = (setupId: string, account: string, plan: GroupSetupPlan, lines: SetupLines[]) => sha([setupId, account, plan, lines])
/** `attempt` grows only when the Group said that the one before made nothing. */
export const setupOperation = (setupId: string, stepId: string, attempt = 0) => sha([setupId, stepId, attempt]).slice(0, 32)
