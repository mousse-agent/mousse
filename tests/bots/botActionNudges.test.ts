import { afterEach, expect, it, vi } from 'vitest'
import { BotMcp, callForBot } from '../../src/mms/bots/mcp/BotMcp'
import { getDefaultSettings } from '../../src/shared/settings'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { BOTS_DB_VERSION } from '../../src/mms/bots/store/BotStore'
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

// Builds before the needs-you slot posted a copy of a held action's card to remind the owner (`bm_<action>_n1`), which
// showed the same open action a second time. Opening a bots.db they left removes those rows once.
it('a held action an older build reminded of shows once after the upgrade: one open card, one item in the slot', async () => {
  const t = await held()
  const original = t.action.message_id
  // As such a build left it: the reminder row, the action's count, and bots.db at v24.
  f.store.run("INSERT INTO bot_messages(id, bot_id, at, author, kind, text, activation_id, reply_to) VALUES(?, ?, ?, 'bot', 'notice', 'Wants to send', ?, ?)",
    `${original}_n1`, t.botId, f.store.now(), t.action.activation_id, original)
  f.store.run('UPDATE bot_actions SET nudges = 1 WHERE id = ?', t.action.id)
  f.store.db.database.exec('ALTER TABLE bot_messages DROP COLUMN streamed_as; ALTER TABLE bot_messages DROP COLUMN quotes_json; DROP INDEX bot_messages_waiting; ALTER TABLE bot_messages DROP COLUMN waiting; DROP INDEX bot_messages_held; ALTER TABLE bot_messages DROP COLUMN held; ALTER TABLE bot_messages DROP COLUMN spoken; ALTER TABLE bot_memories DROP COLUMN secret; ALTER TABLE bot_reminders DROP COLUMN owner_began; ALTER TABLE bot_reminders DROP COLUMN webhook_rooted; ALTER TABLE bot_reminders DROP COLUMN starter; ALTER TABLE bot_reminders ADD COLUMN device_json TEXT; ALTER TABLE bot_owner_asks ADD COLUMN permission_limit TEXT; ALTER TABLE bot_owner_ask_launches ADD COLUMN device_json TEXT; ALTER TABLE bot_activations DROP COLUMN read_outside; DELETE FROM run_schema_migrations WHERE version > 24; PRAGMA user_version = 24')
  await f.restart()
  expect(f.store.db.userVersion()).toBe(BOTS_DB_VERSION)
  const chat = f.bots.service.chatList(t.botId)
  // One card in the chat, and one item for the slot, which draws from `open`.
  expect(chat.messages.filter((message) => message.action?.actionId === t.action.id).map((message) => [message.id, message.action!.status])).toEqual([[original, 'open']])
  expect(chat.open?.map((message) => message.id)).toEqual([original])
  expect(f.store.message(`${original}_n1`)).toBeUndefined()
  expect(f.store.get('SELECT nudges FROM bot_actions WHERE id = ?', t.action.id)).toEqual({ nudges: 0 })
})
