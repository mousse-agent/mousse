import type { AgentWorkflowAgentLog } from '../../../../shared/agentWorkflow'
import { workflowAgentLogPath } from '../../../run/agentWorkflowRuns'
import { readNativeAgentLogFile, readWorkflowAgentLogFile } from '../../vendors/claude/workflowAgentLog'

/**
 * One agent's log of a Claude Code workflow run, as the agent page draws it (`agentWorkflows:agentLog`). The log is in
 * Claude Code's own format, so app code reads it through this driver module, never the vendor reader. Null for a folder
 * or an id that cannot name a run's agent log, or a run that is not on this computer.
 */
export async function readWorkflowAgentLog(dir: unknown, agentId: unknown): Promise<AgentWorkflowAgentLog | null> {
  const path = workflowAgentLogPath(dir, agentId)
  return path ? await readWorkflowAgentLogFile(path, `wfagent-${agentId as string}`) : null
}

/**
 * A background native subagent's transcript as its page draws it (`nativeSubagents:log`), read through the task output
 * file its launch named. `rootId` is the call that started it, so its rows nest under that call. Null for a path or id
 * that cannot name one, or a file that is not on this computer.
 */
export async function readNativeSubagentLog(outputFile: unknown, agentId: unknown, rootId: unknown): Promise<AgentWorkflowAgentLog | null> {
  if (typeof rootId !== 'string' || !rootId || rootId.length > 200) return null
  return await readNativeAgentLogFile(outputFile, agentId, rootId)
}
