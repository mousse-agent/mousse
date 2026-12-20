import { expect, it } from 'vitest'
import type { BotTelling } from '../src/shared/bots/personal/telling'

it('keeps an owner MCP review readable in its sidebar summary, card and notification after the master merges', async () => {
  // Owner MCP tools are offered and called directly; use_tool deliberately refuses their names.
  const { botFixture, createBot, start, finish } = await import('./bots/botFixture')
  const { BotMcp, callForBot } = await import('../src/mms/bots/mcp/BotMcp')
  const { getDefaultSettings } = await import('../src/shared/settings')
  const { botManifestDigest } = await import('../src/mms/bots/grants/compile')
  const f = botFixture()
  try {
    const settings = getDefaultSettings()
    settings.experimental.botAsksFirstOff = false
    f.host.settings = { get: () => settings } as never
    const descriptor = { configRevision: 'r1', toolName: 'send_email', providerName: 'mail_send_email', inputSchema: { type: 'object' }, installationId: 'mail', serverId: 'mail', serverName: 'Mail' }
    const mcp = new BotMcp({ enabled: () => true, catalog: {
      ensure: async () => undefined, listing: () => [{ ...descriptor, name: 'Mail__send_email' }],
      servers: () => [{ installationId: 'mail', serverName: 'Mail', configDigest: 'c1', tools: [descriptor] }]
    }, manager: { callTool: async () => { throw new Error('An open review must not send') } } as never })
    f.host.mcp = mcp
    await f.bots.reconcileOnStartup()
    const { botId } = await createBot(f, { reply: 'Ready' })
    const grant = f.store.activeGrant(botId)!
    f.store.approve(botId, botManifestDigest({ ...grant.manifest, mcp: [{ serverId: 'mail', tool: 'send_email', level: 'asks_first' }] }), { ...grant.manifest, mcp: [{ serverId: 'mail', tool: 'send_email', level: 'asks_first' }] })
    await f.bots.service.chatSend({ botId, text: 'Send an email', clientRequestId: 'owner-mail' })
    const chat = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const talk = await start(f, chat.id)
    const { workId } = await f.bots.tools.work.start(botId, chat.id, { title: 'Mail', brief: 'Send the email', key: 'send-mail' })
    await finish(f, talk.payload)
    const work = await start(f, workId)
    await callForBot({ bot: work.prepared.authority, mcp, name: 'Mail__send_email', args: { to: 'private@example.test', body: 'Private content' }, toolCallId: 'send-one', signal: new AbortController().signal })
    const message = f.bots.service.chatList(botId).messages.find(message => message.action)!
    expect(message.action).toMatchObject({ title: 'Send email', serverName: 'Mail', status: 'open' })
    const summary = f.bots.service.list().bots.find(bot => bot.id === botId)!
    expect(summary).toMatchObject({ state: 'needs_you', needsOwner: true })
    expect(summary.stateText).toBe('Waiting for you: Send email · Mail')
    const tellings: BotTelling[] = []
    f.bots.events.on('tell', telling => tellings.push(telling))
    f.bots.setTellingWindows(1)
    await f.bots.deliverDueReminders()
    const banner = tellings.find(telling => telling.rows.some(row => row.messageId === message.id))
    expect(banner).toMatchObject({ title: expect.stringContaining(summary.name), body: 'Wants to send email', kind: 'question' })
    for (const internal of ['send_email', 'mail_send_email', 'Mail__', 'private@example.test', 'Private content']) expect(`${summary.stateText}\n${banner?.title}\n${banner?.body}`).not.toContain(internal)
  } finally { f.close() }
})
