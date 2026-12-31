import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Credential } from '@earendil-works/pi-ai'
import { piInstanceId } from '../../shared/providerInstances'
import type { ProfileId } from '../../shared/profiles/ids'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { EXCLUDED_PI_PROVIDER_IDS } from '../harness/drivers/pi/supportedProviders'
import { FileCredentialStore } from '../providers/FileCredentialStore'
import { ProviderAuthService, usableCredential } from '../providers/ProviderAuthService'
import { publicModelLists } from '../providers/publicModelLists'
import { refuseOldProfile } from '../run/db/ProfileDatabase'
import { createProfilePaths, type InstallationPaths, type ProfilePaths } from './paths'
import { fields, providersUsedBy, readFields } from './profileKeyUse'

/**
 * Keys belong to a profile: each has its own `auth.json`, local servers and fetched model lists. Until then every
 * profile used one copy in the Mousse home (the old files). They are given out once (`moveKeysToProfiles`) and stay
 * for one release, so the older version still finds its keys.
 */

/** Written once every profile has its keys. */
const MOVED_FILE = 'profile-keys.json'
const LOCAL_FILE = 'local-connections.json'
const MODELS_FILE = 'models-cache.json'
/** Sign-ins whose saved token never changes. Any other gets a new token at each refresh, which ends every older copy. */
const COPYABLE_SIGN_INS: ReadonlySet<string> = new Set(['openrouter', 'github-copilot'])

/** Makes the key service of a profile. The lists anyone can read are shared: one read serves every profile. */
export function profileProviders(installation: InstallationPaths): (paths: ProfilePaths, environmentKeys: boolean) => ProviderAuthService {
  const lists = publicModelLists(installation.homeDir)
  let old: FileCredentialStore | undefined
  // A key someone removed is not left behind in the old file.
  const forgotten = async (providerId: string): Promise<void> => {
    try {
      old ??= new FileCredentialStore(installation.authJson)
      await old.delete(providerId)
    } catch (error) {
      console.warn(`The old copy of the ${providerId} key was not removed`, error instanceof Error ? error.message : String(error))
    }
  }
  return (paths, environmentKeys) => new ProviderAuthService(paths.authJson, { lists, environmentKeys, forgotten })
}

interface OldKeys {
  credentials: Map<string, Credential>
  servers: Map<string, Record<string, unknown>>
  /** Ids of removed servers, never given out again. */
  retired: string[]
  /** The model lists fetched with the keys, as saved. */
  models: Record<string, unknown>
}

interface Profile {
  paths: ProfilePaths
  store: FileCredentialStore
  used: Map<string, number>
  removed: Set<unknown>
}

function readServers(path: string): Pick<OldKeys, 'servers' | 'retired'> {
  const { connections, retired } = readFields(path)
  const servers = new Map<string, Record<string, unknown>>()
  for (const connection of Array.isArray(connections) ? connections : []) {
    const id = fields(connection).id
    if (typeof id === 'string') servers.set(id, fields(connection))
  }
  return { servers, retired: Array.isArray(retired) ? retired.filter((id): id is string => typeof id === 'string') : [] }
}

function readOldKeys(installation: InstallationPaths): OldKeys {
  // An unreadable file stops the start here, as it always did, and stays as it is.
  const store = new FileCredentialStore(installation.authJson)
  return {
    credentials: new Map(store.listProviderIds().map((id) => [id, store.get(id)!])),
    ...readServers(join(installation.homeDir, LOCAL_FILE)),
    models: fields(readFields(join(installation.homeDir, MODELS_FILE)).providers)
  }
}

/**
 * Gives each profile the keys that are its own, once, before any profile starts:
 * - a computer with one profile: all of them;
 * - with several: a key goes to each profile that used its provider, and to no other. One nobody is seen to have used
 *   goes to the default profile, so none is lost. A provider removed in a profile stays removed there;
 * - a sign-in that cannot be in two places goes to one of its users: the default profile, else the last to run it.
 *
 * The old files are only read and a profile's own keys never replaced, so an interrupted pass is simply made again.
 */
export function moveKeysToProfiles(installation: InstallationPaths, profileIds: readonly ProfileId[], defaultId: ProfileId): void {
  const moved = join(installation.homeDir, MOVED_FILE)
  if (existsSync(moved)) return
  if (![installation.authJson, join(installation.homeDir, LOCAL_FILE)].some((path) => existsSync(path))) return
  const old = readOldKeys(installation)
  const ids = [...new Set([...old.credentials.keys(), ...old.servers.keys()])]

  let complete = true
  const failed = (profileId: string, error: unknown): void => {
    // The default profile's keys are what most people have: starting without them would look like losing them.
    if (profileId === defaultId) throw error
    complete = false
    console.warn(`Profile ${profileId} did not get its keys; the next start tries again`, error instanceof Error ? error.message : String(error))
  }
  const alone = profileIds.length === 1
  const profiles = new Map<ProfileId, Profile>()
  for (const id of profileIds) {
    try {
      const paths = createProfilePaths(installation, id)
      if (!existsSync(paths.root)) continue
      const { removedInstances } = fields(readFields(paths.mousseConf).providers)
      profiles.set(id, {
        paths,
        store: new FileCredentialStore(paths.authJson),
        used: alone ? new Map() : providersUsedBy(paths.root, ids),
        removed: new Set(Array.isArray(removedInstances) ? removedInstances : [])
      })
    } catch (error) {
      failed(id, error)
    }
  }

  const owners = new Map(ids.map((id) => [id, alone ? [...profiles.keys()] : ownersOf(id, old.credentials.get(id), profiles, defaultId)]))
  for (const [profileId, profile] of profiles) {
    try {
      giveKeys(profile, old, (id) => owners.get(id)!.includes(profileId), alone, profileId === defaultId)
    } catch (error) {
      failed(profileId, error)
    }
  }
  if (complete) atomicWriteJsonSync(moved, { version: 1 })
}

function ownersOf(id: string, credential: Credential | undefined, profiles: ReadonlyMap<ProfileId, Profile>, defaultId: ProfileId): ProfileId[] {
  const users = id.startsWith('web-tool:') ? [] : [...profiles].filter(([, { used, removed }]) => used.has(id) && !removed.has(piInstanceId(id))).map(([profileId]) => profileId)
  if (!users.length) return [defaultId]
  if (credential?.type !== 'oauth' || COPYABLE_SIGN_INS.has(id)) return users
  // Where an interrupted pass already put it, it stays: that copy may have been refreshed since.
  const holder = users.find((profileId) => profiles.get(profileId)!.store.has(id))
  if (holder) return [holder]
  if (users.includes(defaultId)) return [defaultId]
  const last = (profileId: ProfileId): number => profiles.get(profileId)!.used.get(id)!
  return [users.reduce((best, profileId) => (last(profileId) > last(best) ? profileId : best))]
}

function giveKeys(profile: Profile, old: OldKeys, owns: (id: string) => boolean, alone: boolean, isDefault: boolean): void {
  const { paths, store } = profile
  const folder = dirname(paths.authJson)

  const localPath = join(folder, LOCAL_FILE)
  const own = readServers(localPath)
  const servers = new Map(own.servers)
  for (const [id, server] of old.servers) if (owns(id) && !servers.has(id) && !own.retired.includes(id)) servers.set(id, server)
  const retired = [...new Set([...own.retired, ...old.retired])].filter((id) => !servers.has(id))
  if (servers.size > own.servers.size || retired.length > own.retired.length)
    atomicWriteJsonSync(localPath, { version: 1, connections: [...servers.values()], ...(retired.length ? { retired } : {}) })

  store.addMissing([...old.credentials].filter(([id]) => owns(id)))

  // The default profile also keeps the lists of providers it uses with a key from the environment.
  const models = Object.fromEntries(Object.entries(old.models).filter(([id]) => alone || (old.credentials.has(id) ? owns(id) : isDefault)))
  if (Object.keys(models).length && !existsSync(join(folder, MODELS_FILE))) atomicWriteJsonSync(join(folder, MODELS_FILE), { version: 1, providers: models })

  settleEntries(profile, old, owns)
}

/** Every saved key had an entry in every profile. Now a profile lists what it has a key for, or set up by hand. */
function settleEntries({ paths, store, used, removed }: Profile, old: OldKeys, owns: (id: string) => boolean): void {
  // A profile this version cannot open keeps its settings as they are.
  try {
    refuseOldProfile(paths.root)
  } catch {
    return
  }
  const conf = readFields(paths.mousseConf)
  // Settings that cannot be read are set aside when the profile opens. They are not replaced here.
  if (existsSync(paths.mousseConf) && !Object.keys(conf).length) return
  const providers = fields(conf.providers)
  const instances = { ...fields(providers.instances) }
  let changed = false
  for (const [id, credential] of old.credentials) {
    const instanceId = piInstanceId(id)
    if (!owns(id) || removed.has(instanceId) || Object.hasOwn(instances, instanceId)) continue
    if (id.startsWith('web-tool:') || EXCLUDED_PI_PROVIDER_IDS.has(id) || !usableCredential(id, credential)) continue
    instances[instanceId] = { driver: 'pi', enabled: true }
    changed = true
  }
  for (const id of new Set([...old.credentials.keys(), ...old.servers.keys()])) {
    const instanceId = piInstanceId(id)
    const entry = fields(instances[instanceId])
    // A profile that used a sign-in only one can keep still lists it, to sign in again.
    if (owns(id) || used.has(id) || store.has(id) || entry.driver !== 'pi' || Object.keys(entry).some((name) => name !== 'driver' && name !== 'enabled')) continue
    delete instances[instanceId]
    changed = true
  }
  if (changed) atomicWriteJsonSync(paths.mousseConf, { ...conf, providers: { ...providers, instances } })
}
