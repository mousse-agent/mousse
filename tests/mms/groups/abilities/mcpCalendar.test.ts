import { expect, it, vi } from 'vitest'
import type { McpManager } from '../../../../src/mms/integrations/mcp/McpManager'
import { calendarPin, mcpCalendar } from '../../../../src/mms/groups/abilities/mcpCalendar'
import { answerGroup } from '../../../../src/mms/groups/abilities/execute'
import { call, fixture } from './fixture'

function calendar() {
  const { work, signal, oneShot } = fixture()
  const times = { start: { type: 'integer' }, end: { type: 'integer' } }
  const provenance = {
    profileId: 'isolated', serverId: 'server', installationId: 'calendar-service',
    configRevision: 'v1', toolName: 'busy', providerName: 'calendar_busy'
  }
  const descriptor = {
    ...provenance, id: 'tool', serverName: 'Calendar', readOnlyHint: true,
    inputSchema: { type: 'object', properties: { ...times, calendarId: { type: 'string' } } },
    outputSchema: { type: 'object', properties: {
      busy: { type: 'array', items: { type: 'object', properties: times } }
    } }
  }
  const pin = calendarPin('free_busy', descriptor)
  const pause = vi.fn()
  const dispatch = vi.fn()
  const row = { start: 20, end: 30 }
  const callTool = vi.fn<McpManager['callTool']>(async (_, args, _project, _signal, _actor, expected) => {
    expected?.assertDispatchActive?.()
    dispatch(args)
    return { provenance, isError: false, structuredContent: { busy: [row] }, text: 'SECRET', content: [] }
  })
  const adapter = mcpCalendar({ lookupTool: () => descriptor, callTool }, {
    selected: () => pin, pause, assertCurrent: () => {}
  })
  const run = () => answerGroup({ ...work, ...adapter }, 'req', signal, call)
  return { descriptor, pause, dispatch, row, run, oneShot, callTool }
}

it('pins both schemas, sends only fixed arguments and never gives fallback MCP text to the model', async () => {
  const { run, dispatch, oneShot, callTool } = calendar()
  expect(await run()).toEqual({ do: 'done' })
  expect(dispatch).toHaveBeenCalledWith({ calendarId: 'calendar', start: 0, end: 100 })
  expect(callTool.mock.calls[0][6]).toMatchObject({ signIn: false })
  expect(JSON.stringify(oneShot.mock.calls)).not.toContain('SECRET')
  expect(oneShot.mock.calls[0][0].prompt).toContain('1970-01-01T00:00:00.020Z')
})

it('refuses unstructured tools even if marked read-only and pauses a changed tool before dispatch', async () => {
  const { descriptor, run, pause, dispatch } = calendar()
  expect(calendarPin('free_busy', { ...descriptor, outputSchema: { type: 'string' } })).toBeUndefined()
  descriptor.outputSchema.properties.busy.items.properties.start.type = 'string'
  expect(await run()).toEqual({ do: 'hold' })
  expect(dispatch).not.toHaveBeenCalled()
  expect(pause).toHaveBeenCalledTimes(1)
})

it('pauses on undeclared free text in a structured row without forwarding even the times', async () => {
  const { row, run, pause, oneShot } = calendar()
  Object.assign(row, { names: 'SECRET' })
  expect(await run()).toEqual({ do: 'hold' })
  expect(pause).toHaveBeenCalledTimes(1)
  expect(oneShot).not.toHaveBeenCalled()
})
