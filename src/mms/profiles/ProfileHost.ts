import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import type { DaemonEndCause } from '../run/types'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { MousseConfigStore } from '../config/MousseConfigStore'
import { MmsProfileServices } from '../MmsProfileServices'
import { refuseOldProfile } from '../run/db/ProfileDatabase'
import { openRunStore } from '../run/RunStore'
import type { MmsOptions } from '../MmsOptions'
import type { ProviderAuthService } from '../providers/ProviderAuthService'
import { DomainHandlerRegistry, DomainRpcError } from '../protocol/domainRegistry'
import type { ProfileId } from '../../shared/profiles/ids'
import type { ProfilePublicDto, ProfileRecord, ProfileRemovePreview } from '../../shared/profiles/types'
import { ProfileError, ProfileNotFoundError, ProfileRevisionConflictError } from '../../shared/profiles/errors'
import { createInstallationPaths, createProfilePaths, type InstallationPaths, type ProfilePaths } from './paths'
import { ProfileManager } from './ProfileManager'
import { assertOwnedPath, assertProfileId, canonicalizeAbsolutePath } from './pathSafety'

interface PendingProfileRemoval {
  version: 1
  profileId: ProfileId
  destinationName: string
  archivedRevision: number
  archivedRecord: ProfileRecord
  createdAt: string
}

/** How long to wait before asking again whether a refused archive's work ended; doubles up to the longest. */
const REOPEN_RETRY_MS = 500
const REOPEN_RETRY_MAX_MS = 30_000

function isProfileBusy(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'profile_busy'
}

export interface ProfileHostShared {
  /** Makes a profile's own key service (`profileProviders`). Only the default profile's uses the environment's keys. */
  providersOf: (paths: ProfilePaths, environmentKeys: boolean) => ProviderAuthService
  domains: DomainHandlerRegistry
  options?: MmsOptions
  /** Installation-owned ports are installed before a profile starts work. */
  configureServices?: (services: MmsProfileServices) => void
  /**
   * The installation's config store, when the caller already loaded it (the default profile's services read through it).
   * Every profile must share one: each store writes the whole installation file, so a second one would write back what it
   * read at start, such as what bots may do here before the owner changed it.
   */
  installationConfig?: MousseConfigStore
  /** A profile was created, archived, restored or removed (the installation's SSH endpoints follow, Phase 1b §3.3). */
  onProfilesChanged?: () => void
}

export class ProfileHost {
  readonly manager: ProfileManager
  readonly installation: InstallationPaths
  readonly installationConfig: MousseConfigStore
  private readonly cache = new Map<string, Promise<MmsProfileServices>>()
  private readonly live = new Map<string, MmsProfileServices>()
  private readonly draining = new Set<string>()
  /** Archive/removal owns the profile through its metadata/filesystem commit or rollback. */
  private readonly lifecycleMutations = new Map<string, Promise<unknown>>()
  private stopping = false
  /** The daemon is ready and its networked profiles were started: a profile started from now on starts its own. */
  private networkReady = false
  /** Set once the daemon is ready (`startAfterReadyWork`): a profile started after that runs its deferred passes at once. */
  private daemonReady = false
  private defaultServices: MmsProfileServices | null = null
  private defaultProfileId: ProfileId | null = null

  constructor(
    readonly shared: ProfileHostShared
  ) {
    this.installation = createInstallationPaths(shared.options?.homeDir ?? '')
    this.manager = ProfileManager.open(this.installation)
    this.recoverPendingRemovals()
    this.installationConfig = shared.installationConfig ?? MousseConfigStore.loadInstallation(this.installation.homeDir)
  }

  getDefaultProfileId(): ProfileId {
    if (!this.defaultProfileId) this.defaultProfileId = this.manager.getDefaultProfileId()
    return this.defaultProfileId
  }

  attachDefault(services: MmsProfileServices, profileId: ProfileId): void {
    this.shared.configureServices?.(services)
    services.setDaemonReady(() => this.daemonReady)
    this.defaultServices = services
    this.defaultProfileId = profileId
    this.live.set(profileId, services)
    this.cache.set(profileId, Promise.resolve(services))
  }

  activeProfileCount(): number {
    return this.manager.list().filter((record) => record.status === 'active').length
  }

  toPublic(record: ProfileRecord): ProfilePublicDto {
    return {
      id: record.id,
      slug: record.slug,
      displayName: record.displayName,
      color: record.color,
      avatar: record.avatar,
      status: record.status,
      revision: record.revision,
      isDefault: record.id === this.getDefaultProfileId(),
      ...(this.networked(record) ? { networked: true } : {})
    }
  }

  /** Its new networking's switch is on (read from its running services; a profile not started has none on). */
  private networked(record: ProfileRecord): boolean {
    if (record.status !== 'active') return false
    try {
      return !!this.live.get(record.id)?.netEngine.settings()?.enabled
    } catch {
      return false
    }
  }

  /** Opens an active profile. After daemon readiness, waits for its startup before exposing it to a caller. */
  async getProfileServices(profileId: string, current?: ProfileRecord): Promise<MmsProfileServices> {
    const record = current?.id === profileId ? current : this.manager.get(profileId)
    this.assertAvailable(record.id)
    if (record.status !== 'active') {
      throw new ProfileError('PROFILE_STATE', `Profile ${record.id} is not active`, {
        profileId: record.id,
        status: record.status
      })
    }
    let created = this.cache.get(record.id)
    if (!created) {
      created = this.compose(record)
      this.cache.set(record.id, created)
    }
    let services: MmsProfileServices
    try {
      services = await created
    } catch (error) {
      if (this.cache.get(record.id) === created) this.cache.delete(record.id)
      throw error
    }
    this.assertAvailable(record.id)
    this.live.set(record.id, services)
    // Creation and restore publish the active record before startup has finished.
    if (this.daemonReady && services !== this.defaultServices) {
      try {
        await services.start()
      } catch (error) {
        // Let go of, so the next open tries again. A profile that is already closing is left to that.
        await this.disposeProfile(record.id).catch(() => undefined)
        throw error
      }
      this.assertAvailable(record.id)
    }
    return services
  }

  private assertAvailable(profileId: string): void {
    if (this.stopping || this.draining.has(profileId)) {
      throw new DomainRpcError('profile_draining', 'Profile is draining; new work is unavailable', { profileId })
    }
  }

  getLive(profileId: string): MmsProfileServices | undefined {
    return this.live.get(profileId)
  }

  /** Every profile whose services are running, the default included. */
  liveServices(): MmsProfileServices[] {
    return [...this.live.values()]
  }

  async startActiveProfiles(): Promise<void> {
    for (const record of this.manager.list()) {
      if (record.status !== 'active') continue
      const services = await this.getProfileServices(record.id)
      await services.start()
    }
  }

  /**
   * Starts the network engine and helper of each running profile whose networking switch is on (design §1). Called
   * in the background once the daemon published its readiness: the engine's database, identity bootstrap and
   * tombstone sweep, and the helper's launch, never delay it. Each profile starts on its own, and a failure marks
   * only that profile.
   */
  /**
   * The daemon is ready: each running profile begins the passes its start left for now (`startAfterReadyWork`), in the
   * background. A profile started later begins them at the end of its start.
   */
  startAfterReadyWork(): void {
    this.daemonReady = true
    for (const services of this.live.values()) services.startAfterReadyWork()
  }

  async startNetworkedProfiles(): Promise<void> {
    this.networkReady = true
    for (const record of this.manager.list()) {
      if (this.stopping || record.status !== 'active') continue
      await this.startNetworking(record.id)
    }
  }

  /**
   * Starts one profile's networking, once the daemon is ready (before that, `startNetworkedProfiles` does): for a
   * profile that starts later (restored, or started again after a failed archive).
   */
  async startNetworking(profileId: string): Promise<void> {
    if (!this.networkReady || this.stopping) return
    const services = this.live.get(profileId)
    if (!services?.netEngine.settings()?.enabled) return
    try {
      await services.netEngine.startHelper()
    } catch (error) {
      console.warn('the network helper did not start', {
        profileId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  /** Why every open profile is going down (`MmsProfileServices.noteStopCause`), before any of them drains. */
  noteStopCause(cause: DaemonEndCause): void {
    for (const services of this.live.values()) services.noteRunEngineStopCause(cause)
  }

  async stopAll(): Promise<void> {
    this.stopping = true
    // An archive/remove that already passed admission remains installation-owned
    // through its action and rollback, not only through service drain.
    const mutations = [...this.lifecycleMutations.entries()]
    const mutationIds = new Set(mutations.map(([id]) => id))
    const ids = [...this.cache.keys()].filter(
      (id) => id !== this.getDefaultProfileId() && !mutationIds.has(id)
    )
    for (const id of ids) { this.draining.add(id); this.live.get(id)?.beginShutdown() }
    const results = await Promise.allSettled([
      ...mutations.map(([, operation]) => operation),
      ...ids.map((id) => this.drainProfile(id))
    ])
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason)
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Failed to stop profile services')
  }

  /** Lifecycle seam used by the protocol owner when a profile is archived or removed. */
  async disposeProfile(profileId: string): Promise<void> {
    await this.withDrainedProfile(profileId, () => undefined)
  }

  private async drainProfile(profileId: string): Promise<void> {
    const record = this.manager.get(profileId)
    if (record.id === this.getDefaultProfileId()) {
      throw new ProfileError('PROFILE_STATE', 'The default profile is owned by MousseMainService')
    }
    // A composing runtime owns initialization/watchers even before entering live.
    const services = this.live.get(record.id) ?? await this.cache.get(record.id)
    if (services) await services.stop()
    this.live.delete(record.id)
    this.cache.delete(record.id)
  }

  private withDrainedProfile<T>(profileId: string, action: () => T | Promise<T>): Promise<T> {
    const record = this.manager.get(profileId)
    if (record.id === this.getDefaultProfileId()) throw new ProfileError('PROFILE_STATE', 'Cannot dispose the default profile')
    if (this.stopping || this.lifecycleMutations.has(record.id)) {
      throw new DomainRpcError('profile_busy', 'Another profile lifecycle operation is in progress')
    }
    const operation = this.runDrainedProfileAction(record.id, action)
    this.lifecycleMutations.set(record.id, operation)
    const clear = (): void => {
      if (this.lifecycleMutations.get(record.id) === operation) this.lifecycleMutations.delete(record.id)
    }
    void operation.then(clear, (error: unknown) => {
      clear()
      if (!isProfileBusy(error) || !this.draining.has(record.id)) return
      this.reopenOnceDrained(record.id).catch((cause: unknown) => {
        console.warn('a profile whose archive or removal was refused did not open again', { profileId: record.id, error: cause instanceof Error ? cause.message : String(cause) })
      })
    })
    return operation
  }

  private async runDrainedProfileAction<T>(profileId: string, action: () => T | Promise<T>): Promise<T> {
    this.draining.add(profileId)
    let drained = false
    let failed = true
    try {
      this.live.get(profileId)?.beginShutdown()
      await this.drainProfile(profileId)
      drained = true
      const result = await action()
      failed = false
      return result
    } finally {
      // Failed draining retains the original runtime and admission fence. A later
      // lifecycle retry can await it again; it must not create a parallel writer.
      if (drained) {
        this.draining.delete(profileId)
        if (failed) await this.reopen(profileId)
      }
    }
  }

  /** Opens a profile again that was closed for an archive or a removal that did not happen. */
  private async reopen(profileId: string): Promise<void> {
    let active = false
    try { active = this.manager.get(profileId).status === 'active' } catch { /* removal completed */ }
    if (!active || this.stopping) return
    await this.getProfileServices(profileId).then((services) => services.start())
    void this.startNetworking(profileId)
  }

  /**
   * After an archive or a removal was refused because the profile's work did not end in time: its runtime is closing and
   * takes nothing new, so it is closed to the end once that work ends, and the profile, still active, opens again. The
   * next archive or removal takes over from here, and starts this again if it is refused too.
   */
  private async reopenOnceDrained(profileId: string): Promise<void> {
    const closing = this.live.get(profileId)
    const takenOver = (): boolean => this.stopping || this.lifecycleMutations.has(profileId) || this.live.get(profileId) !== closing
    for (let wait = REOPEN_RETRY_MS; closing && !takenOver(); wait = Math.min(wait * 2, REOPEN_RETRY_MAX_MS)) {
      try {
        await closing.stop()
      } catch (error) {
        if (!isProfileBusy(error)) throw error
        await new Promise<void>((resolve) => { setTimeout(resolve, wait).unref() })
        continue
      }
      if (takenOver()) return
      this.live.delete(profileId)
      this.cache.delete(profileId)
      this.draining.delete(profileId)
      return this.reopen(profileId)
    }
  }

  async archive(profileRef: string, expectedRevision: number): Promise<ProfileRecord> {
    const record = this.manager.get(profileRef)
    if (record.revision !== expectedRevision) throw new ProfileRevisionConflictError(record.id, expectedRevision, record.revision)
    const archived = await this.withDrainedProfile(record.id, () => this.manager.archive(record.id, expectedRevision))
    this.profilesChanged()
    return archived
  }

  /** Tells the installation a profile came or went (create, archive, restore, remove). Never throws. */
  profilesChanged(): void {
    try {
      this.shared.onProfilesChanged?.()
    } catch {
      // What follows the profiles catches up on its next change.
    }
  }

  /** Idempotent host cleanup; shared provider/owner teardown remains with MousseMainService. */
  async dispose(): Promise<void> {
    await this.stopAll()
  }

  previewRemove(profileRef: string): ProfileRemovePreview {
    const record = this.manager.get(profileRef)
    const paths = createProfilePaths(this.installation, record.id)
    const root = canonicalizeAbsolutePath(paths.root)
    assertOwnedPath(this.installation.profilesDir, root)
    const live = this.live.get(record.id)
    return {
      profileId: record.id,
      ownedRoots: [root],
      activeTurns: live ? countActiveTurns(live) : 0,
      // Unfinished bot activations (running, waiting, paused, queued) end with the profile.
      ownedActivity: { ...(live?.getOwnedActivity() ?? {}), ...(live?.personalBots ? { bots: live.personalBots.ownedActivity() } : {}) },
      scheduledJobs: live ? [...live.scheduled.listJobs(), ...live.scheduled.channels.list()].filter((job) => job.enabled).length : 0
    }
  }

  /** Makes an archived profile active again. One that would be refused stays archived. */
  restore(profileRef: string, expectedRevision: number): ProfileRecord {
    const { root } = this.manager.getPaths(profileRef)
    refuseOldProfile(root)
    openRunStore(root).db.close()
    return this.manager.restore(profileRef, expectedRevision)
  }

  async remove(profileRef: string, expectedRevision: number): Promise<ProfileRemovePreview> {
    const preview = this.previewRemove(profileRef)
    if (preview.profileId === this.getDefaultProfileId()) {
      throw new ProfileError('PROFILE_STATE', 'Cannot remove the default profile')
    }
    if (preview.activeTurns > 0) {
      throw new ProfileError('PROFILE_STATE', 'Profile still has active turns', preview as unknown as Record<string, unknown>)
    }
    const current = this.manager.get(preview.profileId)
    if (current.revision !== expectedRevision) {
      throw new ProfileRevisionConflictError(current.id, expectedRevision, current.revision)
    }
    if (!existsSync(preview.ownedRoots[0])) {
      throw new ProfileError('PROFILE_STATE', 'Profile root is missing; refusing destructive removal', {
        profileId: preview.profileId,
        root: preview.ownedRoots[0]
      })
    }
    const identity = lstatSync(preview.ownedRoots[0])
    const removed = await this.withDrainedProfile(preview.profileId, () =>
      this.removeDrained(preview, expectedRevision, identity)
    )
    this.profilesChanged()
    return removed
  }

  private removeDrained(preview: ProfileRemovePreview, expectedRevision: number, identity: { dev: number; ino: number }): ProfileRemovePreview {
    assertOwnedPath(this.installation.profilesDir, preview.ownedRoots[0])
    const current = existsSync(preview.ownedRoots[0]) ? lstatSync(preview.ownedRoots[0]) : undefined
    if (!current || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new ProfileError('PROFILE_STATE', 'Profile root changed while work was draining')
    }
    let archived: ProfileRecord | undefined
    let pending: PendingProfileRemoval | undefined
    let markerPath: string | undefined
    let destination: string | undefined
    let moved = false
    try {
      archived = this.manager.archive(preview.profileId, expectedRevision)
      const trashRoot = join(this.installation.homeDir, 'trash', 'profiles')
      const pendingRoot = join(trashRoot, '.pending')
      mkdirSync(pendingRoot, { recursive: true, mode: 0o700 })
      assertOwnedPath(this.installation.homeDir, trashRoot, 'profile trash root')
      assertOwnedPath(trashRoot, pendingRoot, 'pending profile removal root')
      const token = randomUUID()
      pending = {
        version: 1,
        profileId: archived.id,
        destinationName: `${archived.id}-${token}`,
        archivedRevision: archived.revision,
        archivedRecord: archived,
        createdAt: new Date().toISOString()
      }
      markerPath = join(pendingRoot, `${pending.destinationName}.json`)
      destination = join(trashRoot, pending.destinationName)
      assertOwnedPath(pendingRoot, markerPath)
      assertOwnedPath(trashRoot, destination)
      atomicWriteJsonSync(markerPath, pending, { mode: 0o600 })
      this.manager.forgetArchived(preview.profileId, archived.revision, archived)
      const root = preview.ownedRoots[0]
      if (existsSync(root)) {
        renameSync(root, destination)
        moved = true
      }
      unlinkSync(markerPath)
      return preview
    } catch (error) {
      if (moved && destination && !existsSync(preview.ownedRoots[0]) && existsSync(destination)) {
        renameSync(destination, preview.ownedRoots[0])
      }
      if (archived) {
        try {
          const indexed = this.manager.get(archived.id)
          if (indexed.status === 'archived') this.manager.restore(indexed.id, indexed.revision)
        } catch {
          this.manager.restoreForgotten(archived)
          this.manager.restore(archived.id, archived.revision)
        }
      }
      if (markerPath && existsSync(markerPath)) unlinkSync(markerPath)
      throw error
    }
  }

  /** Complete or fail closed on a removal interrupted after its archive journal was written. */
  private recoverPendingRemovals(): void {
    const trashRoot = join(this.installation.homeDir, 'trash', 'profiles')
    const pendingRoot = join(trashRoot, '.pending')
    if (!existsSync(pendingRoot)) return
    assertOwnedPath(this.installation.homeDir, trashRoot, 'profile trash root')
    assertOwnedPath(trashRoot, pendingRoot, 'pending profile removal root')
    if (lstatSync(pendingRoot).isSymbolicLink()) {
      throw new ProfileError('PROFILE_STATE', 'Pending profile removal directory must not be a symlink', {
        pendingRoot
      })
    }
    const removals: Array<{
      markerPath: string
      pending: PendingProfileRemoval
      root: string
      destination: string
    }> = []
    const seenProfiles = new Set<string>()
    for (const name of readdirSync(pendingRoot).sort()) {
      if (!name.endsWith('.json')) continue
      const markerPath = join(pendingRoot, name)
      if (lstatSync(markerPath).isSymbolicLink()) {
        throw new ProfileError('PROFILE_STATE', 'Pending profile removal marker must not be a symlink', {
          markerPath
        })
      }
      let pending: Partial<PendingProfileRemoval>
      try {
        pending = JSON.parse(readFileSync(markerPath, 'utf8')) as Partial<PendingProfileRemoval>
      } catch (error) {
        throw new ProfileError('PROFILE_STATE', 'Pending profile removal marker is not valid JSON', {
          markerPath,
          cause: error instanceof Error ? error.message : String(error)
        })
      }
      const profileId = assertProfileId(String(pending.profileId ?? ''))
      const destinationName = String(pending.destinationName ?? '')
      const expectedPrefix = `${profileId}-`
      const token = destinationName.slice(expectedPrefix.length)
      if (
        pending.version !== 1 ||
        !destinationName.startsWith(expectedPrefix) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token) ||
        name !== `${destinationName}.json` ||
        !Number.isInteger(pending.archivedRevision) ||
        !pending.archivedRecord ||
        pending.archivedRecord.id !== profileId ||
        pending.archivedRecord.status !== 'archived' ||
        pending.archivedRecord.revision !== pending.archivedRevision ||
        typeof pending.createdAt !== 'string'
      ) {
        throw new ProfileError('PROFILE_STATE', 'Pending profile removal journal is invalid', { markerPath })
      }
      if (seenProfiles.has(profileId)) {
        throw new ProfileError('PROFILE_STATE', 'Duplicate pending profile removal journals', { profileId })
      }
      seenProfiles.add(profileId)
      const root = this.installation.profileRoot(profileId)
      const destination = join(trashRoot, destinationName)
      assertOwnedPath(this.installation.profilesDir, root)
      assertOwnedPath(trashRoot, destination)
      if (existsSync(destination) && lstatSync(destination).isSymbolicLink()) {
        throw new ProfileError('PROFILE_STATE', 'Pending profile removal destination must not be a symlink', {
          profileId,
          destination
        })
      }
      removals.push({
        markerPath,
        pending: pending as PendingProfileRemoval,
        root,
        destination
      })
    }

    for (const { markerPath, pending, root, destination } of removals) {
      const profileId = pending.profileId
      let indexed: ProfileRecord | undefined
      let indexPresent = false
      try {
        indexed = this.manager.get(profileId)
        indexPresent = true
      } catch (error) {
        // A crash after root rename leaves the index entry pointing at a
        // missing profile.json. The durable journal remains authoritative for
        // this one archived record until forgetArchived completes.
        if (error instanceof ProfileError && error.code === 'PROFILE_STATE') indexPresent = true
        else if (!(error instanceof ProfileError) || error.code !== 'PROFILE_NOT_FOUND') throw error
      }
      if (indexed && indexed.status !== 'archived') {
        throw new ProfileError('PROFILE_STATE', 'Pending profile removal targets an active profile', { profileId })
      }
      if (existsSync(root) && existsSync(destination)) {
        throw new ProfileError('PROFILE_STATE', 'Pending profile removal has two owned roots', { profileId })
      }
      if (!existsSync(root) && !existsSync(destination)) {
        throw new ProfileError('PROFILE_STATE', 'Pending profile removal lost its owned root', { profileId })
      }
      if (existsSync(root)) renameSync(root, destination)
      if (indexPresent) {
        this.manager.forgetArchived(profileId, pending.archivedRevision, pending.archivedRecord)
      }
      unlinkSync(markerPath)
    }
  }

  private async compose(record: ProfileRecord): Promise<MmsProfileServices> {
    if (this.defaultServices && record.id === this.getDefaultProfileId()) {
      return this.defaultServices
    }
    const paths = createProfilePaths(this.installation, record.id)
    refuseOldProfile(paths.root)
    const config = MousseConfigStore.loadProfile(paths.root, this.installationConfig)
    const isDefault = record.id === this.getDefaultProfileId()
    const providerAuth = this.shared.providersOf(paths, isDefault)
    let services: MmsProfileServices
    try {
      await providerAuth.init()
      services = new MmsProfileServices(config, this.shared.options, null, paths.root, {
        providerAuth,
        domains: this.shared.domains,
        installationHome: this.installation.homeDir,
        personal: true,
        profileId: record.id,
        listProfiles: () => this.manager.list().map((profile) => ({ id: profile.id, displayName: profile.displayName })),
        inheritProcessEnvironment: isDefault,
        includeExternalCliConfigs: isDefault
      })
    } catch (error) {
      // Its background reads would go on without a profile.
      providerAuth.stop()
      throw error
    }
    this.shared.configureServices?.(services)
    services.setDaemonReady(() => this.daemonReady)
    try {
      await services.initialize()
    } catch (error) {
      await services.stop().catch(() => undefined)
      throw error
    }
    return services
  }
}

function countActiveTurns(services: MmsProfileServices): number {
  let count = 0
  for (const thread of services.threads.listAllThreads()) {
    try {
      if (services.orchestrator.isTurnActive?.(thread.id)) count += 1
    } catch {
      /* ignore */
    }
  }
  return count
}

export function loadProfileConfig(
  installationHome: string,
  profileRoot: string
): { installation: MousseConfigStore; profile: MousseConfigStore } {
  const installation = MousseConfigStore.loadInstallation(installationHome)
  const profile = MousseConfigStore.loadProfile(profileRoot, installation)
  return { installation, profile }
}
