import type { AgentPlatformRequester } from '../../../src/shared/agentPlatform'

/** Calls the saved agent methods. */
export function createAgentDefinitionsClient(transport: AgentPlatformRequester): Record<string, (params: any) => Promise<any>> {
  return {
    list: (params) => transport.request('agentDefinitions.list', params),
    get: (params) => transport.request('agentDefinitions.get', params),
    create: (params) => transport.request('agentDefinitions.create', params),
    saveDraft: (params) => transport.request('agentDefinitions.saveDraft', params),
    publish: (params) => transport.request('agentDefinitions.publish', params),
    archive: (params) => transport.request('agentDefinitions.archive', params),
    unarchive: (params) => transport.request('agentDefinitions.unarchive', params),
    duplicate: (params) => transport.request('agentDefinitions.duplicate', params),
    importBundle: (params) => transport.request('agentDefinitions.importBundle', params),
    exportBundle: (params) => transport.request('agentDefinitions.exportBundle', params),
    validate: (params) => transport.request('agentDefinitions.validate', params),
    tryRun: (params) => transport.request('agentDefinitions.tryRun', params),
    tryRunPending: (params) => transport.request('agentDefinitions.tryRunPending', params),
    tryRunAnswer: (params) => transport.request('agentDefinitions.tryRunAnswer', params)
  }
}
