import { useMemo, useRef } from 'react'
import { agentWorkflowsOfMessages, type AgentWorkflowRun } from '../chat/adapters/agentWorkflows'
import type { ChatMessage } from '../../shared/types'
import { useAppStore } from '../stores/appStore'
import { useBackgroundLive } from './useNativeSubagents'

const NONE: AgentWorkflowRun[] = []

/**
 * The workflows the open thread's runtime ran (Claude Code's `Workflow` calls), read from its loaded transcript, in
 * order. Empty for a thread that is not the open one: only that one's messages are loaded.
 */
export function useAgentWorkflows(threadId: string | null | undefined): AgentWorkflowRun[] {
  const messages = useAppStore((s) => (threadId && s.activeThreadId === threadId ? s.messages : undefined))
  const live = useBackgroundLive(threadId)
  // A streamed reply changes the messages on every delta but rarely a run's row: the same rows give the same list.
  const previous = useRef<{ rows: ChatMessage[]; live: boolean; runs: AgentWorkflowRun[] }>({ rows: [], live, runs: NONE })
  return useMemo(() => {
    const rows = (messages ?? []).filter((message) => message.activity?.kind === 'agent_workflow')
    const last = previous.current
    if (last.live === live && rows.length === last.rows.length && rows.every((row, index) => row === last.rows[index])) return last.runs
    const runs = rows.length ? agentWorkflowsOfMessages(rows, live) : NONE
    previous.current = { rows, live, runs }
    return runs
  }, [messages, live])
}
