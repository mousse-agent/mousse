import { NetError } from '../../shared/net'
import {
  VOICE_LEARNING_METHODS,
  VOICE_LEARNING_REMOTE_METHODS,
  type VoiceLearningAnswer,
  type VoiceLearningChange,
  type VoiceLearningTerms
} from '../../shared/voiceLearning'
import type { RpcMethod } from '../net/contracts'
import { DomainRpcError, domainObject, type DomainHandlerRegistry } from '../protocol/domainRegistry'
import { VoiceLearningRefusal, type VoiceLearningService } from './VoiceLearningService'

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256
const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** A change with exactly the fields it may carry, or null. */
export function changeOf(value: unknown): VoiceLearningChange | null {
  if (!isPlain(value) || Object.keys(value).some((key) => !['revision', 'enabled', 'model'].includes(key))) return null
  const { revision, enabled, model } = value
  if (!Number.isSafeInteger(revision) || (revision as number) < 0) return null
  if (enabled === undefined && model === undefined) return null
  if (enabled !== undefined && typeof enabled !== 'boolean') return null
  if (model !== undefined && (!isPlain(model) || Object.keys(model).length !== 2 || !isId(model.providerId) || !isId(model.modelId))) return null
  return value as unknown as VoiceLearningChange
}

function answer(service: VoiceLearningService, change?: VoiceLearningChange): VoiceLearningAnswer {
  try {
    return { ok: true, ...(change ? service.set(change) : service.state()) }
  } catch (error) {
    if (!(error instanceof VoiceLearningRefusal)) throw error
    return { ok: false, code: error.code, error: error.message, ...(error.state ? { data: { state: error.state } } : {}) }
  }
}

/** The owner's other devices' side: the switch and the model, never what was learned. The gate lets nobody else in (`OWNER_ONLY`). */
export function voiceLearningRemoteMethods(service: VoiceLearningService): Array<RpcMethod & { validate(params: unknown): unknown }> {
  const change = (params: unknown): VoiceLearningChange => {
    const checked = changeOf(params)
    if (!checked) throw new NetError('bad_request')
    return checked
  }
  const nothing = (params: unknown): unknown => {
    if (params !== undefined && (!isPlain(params) || Object.keys(params).length)) throw new NetError('bad_request')
    return params
  }
  return [
    { method: VOICE_LEARNING_REMOTE_METHODS.get, capability: 'read', mutating: false, validate: nothing, handle: async () => answer(service) },
    { method: VOICE_LEARNING_REMOTE_METHODS.set, capability: 'chat', mutating: true, validate: change, handle: async (params) => answer(service, change(params)) }
  ]
}

const FIELDS: Record<(typeof VOICE_LEARNING_METHODS)[number], readonly string[]> = {
  'voiceLearning.get': [],
  'voiceLearning.set': ['revision', 'enabled', 'model'],
  'voiceLearning.terms': [],
  'voiceLearning.remove': ['term', 'heard'],
  'voiceLearning.reset': []
}

/** Windows' side (Settings, Labs). Agents and the CLI cannot turn it on or read what it learned. */
export function registerVoiceLearningMethods(domains: DomainHandlerRegistry, serviceOf: (profileId: string) => Promise<VoiceLearningService>): void {
  for (const method of VOICE_LEARNING_METHODS)
    domains.register({
      method, refs: 'none', scope: 'profile', capability: 'voiceLearning.v1',
      validate: (value): Record<string, unknown> => {
        const { profileId, ...params } = domainObject(value ?? {}, ['profileId', ...FIELDS[method]])
        if (method === 'voiceLearning.set' && !changeOf(params)) throw new DomainRpcError('invalid_params', 'Not a Voice Learning change')
        if (method === 'voiceLearning.remove' && (!isId(params.term) || !isId(params.heard))) throw new DomainRpcError('invalid_params', 'Name the correction to remove')
        return { ...params, ...(profileId === undefined ? {} : { profileId }) }
      },
      async handle(context, params, binding) {
        if (context.connection?.clientType !== 'gui' || !binding) throw new DomainRpcError('forbidden', 'Voice Learning is changed in a Mousse window or on a paired phone.')
        const service = await serviceOf(binding.profileId)
        const terms = (): VoiceLearningTerms => ({ active: service.activeTerms(), learned: service.learned() })
        switch (method) {
          case 'voiceLearning.get':
            return answer(service)
          case 'voiceLearning.set': {
            const { profileId: _profile, ...change } = params
            return answer(service, change as unknown as VoiceLearningChange)
          }
          case 'voiceLearning.terms':
            return terms()
          case 'voiceLearning.remove':
            service.remove(params.term as string, params.heard as string)
            return terms()
          case 'voiceLearning.reset':
            service.reset()
            return terms()
        }
      }
    })
}
