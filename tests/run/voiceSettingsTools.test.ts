/**
 * The voice settings tools through the registry the Mousse MCP server serves, over a real settings store wired as the
 * profile wires it: only a spoken turn (a bot's: botThemeTools.test.ts) lists and runs them; voice_settings_set steps or sets the read aloud speed and
 * changes the voice chat settings, saved in settings and sent to every window.
 */
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { bridgeProtocolEvent } from '../../src/main/mms/protocolEventBridge'
import { PresentationState } from '../../src/main/mms/PresentationState'
import { forwardPillEvent } from '../../src/main/pill/pillEvents'
import { BotActivityLog } from '../../src/mms/bots/activity/BotActivitySink'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import { settingsVoiceHost } from '../../src/mms/run/mcp/appTools/voice'
import type { VoiceConversation } from '../../src/shared/microphone'
import type { MousseSettings } from '../../src/shared/settings'
import { appToolRegistry, appTurn, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const voiceNames = (names: readonly string[]) => names.filter((name) => name.startsWith('voice_')).sort()

describe('voice_settings_read and voice_settings_set', () => {
  let fx: DelegationFixture | undefined
  let home: string | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const setup = async (options: { spoken?: boolean; readOnlyTurn?: boolean; permissionMode?: 'ask' | 'accept_edits'; speed?: number; botId?: string; botRole?: 'activation' | 'context' | 'subagent'; cannotEnd?: boolean } = {}) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-voice-tools-'))
    const settings = new SettingsStore(MousseConfigStore.loadProfile(home))
    if (options.speed !== undefined) settings.set({ speech: { speed: options.speed as 1 } })
    const broadcasts: MousseSettings[] = []
    const endedChats: VoiceConversation[] = []
    const voice = settingsVoiceHost(settings, (saved) => broadcasts.push(saved), (conversation) => {
      if (options.cannotEnd) throw new Error('no window')
      endedChats.push(conversation)
    })
    fx = delegationFixture()
    const run = await fx.runningRun('parent')
    const fake = fakeAppToolHost({
      voice: () => voice,
      permissionModeFor: () => options.permissionMode ?? 'accept_edits',
      ...(options.botId ? { botIdOf: (threadId) => (threadId === 'parent' ? options.botId : undefined) } : {})
    })
    const activity = options.botId ? new BotActivityLog({ emit: () => {} }) : undefined
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host, options.botId ? {
      bots: () => ({
        host: { activationOf: (threadId: string) => (threadId === 'parent' ? { botId: options.botId!, activationId: 'act-1', dispatchId: 'd-1', lane: 'chat' as const, role: options.botRole ?? 'activation' } : undefined) } as never,
        activity
      })
    } : {})
    const bot = options.botId ? {
      activationId: 'act-1',
      role: options.botRole ?? 'activation',
      appTools: new Set(['voice_settings_read', 'voice_settings_set', 'voice_chat_end']),
      check: (call: { kind: string; tool: string; args: Record<string, unknown> }) => {
        if (activity) activity.onAllowed({ botId: options.botId!, activationId: 'act-1', dispatchId: 'd-1' }, { tool: call.tool, input: call.args })
        return { ok: true as const }
      }
    } as never : undefined
    const registerTurn = (runId: string, opts: { spoken?: boolean; readOnlyTurn?: boolean } = {}) => {
      turns.register(appTurn({
        threadId: 'parent',
        runId,
        ...(opts.spoken ? { spoken: true as const } : {}),
        ...(opts.readOnlyTurn ? { mode: 'reviewer', modeFacts: { readOnly: true, agent: false, build: false } } : {}),
        ...(bot ? { bot } : {})
      }))
    }
    registerTurn(run.runId, { spoken: options.spoken, readOnlyTurn: options.readOnlyTurn })
    const call = (name: string, args: Record<string, unknown> = {}, runId = run.runId) =>
      registry.call(name, args, request({ threadId: 'parent', runId }))
    const parsed = async (name: string, args: Record<string, unknown> = {}, runId = run.runId) => {
      const outcome = await call(name, args, runId)
      if (outcome.isError) throw new Error(outcome.text)
      return JSON.parse(outcome.text) as Record<string, unknown>
    }
    const usable = (runId = run.runId) => voiceNames(registry.usableNow(turns.get(runId)!))
    return { call, parsed, usable, settings, broadcasts, endedChats, activity, turns, runId: run.runId, registerTurn }
  }

  it('sets an exact speed and the voice chat settings, keeping the pill\'s other settings', async () => {
    const w = await setup({ spoken: true })
    w.settings.set({ pill: { enabled: true, voice: { endOfTurnMs: 900 } } })
    const saved = await w.parsed('voice_settings_set', { speed: 1.75, processingCues: false, endOfTurnMs: 1200 })
    expect(saved).toMatchObject({ speed: 1.75, processingCues: false, endOfTurnMs: 1200 })
    const settings = w.settings.get()
    expect(settings.speech).toEqual({ speed: 1.75 })
    expect(settings.pill?.voice).toEqual({ endOfTurnMs: 1200, processingCues: false })
    expect(settings.pill?.enabled).toBe(true)
    expect(await w.parsed('voice_settings_read')).toMatchObject({ speed: 1.75, processingCues: false, endOfTurnMs: 1200 })
  })

  it('refuses to turn interrupting by voice on or off, which is always on, so the agent never claims it did', async () => {
    const w = await setup({ spoken: true })
    const outcome = await w.call('voice_settings_set', { interruptByVoice: false })
    expect(outcome.isError).toBe(true)
    expect(await w.parsed('voice_settings_read')).not.toHaveProperty('interruptByVoice')
    expect(w.broadcasts).toEqual([])
  })

  it('steps speed in 25% increments up to 3x and reports limits at 3x and 0.75x', async () => {
    const w = await setup({ spoken: true, speed: 1.75 })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 2, before: { speed: 1.75 } })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 2.25 })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 2.5 })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 2.75 })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 3 })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({
      speed: 3,
      note: 'Already at the fastest speed (3x).'
    })
    expect(await w.parsed('voice_settings_set', { pace: 'slower' })).toMatchObject({ speed: 2.75 })
    expect(await w.parsed('voice_settings_set', { speed: 0.75 })).toMatchObject({ speed: 0.75 })
    expect(await w.parsed('voice_settings_set', { pace: 'slower' })).toMatchObject({
      speed: 0.75,
      note: 'Already at the slowest speed (0.75x).'
    })
    expect((await w.call('voice_settings_set', { speed: 3.25 })).isError).toBe(true)
  })

  it('runs voice_settings_set without approval in Ask mode and in read-only modes on spoken turns', async () => {
    const ask = await setup({ spoken: true, permissionMode: 'ask' })
    expect(await ask.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 1.25 })
    expect(ask.broadcasts.at(-1)?.speech).toEqual({ speed: 1.25 })

    const ro = await setup({ spoken: true, readOnlyTurn: true, permissionMode: 'ask' })
    expect(ro.usable()).toContain('voice_settings_set')
    expect(await ro.parsed('voice_settings_set', { speed: 2.5 })).toMatchObject({ speed: 2.5 })
    expect(ro.settings.get().speech).toEqual({ speed: 2.5 })
  })

  describe('voice_chat_end', () => {
    // Who asks and where: a thread's spoken turn, a read-only mode, a bot's own chat, a turn nobody spoke, a bot's consult.
    it('closes the thread\'s voice chat on the first call, in a read-only mode too', async () => {
      const w = await setup({ spoken: true })
      expect(await w.parsed('voice_chat_end')).toMatchObject({ status: 'closing' })
      expect(w.endedChats).toEqual([{ threadId: 'parent' }])

      const ro = await setup({ spoken: true, readOnlyTurn: true })
      expect(await ro.parsed('voice_chat_end')).toMatchObject({ status: 'closing' })
      expect(ro.endedChats).toEqual([{ threadId: 'parent' }])
    })

    it('closes the bot\'s own voice chat on the first call, and its chat says so', async () => {
      const bot = await setup({ spoken: true, botId: 'bot-1', botRole: 'activation' })
      expect(await bot.parsed('voice_chat_end')).toMatchObject({ status: 'closing' })
      expect(bot.endedChats).toEqual([{ botId: 'bot-1' }])
      expect(bot.activity!.drain('d-1').map((chip) => chip.text)).toEqual(['ended voice chat'])
    })

    it('a call that failed leaves no line saying voice chat ended', async () => {
      const bot = await setup({ spoken: true, botId: 'bot-1', botRole: 'activation', cannotEnd: true })
      expect((await bot.call('voice_chat_end')).isError).toBe(true)
      expect(bot.activity!.drain('d-1')).toEqual([])
    })

    it.each([
      { name: 'a turn nobody spoke', options: { spoken: false } },
      { name: 'a bot\'s consult', options: { spoken: true, botId: 'bot-1', botRole: 'context' as const } }
    ])('is refused in $name', async ({ options }) => {
      const w = await setup(options)
      expect(w.usable()).not.toContain('voice_chat_end')
      expect((await w.call('voice_chat_end')).isError).toBe(true)
      expect(w.endedChats).toEqual([])
    })

    it('bridges voice.end to main and pill windows on speech:voiceEnd', () => {
      const presentation = new PresentationState()
      const mainSent: Array<[string, unknown]> = []
      const pillSent: Array<[string, unknown]> = []
      const event = { type: 'voice.end' as const, data: { botId: 'bot-1' } }
      expect(bridgeProtocolEvent(event, (channel, data) => mainSent.push([channel, data]), presentation)).toBe(true)
      forwardPillEvent(event, presentation, (channel, data) => pillSent.push([channel, data]))
      expect(mainSent).toEqual([['speech:voiceEnd', { botId: 'bot-1' }]])
      expect(pillSent).toEqual([['speech:voiceEnd', { botId: 'bot-1' }]])
    })
  })
})
