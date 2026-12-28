import type { McpToolDescriptor } from '../../../shared/integrations'
import type { McpManager } from '../../integrations/mcp/McpManager'
import { revisionFromValue } from '../../integrations/revision'
import type { AbilityWork } from './actions'
import type { Fence } from './execute'
import { exactCall, type CalendarCall } from './inputs'

type Kind = CalendarCall['ability']
type Pin = {
  grantId?: string
  kind: Kind
  installationId: string
  toolName: string
  providerName: string
  configRevision: string
  schemaDigest: string
  outputDigest: string
  profileId: string
}

export interface CalendarBindings {
  /** Only Mousse-recognized calendar implementations reviewed by the owner. A server hint never grants a read. */
  selected(fence: Fence, kind: Kind, calendar: string): Pin | undefined
  /** Verify the signed grant, owner selection and local profile at final dispatch. */
  assertCurrent(fence: Fence, kind: Kind, calendar: string, pin: Pin): void
  /** Invalidate the reviewed binding until its owner explicitly approves the new version. */
  pause(pin: Pin): void
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Called at owner selection, never to refresh an existing binding on the fly. */
export function calendarPin(kind: Kind, tool: McpToolDescriptor, grantId?: string): Pin | undefined {
  const { installationId, configRevision, profileId, providerName, toolName, inputSchema, outputSchema } = tool
  if (!installationId || !configRevision || !profileId || !providerName || !toolName || tool.schemaError ||
      inputSchema?.type !== 'object' || outputSchema?.type !== 'object' ||
      !record(inputSchema.properties) || !record(outputSchema.properties)) return
  const input = inputSchema.properties
  const output = outputSchema.properties
  const has = (name: string, type: string) => record(input[name]) && input[name].type === type
  if (!has('calendarId', 'string') || !has('start', 'integer') || !has('end', 'integer')) return
  if (kind === 'free_busy') {
    if (!record(output.busy) || output.busy.type !== 'array' || !record(output.busy.items) ||
        !record(output.busy.items.properties)) return
    const { start, end } = output.busy.items.properties
    if (!record(start) || start.type !== 'integer' || !record(end) || end.type !== 'integer') return
  } else if (kind !== 'create_event' || !has('title', 'string') || !has('invitees', 'array') ||
      !record(output.eventId) || output.eventId.type !== 'string') return
  return {
    kind, installationId, configRevision, profileId, providerName, toolName, ...(grantId && { grantId }),
    schemaDigest: revisionFromValue(inputSchema), outputDigest: revisionFromValue(outputSchema)
  }
}

/** The manager must belong to the isolated Group work profile. No raw tool or connection reaches the model. */
export function mcpCalendar(manager: Pick<McpManager, 'lookupTool' | 'callTool'>,
  bindings: CalendarBindings): Pick<AbilityWork, 'busy' | 'create'> {
  async function call(fence: Fence, proposal: CalendarCall, signal: AbortSignal) {
    const { ability, resource, input } = exactCall(proposal)
    const selected = bindings.selected(fence, ability, resource)
    if (!selected) throw new Error('No reviewed calendar')
    const pin = { ...selected }
    function changed(): never {
      bindings.pause(pin)
      throw new Error('Calendar tool changed')
    }
    const check = () => {
      signal.throwIfAborted()
      bindings.assertCurrent(fence, ability, resource, pin)
      const live = manager.lookupTool(pin.providerName)
      if (!live) throw new Error('Calendar unavailable')
      // The isolated manager checks the selected grant against the protected session.
      const actual = calendarPin(ability, live, pin.grantId)
      if (!actual || revisionFromValue(pin) !== revisionFromValue(actual)) changed()
    }
    check()
    const result = await manager.callTool(pin.providerName, { calendarId: resource, ...input }, undefined, signal,
      { kind: 'agent', agentType: 'mousse', runId: fence.requestId, mcpServerIds: [pin.installationId], mcpToolIds: [pin.providerName] },
      { ...pin, assertDispatchActive: check }, { signIn: false })
    check()
    const { provenance, structuredContent: data } = result
    if (result.isError) throw new Error('Calendar unavailable')
    if (provenance.profileId !== pin.profileId || provenance.configRevision !== pin.configRevision ||
        provenance.installationId !== pin.installationId || provenance.toolName !== pin.toolName ||
        provenance.providerName !== pin.providerName || !record(data)) return changed()
    return { data, changed }
  }
  return {
    async busy(fence, resource, input, signal) {
      const { data, changed } = await call(fence, { ability: 'free_busy', resource, input }, signal)
      if (Object.keys(data).length !== 1 || !Array.isArray(data.busy)) return changed()
      return Array.from(data.busy, (row: unknown) => {
        if (!record(row) || Object.keys(row).length !== 2 ||
            typeof row.start !== 'number' || typeof row.end !== 'number' ||
            !Number.isSafeInteger(row.start) || !Number.isSafeInteger(row.end) || row.end <= row.start)
          return changed()
        return { start: row.start, end: row.end }
      })
    },
    async create(fence, resource, input, signal) {
      const { data, changed } = await call(fence, { ability: 'create_event', resource, input }, signal)
      if (Object.keys(data).length !== 1 || typeof data.eventId !== 'string' ||
          !/^[A-Za-z0-9_-]{1,256}$/.test(data.eventId)) return changed()
      return { eventId: data.eventId }
    }
  }
}
