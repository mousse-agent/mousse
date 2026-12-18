import { afterEach, expect, it, vi } from 'vitest'
import { BotMcp, callForBot } from '../../src/mms/bots/mcp/BotMcp'
import { getDefaultSettings } from '../../src/shared/settings'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { botFixture, createBot, finish, start, type BotFixture } from './botFixture'

const HOUR = 60 * 60_000
let f: BotFixture
afterEach(() => f?.close())
async function held(on = true) {
  f = botFixture()
  const settings = getDefaultSettings()
  settings.experimental.botAsksFirstOff = !on
  f.host.settings = { get: () => settings, set: () => undefined } as never
  const descriptor = { configRevision: 'revision-1', toolName: 'send', providerName: 'mail_send', inputSchema: { type: 'object', properties: {} }, installationId: 'mail', serverId: 'mail', serverName: 'Mail' }
  const server = { installationId: 'mail', serverName: 'Mail', configDigest: 'config-1', failing: false, tools: [descriptor] }
  const calls = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'delivered' }] }))
  const mcp = new BotMcp({ enabled: () => true, catalog: { ensure: async () => undefined, listing: () => [{ ...descriptor, name: 'Mail__send' }], servers: () => [server] }, manager: { callTool: calls } })
  f.host.mcp = mcp
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hello' })
  const grant = f.store.activeGrant(botId)!
  const manifest = { ...grant.manifest, mcp: [{ serverId: 'mail', tool: 'send', ...(on ? { level: 'asks_first' as const } : {}) }] }
  f.store.approve(botId, botManifestDigest(manifest), manifest)
  await f.bots.service.chatSend({ botId, text: 'Send the email', clientRequestId: 'owner' })
  const chat = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const talk = await start(f, chat.id)
  const { workId } = await f.bots.tools.work.start(botId, chat.id, { title: 'Email', brief: 'Send email', key: 'email' })
  await finish(f, talk.payload)
  const work = await start(f, workId)
  f.bots.markRead(botId, f.bots.service.chatList(botId).messages.at(-1)!.seq)
  await callForBot({ bot: work.prepared.authority, mcp, name: 'Mail__send', args: { to: 'private@example.test', body: 'Private body' }, toolCallId: 'send-call', signal: new AbortController().signal })
  await finish(f, work.payload)
  const action = f.bots.actions.forWork(workId)
  const nudges = () => f.store.all("SELECT * FROM bot_messages WHERE id IN (?, ?) ORDER BY seq", `bm_${action?.id}_n1`, `bm_${action?.id}_n2`)
  return { botId, workId, action: action!, nudges, calls }
}
async function tellOriginal() { f.bots.setTellingWindows(1); await f.bots.deliverDueReminders() }

// The same stored card is the only authority: acceptance, settlement, withdrawal and Forget all stop follow-up.
it.each(['approved', 'running', 'done', 'failed', 'uncertain', 'declined', 'expired', 'withdrawn', 'forgotten'] as const)('does not nudge %s cards', async status => {
  const t = await held()
  await tellOriginal()
  if (status === 'forgotten') f.bots.actions.forgetText(t.botId, t.action.id)
  else f.store.run('UPDATE bot_actions SET exec_args = NULL, status = ? WHERE id = ?', status, t.action.id)
  f.clock.now += HOUR
  await f.bots.deliverDueReminders()
  expect(t.nudges()).toHaveLength(0)
})
