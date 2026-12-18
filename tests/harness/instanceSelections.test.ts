import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'

const WORK = { instanceId: 'claude:work', llmProvider: 'claude-subscription', model: 'sonnet' }
const LEGACY = { llmProvider: 'claude-subscription', model: 'sonnet' }

describe('stored selections', () => {
  it('title and skill models keep their instance; a choice by provider name alone is refused', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-instance-selections-'))
    try {
      const settings = new SettingsStore(MousseConfigStore.loadProfile(home))
      settings.set({ title: WORK, integrations: { skills: { model: { review: WORK } } } })
      const reloaded = new SettingsStore(MousseConfigStore.loadProfile(home))
      expect(reloaded.get().title).toEqual(WORK)
      expect(reloaded.get().integrations.skills.model.review).toEqual(WORK)

      expect(() => reloaded.set({ title: LEGACY })).toThrow(/provider instance/)
      expect(() => reloaded.set({ integrations: { skills: { model: { review: LEGACY } } } })).toThrow(/provider instance/)
      expect(reloaded.get().title).toEqual(WORK)
      expect(reloaded.get().integrations.skills.model.review).toEqual(WORK)

      const automatic = { instanceId: '', llmProvider: '', model: '' }
      reloaded.set({ title: automatic, integrations: { skills: { model: { review: automatic } } } })
      expect(reloaded.get().title).toEqual(automatic)
      expect(reloaded.get().integrations.skills.model.review).toEqual(automatic)
    } finally { rmSync(home, { recursive: true, force: true }) }
  })
})
