import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { GroupCalendarProvider } from '../../../shared/groupPermissions'
import { atomicWriteFileSync, fsyncDirectorySync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import { resolveEffectiveMcpServers } from '../../integrations/catalog/EffectiveIntegrationResolver'
import { groupMcpOAuth } from '../../integrations/mcp/GroupMcpOAuthProvider'
import { revisionFromValue } from '../../integrations/revision'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { GroupPermissionHandlers } from '../registerPermissions'
import type { PersonalCatalogue } from '../abilities/personal'
import { validPermissionInput } from '../validation'
import { calendarResourceId, isolatedCalendarSignIn, type CalendarSignInScope } from './isolatedSignIn'
import { requireCalendarEndpoint, type IsolatedToolScope } from './isolatedTools'
import { googleCalendarTool } from './googleCalendarTools'

export const calendarMethods = [
  'groups.tools.list', 'groups.tools.signIn', 'groups.tools.cancel', 'groups.tools.remove'
] as const

export interface CalendarSettingsScope extends CalendarSignInScope {
  provisionGoogleClient?(signal: AbortSignal): Promise<boolean>
  google?: import('./calendarCatalogue').GoogleCalendarOffer
  identity?: CalendarIdentity
  profileRoot?: string
  /** Stop workers and durably invalidate this installation's saved selections before
   * replacing or removing the account. Throw if either cannot be guaranteed. */
  revoke(installationId: string): void
}

export type CalendarIdentity = {
  profileId: string; groupId: string; nativeProfile: string; owner: string
  epoch: string; memberId: string; stay: string
}
/** Return the same scope until revoked. Only the dedicated managed installation
 * may supply the catalogue, settings, owner action and protected storage. */
export type CalendarOwner = (identity: CalendarIdentity) => CalendarSettingsScope | undefined
export type PersonalCalendars = {
  isolatedProfileId: string
  lifetime: AbortSignal
  installation(resourceId: string): { isolatedProfileId: string; installationId: string; providerCalendarId: string }
  choices(signal: AbortSignal): Promise<PersonalCatalogue['calendars']>
}

type Provider = { toolId: string; name: string; installationId: string }
type Action = 'connect' | 'disconnect'

function fail(code = 'cannot_check'): never {
  throw new DomainRpcError(code, 'Group calendar unavailable.')
}

/** A lost reply, restart or replaced login must never replay a disconnect against
 * another account. Reserve before the effect. An uncertain operation stays closed. */
function operation(scope: CalendarSettingsScope, action: Action, id: string, toolId: string) {
  const { isolatedProfileRoot, profileId, groupId, isolatedProfileId, codec } = scope
  const key = revisionFromValue(['calendar-settings', profileId, groupId, isolatedProfileId, action, id])
  const intent = revisionFromValue([key, scope.ownerId, toolId])
  const dir = join(isolatedProfileRoot, 'group-calendar-operations')
  const path = join(dir, key + '.sealed')
  function seal(done: boolean) {
    const bytes = codec.encrypt(JSON.stringify({ intent, done }))
    if (!bytes?.length) fail()
    return bytes
  }
  return {
    completed() {
      const folder = lstatSync(dir, { throwIfNoEntry: false })
      if (!folder) return false
      if (!folder.isDirectory()) fail()
      const file = lstatSync(path, { throwIfNoEntry: false })
      if (!file) return false
      if (!file.isFile()) fail()
      const row = JSON.parse(codec.decrypt(readFileSync(path)) ?? 'null')
      if (row?.intent !== intent) fail('id_conflict')
      if (action === 'connect' || row.done !== true) fail('stale_revision')
      return true
    },
    reserve() {
      ensurePrivateDirectory(dir)
      if (!lstatSync(dir).isDirectory()) fail()
      writeFileSync(path, seal(false), { flag: 'wx', mode: 0o600, flush: true })
      fsyncDirectorySync(dir)
    },
    finish() {
      atomicWriteFileSync(path, seal(true), { mode: 0o600 })
    }
  }
}

/** Cache once per verified owner/Group lifetime, across window requests. Share signIn
 * with the isolated worker so cancellation and account replacement invalidate its handles. */
export function calendarSettings(scope?: CalendarSettingsScope) {
  if (!scope) return
  try {
    return createSettings(scope)
  } catch {
    return undefined
  }
}

function createSettings(scope: CalendarSettingsScope) {
  const { profileId, groupId, isolatedProfileId, isolatedProfileRoot, ownerId, codec, settings } = scope
  const stop = new AbortController()
  const lifetime = AbortSignal.any([scope.lifetime, stop.signal])
  const close = () => stop.abort()
  const providers = new Map<string, Provider>()
  const google = scope.google
  const catalogue = structuredClone(scope.catalogue)
  const servers = structuredClone(scope.servers.filter(s =>
    catalogue.some(entry => entry.installationId === s.installationId)))
  if (!profileId || !ownerId || !isolatedProfileId || isolatedProfileId === profileId ||
      !isAbsolute(isolatedProfileRoot) || !validPermissionInput('groups.tools.list', { groupId }) ||
      (google ? scope.servers.length || catalogue.length : !catalogue.length) ||
      typeof scope.consumeOwnerAction !== 'function' ||
      typeof scope.openExternal !== 'function' || typeof scope.revoke !== 'function') return

  function current(signal: AbortSignal) {
    if (lifetime.aborted || signal.aborted) fail()
    if (scope.ownerId !== ownerId || scope.profileId !== profileId || scope.groupId !== groupId ||
        scope.isolatedProfileId !== isolatedProfileId || scope.isolatedProfileRoot !== isolatedProfileRoot ||
        scope.active(profileId, groupId, isolatedProfileId) !== true || codec.plainAtRest ||
        !codec.canEncrypt() || codec.osProtected?.() !== true ||
        scope.settings !== settings || scope.codec !== codec || scope.google !== google ||
        (google ? google.lifetime.aborted || !google.current() :
          resolveEffectiveMcpServers({ servers, settings: settings.get().integrations.mcp,
            actor: { kind: 'agent', agentType: 'mousse' } }).length !== servers.length)) {
      close()
      fail()
    }
  }
  current(lifetime)
  if (google) {
    const { installationId, record } = google
    const toolId = revisionFromValue(['group-calendar-provider', profileId, groupId, isolatedProfileId,
      ownerId, installationId, record.sha256, 'https://accounts.google.com'])
    providers.set(toolId, { toolId, name: 'Google Calendar (primary)', installationId })
  }
  const ids = new Set<string>()
  for (const entry of catalogue) {
    const { installationId, issuer, calendars, tools } = entry
    if (!installationId || ids.has(installationId)) return
    ids.add(installationId)
    const matches = servers.filter(s => s.installationId === installationId)
    if (matches.length !== 1) return
    const [server] = matches
    requireCalendarEndpoint(server, isolatedProfileId)
    if (!server.name.trim() || /[\p{Cc}\p{Cs}]/u.test(server.name) ||
        !calendars.length || !tools.length ||
        calendars.some(c => !c.providerCalendarId.trim() || !c.name.trim()) ||
        tools.some(t => !t.toolName || !['free_busy', 'create_event'].includes(t.kind)) ||
        new Set(calendars.map(c => c.providerCalendarId)).size !== calendars.length ||
        new Set(tools.map(t => t.toolName)).size !== tools.length) return
    // Validate the exact managed endpoint and issuer without loading a grant or starting OAuth.
    groupMcpOAuth({ profileId, groupId, isolatedProfileId, isolatedProfileRoot, server, issuer, codec,
      lifetime, openExternal: async () => fail() })
    const toolId = revisionFromValue(['group-calendar-provider', profileId, groupId, isolatedProfileId,
      ownerId, installationId, server.configRevision, issuer])
    providers.set(toolId, { toolId, name: server.name, installationId })
  }

  const attempts = new Map<string, { controller: AbortController; finished: Promise<void> }>()
  const cancelled = new Set<string>()
  let revision = 0
  let changing = false
  let selections = new AbortController()
  let pending: { action: Action; installationId: string; reserve(): void } | undefined
  const signIn = isolatedCalendarSignIn({
    ...scope, servers, catalogue, lifetime,
    active(profile, group, isolated) {
      current(lifetime)
      return profile === profileId && group === groupId && isolated === isolatedProfileId
    },
    openExternal: url => scope.openExternal(url),
    consumeOwnerAction(action, installationId, signal) {
      if (signal.aborted || pending?.action !== action || pending.installationId !== installationId) return false
      const { reserve } = pending
      pending = undefined
      if (scope.consumeOwnerAction(action, installationId, signal) !== true) return false
      current(signal)
      reserve()
      scope.revoke(installationId)
      current(signal)
      return true
    }
  })

  async function guarded<T>(group: string, signal: AbortSignal | undefined, fn: (live: AbortSignal) => Promise<T>) {
    if (group !== groupId) fail('not_available')
    const live = signal ? AbortSignal.any([lifetime, signal]) : lifetime
    try {
      current(live)
      const request = fn(live)
      const version = revision
      const result = await request
      current(live)
      if (version !== revision) fail('stale_revision')
      return result
    } catch (error) {
      if (error instanceof DomainRpcError) fail(error.code)
      fail()
    }
  }

  async function describe(provider: Provider, signal: AbortSignal): Promise<GroupCalendarProvider> {
    const { installationId, toolId, name } = provider
    const account = await signIn.read(installationId)
    current(signal)
    if (!account) return { toolId, name, state: 'unreachable' }
    if (!account.connected) return { toolId, name, state: 'needs_sign_in' }
    const choices = await signIn.discover(installationId, signal)
    current(signal)
    return { toolId, name, state: !choices ? 'unreachable' : choices.length ? 'ready' : 'no_calendar' }
  }

  async function change(action: Action, toolId: string, id: string, signal: AbortSignal) {
    const provider = providers.get(toolId)
    if (!provider) fail('not_available')
    const record = operation(scope, action, id, toolId)
    if (record.completed()) return
    if (changing || (action === 'connect' && cancelled.has(id))) fail('stale_revision')
    const controller = new AbortController()
    const live = AbortSignal.any([controller.signal, signal])
    changing = true
    revision++
    selections.abort()
    selections = new AbortController()
    let finish: (() => void) | undefined
    if (action === 'connect') {
      const finished = new Promise<void>(resolve => { finish = resolve })
      attempts.set(id, { controller, finished })
    }
    try {
      const { installationId } = provider
      pending = { action, installationId, reserve: record.reserve }
      const changed = await signIn[action](installationId, live)
      current(live)
      if (!changed) fail()
      if (action === 'disconnect') {
        record.finish()
        return
      }
      const row = await describe(provider, live)
      current(live)
      return row
    } finally {
      pending = undefined
      if (action === 'connect') attempts.delete(id)
      changing = false
      finish?.()
    }
  }

  const handlers: Required<Pick<GroupPermissionHandlers, typeof calendarMethods[number]>> = {
    'groups.tools.list': (input, signal) => guarded(input.groupId, signal, async live => {
      if (changing || !validPermissionInput('groups.tools.list', input)) fail()
      const rows = await Promise.all([...providers.values()].map(p => describe(p, live)))
      return { providers: rows }
    }),
    'groups.tools.signIn': (input, signal) => guarded(input.groupId, signal, async live => {
      if (!validPermissionInput('groups.tools.signIn', input)) fail()
      const row = await change('connect', input.toolId, input.attemptId, live)
      if (!row || cancelled.has(input.attemptId)) fail('stale_revision')
      return row
    }),
    'groups.tools.cancel': (input, signal) => guarded(input.groupId, signal, async () => {
      if (!validPermissionInput('groups.tools.cancel', input)) fail()
      cancelled.add(input.attemptId)
      const attempt = attempts.get(input.attemptId)
      if (attempt) {
        attempt.controller.abort()
        // The sheet immediately reads the list again. Release this attempt's
        // installation and action guard before acknowledging cancellation.
        await attempt.finished
      }
      return {}
    }),
    'groups.tools.remove': (input, signal) => guarded(input.groupId, signal, async live => {
      if (!validPermissionInput('groups.tools.remove', input)) fail()
      await change('disconnect', input.toolId, input.opId, live)
      return {}
    })
  }
  function personal(): PersonalCalendars {
    if (changing) fail('stale_revision')
    const period = AbortSignal.any([lifetime, selections.signal])
    current(period)
    return {
      isolatedProfileId, lifetime: period,
      installation(resourceId) {
        current(period)
        if (google && resourceId === calendarResourceId(isolatedProfileId, google.installationId, 'primary'))
          return { isolatedProfileId, installationId: google.installationId, providerCalendarId: 'primary' }
        for (const { installationId, calendars } of catalogue) {
          for (const { providerCalendarId } of calendars) {
            if (calendarResourceId(isolatedProfileId, installationId, providerCalendarId) === resourceId)
              return { isolatedProfileId, installationId, providerCalendarId }
          }
        }
        return fail()
      },
      choices: signal => guarded(groupId, AbortSignal.any([period, signal]), async live => {
        const rows = new Map<string, PersonalCatalogue['calendars'][number]>()
        for (const { installationId } of providers.values()) {
          const choices = await signIn.discover(installationId, live)
          current(live)
          for (const { calendar, name, pin, digest } of choices ?? []) {
            const prior = rows.get(calendar)
            if (pin.profileId !== isolatedProfileId || pin.installationId !== installationId ||
                digest !== revisionFromValue(pin) || prior?.tools?.[pin.kind] ||
                (prior && prior.name !== name)) fail()
            rows.set(calendar, { id: calendar, name, tools: {
              ...prior?.tools, [pin.kind]: { name: pin.toolName, digest }
            } })
          }
        }
        return [...rows.values()]
      })
    }
  }
  // Only an already selected, authenticated owner pin can be used by the worker.
  // The worker still verifies the signed selection and checks the grant at dispatch.
  function work(bindings: IsolatedToolScope['bindings'],
    selected: Pick<IsolatedToolScope['approvals'][number], 'calendar' | 'pin'>): IsolatedToolScope | undefined {
    const { lifetime: period } = personal()
    const { calendar, pin } = structuredClone(selected)
    if (!pin.grantId || pin.profileId !== isolatedProfileId) return
    if (google) {
      if (pin.installationId !== google.installationId ||
          calendarResourceId(isolatedProfileId, google.installationId, 'primary') !== calendar) return
      const expected = googleCalendarTool(google, pin.kind, pin.grantId)
      if (!isDeepStrictEqual(expected.pin, pin)) return
      const work: IsolatedToolScope = {
        profileId, groupId, isolatedProfileId, isolatedProfileRoot, settings, bindings, signIn, google, lifetime: period,
        approvals: [{ calendar, pin, server: expected.server, providerCalendarId: 'primary' }],
        active(p, g, id) {
          if (p !== profileId || g !== groupId || id !== isolatedProfileId || period.aborted) return false
          current(period)
          return true
        }
      }
      return signIn.googleSession(work, period) ? work : undefined
    }
    const server = servers.find(row => row.installationId === pin.installationId)
    const entry = catalogue.find(row => row.installationId === pin.installationId)
    if (!server || server.configRevision !== pin.configRevision ||
        !entry?.tools.some(tool => tool.kind === pin.kind && tool.toolName === pin.toolName)) return
    const match = entry.calendars.find(row =>
      calendarResourceId(isolatedProfileId, pin.installationId, row.providerCalendarId) === calendar)
    if (!match) return
    return {
      profileId, groupId, isolatedProfileId, isolatedProfileRoot, settings, bindings, signIn, lifetime: period,
      approvals: [{ calendar, pin, server: structuredClone(server), providerCalendarId: match.providerCalendarId }],
      active(p, g, id) {
        if (p !== profileId || g !== groupId || id !== isolatedProfileId || period.aborted) return false
        current(period)
        return true
      }
    }
  }
  return { handlers, signIn, personal, work, close }
}
