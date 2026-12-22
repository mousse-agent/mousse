import { AgentDefinitionRegistry } from './AgentDefinitionRegistry'
import { AgentResolver } from './AgentResolver'
import { AgentExecutionService } from './AgentExecutionService'

export { AgentDefinitionRegistry } from './AgentDefinitionRegistry'
export { AgentResolver } from './AgentResolver'
export { StaticAgentIntegrationLookup, StaticAgentModelLookup } from './lookups'

export interface AgentDefinitionServices {
  registry: AgentDefinitionRegistry
  resolver: AgentResolver
  /** Present when the host explicitly composes native execution bindings. */
  execution?: AgentExecutionService
}
