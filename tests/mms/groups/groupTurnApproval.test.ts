/**
 * A Group turn that reached a limit its owner set waits at its card: over the real bot engine and `bots.db`, the real
 * bridge and its file. Nothing goes on until the owner answers, also through restarts and new mentions; then its
 * answer is posted once. While the card is open the turn keeps the bot's one place for such turns, so new mentions wait.
 */
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { botManifestDigest } from '../../../src/mms/bots/grants/compile'
import { engineGroupTurns } from '../../../src/mms/groups/bots/engineTurns'
import { fileBridgeStore, GroupBotBridge, TurnRunning } from '../../../src/mms/groups/bots/GroupBotBridge'
import { GROUP_BOT_METHODS } from '../../../src/shared/groups'
import { osVault } from '../../fixtures/osVault'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'

// Bots answer in a Group only in a build with Groups.
vi.mock('../../../src/shared/groupsPreview', () => ({ GROUPS_PREVIEW: true }))

const hex = (c: string) => c.repeat(32)
let f: BotFixture
afterEach(() => f.close())

async function group(protects: boolean) {
  const vault = osVault({ protects })
  f = botFixture({ codec: () => vault })
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { name: 'Notes', reply: 'Hello.' })
  const { published } = f.bots.get(botId)
  const draft = f.bots.save({ ...published!, permissions: { ...published!.permissions, budget: { maxToolCalls: 1 } } })
  f.bots.publish(botId, draft.draftHash)
  f.bots.approve(botId, botManifestDigest(f.bots.get(botId).published!.permissions))
  const binding = { groupId: hex('a'), botId: hex('b'), mousseBotId: botId, allowed: [hex('e')] }
  const mentions: Array<{ cursor: string; channelId: string; messageId: string; memberId: string; sequence: string; text: string }> = []
  const posted: string[] = []
  const call = async (method: string, input: Record<string, string>) => {
    if (method === 'groups.bots.mentions') return { mentions: mentions.filter((m) => Number(m.cursor) > Number(input.after ?? 0)) }
    if (method === 'groups.channels.info') return { isGeneral: true, adminsOnly: false, botIds: [], memberIds: [] }
    if (method === 'groups.info') return { bots: [{ botId: hex('b') }], channels: [], members: [] }
    if (method === 'groups.history') return { messages: mentions.filter((m) => Number(m.sequence) < Number(input.before)) }
    if (method === 'groups.bots.reply') { posted.push(input.text!); return {} }
    throw new Error(method)
  }
  const open = () => new GroupBotBridge({ call: call as never, capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info'] }, engineGroupTurns({ engine: f.bots, store: f.store, timeoutMs: 60, replyWaitMs: 20 }), fileBridgeStore(join(f.profile, 'bridge'), {}, () => vault))
  let bridge = open()
  return {
    botId, posted,
    say: (text: string) => mentions.push({ cursor: String(mentions.length + 1), channelId: hex('c'), messageId: (0xfeed00 + mentions.length).toString(16).padStart(32, '0'), memberId: hex('e'), sequence: String(mentions.length + 1), text }),
    poll: () => bridge.poll(binding).catch((error: unknown) => { if (!(error instanceof TurnRunning)) throw error }),
    restart: async (crashed = false) => { await f.restart({ crashed }); bridge = open() },
    turns: (...status: Array<'queued' | 'running' | 'waiting_grant'>) => f.store.laneActivations(botId, 'chat', status)
  }
}

/** The first mention's turn, stopped at its limit. */
async function atItsLimit(protects: boolean) {
  const g = await group(protects)
  g.say('What is the first plan?')
  await g.poll()
  const { payload, prepared } = await start(f, g.turns('running')[0]!.id)
  expect(prepared.authority.counters.charge('toolCall')).toMatchObject({ ok: true })
  expect(prepared.authority.counters.charge('toolCall')).toMatchObject({ ok: false })
  await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
  const id = payload.activationId
  const card = () => f.store.escalations({ activationId: id }).at(-1)!
  const stillWaits = () => {
    expect(f.store.activation(id)).toMatchObject({ status: 'waiting_grant', endedAt: null })
    expect(card().status).toBe('open')
    expect(f.store.dispatches(id)).toHaveLength(1)
    expect(g.turns('running')).toEqual([])
    expect(g.posted).toEqual([])
  }
  // Through new mentions and restarts, whoever asks how often.
  stillWaits()
  g.say('And the second plan?')
  for (let n = 0; n < 2; n += 1) {
    await g.poll()
    await g.poll()
    stillWaits()
    await g.restart(n === 1)
    stillWaits()
  }
  await g.poll()
  stillWaits()
  return { ...g, id, card }
}

/** Lets every turn that runs answer, and polls until nothing more comes. */
async function goOn(g: Awaited<ReturnType<typeof group>>) {
  for (let n = 0; n < 8; n += 1) {
    await g.poll()
    await flush()
    for (const row of g.turns('running')) {
      const { payload, prepared } = await start(f, row.id, f.store.lastMainDispatch(row.id)!.n)
      await finish(f, payload, 'completed', { text: prepared.prompt.lastIndexOf('second plan') > prepared.prompt.lastIndexOf('first plan') ? 'Second.' : 'First.' })
    }
  }
}

// Without a vault its words are gone after the restart: allowed, the Group's message is asked anew; refused, it never is.
it.each([['allowed', 'with', true], ['allowed', 'without', false], ['refused', 'with', true], ['refused', 'without', false]] as const)('waits for its owner, and once that is %s, %s a vault, it is answered at most once, and then the next mention', async (answer, _vault, protects) => {
  const g = await atItsLimit(protects)
  await f.bots.respond({ escalationId: g.card().id, ...(answer === 'allowed' ? { answer: 'allow_more' as const, amount: 5 } : { answer: 'deny' as const }) })
  await flush()
  await goOn(g)
  await g.restart()
  await goOn(g)
  expect([...g.posted].sort()).toEqual(answer === 'allowed' ? ['First.', 'Second.'] : ['Second.'])
  expect(g.turns('queued', 'running', 'waiting_grant')).toEqual([])
  if (answer === 'refused') expect(f.store.activation(g.id)).toMatchObject({ status: 'blocked', endReason: 'budget_denied' })
})
