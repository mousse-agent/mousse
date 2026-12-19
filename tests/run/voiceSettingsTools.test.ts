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
import { settingsVoiceHost } from '../../src/mms/run/mcp/appTools/voice'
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

  const setup = async (options: { spoken?: boolean; readOnlyTurn?: boolean; speed?: number } = {}) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-voice-tools-'))
    const settings = new SettingsStore(MousseConfigStore.loadProfile(home))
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
})
