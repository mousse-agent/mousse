import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { McpServerConfig } from '../../../shared/integrations'
import { GOOGLE_ENDPOINTS } from '../../extensions/extensionAccounts'
import { resolveEffectiveMcpServers } from '../../integrations/catalog/EffectiveIntegrationResolver'
import { groupMcpOAuth } from '../../integrations/mcp/GroupMcpOAuthProvider'
import { revisionFromValue } from '../../integrations/revision'
import type { SecretCodec } from '../../providers/secretCodec'
import { assertOwnedPath } from '../../profiles/pathSafety'
import { calendarPin } from '../abilities'
import { calendarManager, requireCalendarEndpoint, type IsolatedToolScope } from './isolatedTools'
import type { CalendarSettingsScope } from './calendarSettings'
import { readGroupGoogleClient } from './googleCalendarClient'
import { googleCalendarGrant, type GoogleCalendarSession } from './googleCalendarGrant'
import { googleCalendarTool } from './googleCalendarTools'

type Pin = NonNullable<ReturnType<typeof calendarPin>>
type CalendarInstallation = {
  installationId: string
  issuer: string
  calendars: readonly { providerCalendarId: string; name: string }[]
  tools: readonly { toolName: string; kind: Pin['kind'] }[]
}

/** Local verified owner projection of signed public endpoints and their HTTPS issuers,
 * never a server listing or a renderer-supplied URL. The sealed provider pins public addresses.
 * End this scope when the installation, owner, settings or catalogue changes. */
export interface CalendarSignInScope extends Pick<IsolatedToolScope,
  'profileId' | 'groupId' | 'isolatedProfileId' | 'isolatedProfileRoot' | 'settings' | 'lifetime' | 'active'> {
  /** Verified owner identity. End the scope on any change of membership stay. */
  ownerId: string
  servers: readonly McpServerConfig[]
  catalogue: readonly CalendarInstallation[]
  codec: SecretCodec
  openExternal(url: string): Promise<void>
  consumeOwnerAction(action: 'connect' | 'disconnect', installationId: string, signal: AbortSignal): boolean
}

export type CalendarSession = { fetch: typeof fetch; lifetime: AbortSignal; grantId: string }
export type CalendarSignIn = ReturnType<typeof isolatedCalendarSignIn>
export type CalendarChoice = { calendar: string; name: string; pin: Pin; digest: string }

export function calendarResourceId(profile: string, installation: string, providerCalendarId: string) {
  return revisionFromValue(['group-calendar-v1', profile, installation, providerCalendarId])
}

function requireCurrent(value: unknown): asserts value {
  if (!value) throw new Error('Group calendar unavailable')
}

type SignInScope = CalendarSignInScope & Pick<CalendarSettingsScope,
  'identity' | 'profileRoot' | 'google' | 'provisionGoogleClient'>

const googleScopes = ['https://www.googleapis.com/auth/calendar.freebusy', 'https://www.googleapis.com/auth/calendar.events']
const googlePosts = new Set<string>([GOOGLE_ENDPOINTS.token, GOOGLE_ENDPOINTS.revoke,
  'https://www.googleapis.com/calendar/v3/freeBusy',
  'https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none'])

/** Only this Group's protected client may open its grant. A replaced client
 * invalidates the old scope even if the same client is later put back. */
function googleAccess(scope: SignInScope) {
  const { google, identity, profileRoot, profileId, groupId, ownerId, isolatedProfileId,
    isolatedProfileRoot, codec } = scope
  if (!google) return
  requireCurrent(identity && identity.owner === ownerId && identity.profileId === profileId &&
    identity.groupId === groupId && profileRoot && isAbsolute(profileRoot) &&
    google.isolatedProfileId === isolatedProfileId && google.installationId &&
    !scope.servers.length && !scope.catalogue.length)
  const { installationId, record } = google
  const personalRoot = profileRoot
  const stop = new AbortController()
  const lifetime = AbortSignal.any([scope.lifetime, google.lifetime, stop.signal])
  const snapshot = { ...identity }
  let digest: string | undefined
  const check = (signal: AbortSignal) => {
    requireCurrent(!signal.aborted && !lifetime.aborted && google.current() &&
      isDeepStrictEqual(scope.identity, snapshot) && scope.active(profileId, groupId, isolatedProfileId) &&
      !codec.plainAtRest && codec.osProtected?.() === true && codec.canEncrypt())
    const client = readGroupGoogleClient(isolatedProfileRoot, codec)
    const next = client && revisionFromValue(client)
    if (digest && digest !== next) stop.abort()
    requireCurrent(!lifetime.aborted)
    digest = next
    return client
  }
  requireCurrent(check(lifetime) || scope.provisionGoogleClient)
  function grant(signal: AbortSignal) {
    const groupDesktopKeyJson = check(signal)
    if (!groupDesktopKeyJson) return
    return googleCalendarGrant({
      record, installationId, isolatedProfileId, isolatedProfileRoot,
      profileRoot: personalRoot, identity: snapshot, codec, groupDesktopKeyJson, lifetime,
      scopes: [...googleScopes],
      consentId: revisionFromValue(['group-google-primary-v1', installationId, googleScopes]),
      current() {
        try { return !!check(lifetime) } catch { return false }
      },
      openExternal: url => scope.openExternal(url),
      fetch: async (input, init) => {
        requireCurrent(typeof input === 'string' && googlePosts.has(input) &&
          init?.method === 'POST' && init.signal && !init.signal.aborted)
        // Cleanup must still be able to discard an unused token after cancellation.
        if (input !== GOOGLE_ENDPOINTS.revoke) check(init.signal)
        return fetch(input, { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store' })
      }
    })
  }
  return { grant, installationId, check }
}

/** One instance per verified Group work profile. Only connect can acquire a browser capability. */
export function isolatedCalendarSignIn(scope: SignInScope) {
  const { profileId, groupId, isolatedProfileId, isolatedProfileRoot, settings, codec, lifetime, ownerId } = scope
  const servers = structuredClone(scope.servers)
  const catalogue = structuredClone(scope.catalogue)
  const busy = new Set<string>()
  const epochs = new Map<string, AbortController>()
  const access = googleAccess(scope)
  const google = scope.google
  function googleGrant(id: string, signal: AbortSignal) {
    requireCurrent(access && access.installationId === id && !busy.has(id))
    return access.grant(signal)
  }

  function installation(id: string, signal: AbortSignal, ownerAction?: 'connect' | 'disconnect') {
    const entries = catalogue.filter(row => row.installationId === id)
    const matches = servers.filter(server => server.installationId === id)
    requireCurrent(ownerId && profileId && groupId && id && isolatedProfileId && isolatedProfileId !== profileId &&
      isAbsolute(isolatedProfileRoot) && entries.length === 1 && matches.length === 1 &&
      !codec.plainAtRest && codec.osProtected?.() === true)
    const [entry] = entries
    const [server] = matches
    requireCalendarEndpoint(server, isolatedProfileId)
    const issuer = new URL(entry.issuer)
    requireCurrent(issuer.protocol === 'https:' && issuer.href === issuer.origin + '/' &&
      entry.calendars.length && entry.tools.length &&
      new Set(entry.calendars.map(c => c.providerCalendarId)).size === entry.calendars.length &&
      entry.calendars.every(c => c.providerCalendarId.trim() && c.name.trim()) &&
      new Set(entry.tools.map(t => t.toolName)).size === entry.tools.length &&
      entry.tools.every(t => t.toolName && (t.kind === 'free_busy' || t.kind === 'create_event')))
    let epoch = epochs.get(id)
    if (!epoch) {
      epoch = new AbortController()
      epochs.set(id, epoch)
    }
    const live = AbortSignal.any([lifetime, signal, epoch.signal])
    function check() {
      requireCurrent(!live.aborted && scope.ownerId === ownerId && (ownerAction || !busy.has(id)) && codec.osProtected?.() === true &&
        scope.active(profileId, groupId, isolatedProfileId) === true &&
        resolveEffectiveMcpServers({ servers: [server], settings: settings.get().integrations.mcp,
          actor: { kind: 'agent', agentType: 'mousse' } }).length === 1)
    }
    check()
    // Provider sessions are otherwise keyed only by profile, Group and installation.
    // Neither a read nor a disconnect may touch a previous owner's grant.
    const ownerRoot = join(isolatedProfileRoot, 'owner-' + revisionFromValue(ownerId))
    const provider = groupMcpOAuth({
      profileId, groupId, isolatedProfileId,
      isolatedProfileRoot: assertOwnedPath(isolatedProfileRoot, ownerRoot), server,
      // A callback can return after authority changed but before the watch aborts.
      // Fence the provider's synchronous vault operations, including its pre-rename check.
      codec: {
        canEncrypt: () => codec.canEncrypt(),
        osProtected() { check(); return codec.osProtected?.() === true },
        encrypt(plain) { check(); return codec.encrypt(plain) },
        decrypt(bytes) { check(); return codec.decrypt(bytes) }
      },
      issuer: issuer.origin, lifetime: live,
      async openExternal(url) {
        check()
        requireCurrent(ownerAction === 'connect' && busy.has(id) && new URL(url).origin === issuer.origin)
        await scope.openExternal(url)
      }
    })
    async function load() {
      check()
      const session = await provider.load(live)
      check()
      if (!session || session.lifetime.aborted) return
      const active = AbortSignal.any([live, session.lifetime])
      const guarded: typeof fetch = async (input, init) => {
        check()
        const url = new URL(input instanceof Request ? input.url : String(input))
        requireCurrent(!active.aborted && server.url && url.href === new URL(server.url).href)
        const signal = init?.signal ? AbortSignal.any([active, init.signal]) : active
        const response = await session.fetch(input, { ...init, signal, redirect: 'error', credentials: 'omit' })
        check()
        requireCurrent(!active.aborted)
        return response
      }
      return { fetch: guarded, lifetime: active, grantId: session.grantId }
    }
    return { entry, server, check, load, provider, live }
  }

  async function change(action: 'connect' | 'disconnect', id: string, signal: AbortSignal) {
    if (busy.has(id) || signal.aborted || lifetime.aborted) return false
    if (access && id !== access.installationId) return false
    busy.add(id)
    const attempt = new AbortController()
    try {
      const live = AbortSignal.any([lifetime, signal, attempt.signal])
      requireCurrent(scope.active(profileId, groupId, isolatedProfileId) === true &&
        scope.consumeOwnerAction(action, id, live) === true)
      epochs.get(id)?.abort()
      epochs.delete(id)
      if (access) {
        let grant = access.grant(live)
        if (!grant && action === 'connect') {
          requireCurrent(await scope.provisionGoogleClient?.(live) === true)
          grant = access.grant(live)
        }
        requireCurrent(grant)
        if (action === 'disconnect') {
          await grant.revoke()
          access.check(live)
          return !grant.read()
        }
        const result = await grant.connect(live)
        access.check(live)
        return !!result.generation && grant.read()?.generation === result.generation
      }
      const next = installation(id, live, action)
      // Discard the previous protected grant before replacement. An interrupted
      // sign-in must never reactivate the old account after restart.
      await next.provider.disconnect()
      next.check()
      if (action === 'connect') await next.provider.connect(next.live)
      next.check()
      return Boolean(await next.load()) === (action === 'connect')
    } catch {
      return false
    } finally {
      attempt.abort()
      busy.delete(id)
    }
  }

  return {
    connect: (id: string, signal: AbortSignal) => change('connect', id, signal),
    disconnect: (id: string, signal: AbortSignal) => change('disconnect', id, signal),
    async read(id: string) {
      const request = new AbortController()
      try {
        if (access) return { connected: !!googleGrant(id, request.signal)?.read() }
        const target = installation(id, request.signal)
        return { connected: !!await target.load() }
      } catch {
        return undefined
      } finally {
        request.abort()
      }
    },
    async discover(id: string, signal: AbortSignal): Promise<CalendarChoice[] | undefined> {
      const request = new AbortController()
      let manager: ReturnType<typeof calendarManager> | undefined
      try {
        if (google) {
          const saved = googleGrant(id, signal)?.read()
          if (!saved) return
          const calendar = calendarResourceId(isolatedProfileId, id, 'primary')
          return (['free_busy', 'create_event'] as const).map(kind => {
            const { pin } = googleCalendarTool(google, kind, saved.generation)
            return { calendar, name: 'Google Calendar (primary)', pin, digest: revisionFromValue(pin) }
          })
        }
        const target = installation(id, AbortSignal.any([signal, request.signal]))
        const session = await target.load()
        if (!session) return
        const check = () => {
          target.check()
          requireCurrent(!session.lifetime.aborted)
        }
        manager = calendarManager(scope, [target.server], new Map([[id, session]]),
          session.lifetime, check, () => request.abort())
        const tools = await manager.listTools(id, undefined, session.lifetime)
        check()
        const choices: CalendarChoice[] = []
        for (const { toolName, kind } of target.entry.tools) {
          const found = tools.filter(t => t.toolName === toolName)
          if (found.length !== 1 || target.server.deniedTools?.includes(toolName) ||
              (target.server.enabledTools?.length && !target.server.enabledTools.includes(toolName))) continue
          const pin = calendarPin(kind, found[0], session.grantId)
          if (!pin || pin.profileId !== isolatedProfileId || pin.installationId !== id ||
              pin.configRevision !== target.server.configRevision) continue
          for (const { providerCalendarId, name } of target.entry.calendars) {
            const calendar = calendarResourceId(isolatedProfileId, id, providerCalendarId)
            choices.push({ calendar, name, pin, digest: revisionFromValue(pin) })
          }
        }
        await manager.shutdown()
        manager = undefined
        check()
        return choices
      } catch {
        return undefined
      } finally {
        request.abort()
        await manager?.shutdown().catch(() => undefined)
      }
    },
    /** Internal only. No browser capability, provider IDs or session handles cross the UI boundary. */
    googleSession(work: IsolatedToolScope, signal: AbortSignal): GoogleCalendarSession | undefined {
      if (!google || work.google !== google || work.profileId !== profileId || work.groupId !== groupId ||
          work.isolatedProfileId !== isolatedProfileId || work.isolatedProfileRoot !== isolatedProfileRoot ||
          work.settings !== settings || work.approvals.length !== 1) return
      try {
        const live = AbortSignal.any([signal, work.lifetime, lifetime])
        const { installationId } = google
        const { pin, server, calendar, providerCalendarId } = work.approvals[0]
        if (!pin.grantId || providerCalendarId !== 'primary' ||
            calendar !== calendarResourceId(isolatedProfileId, installationId, 'primary') ||
            !work.active(profileId, groupId, isolatedProfileId)) return
        const expected = googleCalendarTool(google, pin.kind, pin.grantId)
        if (!isDeepStrictEqual(pin, expected.pin) || !isDeepStrictEqual(server, expected.server)) return
        const grant = googleGrant(installationId, live)
        if (!grant || grant.read()?.generation !== pin.grantId) return
        const session = grant.session(pin.grantId)
        const active = AbortSignal.any([live, session.lifetime])
        const current = () => {
          try {
            return !active.aborted && work.active(profileId, groupId, isolatedProfileId) && session.current()
          } catch { return false }
        }
        if (!current()) return
        return { ...session, lifetime: active, current,
          async fetch(url, init, assertDispatchActive) {
            requireCurrent(current() && typeof assertDispatchActive === 'function')
            const signal = init.signal ? AbortSignal.any([active, init.signal]) : active
            // Refresh can outlive the signed step. Recheck it at the provider POST.
            const response = await session.fetch(url, { ...init, signal }, assertDispatchActive)
            requireCurrent(!signal.aborted && current())
            return response
          } }
      } catch { return }
    },
    async session(work: IsolatedToolScope, server: McpServerConfig, approvals: IsolatedToolScope['approvals'],
      signal: AbortSignal): Promise<CalendarSession | undefined> {
      const id = server.installationId
      if (!id || work.profileId !== profileId || work.groupId !== groupId ||
          work.isolatedProfileId !== isolatedProfileId || work.isolatedProfileRoot !== isolatedProfileRoot ||
          work.settings !== settings || !approvals.length) return
      const target = installation(id, signal)
      if (!isDeepStrictEqual(target.server, server)) return
      for (const { calendar, providerCalendarId, pin } of approvals) {
        if (!target.entry.tools.some(t => t.kind === pin.kind && t.toolName === pin.toolName) ||
            !target.entry.calendars.some(c => c.providerCalendarId === providerCalendarId) ||
            calendar !== calendarResourceId(isolatedProfileId, id, providerCalendarId)) return
      }
      const session = await target.load()
      if (!session || !approvals.every(row => row.pin.grantId === session.grantId)) return
      return session
    }
  }
}
