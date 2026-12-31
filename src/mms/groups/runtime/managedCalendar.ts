import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { MousseConfigStore } from '../../config/MousseConfigStore'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import { revisionFromValue } from '../../integrations/revision'
import { canonicalPathSync, pathsOverlap } from '../../lifecycle/canonicalPath'
import { createSecretCodec } from '../../providers/secretCodec'
import { SettingsStore } from '../../settings/SettingsStore'
import type { CalendarIdentity, CalendarOwner, CalendarSettingsScope } from './calendarSettings'
import type { GoogleCalendarOffer } from './calendarCatalogue'
import { provisionGroupGoogleClient } from './googleCalendarClient'
import { requireCalendarEndpoint } from './isolatedTools'

/** The host must authenticate the managed catalogue and owner consent, including
 * the epoch and membership stay. Return a stable object until the grant ends.
 * No desktop registry, renderer settings or MCP discovery can supply this proof. */
type Approval = Omit<CalendarSettingsScope, 'codec' | 'isolatedProfileRoot' | 'settings' | 'provisionGoogleClient'> & {
  google?: GoogleCalendarOffer
  pickClient?(signal: AbortSignal): Promise<string | undefined>
}
export type CalendarApprovalSource = (identity: CalendarIdentity) => Approval | undefined

// The manager reads only this in-memory allowlist. Never assemble settings from
// a profile file or persist them into the owner's ordinary integrations.
class CalendarSettings extends SettingsStore {
  constructor(root: string, private readonly installations: readonly string[]) {
    super(MousseConfigStore.windowSettings(root))
  }

  override get() {
    const settings = this.getDefaults()
    const mcp = settings.integrations.mcp
    mcp.enabled = true
    mcp.enabledServers = [...this.installations]
    mcp.enableForMainAgent = false
    for (const agent of Object.keys(mcp.enableForAgents) as (keyof typeof mcp.enableForAgents)[])
      mcp.enableForAgents[agent] = agent === 'mousse'
    mcp.enableForAgents.mousse = true
    return settings
  }
}

export function managedCalendarOwner(installation: string, profile: string, profileId: string,
  resolve: CalendarApprovalSource): CalendarOwner {
  const cache = new WeakMap<Approval, { key: string; scope: CalendarSettingsScope }>()
  return identity => {
    if (identity.profileId !== profileId) return
    try {
      const grant = resolve({ ...identity })
      if (!grant || grant.profileId !== profileId || grant.ownerId !== identity.owner ||
          grant.groupId !== identity.groupId || grant.lifetime.aborted ||
          !grant.isolatedProfileId || [profileId, identity.nativeProfile].includes(grant.isolatedProfileId) ||
          !grant.active(profileId, grant.groupId, grant.isolatedProfileId)) return
      if (grant.google) {
        if (grant.catalogue.length || grant.servers.length || grant.google.isolatedProfileId !== grant.isolatedProfileId ||
            grant.google.lifetime.aborted || !grant.google.current()) return
      } else if (!grant.catalogue.length) return
      const key = revisionFromValue(identity)
      const existing = cache.get(grant)
      if (existing) return existing.key === key && !existing.scope.lifetime.aborted ? existing.scope : undefined
      const codec = createSecretCodec()
      if (codec.plainAtRest || !codec.osProtected?.() || !codec.canEncrypt()) return
      const { isolatedProfileId, groupId, ownerId } = grant
      const ids = grant.catalogue.map(entry => entry.installationId)
      if (new Set(ids).size !== ids.length || grant.servers.length !== ids.length) return
      for (const server of grant.servers) {
        requireCalendarEndpoint(server, isolatedProfileId)
        if (!ids.includes(server.installationId!)) return
      }
      const base = join(canonicalPathSync(installation), 'group-calendars')
      const root = join(base, revisionFromValue([profileId, groupId, identity.stay, ownerId, isolatedProfileId]))
      const safe = () => [base, root].every(path => {
        const info = lstatSync(path, { throwIfNoEntry: false })
        return !info || (info.isDirectory() && !info.isSymbolicLink())
      })
      if (!safe() || pathsOverlap(root, canonicalPathSync(profile))) return
      ensurePrivateDirectory(root)
      if (!safe()) return
      const scope: CalendarSettingsScope = {
        ...(grant.google && { google: grant.google, identity: { ...identity }, profileRoot: profile }),
        ...(grant.google && grant.pickClient && {
          async provisionGoogleClient(signal: AbortSignal) {
            const current = () => !signal.aborted && scope.active(profileId, groupId, isolatedProfileId) &&
              grant.google?.current() && codec.osProtected?.() === true && codec.canEncrypt()
            if (!current()) return false
            const json = await grant.pickClient?.(signal)
            if (!json || !current()) return false
            provisionGroupGoogleClient(root, codec, json)
            return true
          }
        }),
        profileId, groupId, ownerId, isolatedProfileId, isolatedProfileRoot: root, codec,
        settings: new CalendarSettings(root, ids), lifetime: grant.lifetime,
        servers: structuredClone(grant.servers), catalogue: structuredClone(grant.catalogue),
        active: (p, g, id) => p === profileId && g === groupId && id === isolatedProfileId &&
          !scope.lifetime.aborted && grant.lifetime === scope.lifetime && safe() &&
          grant.profileId === p && grant.groupId === g && grant.isolatedProfileId === id && grant.ownerId === ownerId &&
          grant.active(p, g, id) === true,
        consumeOwnerAction: (action, id, signal) => grant.consumeOwnerAction(action, id, signal),
        revoke: id => grant.revoke(id),
        openExternal: url => grant.openExternal(url)
      }
      cache.set(grant, { key, scope })
      return scope
    } catch {
      return undefined
    }
  }
}
