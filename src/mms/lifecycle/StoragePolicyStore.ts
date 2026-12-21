import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORAGE_POLICY_DEFAULTS, STORAGE_POLICY_MAX_DAYS, type StoragePolicy } from '../../shared/storage'
import { parseStoragePolicy } from '../../shared/storageReply'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { assertLifecyclePath, type ResourceLifecycleStore } from './ResourceLifecycleStore'

export interface PolicySnapshot { policy: StoragePolicy; digest: string }
const policyDigest = (policy: StoragePolicy): string => createHash('sha256').update(JSON.stringify(policy)).digest('hex')

/**
 * Storage cleanup rules, stored in `<profile>/lifecycle/storage-policy.json`. A profile that never saved one has the
 * defaults. Only a human-controlled settings action writes it.
 */
export class StoragePolicyStore {
  constructor(
    private readonly store: ResourceLifecycleStore,
    private readonly onConfigured?: () => void
  ) {}

  private get path(): string { return join(this.store.root, 'storage-policy.json') }

  policy(): StoragePolicy {
    if (!existsSync(this.path)) return structuredClone(STORAGE_POLICY_DEFAULTS)
    assertLifecyclePath(this.store.root, this.path)
    try {
      return parseStoragePolicy(JSON.parse(readFileSync(this.path, 'utf8')))
    } catch (cause) {
      throw new Error('Unknown storage policy', { cause })
    }
  }

  /**
   * The policy and its digest from one read, so a rule set and the digest that authorizes it can never
   * come from different saves. A run takes one snapshot, evaluates with it and compares `digest()`
   * against it under the leases.
   */
  snapshot(): PolicySnapshot {
    const policy = this.policy()
    return { policy, digest: policyDigest(policy) }
  }

  /** Changes whenever a stored rule changes; a run re-reads it under the thread and repository leases. */
  digest(): string {
    return policyDigest(this.policy())
  }

  configure(input: unknown, human: boolean): StoragePolicy {
    if (!human) throw new Error('Storage cleanup changes require a human-controlled settings action')
    let policy: StoragePolicy
    try { policy = parseStoragePolicy(input) }
    catch (cause) {
      throw new Error(`Invalid storage policy. Day counts must be whole numbers from 1 to ${STORAGE_POLICY_MAX_DAYS}, or off.`, { cause })
    }
    this.store.enableCleanupWriter()
    atomicWriteJsonSync(this.path, policy)
    this.onConfigured?.()
    return this.policy()
  }
}
