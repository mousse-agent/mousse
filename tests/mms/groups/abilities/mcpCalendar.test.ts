import { expect, it, vi } from 'vitest'
import type { McpManager } from '../../../../src/mms/integrations/mcp/McpManager'
import { calendarPin, mcpCalendar } from '../../../../src/mms/groups/abilities/mcpCalendar'
import { answerGroup } from '../../../../src/mms/groups/abilities/execute'
import { call, fixture } from './fixture'
import { groupAbilities, type AbilityPorts, type ActionRecord } from '../../../../src/mms/groups/runtime/abilities'

function calendar() {
  const { work, signal, oneShot, publish, snapshot } = fixture()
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
  const manager = { lookupTool: () => descriptor, callTool }
  const bindings = { selected: () => pin, pause, assertCurrent: () => {} }
  const adapter = mcpCalendar(manager, bindings)
  const run = () => answerGroup({ ...work, ...adapter }, 'req', signal, call)
  return { descriptor, pause, dispatch, row, run, oneShot, callTool, manager, bindings, work, signal, publish, snapshot }
}

function runtime() {
  const base = calendar()
  const lifetime = new AbortController()
  const unavailable = async (): Promise<never> => { throw new Error('Unavailable') }
  const ports: AbilityPorts = {
    profileId: 'owner', groupId: 'g', isolatedProfileId: 'isolated', lifetime: lifetime.signal,
    active: (profile, group) => profile === 'owner' && group === 'g',
    manager: base.manager, bindings: base.bindings,
    harness: {
      oneShot: base.oneShot,
      titleListing: () => ({ entries: [{ instanceId: 'account', driver: 'driver', label: 'provider',
        models: [{ id: 'chosen', label: 'model', state: 'held' }] }] })
    },
    personal: { list: unavailable, admit: unavailable },
    journal: { read: unavailable, append: unavailable },
    transport: {
      async lookup() { return 'absent' },
      async commit({ opId, commitment, fence, message }) {
        if (message.kind !== 'answer') throw new Error('Unexpected publication')
        await base.publish(fence, message.result)
        return { opId, commitment }
      }
    },
    work: { ...base.work, confirmations: () => [] }
  }
  const answer = () => groupAbilities(ports).answer('req', base.signal, call)
  return { ...base, ports, lifetime, answer }
}

it('holds on a mismatched Group, manager or model, then publishes only the recovered isolated answer', async () => {
  const { ports, snapshot, answer, oneShot, publish, dispatch } = runtime()
  snapshot.state.group = 'other'
  expect(await answer()).toEqual({ do: 'hold' })
  snapshot.state.group = 'g'
  ports.isolatedProfileId = 'owner'
  expect(await answer()).toEqual({ do: 'hold' })
  expect(dispatch).not.toHaveBeenCalled()
  ports.isolatedProfileId = 'isolated'
  const listing = ports.harness.titleListing
  ports.harness.titleListing = () => ({ entries: [] })
  expect(await answer()).toEqual({ do: 'hold' })
  expect(oneShot).not.toHaveBeenCalled()
  ports.harness.titleListing = listing
  expect(await answer()).toEqual({ do: 'done' })
  expect(publish).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(oneShot.mock.calls)).not.toContain('SECRET')
})

it('losing the verified profile during generation suppresses publication and future tool calls', async () => {
  const { lifetime, answer, oneShot, publish, dispatch } = runtime()
  oneShot.mockImplementationOnce(async () => {
    lifetime.abort()
    return { text: 'late' }
  })
  expect(await answer()).toEqual({ do: 'hold' })
  expect(await answer()).toEqual({ do: 'hold' })
  expect(publish).not.toHaveBeenCalled()
  expect(dispatch).toHaveBeenCalledTimes(1)
})

it('recovers a lost publication receipt and refuses a different answer under the same operation', async () => {
  const { ports, answer, oneShot } = runtime()
  let receipt: { opId: string; commitment: string } | undefined
  const commit = vi.fn<AbilityPorts['transport']['commit']>(async ({ opId, commitment }) => {
    receipt = { opId, commitment }
    throw new Error('receipt lost')
  })
  ports.transport = { lookup: async () => receipt ?? 'absent', commit }
  expect(await answer()).toEqual({ do: 'done' })
  expect(await answer()).toEqual({ do: 'done' })
  oneShot.mockResolvedValueOnce({ text: 'changed answer' })
  expect(await answer()).toEqual({ do: 'hold' })
  expect(commit).toHaveBeenCalledTimes(1)
})

it('revocation while looking up a delivery blocks the write even when the operation is absent', async () => {
  const { ports, answer, publish } = runtime()
  ports.transport.lookup = async () => {
    ports.active = () => false
    return 'absent'
  }
  expect(await answer()).toEqual({ do: 'hold' })
  expect(publish).not.toHaveBeenCalled()
})

it('retries sealed delivery after restart without creating another event or disclosing tool text', async () => {
  const { ports, descriptor, signal, oneShot } = runtime()
  const tool = {
    ...descriptor, toolName: 'create', providerName: 'calendar_create', readOnlyHint: false,
    inputSchema: { type: 'object', properties: {
      ...descriptor.inputSchema.properties, title: { type: 'string' }, invitees: { type: 'array' }
    } },
    outputSchema: { type: 'object', properties: { eventId: { type: 'string' } } }
  }
  ports.bindings.selected = () => calendarPin('create_event', tool)
  const create = vi.fn<McpManager['callTool']>(async () => ({
    provenance: tool, isError: false, structuredContent: { eventId: 'created' }, text: 'SECRET', content: []
  }))
  ports.manager = { lookupTool: () => tool, callTool: create }
  let row: ActionRecord | undefined
  ports.journal = {
    async read() { return row },
    async append(_, expected, next) {
      if (row !== expected) return false
      row = next
      return true
    }
  }
  const commit = vi.fn<AbilityPorts['transport']['commit']>(async ({ opId, commitment }) => ({ opId, commitment }))
  ports.transport.commit = commit.mockRejectedValueOnce(new Error('offline'))
  const event = { ability: 'create_event' as const, resource: 'calendar',
    input: { start: 10, end: 20, title: 'Meeting', invitees: ['sam@example.org'] } }
  const run = () => groupAbilities(ports).run('req', signal, event)
  const ask = await run()
  if (ask.do !== 'ask') throw new Error('Expected confirmation')
  expect(create).not.toHaveBeenCalled()
  ports.work.confirmations = () => [{ ...ask.confirmation, expires: 200 }]
  expect(await run()).toEqual({ do: 'hold' })
  expect(await run()).toEqual({ do: 'done' })
  expect(create).toHaveBeenCalledTimes(1)
  expect(create.mock.calls[0][1]).toEqual({ calendarId: 'calendar', ...event.input })
  expect(commit.mock.calls[1][0].message).toMatchObject({ kind: 'result', data: { eventId: 'created' } })
  expect(JSON.stringify(commit.mock.calls)).not.toContain('SECRET')
  expect(oneShot).not.toHaveBeenCalled()
})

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
