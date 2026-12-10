/**
 * The voice settings tools through the registry the Mousse MCP server serves, over a real settings store wired as the
 * profile wires it: only a spoken turn (a bot's: botThemeTools.test.ts) lists and runs them; voice_settings_set steps or sets the read aloud speed and
 * changes the voice chat settings, saved in settings and sent to every window.
 */
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import { settingsVoiceHost, steppedSpeed, VOICE_ONLY_REFUSAL } from '../../src/mms/run/mcp/appTools/voice'
import type { MousseSettings } from '../../src/shared/settings'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const VOICE = ['voice_settings_read', 'voice_settings_set']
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

  const setup = async (options: { spoken?: boolean; readOnlyTurn?: boolean; speed?: number } = {}) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-voice-tools-'))
    const settings = new SettingsStore(MousseConfigStore.load(home))
    if (options.speed !== undefined) settings.set({ speech: { speed: options.speed as 1 } })
    const broadcasts: MousseSettings[] = []
    const voice = settingsVoiceHost(settings, (saved) => broadcasts.push(saved))
    fx = delegationFixture()
    const run = await fx.runningRun('parent')
    const fake = fakeAppToolHost({ voice: () => voice, permissionModeFor: () => 'accept_edits' })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({
      threadId: 'parent', runId: run.runId,
      ...(options.spoken ? { spoken: true as const } : {}),
      ...(options.readOnlyTurn ? { mode: 'reviewer', modeFacts: { readOnly: true, agent: false, build: false } } : {})
    }))
    const call = (name: string, args: Record<string, unknown> = {}) => registry.call(name, args, request({ threadId: 'parent', runId: run.runId }))
    const parsed = async (name: string, args: Record<string, unknown> = {}) => {
      const outcome = await call(name, args)
      if (outcome.isError) throw new Error(outcome.text)
      return JSON.parse(outcome.text) as Record<string, unknown>
    }
    const usable = () => voiceNames(registry.usableNow(turns.get(run.runId)!))
    return { call, parsed, usable, settings, broadcasts, turns, runId: run.runId }
  }

  it('hides and refuses both tools on a turn that is not spoken', async () => {
    const w = await setup()
    expect(w.usable()).toEqual([])
    for (const name of VOICE) {
      const outcome = await w.call(name, name === 'voice_settings_set' ? { pace: 'faster' } : {})
      expect(outcome.isError).toBe(true)
      expect(refusalOf(outcome)?.message ?? outcome.text).toContain(VOICE_ONLY_REFUSAL)
    }
    expect(w.settings.get().speech).toBeUndefined()
    expect(w.broadcasts).toEqual([])
  })

  it('offers both on a spoken turn, and a turn becomes spoken when a spoken steer marks it', async () => {
    const w = await setup()
    w.turns.update(w.runId, { spoken: true })
    expect(w.usable()).toEqual(VOICE)
  })

  it('reads the defaults on a spoken turn', async () => {
    const w = await setup({ spoken: true })
    expect(await w.parsed('voice_settings_read')).toEqual({
      speed: 1, processingCues: true, interruptByVoice: false, endOfTurnMs: 800, availableSpeeds: [0.75, 1, 1.25, 1.5, 1.75, 2]
    })
  })

  it('steps faster, slower and back to normal, saving speech.speed and telling every window', async () => {
    const w = await setup({ spoken: true })
    expect((await w.parsed('voice_settings_set', { pace: 'faster' })).speed).toBe(1.25)
    expect(w.settings.get().speech).toEqual({ speed: 1.25 })
    expect(w.broadcasts.at(-1)?.speech?.speed).toBe(1.25)
    expect((await w.parsed('voice_settings_set', { pace: 'faster' })).speed).toBe(1.5)
    expect((await w.parsed('voice_settings_set', { pace: 'slower' })).speed).toBe(1.25)
    expect((await w.parsed('voice_settings_set', { pace: 'normal' })).speed).toBe(1)
    expect(w.settings.get().speech).toEqual({ speed: 1 })
    expect(w.broadcasts).toHaveLength(4)
  })

  it('stays at 2x and 0.75x with a note at the limits', async () => {
    const fast = await setup({ spoken: true, speed: 2 })
    const faster = await fast.parsed('voice_settings_set', { pace: 'faster' })
    expect(faster.speed).toBe(2)
    expect(faster.note).toMatch(/fastest/)
    fx?.dispose(); fx = undefined; rmSync(home!, { recursive: true, force: true })
    const slow = await setup({ spoken: true, speed: 0.75 })
    const slower = await slow.parsed('voice_settings_set', { pace: 'slower' })
    expect(slower.speed).toBe(0.75)
    expect(slower.note).toMatch(/slowest/)
    expect(steppedSpeed(1.75, 'faster')).toEqual({ speed: 2, atLimit: false })
    expect(steppedSpeed(1, 'slower')).toEqual({ speed: 0.75, atLimit: false })
  })

  it('sets an exact speed and the voice chat settings, keeping the pill\'s other settings', async () => {
    const w = await setup({ spoken: true })
    w.settings.set({ pill: { enabled: true, voice: { endOfTurnMs: 900 } } })
    const saved = await w.parsed('voice_settings_set', { speed: 1.75, processingCues: false, interruptByVoice: true, endOfTurnMs: 1200 })
    expect(saved).toMatchObject({ speed: 1.75, processingCues: false, interruptByVoice: true, endOfTurnMs: 1200 })
    const settings = w.settings.get()
    expect(settings.speech).toEqual({ speed: 1.75 })
    expect(settings.pill?.voice).toEqual({ endOfTurnMs: 1200, processingCues: false, interruptByVoice: true })
    expect(settings.pill?.enabled).toBe(true)
    expect(await w.parsed('voice_settings_read')).toMatchObject({ speed: 1.75, processingCues: false, interruptByVoice: true, endOfTurnMs: 1200 })
  })

  it('refuses bad arguments and saves nothing', async () => {
    const w = await setup({ spoken: true })
    for (const args of [{}, { speed: 1.1 }, { speed: 3 }, { speed: 1.5, pace: 'faster' }, { pace: 'fastest' }, { endOfTurnMs: 400 }, { endOfTurnMs: 1600 }, { endOfTurnMs: 800.5 }, { processingCues: 'no' }]) {
      expect((await w.call('voice_settings_set', args)).isError, JSON.stringify(args)).toBe(true)
    }
    expect(w.settings.get().speech).toBeUndefined()
    expect(w.broadcasts).toEqual([])
  })

  it('refuses voice_settings_set on a read-only spoken turn but still reads', async () => {
    const w = await setup({ spoken: true, readOnlyTurn: true })
    expect(w.usable()).toEqual(['voice_settings_read'])
    const outcome = await w.call('voice_settings_set', { pace: 'faster' })
    expect(outcome.isError).toBe(true)
    expect(refusalOf(outcome)?.message ?? outcome.text).toMatch(/read-only/)
    expect(w.settings.get().speech).toBeUndefined()
  })


})
