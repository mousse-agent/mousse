/**
 * The chat title model, each skill's model and agent definitions' models name their provider
 * instance, so a second Claude account runs where it was picked. Records saved before instances
 * (provider name only) still map to the built-in instance.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { PiStubAdapter } from '../support/piStub'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'

const pi = new PiStubAdapter()

const WORK = { instanceId: 'claude:work', llmProvider: 'claude-subscription', model: 'sonnet' }
const LEGACY = { llmProvider: 'claude-subscription', model: 'sonnet' }

describe('stored selections', () => {
  it('title and skill models keep their instance; a choice by provider name alone clears it', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-instance-selections-'))
    try {
      const settings = new SettingsStore(MousseConfigStore.loadProfile(home))
      settings.set({ title: WORK, integrations: { skills: { model: { review: WORK } } } })
      const reloaded = new SettingsStore(MousseConfigStore.loadProfile(home))
      expect(reloaded.get().title).toEqual(WORK)
      expect(reloaded.get().integrations.skills.model.review).toEqual(WORK)

      reloaded.set({ title: LEGACY, integrations: { skills: { model: { review: LEGACY } } } })
      const cleared = new SettingsStore(MousseConfigStore.loadProfile(home)).get()
      expect(cleared.title).toEqual(LEGACY)
      expect(cleared.integrations.skills.model.review).toEqual(LEGACY)

      // Only a string names an instance.
      reloaded.set({ title: { ...LEGACY, instanceId: 7 as unknown as string } })
      expect(reloaded.get().title).toEqual(LEGACY)
    } finally { rmSync(home, { recursive: true, force: true }) }
  })
})
