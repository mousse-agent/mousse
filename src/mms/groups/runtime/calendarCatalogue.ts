import { isDeepStrictEqual } from 'node:util'
import { deriveEffectiveAuthority } from '../../../shared/extensions/manifest'
import type { InstalledExtensionRecord } from '../../../shared/extensions/types'
import { GOOGLE_CALENDAR_ID } from '../../extensions/ExtensionCatalogService'
import type { ExtensionDomainServices } from '../../extensions/registerMethods'
import { revisionFromValue } from '../../integrations/revision'
import type { CalendarIdentity } from './calendarSettings'
import type { CalendarInstallations } from './calendarHost'
import type { CalendarJobs } from './calendarWorker'
import { requireCalendarEndpoint } from './isolatedTools'

type Installation = NonNullable<ReturnType<CalendarInstallations>>

/** Package provenance only. The extension process, profile account and secret slots
 * are never used. A separate owner action and isolated Google session are required. */
export interface GoogleCalendarOffer {
  record: InstalledExtensionRecord
  installationId: string
  isolatedProfileId: string
  lifetime: AbortSignal
  current(): boolean
}

type Extensions = Pick<ExtensionDomainServices, 'store' | 'catalog' | 'installer'>

export function googleCalendarInstallations(resolve: (profileId: string) => Extensions | undefined,
  daemon: AbortSignal): CalendarInstallations {
  const active = new Map<string, { identity: CalendarIdentity; entry: Installation; stop: AbortController }>()
  return identity => {
    const { profileId, groupId, nativeProfile, owner, epoch, memberId, stay } = identity
    const key = JSON.stringify([profileId, groupId])
    const prior = active.get(key)
    if (prior && isDeepStrictEqual(prior.identity, identity) && prior.entry.google?.current()) return prior.entry
    prior?.stop.abort()
    if (daemon.aborted || !profileId || !groupId || !nativeProfile || !owner || !epoch || !memberId || !stay) return
    const extensions = resolve(profileId)
    if (!extensions?.store.isLoaded()) return
    const { store, catalog, installer } = extensions
    const installed = store.getInstalled(GOOGLE_CALENDAR_ID)
    if (!installed || installed.pendingUpdate || installed.failure || !installed.installedAt ||
        !Number.isSafeInteger(installed.generation) || installed.generation < 1) return
    const record = structuredClone(installed)
    const proof = catalog.calendarArtifact(record)
    const generation = installer.generationLifetime(GOOGLE_CALENDAR_ID, record.generation)
    if (!proof || !generation || generation.aborted) return
    const { manifest } = record
    const servers = manifest.contributes?.mcpServers
    if (manifest.id !== GOOGLE_CALENDAR_ID || manifest.version !== record.version || manifest.publisher !== 'mousse' ||
        servers?.length !== 1 || servers[0].id !== 'google-calendar' || servers[0].transport !== 'stdio' ||
        servers[0].command !== '${extensionRoot}/bin/server.mjs' ||
        !isDeepStrictEqual(proof.artifact.effectiveAuthority, record.approvedAuthority) ||
        !isDeepStrictEqual(proof.artifact.effectiveAuthority, deriveEffectiveAuthority(manifest))) return
    const isolatedProfileId = revisionFromValue(['group-google-calendar-v1', profileId, nativeProfile, groupId, owner, memberId, stay])
    const installationId = revisionFromValue([isolatedProfileId, record.extensionId, record.version,
      record.installedAt, record.generation, record.sha256])
    const stop = new AbortController()
    const lifetime = AbortSignal.any([daemon, generation, proof.lifetime, stop.signal])
    const google: GoogleCalendarOffer = {
      record, installationId, isolatedProfileId, lifetime,
      current() {
        if (lifetime.aborted) return false
        try {
          if (resolve(profileId) === extensions && store.isLoaded() &&
              installer.isGenerationActive(GOOGLE_CALENDAR_ID, record.generation) &&
              isDeepStrictEqual(store.getInstalled(GOOGLE_CALENDAR_ID), record) &&
              catalog.calendarArtifact(record)?.lifetime === proof.lifetime && !lifetime.aborted) return true
        } catch { /* A disappearing profile ends this grant permanently. */ }
        stop.abort()
        return false
      }
    }
    if (!google.current()) return
    const entry: Installation = {
      profileId, ownerId: owner, groupId, isolatedProfileId, lifetime, google, servers: [], catalogue: [],
      active: (p, g, id) => p === profileId && g === groupId && id === isolatedProfileId && google.current()
    }
    active.set(key, { identity: { ...identity }, entry, stop })
    lifetime.addEventListener('abort', () => {
      if (active.get(key)?.entry === entry) active.delete(key)
    }, { once: true })
    return entry
  }
}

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
      const google = grant.google
      if (google ? servers.length || catalogue.length || google.isolatedProfileId !== isolatedProfileId ||
          google.lifetime !== authority || !google.current() : !servers.length) return
      if (servers.length !== catalogue.length ||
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
        ...(google && { google: { ...google, lifetime: signal, current: () => !signal.aborted && google.current() } }),
        active(p, g, isolated) {
          if (signal.aborted || p !== profileId || g !== groupId || isolated !== isolatedProfileId) return false
          try {
            if (resolve({ ...snapshot }) === grant && grant.lifetime === authority && grant.google === google &&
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
