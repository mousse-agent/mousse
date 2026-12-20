import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../src/mms/settings/SettingsStore'
import { decodeScopes } from '../src/mms/harness/scope'
import { modelIdWithEffort, pickedSelection } from '../src/shared/modelSelection'

describe('stored model selections', () => {
  it('retains literal model IDs in project defaults', () => {
    const selection = { instanceId: 'pi:local-ollama', model: 'phi3:medium' }
    expect(decodeScopes({ projects: { p: { instances: {}, defaultSelection: selection } } }).projects.p?.defaultSelection)
      .toEqual(selection)
  })

  it('separates a menu choice from the model ID without altering literal tags', () => {
    const models = [{ id: 'opus' }, { id: 'phi3' }, { id: 'phi3:medium' }]
    const selection = { model: 'opus', effort: 'high' }
    expect(pickedSelection(modelIdWithEffort(selection), models)).toEqual(selection)
    expect(pickedSelection('phi3:medium', models)).toEqual({ model: 'phi3:medium' })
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

  it('read model IDs and explicit effort from defaults and title settings', () => {
    withSettings((home) => {
      writeFileSync(join(home, 'mousse.conf'), JSON.stringify({
        providers: { llmProvider: 'codex', instanceId: 'codex', model: 'gpt-6.1-sol', effort: 'low' },
        settings: { title: { instanceId: 'pi:local-ollama', llmProvider: 'local-ollama', model: 'phi3:medium' } }
      }))
      const settings = new SettingsStore(MousseConfigStore.loadProfile(home)).get()
      expect(settings.provider).toMatchObject({ instanceId: 'codex', model: 'gpt-6.1-sol', effort: 'low' })
      expect(settings.title).toMatchObject({ model: 'phi3:medium' })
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
