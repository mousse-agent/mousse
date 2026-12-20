import { describe, expect, it, vi } from 'vitest'
import { stopAllSubagents } from '../src/renderer/components/sideCard/lineageLogic'
import { type SubagentSummary } from '../src/shared/subagents'

const NOW = Date.parse('2026-10-24T12:00:00.000Z')
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

const subagent = (id: string, patch: Partial<SubagentSummary> = {}): SubagentSummary => ({
  childThreadId: id,
  title: `Task ${id}`,
  activity: 'working',
  state: 'working',
  latestDelegationId: `delegation-${id}`,
  unread: false,
  provider: null,
  model: null,
  workspace: 'shared',
  role: null,
  createdAt: minutesAgo(30),
  updatedAt: minutesAgo(30),
  waitingOn: [],
  tasks: [],
  ...patch
})

describe('stopAllSubagents', () => {
  const fakeApi = (stopAll: () => Promise<unknown>) => {
    const aborted: string[] = []
    return { aborted, api: { stopAll, abort: async (id: string) => void aborted.push(id) } }
  }

  it.each([
    ['the daemon rejection', Object.assign(new Error('Method not allowed: subagents.stopAll'), { code: 'method_not_allowed' })],
    ['the same rejection as the renderer sees it over IPC', new Error("Error invoking remote method 'subagents:stopAll': MmsProtocolError: Method not allowed: subagents.stopAll")]
  ])('falls back to stopping each working subagent for an older daemon (%s), never the thread', async (_name, error) => {
    const { aborted, api } = fakeApi(async () => { throw error })
    await stopAllSubagents(api, 't1', [subagent('a'), subagent('b', { state: 'done' }), subagent('c', { state: 'waiting' })])
    expect(aborted.sort()).toEqual(['a', 'c'])
  })

  it('does not retry from its own list after any other failure: the call may already have run on the daemon', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { aborted, api } = fakeApi(async () => { throw new Error('request timed out') })
    await stopAllSubagents(api, 't1', [subagent('a')])
    // Another method the daemon refused is not this one.
    const other = fakeApi(async () => { throw new Error('Method not allowed: orchestrator.abort') })
    await stopAllSubagents(other.api, 't1', [subagent('a')])
    expect(other.aborted).toEqual([])
    expect(aborted).toEqual([])
    expect(warned).toHaveBeenCalled()
    warned.mockRestore()
  })
})
