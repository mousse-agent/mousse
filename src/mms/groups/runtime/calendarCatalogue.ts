import { isDeepStrictEqual } from 'node:util'
import type { CalendarIdentity } from './calendarSettings'
import type { CalendarInstallations } from './calendarHost'
import type { CalendarJobs } from './calendarWorker'
import { requireCalendarEndpoint } from './isolatedTools'

type Installation = NonNullable<ReturnType<CalendarInstallations>>

/** Only an authenticated Group installation projection belongs here. A signed
 * extension URL or an ordinary MCP registry record proves neither the approved
 * issuer nor the calendar-to-ability mapping. Do not discover either from MCP. */
export function createCalendarCatalogue(source: CalendarInstallations | undefined, lifetime: AbortSignal) {
  const grants = new WeakMap<Installation, { identity: CalendarIdentity; scope: Installation }>()
  const active = new Map<string, { identity: CalendarIdentity; scope: Installation; close(): void }>()
  const key = (profile: string, group: string) => JSON.stringify([profile, group])
  const installations: CalendarInstallations = identity => {
    const resolve = source
    if (!resolve || lifetime.aborted) return
    const { profileId, groupId, nativeProfile, owner, epoch, memberId, stay } = identity
    const id = key(profileId, groupId)
    const previous = active.get(id)
    try {
      const grant = resolve({ ...identity })
      const known = grant && grants.get(grant)
      if (known && previous?.scope === known.scope && isDeepStrictEqual(known.identity, identity) &&
          known.scope.active(profileId, groupId, known.scope.isolatedProfileId)) return known.scope
      previous?.close()
      if (!grant || known || grant.lifetime.aborted || !profileId || !groupId || !nativeProfile ||
          !owner || !epoch || !memberId || !stay || grant.profileId !== profileId ||
          grant.ownerId !== owner || grant.groupId !== groupId) return
      const { isolatedProfileId, lifetime: authority } = grant
      if (!isolatedProfileId || isolatedProfileId === profileId || isolatedProfileId === nativeProfile ||
          grant.active(profileId, groupId, isolatedProfileId) !== true) return
      const servers = structuredClone(grant.servers)
      const catalogue = structuredClone(grant.catalogue)
      if (!servers.length || servers.length !== catalogue.length ||
          new Set(catalogue.map(row => row.installationId)).size !== catalogue.length) return
      for (const server of servers) requireCalendarEndpoint(server, isolatedProfileId)
      for (const row of catalogue) {
        const issuer = new URL(row.issuer)
        if (issuer.protocol !== 'https:' || issuer.href !== issuer.origin + '/' ||
            !row.tools.length || !row.calendars.length ||
            servers.filter(s => s.installationId === row.installationId).length !== 1) return
      }
      const stop = new AbortController()
      const signal = AbortSignal.any([authority, lifetime, stop.signal])
      const snapshot = { ...identity }
      const scope: Installation = {
        profileId, groupId, ownerId: owner, isolatedProfileId, servers, catalogue, lifetime: signal,
        active(p, g, isolated) {
          if (signal.aborted || p !== profileId || g !== groupId || isolated !== isolatedProfileId) return false
          try {
            if (resolve({ ...snapshot }) === grant && grant.lifetime === authority &&
                grant.ownerId === owner && grant.profileId === p && grant.groupId === g &&
                grant.isolatedProfileId === isolated && isDeepStrictEqual(servers, grant.servers) &&
                isDeepStrictEqual(catalogue, grant.catalogue) && grant.active(p, g, isolated) === true && !signal.aborted)
              return true
          } catch { /* Loss of the authenticated projection revokes existing consumers. */ }
          stop.abort()
          return false
        }
      }
      if (!scope.active(profileId, groupId, isolatedProfileId)) return
      grants.set(grant, { identity: snapshot, scope })
      active.set(id, { identity: snapshot, scope, close: () => stop.abort() })
      signal.addEventListener('abort', () => {
        if (active.get(id)?.scope === scope) active.delete(id)
      }, { once: true })
      return scope
    } catch {
      previous?.close()
      return
    }
  }
  function guard(jobs: CalendarJobs): CalendarJobs {
    return async (profileId, groupId, requestId, signal) => {
      if (!source || signal.aborted || lifetime.aborted) return
      const id = key(profileId, groupId)
      const before = active.get(id)
      if (before && !before.scope.active(profileId, groupId, before.scope.isolatedProfileId)) return
      // The first signed lookup opens liveOwner, which binds the catalogue.
      // A warm lookup must never cross a replacement while awaiting native work.
      const live = AbortSignal.any([signal, lifetime, ...(before ? [before.scope.lifetime] : [])])
      const job = await jobs(profileId, groupId, requestId, live)
      const entry = active.get(id)
      if (!job || live.aborted || !entry || (before && before !== entry)) return
      const { scope, identity } = entry
      if (!isDeepStrictEqual(identity, job.identity) ||
          job.selection.pin.profileId !== scope.isolatedProfileId ||
          !scope.active(profileId, groupId, scope.isolatedProfileId)) return
      return job
    }
  }
  return { installations, guard }
}
