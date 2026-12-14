/**
 * Settings → Agents → Guardrails (`settings.guardrails`): generous defaults, saved in the profile's mousse.conf, and a
 * patch from a window refused unless every value is a whole number in its range.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { asSettingsPartial } from '../src/mms/protocol/validators'
import { SettingsStore } from '../src/mms/settings/SettingsStore'
import { commandMaxMinutes, getDefaultSettings, normalizeGuardrailSettings } from '../src/shared/settings'

describe('the guardrail settings', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-guardrails-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('default to a nudge at 50, no pause, 100 bot messages, 16,000 characters and 7 days', () => {
    expect(getDefaultSettings().guardrails).toEqual({ chainNudgeAt: 50, chainPauseAt: 0, botExchangeLimit: 100, botMessageMaxChars: 16_000, commandMaxHours: 168, secretWaitMinutes: 10 })
    expect(new SettingsStore(MousseConfigStore.load(home)).get().guardrails).toEqual(getDefaultSettings().guardrails)
  })

  it.each([
    // [key, stored, read]
    ['chainNudgeAt', 0, 0],
    ['chainNudgeAt', -1, 50],
    ['chainNudgeAt', 2.5, 50],
    ['chainPauseAt', 12, 12],
    ['chainPauseAt', 10_001, 0],
    ['botExchangeLimit', 0, 0],
    ['botExchangeLimit', '20', 100],
    ['botMessageMaxChars', 0, 16_000],
    ['botMessageMaxChars', 999, 16_000],
    ['botMessageMaxChars', 64_000, 64_000],
    ['commandMaxHours', 0, 0],
    ['commandMaxHours', 8_761, 168]
  ] as const)('%s stored as %j reads as %j', (key, stored, read) => {
    expect(normalizeGuardrailSettings({ [key]: stored } as never)[key]).toBe(read)
  })

  it('an unlimited command time is unbounded minutes', () => {
    expect(commandMaxMinutes({ commandMaxHours: 168 })).toBe(10_080)
    expect(commandMaxMinutes({ commandMaxHours: 0 })).toBe(Number.POSITIVE_INFINITY)
  })

  it('are saved in mousse.conf and read back after a reload, with the run settings left as they were', () => {
    const store = new SettingsStore(MousseConfigStore.load(home))
    const runs = store.get().runs
    store.set({ guardrails: { ...store.get().guardrails, chainPauseAt: 25, commandMaxHours: 0 } })
    const reloaded = new SettingsStore(MousseConfigStore.load(home)).get()
    expect(reloaded.guardrails).toMatchObject({ chainNudgeAt: 50, chainPauseAt: 25, commandMaxHours: 0 })
    expect(reloaded.runs).toEqual(runs)
  })

  it('a patch from a window is refused for an unknown key or a value out of range, and passes in range', () => {
    expect(asSettingsPartial({ guardrails: { chainPauseAt: 12, chainNudgeAt: 0 } })).toEqual({ guardrails: { chainPauseAt: 12, chainNudgeAt: 0 } })
    expect(() => asSettingsPartial({ guardrails: { chainPauseAt: -1 } })).toThrow(/chainPauseAt must be a whole number from 0 to 10000/)
    expect(() => asSettingsPartial({ guardrails: { botMessageMaxChars: 100 } })).toThrow(/botMessageMaxChars/)
    expect(() => asSettingsPartial({ guardrails: { commandMaxHours: 1.5 } })).toThrow(/commandMaxHours/)
    expect(() => asSettingsPartial({ guardrails: { anything: 1 } })).toThrow(/partial.guardrails.anything is not allowed/)
  })
})
