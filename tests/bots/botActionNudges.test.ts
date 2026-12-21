import { afterEach, expect, it, vi } from 'vitest'
import { BotMcp, callForBot } from '../../src/mms/bots/mcp/BotMcp'
import { getDefaultSettings } from '../../src/shared/settings'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

const HOUR = 60 * 60_000
let f: BotFixture
afterEach(() => f?.close())
async function held() {
  f = botFixture()
  const settings = getDefaultSettings()
  settings.experimental.botAsksFirstOff = false
  f.host.settings = { get: () => settings, set: () => undefined } as never
  const descriptor = { configRevision: 'revision-1', toolName: 'send', providerName: 'mail_send', inputSchema: { type: 'object', properties: {} }, installationId: 'mail', serverId: 'mail', serverName: 'Mail' }
  const server = { installationId: 'mail', serverName: 'Mail', configDigest: 'config-1', failing: false, tools: [descriptor] }
  const calls = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'delivered' }] }))
  const mcp = new BotMcp({ enabled: () => true, catalog: { ensure: async () => undefined, listing: () => [{ ...descriptor, name: 'Mail__send' }], servers: () => [server] }, manager: { callTool: calls } })
  f.host.mcp = mcp
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hello' })
  const grant = f.store.activeGrant(botId)!
  const manifest = { ...grant.manifest, mcp: [{ serverId: 'mail', tool: 'send', level: 'asks_first' as const }] }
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
  return { botId, action: f.bots.actions.forWork(workId)! }
}

// The needs-you slot shows a held action until the owner answers it (docs/plans/bot-one-person.md): nothing posts a
// reminder of it ("Wants to send…", `bm_<action>_n1`), however long it waits.
it('never posts a reminder for a held action that waits', async () => {
  const t = await held()
  f.bots.setTellingWindows(1)
  await f.bots.deliverDueReminders()
  const rows = chatOf(f, t.botId).length
  for (const hours of [1, 25, 49]) {
    f.clock.now += hours * HOUR
    await f.bots.deliverDueReminders()
  }
  expect(f.bots.actions.get(t.action.id)?.status).toBe('open')
  expect(f.store.all("SELECT id FROM bot_messages WHERE id LIKE ?", `bm_${t.action.id}_n%`)).toEqual([])
  expect(chatOf(f, t.botId)).toHaveLength(rows)
})
