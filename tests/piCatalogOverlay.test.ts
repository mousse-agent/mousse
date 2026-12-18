import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import { PiCatalogOverlay, parseProviderCatalog } from '../src/mms/providers/piCatalogOverlay'

const SOL = {
  id: 'gpt-unpublished-test',
  name: 'GPT unpublished test',
  api: 'openai-codex-responses',
  provider: 'openai-codex',
  baseUrl: 'https://chatgpt.com/backend-api',
  reasoning: true,
  input: ['text', 'image'],
  cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  contextWindow: 272000,
  maxTokens: 128000,
  thinkingLevelMap: { off: 'none', high: 'high', ultra: 'ultra' }
}

function fixtureDir(context: { onTestFinished: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-catalog-test-'))
  context.onTestFinished(() => {
    if (!dir.startsWith(join(tmpdir(), 'mousse-catalog-test-'))) throw new Error('Unsafe fixture cleanup')
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

describe('parseProviderCatalog', () => {
  const apis = new Set(['openai-codex-responses'])

  it('rejects models the provider cannot stream or that fail validation', () => {
    const raw = {
      group: {
        otherApi: { ...SOL, id: 'a', api: 'openai-completions' },
        otherProvider: { ...SOL, id: 'b', provider: 'openai' },
        badCost: { ...SOL, id: 'c', cost: { input: 1 } },
        badInput: { ...SOL, id: 'd', input: ['audio'] },
        badHeaders: { ...SOL, id: 'e', headers: { 'X-Test': 1 } },
        valid: { ...SOL, id: 'f', headers: { 'X-Test': 'ok' } }
      }
    }
    expect(parseProviderCatalog('openai-codex', raw, apis).map((model) => model.id)).toEqual(['f'])
    expect(parseProviderCatalog('openai-codex', ['not', 'a', 'catalog'], apis)).toEqual([])
  })
})

describe('PiCatalogOverlay', () => {
  it('keeps the bundled catalog when the cache is corrupt and the network fails', async (context) => {
    const dir = fixtureDir(context)
    const cachePath = join(dir, 'pi-catalog-cache.json')
    writeFileSync(cachePath, '{not json')
    const models = builtinModels()
    const before = models.getModels('openai-codex').map((model) => model.id)
    const overlay = new PiCatalogOverlay(cachePath, {
      fetchImpl: (async () => { throw new Error('offline') }) as typeof fetch
    })
    overlay.attach(models.getProvider('openai-codex')!)
    await expect(overlay.refresh()).rejects.toThrow('offline')
    expect(models.getModels('openai-codex').map((model) => model.id)).toEqual(before)
  })
})
