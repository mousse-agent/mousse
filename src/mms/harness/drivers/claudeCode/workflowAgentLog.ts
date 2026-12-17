import type { AgentWorkflowAgentLog } from '../../../../shared/agentWorkflow'
import { workflowAgentLogPath } from '../../../run/agentWorkflowRuns'
import { readWorkflowAgentLogFile } from '../../vendors/claude/workflowAgentLog'

/**
 * One agent's log of a Claude Code workflow run, as the agent page draws it (`agentWorkflows:agentLog`). The log is in
 * Claude Code's own format, so app code reads it through this driver module, never the vendor reader. Null for a folder
 * or an id that cannot name a run's agent log, or a run that is not on this computer.
 */
export async function readWorkflowAgentLog(dir: unknown, agentId: unknown): Promise<AgentWorkflowAgentLog | null> {
  const path = workflowAgentLogPath(dir, agentId)
  return path ? await readWorkflowAgentLogFile(path, `wfagent-${agentId as string}`) : null
}
