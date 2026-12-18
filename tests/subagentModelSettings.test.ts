import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'

const homes: string[] = []

afterEach(async () => {
  delete process.env.MOUSSE_HOME
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })))
})

describe('Mousse subagent model settings', () => {
  it('persists the selected provider and model in mousse.conf', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mousse-subagent-settings-'))
    homes.push(home)
    const store = MousseConfigStore.loadProfile(home)

    store.applySettingsPatch({
      agents: {
        llmProvider: { ...store.assembleSettings().agents.llmProvider, mousse: 'provider-a' },
        model: { ...store.assembleSettings().agents.model, mousse: 'model-a' }
      } as never
    })

    const reloaded = MousseConfigStore.loadProfile(home).assembleSettings()
    expect(reloaded.agents.llmProvider.mousse).toBe('provider-a')
    expect(reloaded.agents.model.mousse).toBe('model-a')

    const persisted = JSON.parse(await readFile(join(home, 'mousse.conf'), 'utf-8'))
    expect(persisted.agents.llmProvider.mousse).toBe('provider-a')
    expect(persisted.agents.model.mousse).toBe('model-a')
  })
})
