/**
 * docs/plans/tool-api.md §1.3: a subagent is known by its lineage and holds what its parent holds, the owner's own
 * preferences included. A read-only subagent's lacks are reported up its tree (§2.4), and a definition turn's list is
 * held to its grants in the registry.
 */
import { describe, expect, it } from 'vitest'
import { AppToolTurns, ToolRegistry, type LacksReport, type MousseTool } from '../../src/mms/run/mcp/appTools'
import { appTurn, denied } from './appToolsFixture'

const tool = (name: string, access: MousseTool['access'], extra: Partial<MousseTool> = {}): MousseTool =>
  ({ name, description: name, inputSchema: {}, access, class: 'mutation', handler: () => ({ text: 'ok' }), ...extra }) as MousseTool

/** A read-only subagent `child` of `parent`, with a run each. */
function tree() {
  const turns = new AppToolTurns()
  turns.register(appTurn({ threadId: 'parent', runId: 'run-parent' }))
  turns.register(appTurn({ threadId: 'child', runId: 'run-child', subagent: true, modeFacts: { readOnly: false, agent: true, build: false } }))
  const reports: LacksReport[] = []
  const registry = new ToolRegistry({
    activeRunId: (threadId) => `run-${threadId}`,
    turns,
    permissionModeFor: () => 'full',
    readOnlyThread: (threadId) => threadId === 'child',
    subagentThread: (threadId) => threadId === 'child',
    parentThread: (threadId) => (threadId === 'child' ? 'parent' : undefined),
    reportLacks: (report) => void reports.push(report)
  })
    .register(tool('starts', 'startsThreads'))
  const call = (threadId: string, name: string, args: Record<string, unknown> = {}) =>
    registry.call(name, args, {
      credential: { threadId, runId: `run-${threadId}`, provider: 'codex', accessLevel: 'lineage', binding: 'drained_turn', current: () => true },
      toolCallId: 'c',
      signal: new AbortController().signal
    })
  return { registry, call, reports }
}

describe('a subagent refused what it lacks tells its tree (§2.4)', () => {
  it('its parent, which holds it, and the refusal says so', async () => {
    const { call, reports } = tree()
    const refusal = await denied(call('child', 'starts'))
    expect(refusal?.refused).toMatchObject({ code: 'lacks_capability', lacks: 'threads.start', message: expect.stringMatching(/Your parent holds this and was told/) })
    expect(refusal?.details).toMatchObject({ told: 'parent' })
    expect(reports).toEqual([{ threadId: 'child', runId: 'run-child', tool: 'starts', lacks: 'threads.start', fix: expect.any(String), to: 'parent', parentThreadId: 'parent' }])
  })
})

describe('a definition turn\'s per-turn list (§1.3 "Removed": `offered` is the per-turn definition filter)', () => {
  it('holds only what its grants name, and never a delegation tool even when granted', () => {
    const turns = new AppToolTurns()
    const grants = { builtinTools: [{ id: 'task_list' }, { id: 'integrate_delegation' }], mcpTools: [] }
    turns.register(appTurn({ threadId: 't', runId: 'r', definition: { grants, mcpTools: [] } as never }))
    const registry = new ToolRegistry({ activeRunId: () => 'r', turns })
      .register(tool('task_list', 'reads'))
      .register(tool('task_create', 'actsAsCaller'))
      .register(tool('integrate_delegation', 'actsAsCaller', { class: 'delegation' }))
    expect(registry.listForTurn('t', 'r').map((listed) => listed.name)).toEqual(['task_list'])
    // Another turn of the thread gets its stable list.
    expect(registry.listForTurn('t', undefined).map((listed) => listed.name)).toEqual(['task_list', 'task_create', 'integrate_delegation'])
  })
})
