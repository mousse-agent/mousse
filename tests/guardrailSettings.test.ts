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

describe('the guardrail settings', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-guardrails-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('are saved in mousse.conf and read back after a reload, with the run settings left as they were', () => {
    const store = new SettingsStore(MousseConfigStore.loadProfile(home))
    const runs = store.get().runs
    store.set({ guardrails: { ...store.get().guardrails, chainPauseAt: 25, commandMaxHours: 0 } })
    const reloaded = new SettingsStore(MousseConfigStore.loadProfile(home)).get()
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
