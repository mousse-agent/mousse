export {
  canonicalizeAbsolutePath,
  isPathInsideRoot,
  joinOwnedPath,
  assertOwnedPath,
  assertProfileId,
  pathKey,
  pathsEqual
} from './pathSafety'
export {
  createInstallationPaths,
  createProfilePaths,
  INSTALLATION_MANIFEST_NAME,
  PROFILE_MANIFEST_NAME,
  PROFILES_DIR_NAME,
  type InstallationEndpointIdentity,
  type InstallationPaths,
  type ProfilePaths
} from './paths'
export { ProfileManager, type ProfileManagerOptions } from './ProfileManager'
export { ProfileRuntime } from './ProfileRuntime'
export { ProfileScopedAccess, assertSameProfile } from './ownership'
export { systemClock, type Clock } from './clock'
