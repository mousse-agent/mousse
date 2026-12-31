import { DomainRpcError, type TrustedProfileBinding } from '../protocol/domainRegistry'
import type { MmsProfileServices } from '../MmsProfileServices'
import { PROFILES_V1_CAPABILITY } from '../../shared/profiles/types'

const INSTALLATION_METHODS = new Set([
  'health',
  'capabilities',
  'daemon.shutdown',
  'events.subscribe',
  'gui.devtoolsPoll',
  'gui.devtoolsRespond'
])

/** Everything else is a profile's own, its providers, keys and usage included. */
export function isInstallationMethod(method: string): boolean {
  if (INSTALLATION_METHODS.has(method)) return true
  if (method.startsWith('profiles.')) return true
  // The desktop app's update requests belong to the whole service (`registerRemoteUpdateMethods`).
  if (method.startsWith('updates.remote.')) return true
  return false
}

export async function resolveBoundServices(args: {
  installation: MmsProfileServices
  method: string
  binding?: TrustedProfileBinding
  capabilities: ReadonlySet<string>
}): Promise<{ services: MmsProfileServices; binding?: TrustedProfileBinding }> {
  if (isInstallationMethod(args.method)) {
    return { services: args.installation, binding: args.binding }
  }
  const host = args.installation.getInstallationHost()
  if (!host) return { services: args.installation, binding: args.binding }

  if (!args.binding) {
    // Counting the profiles reads every one of them, so only a request without a profile does it.
    if (host.activeProfileCount() <= 1) {
      const defaultId = host.getDefaultProfileId()
      return {
        services: args.installation,
        binding: { profileId: defaultId, epoch: 1 }
      }
    }
    const hasProfiles = args.capabilities.has(PROFILES_V1_CAPABILITY)
    throw new DomainRpcError(
      hasProfiles ? 'profile_binding_required' : 'upgrade_required',
      hasProfiles
        ? 'Bind this connection to a profile before personal operations'
        : 'Multiple profiles exist; upgrade the client and bind a profile'
    )
  }

  // Read on every request, so a profile archived meanwhile (by this or another process) is refused at once. The read
  // costs a `stat` of the two registry files while they are unchanged (`ProfileManager`), and the record is passed on
  // rather than read again.
  const record = host.manager.get(args.binding.profileId)
  if (record.status !== 'active') {
    throw new DomainRpcError('profile_archived', 'Bound profile is not active')
  }
  const services = await host.getProfileServices(record.id, record)
  return { services, binding: args.binding }
}
