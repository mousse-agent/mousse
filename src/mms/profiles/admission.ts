import { DomainRpcError, type TrustedProfileBinding } from '../protocol/domainRegistry'
import type { MmsProfileServices } from '../MmsProfileServices'
import { PROFILES_V1_CAPABILITY } from '../../shared/profiles/types'
import { BROWSER_SETUP_METHODS } from '../../shared/browser/setup'

const INSTALLATION_METHODS = new Set([
  ...BROWSER_SETUP_METHODS,
  'health',
  'capabilities',
  'daemon.shutdown',
  'events.subscribe',
  'gui.devtoolsPoll',
  'gui.devtoolsRespond'
])

// These responses also contain profile-local ACP credentials/catalog state.
// The pi-ai credential service remains shared between profile service instances.
// The usage methods answer for the profile's own agents (its Codex entries) next to the shared pi-ai
// providers, so each profile sees only its own. Speech and usage refuse a provider removed from the
// bound profile (`providerAccess`), so they run on it too.
const PROFILE_PROVIDER_METHODS = new Set([
  'providers.getUsage', 'providers.getSubscriptionUsage', 'providers.usageSlots', 'providers.limitTrends', 'providers.watchUsage', 'providers.getUsageFor', 'providers.useLimitReset', 'providers.setUsageProxyKey', 'providers.clearUsageProxyKey',
  'providers.synthesizeSpeech', 'providers.transcribeAudio',
  'providers.snapshots', 'providers.events', 'providers.catalog.addOptions',
  'providers.instances.add', 'providers.instances.setSecret', 'providers.instances.remove',
  'providers.instances.configure', 'providers.instances.setEnabled', 'providers.instances.install',
  'providers.instances.cancelInstall', 'providers.instances.update',
  'providers.instances.signIn', 'providers.instances.respondSignIn', 'providers.instances.signOut',
  'providers.instances.recheck', 'providers.instances.vendorSettings', 'providers.instances.setVendorSetting', 'providers.instances.modelRoute', 'providers.instances.setModelRoute', 'providers.instances.addPreview', 'providers.instances.refreshModels', 'providers.instances.refreshAllModels',
  'providers.instances.setModelPrefs',
  'providers.instances.move', 'providers.instances.removeInstall', 'providers.registry.search',
  'providers.local.detect', 'providers.local.connect', 'providers.local.setModel', 'providers.local.checkTools'
])

export function isInstallationMethod(method: string): boolean {
  if (PROFILE_PROVIDER_METHODS.has(method)) return false
  if (INSTALLATION_METHODS.has(method)) return true
  if (method.startsWith('profiles.')) return true
  // The desktop app's update requests belong to the whole service (`registerRemoteUpdateMethods`).
  if (method.startsWith('updates.remote.')) return true
  if (method.startsWith('providers.')) return true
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
