import { afterEach, describe, expect, it } from 'vitest'
import { botSetting, type SettingChanged } from '../../src/shared/bots/personal/mousseSettings'
import type { BotSettingsUndo } from '../../src/shared/bots/personal/cards'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { validateRemoteBotParams } from '../../src/mms/bridge/remote/RemoteBots'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

/**
 * Mousse's line in a bot's chat about settings the bot changed (`BotSettingsCard`), and the owner's Undo on it. What a
 * change saves and what Undo writes: tests/run/botSettingsTools.test.ts. The line as drawn: tests/renderer/botCards.test.ts.
 *
 * Inputs:
 * - The turn that changed them: a chat turn, before its reply; work.
 * - Who presses Undo: a window, the command line, another device with its router's mark and without.
 * - One setting, several; a value with a name of its own (a model's account, a bot).
 * - Undo: once, twice, one or all changed since, one Settings refuses, another bot's line, a message with no such line, with no settings to write.
 */

let f: BotFixture
afterEach(() => f?.close())

const changed = (id: string, from: unknown, to: unknown): SettingChanged => ({ setting: botSetting(id) as SettingChanged['setting'], from, to })
const SPEED = changed('appearance.animationSpeed', 'normal', 'fast')

async function setup() {
  f = botFixture()
  // Two accounts of one provider: only the name Settings shows tells them apart.
  f.host.providerLabel = () => 'Claude'
  f.host.entryLabel = (id: string) => ({ claude: 'Claude Code', claude_2: 'Studio' })[id]
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hello', name: 'Alpha' })
  const says = async () => {
    await f.bots.service.chatSend({ botId, text: 'Make it faster.', clientRequestId: 'm1' })
    await flush()
    return start(f, f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey.startsWith('chat:'))!.id)
  }
  const put: BotSettingsUndo[] = []
  /** The settings Undo finds changed since. */
  const since: string[] = []
  f.bots.service.setSettingsUndo((undo) => (put.push(undo), since))
  const change = (activationId: string, all: SettingChanged[] = [SPEED]) => f.bots.tools.settingsChanged!(activationId, all, Object.fromEntries(all.map(({ setting, from, to }) => [setting.id, { from, to }])))
  const line = () => chatOf(f, botId).filter((message) => message.id.startsWith('bm_settings_')).at(-1)!
  return { botId, says, put, since, change, line }
}

describe('Mousse\'s line about settings a bot changed', () => {
  it('stands before the bot\'s reply as Mousse\'s own, with what each was and is now, and the bot remembers it', async () => {
    const t = await setup()
    const turn = await t.says()
    t.change(turn.payload.activationId, [SPEED, changed('appearance.renderMath', true, false)])
    await finish(f, turn.payload, 'completed', { text: 'It is faster now.' })
    const [line, reply] = chatOf(f, t.botId).slice(-2)
    expect(line).toMatchObject({
      author: 'bot', kind: 'notice', systemLine: true, text: 'Animation speed: normal → fast\nRender math: on → off', plainFrom: 0,
      cards: [{ type: 'settings', undo: true, changes: [{ name: 'Animation speed', from: 'normal', to: 'fast' }, { name: 'Render math', from: 'on', to: 'off' }] }]
    })
    // How Undo puts them back stays here.
    expect(line!.cards![0]).not.toHaveProperty('kept')
    expect(reply).toMatchObject({ kind: 'text', text: 'It is faster now.' })
    expect(f.journal.filter((row) => row.sourceKey === `bm:${line!.id}`)).toEqual([expect.objectContaining({ kind: 'notice', lane: 'chat', who: 'mousse', text: 'Animation speed: normal → fast\nRender math: on → off' })])
  })

  it('names a model\'s account and a bot by their names', async () => {
    const t = await setup()
    t.change((await t.says()).payload.activationId, [
      changed('provider.model', { instanceId: 'claude', model: 'haiku' }, { instanceId: 'claude_2', model: 'opus', effort: 'high' }),
      changed('title.model', 'automatic', { instanceId: 'gone', model: 'haiku' }),
      changed('pill.botId', null, t.botId), changed('shortcuts.palette.open', 'CommandOrControl+K', null)
    ])
    expect((t.line().cards![0] as { changes: unknown[] }).changes).toEqual([
      { name: 'Default model', from: expect.stringMatching(/haiku.*, Claude Code$/i), to: expect.stringMatching(/opus.*, high, Studio$/i) },
      { name: 'Thread titles', from: 'automatic', to: expect.stringMatching(/haiku.*, Claude$/i) },
      { name: 'Bot for the pill', from: 'the built-in bot', to: 'Alpha' },
      { name: expect.stringMatching(/^Shortcut: /), from: expect.stringMatching(/K$/), to: 'none' }
    ])
  })

  it('stands in the chat for a change work made too', async () => {
    const t = await setup()
    const talk = await t.says()
    const { workId } = await f.bots.tools.work.start(t.botId, talk.payload.activationId, { title: 'Speed', brief: 'Make it faster', key: 'k' })
    await finish(f, talk.payload)
    t.change((await start(f, workId)).payload.activationId)
    expect(t.line()).toMatchObject({ systemLine: true, text: 'Animation speed: normal → fast' })
  })
})

describe('Undo', () => {
  const undo = (botId: string, messageId: string) => f.bots.service.undoSettings(botId, messageId).message

  it('puts back what each held, once, and the line says so in every window', async () => {
    const t = await setup()
    t.change((await t.says()).payload.activationId)
    const { id } = t.line()
    const seen: unknown[] = []
    f.bots.events.on('message', (event) => seen.push(event))
    expect(undo(t.botId, id).cards).toEqual([{ type: 'settings', changes: [{ name: 'Animation speed', from: 'normal', to: 'fast' }], undone: true }])
    expect(seen).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ id, cards: [expect.objectContaining({ undone: true })] }) }))
    undo(t.botId, id)
    expect(t.put).toEqual([{ 'appearance.animationSpeed': { from: 'normal', to: 'fast' } }])
    expect(t.line()).toMatchObject({ text: 'Animation speed: normal → fast\nUndone' })
  })

  it.each([
    [['Render math'], 'Undone, except what changed since: Render math'],
    [['Animation speed', 'Render math'], 'Not undone: changed since']
  ])('says what it left alone: %j', async (left, words) => {
    const t = await setup()
    t.change((await t.says()).payload.activationId, [SPEED, changed('appearance.renderMath', true, false)])
    t.since.push(...left)
    expect(undo(t.botId, t.line().id).cards).toEqual([expect.objectContaining({ undone: true, left })])
    expect(t.line().text.split('\n').at(-1)).toBe(words)
  })

  it('stays when Settings refuses it, so it can be pressed again', async () => {
    const t = await setup()
    t.change((await t.says()).payload.activationId)
    f.bots.service.setSettingsUndo(() => { throw new Error('Stop the meeting recording first.') })
    expect(() => undo(t.botId, t.line().id)).toThrow('Stop the meeting recording first.')
    expect(t.line().cards).toEqual([expect.objectContaining({ undo: true })])
  })

  it('is a person\'s at a Mousse window: no command line, and no other device\'s call without its router\'s mark', async () => {
    const t = await setup()
    t.change((await t.says()).payload.activationId)
    const params = { botId: t.botId, messageId: t.line().id }
    const domains = new DomainHandlerRegistry()
    registerPersonalBotMethods(domains, () => f.bots.service)
    const from = (clientType: string) => ({ connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>(), clientType } }) as unknown as HandlerContext
    await expect(domains.dispatch(from('cli'), 'bots.settings.undo', params)).rejects.toMatchObject({ code: 'forbidden' })
    expect(() => validateRemoteBotParams('bots.settings.undo', { ...params, window: 'agent' })).toThrow('Only a person at a Mousse window undoes this.')
    expect(validateRemoteBotParams('bots.settings.undo', { ...params, window: 'person' })).toMatchObject(params)
    expect(t.put).toEqual([])
    expect(await domains.dispatch(from('gui'), 'bots.settings.undo', params)).toMatchObject({ message: { cards: [{ undone: true }] } })
  })

  it('is of that bot\'s own line alone', async () => {
    const t = await setup()
    t.change((await t.says()).payload.activationId)
    const other = await createBot(f, { reply: 'Hi' })
    expect(() => undo(other.botId, t.line().id)).toThrow('This bot has no such message.')
    expect(() => undo(t.botId, chatOf(f, t.botId)[0]!.id)).toThrow('This bot has no such message.')
    expect(() => undo(t.botId, 'nothing')).toThrow('This bot has no such message.')
    expect(t.put).toEqual([])
  })
})
