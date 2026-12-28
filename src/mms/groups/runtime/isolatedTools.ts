import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import type { McpServerConfig } from '../../../shared/integrations'
import { mousseVersion } from '../../appVersion'
import { resolveEffectiveMcpServers } from '../../integrations/catalog/EffectiveIntegrationResolver'
import { McpManager, type McpClientFactory } from '../../integrations/mcp/McpManager'
import { mcpConfigRevision } from '../../integrations/mcp/connectionKey'
import type { SettingsStore } from '../../settings/SettingsStore'
import { calendarPin, type CalendarBindings } from '../abilities'
import { exactCall, type EventInput } from '../abilities/inputs'
import type { AbilityPorts } from './abilities'

type Pin = NonNullable<ReturnType<typeof calendarPin>>

/** Trusted local input only. The verified owner projection binds these installations,
 * endpoints, calendars and both schemas to this Group and its dedicated work profile.
 * Abort on any change of login, grants, approvals, configuration or isolation. */
export interface IsolatedToolScope {
  profileId: string
  groupId: string
  isolatedProfileId: string
  isolatedProfileRoot: string
  settings: SettingsStore
  lifetime: AbortSignal
  active(profileId: string, groupId: string, isolatedProfileId: string): boolean
  approvals: readonly { server: McpServerConfig; calendar: string; pin: Pin }[]
  bindings: CalendarBindings
}

export type IsolatedTools = Pick<AbilityPorts, 'manager' | 'isolatedProfileId' | 'bindings'> & {
  lifetime: AbortSignal
  close(): Promise<void>
}

function unavailable(): never {
  throw new Error('Group calendar unavailable')
}

function approvedEndpoint(server: McpServerConfig, pin: Pin, profileId: string) {
  if (server.source !== 'mousse' || server.scope !== 'global' || server.managed !== true ||
      server.profileId !== profileId || server.projectId || server.enabled === false ||
      server.status !== 'configured' || server.transport !== 'http' || !server.url ||
      server.authMode !== 'anonymous' || server.auth || server.command || server.cwd ||
      server.args?.length || Object.keys(server.env ?? {}).length || Object.keys(server.headers ?? {}).length ||
      !server.installationId || server.installationId !== pin.installationId ||
      (server.id !== server.installationId && server.id !== `mousse:${server.installationId}`) ||
      pin.profileId !== profileId || server.configRevision !== pin.configRevision ||
      (server.enabledTools?.length && !server.enabledTools.includes(pin.toolName)) ||
      server.deniedTools?.includes(pin.toolName)) unavailable()
  // McpRegistry computes the revision before filling in an implicit anonymous mode.
  const config = { ...server, configRevision: undefined }
  if (mcpConfigRevision(config) !== pin.configRevision &&
      mcpConfigRevision({ ...config, authMode: undefined }) !== pin.configRevision) unavailable()
  const url = new URL(server.url)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) unavailable()
}

/** The ordinary stdio transport inherits environment variables. Only anonymous,
 * non-redirecting streamable HTTPS is available here, with no OAuth or secret adapter. */
function clients(lifetime: AbortSignal, check: () => void, changed: (id: string) => void): McpClientFactory {
  return {
    async connect(server, _key, signal) {
      check()
      if (!server.url || !server.installationId) unavailable()
      const id = server.installationId
      const endpoint = new URL(server.url)
      const client = new Client({ name: 'mousse', version: mousseVersion() }, { capabilities: {} })
      const transport = new StreamableHTTPClientTransport(endpoint, {
        fetch: (input, init) => {
          check()
          if (new URL(input).href !== endpoint.href) unavailable()
          const abort = init?.signal ? AbortSignal.any([lifetime, init.signal]) : lifetime
          return fetch(input, { ...init, signal: abort, credentials: 'omit', redirect: 'error' })
        }
      })
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => changed(id))
      try {
        await client.connect(transport, { signal })
        check()
        return {
          listTools: options => client.listTools(options?.cursor ? { cursor: options.cursor } : undefined,
            { signal: options?.signal }),
          callTool: (args, options) => client.callTool(args, undefined, options),
          close: () => client.close()
        }
      } catch {
        await transport.close().catch(() => undefined)
        return unavailable()
      }
    }
  }
}

/** No global discovery, personal catalogue, provider fallback or automatic pin refresh. */
export async function provisionIsolatedTools(scope: IsolatedToolScope): Promise<IsolatedTools | undefined> {
  const { profileId, groupId, isolatedProfileId, isolatedProfileRoot, settings, bindings } = scope
  const controller = new AbortController()
  const lifetime = AbortSignal.any([controller.signal, scope.lifetime])
  if (!profileId || !groupId || !isolatedProfileId || isolatedProfileId === profileId ||
      !isAbsolute(isolatedProfileRoot) || lifetime.aborted || !scope.approvals.length) return
  const approvals = structuredClone(scope.approvals)
  const servers = new Map<string, McpServerConfig>()
  const pins = new Map<string, Pin>()
  let manager: McpManager | undefined
  let drain: Promise<void> | undefined
  function close() {
    controller.abort()
    return drain ??= manager?.shutdown() ?? Promise.resolve()
  }
  function revoke() {
    void close().catch(() => undefined)
  }
  function check() {
    if (lifetime.aborted) unavailable()
    try {
      const selected = resolveEffectiveMcpServers({
        servers: [...servers.values()], settings: settings.get().integrations.mcp,
        actor: { kind: 'agent', agentType: 'mousse' }
      })
      if (selected.length === servers.size && scope.active(profileId, groupId, isolatedProfileId) === true &&
          !lifetime.aborted) return
    } catch { /* Loss of the trusted source also ends this scope. */ }
    revoke()
    unavailable()
  }
  function changed(id: string) {
    revoke()
    for (const pin of pins.values()) {
      if (pin.installationId === id) bindings.pause(structuredClone(pin))
    }
  }
  try {
    for (const { server, calendar, pin } of approvals) {
      approvedEndpoint(server, pin, isolatedProfileId)
      const previous = servers.get(pin.installationId)
      const known = pins.get(pin.providerName)
      if (!calendar || !pin.providerName || !pin.toolName || !/^[a-f0-9]{64}$/.test(pin.schemaDigest) ||
          !/^[a-f0-9]{64}$/.test(pin.outputDigest) ||
          (pin.kind !== 'free_busy' && pin.kind !== 'create_event') ||
          (previous && !isDeepStrictEqual(previous, server)) || (known && !isDeepStrictEqual(known, pin)))
        unavailable()
      servers.set(pin.installationId, server)
      pins.set(pin.providerName, pin)
    }
    // Manager resolution accepts both forms of ID. Neither may alias another server.
    const ids = new Set<string>()
    for (const [id, server] of servers) {
      if (ids.has(id) || ids.has(server.id)) unavailable()
      ids.add(id)
      ids.add(server.id)
    }
    check()
    const isolated = new McpManager({
      context: { profileId: isolatedProfileId, profileRoot: isolatedProfileRoot, secrets: { resolveEnv: unavailable } },
      async discover(options) {
        check()
        if (options?.projectPath !== undefined) unavailable()
        return { servers: structuredClone([...servers.values()]), sources: [], diagnostics: [] }
      }
    }, settings, unavailable, { clientFactory: clients(lifetime, check, changed) })
    manager = isolated
    lifetime.addEventListener('abort', revoke, { once: true })
    for (const id of servers.keys()) {
      check()
      const tools = await isolated.listTools(id, undefined, lifetime)
      check()
      for (const pin of pins.values()) {
        if (pin.installationId !== id) continue
        const matches = tools.filter(tool => tool.toolName === pin.toolName)
        if (matches.length !== 1 || !isDeepStrictEqual(calendarPin(pin.kind, matches[0]), pin)) {
          changed(id)
          unavailable()
        }
      }
    }
    function approved(pin: Pin, calendar: unknown) {
      return approvals.some(row => row.calendar === calendar && isDeepStrictEqual(row.pin, pin))
    }
    // McpManager calls the calendar adapter's synchronous fence immediately before
    // dispatch. Only a matching live grant observed inside that call counts.
    let confirming: ((requestId: string, pin: Pin, calendar: string) => void) | undefined
    return {
      isolatedProfileId, lifetime, close,
      bindings: {
        selected(fence, kind, calendar) {
          check()
          if (fence.group !== groupId) return
          const pin = bindings.selected(fence, kind, calendar)
          if (pin && pin.kind === kind && approved(pin, calendar)) return structuredClone(pin)
        },
        assertCurrent(fence, kind, calendar, pin) {
          check()
          if (fence.group !== groupId || pin.kind !== kind || !approved(pin, calendar) ||
              !isDeepStrictEqual(bindings.selected(fence, kind, calendar), pin)) unavailable()
          bindings.assertCurrent(fence, kind, calendar, pin)
          confirming?.(fence.requestId, pin, calendar)
        },
        pause(pin) {
          if (isDeepStrictEqual(pins.get(pin.providerName), pin)) changed(pin.installationId)
        }
      },
      manager: {
        lookupTool(name) {
          check()
          if (pins.has(name)) return structuredClone(isolated.lookupTool(name))
        },
        async callTool(name, args, project, signal, actor, expected, options) {
          check()
          const pin = pins.get(name)
          if (!pin || project !== undefined || !signal || actor?.kind !== 'agent' ||
              actor.agentType !== 'mousse' || !actor.runId || options?.signIn !== false ||
              !expected?.assertDispatchActive || typeof args.calendarId !== 'string' || !approved(pin, args.calendarId) ||
              expected.installationId !== pin.installationId || expected.toolName !== pin.toolName ||
              expected.configRevision !== pin.configRevision || expected.schemaDigest !== pin.schemaDigest)
            unavailable()
          const { calendarId, ...input } = args
          const call = exactCall({ ability: pin.kind, resource: calendarId, input: input as EventInput })
          if (!isDeepStrictEqual(input, call.input)) unavailable()
          const requestId = actor.runId
          const assertActive = expected.assertDispatchActive
          const result = await isolated.callTool(name, { calendarId, ...call.input }, undefined,
            AbortSignal.any([signal, lifetime]), { kind: 'agent', agentType: 'mousse', runId: requestId,
              mcpServerIds: [pin.installationId], mcpToolIds: [name] }, {
              installationId: pin.installationId, configRevision: pin.configRevision,
              schemaDigest: pin.schemaDigest, toolName: pin.toolName, requireProfileSelection: true,
              assertDispatchActive() {
                if (confirming) unavailable()
                let authorized = false
                confirming = (id, selected, resource) => {
                  authorized = id === requestId && resource === calendarId && isDeepStrictEqual(selected, pin)
                }
                try { assertActive() } finally { confirming = undefined }
                if (!authorized) unavailable()
              }
            },
            { signIn: false, assertDispatchActive: check })
          check()
          return result
        }
      }
    }
  } catch {
    await close().catch(() => undefined)
    return undefined
  }
}
