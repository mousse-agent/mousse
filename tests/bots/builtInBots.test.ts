import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import { botMessageKey } from '../../src/shared/bots/personal/botMessages'
import { botKindOf } from '../../src/shared/bots/personal/look'
import type { BotDeviceAccess } from '../../src/shared/bots/personal/deviceAccess'
import { newId } from '../../src/shared/net'
import { ownedTemp } from '../support/tmp'

afterEach(() => vi.restoreAllMocks())

function fixture() {
  const temp = ownedTemp('mousse-built-in-')
  const home = temp.path
  const profileId = randomUUID()
  const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
  temp.defer(() => auth.stop())
  return {
    home,
    close: () => temp.close(),
    open() {
      const domains = new DomainHandlerRegistry()
      const profile = new MmsProfileServices(
        MousseConfigStore.load(home),
        { homeDir: home, repoRoot: home, headless: true, requireOwnership: false },
        null,
        home,
        { providerAuth: auth, domains, installationHome: home, profileId, allowLegacyProjectData: false }
      )
      temp.defer(() => profile.stop())
      const engine = profile.personalBots!
      registerPersonalBotMethods(domains, () => engine.service)
      const context = { connection: { id: 'local', binding: { profileId, epoch: 1 }, capabilities: new Set<string>() } } as unknown as HandlerContext
      return { profile, engine, call: (method: string, params: object) => domains.dispatch(context, method, params) }
    }
  }
}

it('turning on the pill adds one Voice bot in Chats without a greeting, model call or grant', async () => {
  const f = fixture()
  try {
    const naming = vi.spyOn(BotEngine.prototype, 'oneShotFor')
    const greeting = vi.spyOn(BotEngine.prototype, 'enqueueChat')
    const { profile, engine, call } = f.open()
    await expect(call('bots.personal.list', {})).resolves.toEqual({ bots: [] })
    profile.settings.set({ pill: { enabled: true } })
    const [bot] = engine.service.list().bots
    await expect(call('bots.personal.list', {})).resolves.toMatchObject({
      bots: [{ id: bot.id, builtIn: 'mousse', name: 'Voice bot', look: { kind: 'mousse' } }]
    })
    expect(engine.service.list().bots).toHaveLength(1)
    expect(engine.service.chatList(bot.id).messages).toEqual([])
    expect(naming).not.toHaveBeenCalled()
    expect(greeting).not.toHaveBeenCalled()
    expect(engine.get(bot.id).summary.grant).toBeNull()
    await expect(engine.service.modelGet(bot.id)).resolves.toMatchObject({
      slots: { talk: null, light: null, medium: null, hard: null }
    })
    expect(profile.threads.getThread(bot.homeThreadId!)?.botOwned).toBe(true)

    // A wake or a message from another bot uses the same queue but cannot approve this grant.
    for (const key of ['wake:early', botMessageKey('bot-sender', 'early')]) {
      expect(engine.queueChatInTx(bot.id, key, 'Background input', randomUUID())?.code).toBe('bot_approval_required')
    }
    expect(engine.get(bot.id).summary.grant).toBeNull()
    await expect(call('bots.chat.send', { botId: bot.id, text: 'What can you help with?', clientRequestId: 'owner-first' }))
      .resolves.toMatchObject({ message: { author: 'owner' } })
    expect(engine.get(bot.id).summary.grant?.digest).toBeTruthy()
    await expect(call('bots.delete', { botId: bot.id })).rejects.toMatchObject({ code: 'bot_built_in' })
    expect(engine.service.summary(bot.id).builtIn).toBe('mousse')
  } finally {
    await f.close()
  }
}, 60_000)

it('keeps a renamed built-in bot across toggles and restart', async () => {
  const f = fixture()
  try {
    new SettingsStore(MousseConfigStore.load(f.home)).set({ pill: { enabled: true } })
    const first = f.open()
    const [bot] = first.engine.service.list().bots
    expect(bot).toMatchObject({ builtIn: 'mousse', name: 'Voice bot' })
    first.engine.service.update(bot.id, { name: 'Ask me', description: 'Help with recipes', look: { kind: 'mouse', colour: 'teal', accessory: 'cap' } })
    first.engine.service.pause(bot.id)
    first.profile.settings.set({ pill: { enabled: false } })
    first.profile.settings.set({ pill: { enabled: true } })
    expect(first.engine.botIds()).toEqual([bot.id])
    await first.profile.stop()
    const { engine } = f.open()
    expect(engine.service.list().bots).toMatchObject([
      { id: bot.id, builtIn: 'mousse', name: 'Ask me', description: 'Help with recipes', look: { colour: 'teal', accessory: 'cap' }, state: 'paused' }
    ])
    expect(botKindOf(engine.service.summary(bot.id).look)).toBe('mouse')
    expect(engine.get(bot.id).summary.grant).toBeNull()
    expect(engine.service.chatList(bot.id).messages).toEqual([])
  } finally {
    await f.close()
  }
}, 60_000)

it('names a default bot made as Mousse Voice bot on open, keeping its chat and settings', async () => {
  const f = fixture()
  try {
    new SettingsStore(MousseConfigStore.load(f.home)).set({ pill: { enabled: true } })
    const first = f.open()
    const [bot] = first.engine.service.list().bots
    // A profile from before Voice bot: the default bot was made as Mousse.
    first.engine.service.update(bot.id, { name: 'Mousse', look: { kind: 'mousse', colour: 'teal', accessory: 'cap' } })
    first.engine.service.pause(bot.id)
    await first.profile.stop()
    const { engine } = f.open()
    expect(engine.service.list().bots).toMatchObject([
      { id: bot.id, builtIn: 'mousse', name: 'Voice bot', look: { colour: 'teal', accessory: 'cap' }, state: 'paused', homeThreadId: bot.homeThreadId }
    ])
  } finally {
    await f.close()
  }
}, 60_000)

it('keeps Voice bot on this computer when the first device snapshot sees the new bot', async () => {
  const f = fixture()
  try {
    // With a network database, the legacy snapshot waits for the linked device list.
    const net = join(f.home, 'net')
    mkdirSync(net)
    writeFileSync(join(net, 'net.db'), '')
    const { profile, engine } = f.open()
    const access = profile.botDeviceAccess
    expect(access.needsSnapshot()).toBe(true)
    const create = engine.createBot.bind(engine)
    const phone = newId('node')
    let reachAtSnapshot: BotDeviceAccess | undefined
    vi.spyOn(engine, 'createBot').mockImplementation((...args) => {
      create(...args)
      // Run the real snapshot as soon as the registry contains the bot. A later Reach write
      // could hide a wrong choice, so capture what the snapshot granted right here.
      profile.snapshotBotDevices(() => [phone])
      reachAtSnapshot = access.get(args[0].id).access
    })
    profile.settings.set({ pill: { enabled: true } })
    const [bot] = engine.service.list().bots
    expect(reachAtSnapshot).toEqual({ mode: 'this_computer' })
    expect(access.needsSnapshot()).toBe(false)
    expect(access.saved(bot.id)).toBe(true)
    expect(access.get(bot.id).access).toEqual({ mode: 'this_computer' })
  } finally {
    await f.close()
  }
}, 60_000)
