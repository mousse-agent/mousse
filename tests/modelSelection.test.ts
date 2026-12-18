import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../src/mms/settings/SettingsStore'
import { decodeScopes } from '../src/mms/harness/scope'
import { upgradeSelection } from '../src/shared/modelSelection'

describe('stored model selections', () => {
  it('upgrade a record written before #490, and the level it ran at stays', () => {
    expect(upgradeSelection({ instanceId: 'codex', llmProvider: 'codex', model: 'gpt-6.1-sol:low' }))
      .toEqual({ instanceId: 'codex', llmProvider: 'codex', model: 'gpt-6.1-sol', effort: 'low' })
    expect(upgradeSelection({ model: 'opus', effort: 'high' })).toEqual({ model: 'opus', effort: 'high' })
    // An agent definition's ref can have both; the packed level is the one it ran at.
    expect(upgradeSelection({ model: 'opus:high', effort: 'low' })).toEqual({ model: 'opus', effort: 'high' })
    expect(decodeScopes({ projects: { p: { instances: {}, defaultSelection: { instanceId: 'claude', model: 'opus:max' } } } }).projects.p?.defaultSelection)
      .toEqual({ instanceId: 'claude', model: 'opus', effort: 'max' })
  })
})

describe('default model settings', () => {
  const withSettings = (run: (home: string) => void) => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-model-selection-'))
    try {
      run(home)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }

  it('read a default and title model saved with a packed level as the model and its level', () => {
    withSettings((home) => {
      writeFileSync(join(home, 'mousse.conf'), JSON.stringify({
        providers: { llmProvider: 'codex', instanceId: 'codex', model: 'gpt-6.1-sol:low' },
        settings: { title: { instanceId: 'pi:anthropic', llmProvider: 'anthropic', model: 'claude-haiku-5-5:minimal' } }
      }))
      const settings = new SettingsStore(MousseConfigStore.loadProfile(home)).get()
      expect(settings.provider).toMatchObject({ instanceId: 'codex', model: 'gpt-6.1-sol', effort: 'low' })
      expect(settings.title).toMatchObject({ model: 'claude-haiku-5-5', effort: 'minimal' })
    })
  })

  it('drop the level and name of an earlier model when another is chosen, on disk too', () => {
    withSettings((home) => {
      const settings = new SettingsStore(MousseConfigStore.loadProfile(home))
      settings.set({ provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus', effort: 'high', name: 'Claude Opus 5.5' } })
      settings.set({ title: { instanceId: 'pi:anthropic', llmProvider: 'anthropic', model: 'claude-haiku-5-5', effort: 'low' } })
      settings.set({ integrations: { skills: { model: { review: { instanceId: 'pi:anthropic', llmProvider: 'anthropic', model: 'claude-opus-5-5', effort: 'max' } } } } } as never)
      const reloaded = () => new SettingsStore(MousseConfigStore.loadProfile(home)).get()
      expect(reloaded().provider).toMatchObject({ model: 'opus', effort: 'high', name: 'Claude Opus 5.5' })

      settings.set({ provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' } })
      settings.set({ title: { instanceId: 'pi:anthropic', llmProvider: 'anthropic', model: 'claude-sonnet-5-5' } })
      settings.set({ integrations: { skills: { model: { review: { instanceId: 'pi:anthropic', llmProvider: 'anthropic', model: 'claude-sonnet-5-5' } } } } } as never)
      const after = reloaded()
      expect(after.provider.model).toBe('sonnet')
      expect(after.provider.effort).toBeUndefined()
      expect(after.provider.name).toBeUndefined()
      expect(after.title).toEqual({ instanceId: 'pi:anthropic', llmProvider: 'anthropic', model: 'claude-sonnet-5-5' })
      expect(after.integrations.skills.model.review).toEqual({ instanceId: 'pi:anthropic', llmProvider: 'anthropic', model: 'claude-sonnet-5-5' })
    })
  })
})
