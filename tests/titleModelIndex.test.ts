/**
 * Automatic thread naming's models: every connected model that can run a single request, ranked by the catalog's
 * naming providers, then tier, then a subscription, from what the snapshots already say. Usage limits (shared with
 * bots) are read when the index is read, so a reset that passes brings a model back without a new snapshot.
 */
import { describe, expect, it } from 'vitest'
import { bundledModelCatalog } from '../src/mms/models/modelCatalog'
import { rankTitleModels } from '../src/mms/orchestrator/TitleModelIndex'
import type { InstanceSnapshot } from '../src/shared/harness/status'
import { type InstanceModel } from '../src/shared/harness/types'
import type { ModelCatalog } from '../src/shared/modelCatalog'
import { model, snapshot } from './providerSnapshotFixture'

const catalog = bundledModelCatalog()

const claudeSnapshot = (patch: Parameters<typeof snapshot>[0] = {}) => snapshot({ auth: { credential: 'subscription' }, ...patch })

const LOW = { efforts: ['low', 'medium', 'high'], images: false }

const MODELS: Record<string, InstanceModel[]> = {
  claude: [
    model('default'),
    model('opus', { resolvedId: 'claude-opus-5-5', capabilities: LOW }),
    model('sonnet', { resolvedId: 'claude-sonnet-5-5', capabilities: LOW }),
    model('haiku', { resolvedId: 'claude-haiku-5-5', capabilities: LOW })
  ],
  codex: [model('default'), model('gpt-6.2-sol', { capabilities: LOW }), model('gpt-6-luna', { capabilities: LOW }), model('gpt-6.1-terra', { capabilities: LOW })],
  antigravity: [model('gemini-4-neon'), model('gemini-3.8-flash'), model('gemini-4-hydrogen')],
  'pi:anthropic': [model('claude-haiku-5-5', { capabilities: { efforts: ['low', 'high'], images: false, thinkingOff: true } })],
  'pi:openai': [model('gpt-6-luna')],
  'pi:groq': [model('llama-fast')],
  'pi:amazon-bedrock': [model('bedrock-model')],
  cursor: [model('cursor-model')],
  'opencode:opencode': [model('opencode/big-pickle')],
  grok: [model('grok-model')],
  'acp:other': [model('other-model')]
}

/** Admission as the gateway answers it for these fixtures: no hidden, unable or local server's model. */
function admitsListed(models: Record<string, InstanceModel[]>) {
  return (instanceId: string, id: string) => {
    const listed = (models[instanceId] ?? []).find((each) => each.id === id)
    return Boolean(listed) && !listed!.hidden && listed!.oneShot !== false && !listed!.local
  }
}

function rank(snapshots: InstanceSnapshot[], options: { models?: Record<string, InstanceModel[]>; admits?: (id: string, model: string) => boolean; catalog?: ModelCatalog } = {}) {
  const models = options.models ?? MODELS
  return rankTitleModels({
    snapshots,
    models: (instanceId) => models[instanceId] ?? [],
    admits: options.admits ?? admitsListed(models),
    catalog: options.catalog ?? catalog
  })
}
const ids = (candidates: Array<{ instanceId: string; model: string }>) => candidates.map((candidate) => `${candidate.instanceId}/${candidate.model}`)

describe('ranking', () => {
  it('leaves out entries that are not ready, locked bot entries, and every model admission does not admit', () => {
    const ranked = rank([
      claudeSnapshot({ instanceId: 'claude:off', enabled: { effective: false } }),
      claudeSnapshot({ instanceId: 'claude:out', auth: { state: 'signed_out' } }),
      claudeSnapshot({ instanceId: 'claude:stopped', runs: { state: 'no' } }),
      claudeSnapshot({ instanceId: 'claude:bots', config: { profile: 'locked' } as InstanceSnapshot['config'] }),
      claudeSnapshot({ instanceId: 'claude:agent' }),
      claudeSnapshot({ instanceId: 'claude:mixed' })
    ], {
      models: {
        'claude:off': [model('haiku')],
        'claude:out': [model('haiku')],
        'claude:stopped': [model('haiku')],
        'claude:bots': [model('haiku')],
        'claude:agent': [model('haiku')],
        'claude:mixed': [model('haiku', { hidden: true }), model('custom-agent-model', { oneShot: false }), model('sonnet')]
      },
      // Admission refuses the agent with no route, and on the mixed entry its hidden and unable models.
      admits: (id, modelId) => id !== 'claude:agent' && (id !== 'claude:mixed' || modelId === 'sonnet')
    })
    expect(ids(ranked)).toEqual(['claude:mixed/sonnet'])
  })
})
