/**
 * Issue #142: the guidance about subagents lives in one module and reaches the Mousse MCP server
 * and a subagent's first prompt from there.
 */
import { describe, expect, it } from 'vitest'
import { dispatchDelegationTool, type DelegationToolHost } from '../../src/mms/run/mcp/appTools/delegation'

describe('the delegation tools models are offered', () => {
  it('the older names still dispatch, for replayed transcripts', async () => {
    const calls: string[] = []
    const record = (name: string) => async () => { calls.push(name); return {} }
    const host: DelegationToolHost = {
      delegateTask: record('delegateTask'), continueSubagent: record('continueSubagent'), answerSubagent: record('answerSubagent'),
      taskStatus: record('taskStatus'), taskCancel: record('taskCancel'), listDelegations: () => { calls.push('listDelegations'); return [] },
      listSubagents: () => { calls.push('listSubagents'); return [] }, reportResult: record('reportResult'),
      named: { create: record('create'), createBatch: record('createBatch'), recall: record('recall') }
    }
    const call = (name: string, args: Record<string, unknown>) => ({ type: 'toolCall' as const, id: 'id', name, arguments: args })
    await dispatchDelegationTool(host, call('create_subagent', { name: 'A', task: 'x' }))
    await dispatchDelegationTool(host, call('create_subagents', { agents: [{ name: 'A', task: 'x' }] }))
    await dispatchDelegationTool(host, call('recall_subagent', { agent: 'A', task: 'x' }))
    await dispatchDelegationTool(host, call('integrate_subagent', { agent: 'A' }))
    await dispatchDelegationTool(host, call('list_delegations', {}))
    expect(calls).toEqual(['create', 'createBatch', 'recall', 'reportResult', 'listDelegations'])
  })
})
