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
import type { GoogleCalendarOffer } from './calendarCatalogue'
import { bindGoogleCalendar } from './googleCalendarTools'
import type { CalendarSignIn, CalendarSession } from './isolatedSignIn'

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
  signIn: CalendarSignIn
  google?: GoogleCalendarOffer
  approvals: readonly { server: McpServerConfig; calendar: string; providerCalendarId: string; pin: Pin }[]
  bindings: CalendarBindings
}

export type IsolatedTools = Pick<AbilityPorts, 'manager' | 'isolatedProfileId' | 'bindings'> & {
  lifetime: AbortSignal
  close(): Promise<void>
}

function unavailable(): never {
  throw new Error('Group calendar unavailable')
}

export function requireCalendarEndpoint(server: McpServerConfig, profileId: string) {
  if (server.source !== 'mousse' || server.scope !== 'global' || server.managed !== true ||
      server.profileId !== profileId || server.projectId || server.enabled === false ||
      server.status !== 'configured' || server.transport !== 'http' || !server.url ||
      server.authMode !== 'oauth' || server.auth?.clientSecret !== undefined || server.command || server.cwd ||
      server.args?.length || Object.keys(server.env ?? {}).length || Object.keys(server.headers ?? {}).length ||
      !server.installationId || !server.configRevision ||
      (server.id !== server.installationId && server.id !== `mousse:${server.installationId}`)) unavailable()
  // Discovery computes the revision before filling in an implicit OAuth mode.
  const config = { ...server, configRevision: undefined }
  if (mcpConfigRevision(config) !== server.configRevision &&
      (!(server.auth?.clientId || server.auth?.scopes?.length) ||
       mcpConfigRevision({ ...config, authMode: undefined }) !== server.configRevision)) unavailable()
  const url = new URL(server.url)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) unavailable()
}

/** Only the sealed provider's endpoint-bound fetch. No SDK OAuth challenge handler:
 * an expired account requires another explicit Connect from the owner. */
function clients(lifetime: AbortSignal, sessions: ReadonlyMap<string, CalendarSession>,
  check: () => void, changed: (id: string) => void): McpClientFactory {
  return {
    async connect(server, _key, signal) {
      check()
      if (!server.url || !server.installationId) unavailable()
      const id = server.installationId
      const session = sessions.get(id)
      if (!session || session.lifetime.aborted) unavailable()
      const endpoint = new URL(server.url)
      const client = new Client({ name: 'mousse', version: mousseVersion() }, { capabilities: {} })
      const transport = new StreamableHTTPClientTransport(endpoint, {
        fetch: (input, init) => {
          check()
          if (new URL(input).href !== endpoint.href) unavailable()
          const abort = AbortSignal.any([lifetime, session.lifetime, ...(init?.signal ? [init.signal] : [])])
          return session.fetch(input, { ...init, signal: abort, credentials: 'omit', redirect: 'error' })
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

export function calendarManager(scope: Pick<IsolatedToolScope, 'isolatedProfileId' | 'isolatedProfileRoot' | 'settings'>,
  servers: readonly McpServerConfig[], sessions: ReadonlyMap<string, CalendarSession>, lifetime: AbortSignal,
  check: () => void, changed: (id: string) => void) {
  return new McpManager({
    context: { profileId: scope.isolatedProfileId, profileRoot: scope.isolatedProfileRoot,
      secrets: { resolveEnv: unavailable } },
    async discover(options) {
      check()
      if (options?.projectPath !== undefined) unavailable()
      return { servers: structuredClone([...servers]), sources: [], diagnostics: [] }
    }
  }, scope.settings, unavailable, { clientFactory: clients(lifetime, sessions, check, changed) })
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
  const sessions = new Map<string, CalendarSession>()
  const pins = new Map<string, Pin>()
  let manager: McpManager | undefined
  let google: ReturnType<typeof bindGoogleCalendar> | undefined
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
      const selected = google ? google.current() : resolveEffectiveMcpServers({
        servers: [...servers.values()], settings: settings.get().integrations.mcp,
        actor: { kind: 'agent', agentType: 'mousse' }
      }).length === servers.size
      if (selected && scope.active(profileId, groupId, isolatedProfileId) === true &&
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
  async function prepareMcp() {
    for (const { server, calendar, pin } of approvals) {
      requireCalendarEndpoint(server, isolatedProfileId)
      if (server.installationId !== pin.installationId || pin.profileId !== isolatedProfileId ||
          server.configRevision !== pin.configRevision ||
          (server.enabledTools?.length && !server.enabledTools.includes(pin.toolName)) ||
          server.deniedTools?.includes(pin.toolName)) unavailable()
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
    for (const [id, server] of servers) {
      const session = await scope.signIn.session(scope, server, approvals.filter(a => a.pin.installationId === id), lifetime)
      if (!session || session.lifetime.aborted) unavailable()
      session.lifetime.addEventListener('abort', revoke, { once: true, signal: lifetime })
      sessions.set(id, session)
      check()
    }
    const isolated = calendarManager(scope, [...servers.values()], sessions, lifetime, check, changed)
    manager = isolated
    lifetime.addEventListener('abort', revoke, { once: true })
    for (const id of servers.keys()) {
      check()
      const tools = await isolated.listTools(id, undefined, lifetime)
      check()
      for (const pin of pins.values()) {
        if (pin.installationId !== id) continue
        const matches = tools.filter(tool => tool.toolName === pin.toolName)
        const grant = sessions.get(id)?.grantId
        if (!grant || matches.length !== 1 || !isDeepStrictEqual(calendarPin(pin.kind, matches[0], grant), pin)) {
          changed(id)
          unavailable()
        }
      }
    }
  }
  try {
    if (scope.google !== undefined) {
      if (!scope.active(profileId, groupId, isolatedProfileId)) unavailable()
      google = bindGoogleCalendar(scope, approvals, lifetime)
      google.lifetime.addEventListener('abort', revoke, { once: true, signal: lifetime })
      const { pin } = approvals[0]
      pins.set(pin.providerName, pin)
      check()
    } else {
      await prepareMcp()
      check()
    }
    function approved(pin: Pin, calendar: unknown) {
      return approvals.some(row => row.calendar === calendar && isDeepStrictEqual(row.pin, pin))
    }
    // Both transports call the calendar adapter's synchronous fence immediately before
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
          if (pins.has(name)) return structuredClone(google ? google.tool : manager?.lookupTool(name))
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
          const mapping = approvals.find(a => a.calendar === calendarId && isDeepStrictEqual(a.pin, pin))
          if (!mapping) unavailable()
          const assertDispatchActive = () => {
            if (confirming) unavailable()
            let authorized = false
            confirming = (id, selected, resource) => {
              authorized = id === requestId && resource === calendarId && isDeepStrictEqual(selected, pin)
            }
            try { assertActive() } finally { confirming = undefined }
            if (!authorized) unavailable()
          }
          if (google) {
            const { assertDispatchActive: confirm, ...requested } = expected
            if (confirm !== assertActive || !isDeepStrictEqual(requested, pin) ||
                !isDeepStrictEqual(actor.mcpServerIds, [pin.installationId]) ||
                !isDeepStrictEqual(actor.mcpToolIds, [name])) unavailable()
            const result = await google.invoke(call, AbortSignal.any([signal, lifetime]), assertDispatchActive)
            check()
            return result
          }
          if (!manager) unavailable()
          const result = await manager.callTool(name, { calendarId: mapping.providerCalendarId, ...call.input }, undefined,
            AbortSignal.any([signal, lifetime]), { kind: 'agent', agentType: 'mousse', runId: requestId,
              mcpServerIds: [pin.installationId], mcpToolIds: [name] }, {
              installationId: pin.installationId, configRevision: pin.configRevision,
              schemaDigest: pin.schemaDigest, toolName: pin.toolName, requireProfileSelection: true,
              assertDispatchActive
            },
            // The manager's signIn:false opens its file provider. The injected client
            // above has only noninteractive fetch and never delegates auth to that provider.
            { assertDispatchActive: check })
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
