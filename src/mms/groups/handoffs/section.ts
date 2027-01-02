import { isSetupKey, type SetupKey } from '../../../shared/groupSetup'
import type { GroupSetupSection } from '../setup/section'
import { HANDOFFS_ON, type ChannelHandoffs } from './ChannelHandoffs'

const MOST_ROUTES = 100

/** With the channel of each bot, which the plan has elsewhere. */
type End = { bot: SetupKey; channel: SetupKey }
export type CheckedHandoffs = { routes: { from: End; to: End }[] }

/** The part of a Group setup that lets bots give work to bots in other channels. */
export function createHandoffsSection(deps: { handoffs(): Pick<ChannelHandoffs, 'allow'>; on?: boolean }): GroupSetupSection<CheckedHandoffs> {
  return {
    id: 'handoffs',
    title: 'Work between channels',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['routes'],
      properties: {
        routes: {
          type: 'array',
          minItems: 1,
          maxItems: MOST_ROUTES,
          description: 'Which bot may give work to which bot in another channel. The result always comes back by itself, so it needs no route.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['from', 'to'],
            properties: { from: { type: 'string', description: 'The key of a bot of this plan.' }, to: { type: 'string', description: 'The key of a bot of this plan in another channel.' } }
          }
        }
      }
    },
    read(part, plan) {
      if (!(deps.on ?? HANDOFFS_ON)) throw new Error('Work between channels is not available yet. Leave it out.')
      const given = part as { routes?: unknown } | null
      if (!given || typeof given !== 'object' || Object.keys(given).some((key) => key !== 'routes') || !Array.isArray(given.routes) ||
          !given.routes.length || given.routes.length > MOST_ROUTES) throw new Error(`handoffs needs "routes", a list of 1 to ${MOST_ROUTES}.`)
      const seen = new Set<string>()
      const endOf = (key: unknown): End => {
        const bot = isSetupKey(key) ? plan.bots.find((one) => one.key === key) : undefined
        if (!bot) throw new Error(`handoffs names ${JSON.stringify(key)}, which is no bot of this plan.`)
        return { bot: bot.key, channel: bot.channel }
      }
      const routes = given.routes.map((route: unknown) => {
        const { from: giver, to: taker, ...more } = (route ?? {}) as Record<string, unknown>
        if (Object.keys(more).length) throw new Error('A route of handoffs has only "from" and "to".')
        const from = endOf(giver)
        const to = endOf(taker)
        if (from.channel === to.channel) throw new Error(`${from.bot} and ${to.bot} are in the same channel, where bots ask each other by their tag. A handoff goes to another channel.`)
        const both = `${from.bot} ${to.bot}`
        if (seen.has(both)) throw new Error(`handoffs has the route from ${from.bot} to ${to.bot} twice.`)
        seen.add(both)
        return { from, to }
      })
      return { routes }
    },
    lines: ({ routes }, names) => routes.map(({ from, to }) => ({
      text: `${names.bot(from.bot)} can give work to ${names.bot(to.bot)}, posted under your name. Everyone in #${names.channel(to.channel)} reads the work, and everyone in #${names.channel(from.channel)} reads the result. It is written only from what everyone in #${names.channel(to.channel)} can read already.`,
      grants: true as const
    })),
    steps: ({ routes }, names) => routes.map(({ from, to }) => ({
      id: `route:${from.bot}:${to.bot}`,
      text: `Let ${names.bot(from.bot)} give work to ${names.bot(to.bot)}`,
      async run(at) {
        const seat = ({ bot, channel }: End) => ({ botId: at.botId(bot), channelId: at.channelId(channel) })
        const { account, groupId, memberId, opId, signal } = at
        await deps.handoffs().allow({ account, groupId, memberId, opId }, { from: seat(from), to: seat(to) }, () => !signal.aborted && at.still())
      }
    }))
  }
}
