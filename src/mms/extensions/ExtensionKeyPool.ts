/**
 * Profile-owned ordered multi-key credential pool (`kind: 'secretPool'` settings).
 *
 * Stored under `ext.<extensionId>.<slot>` in the profile secret store (`ExtensionSecrets`), never in plain extension
 * settings and never expanded into extension process `env` or `headers`. Mousse supplies one authorized key per
 * `mousse/search/v1` attempt and bumps `revision` on every key replacement so a late failure from a replaced key
 * cannot disable its replacement (Rule 3).
 */
import { createHash, randomUUID } from 'node:crypto'
import type { ExtensionKeyPoolEntryView, InstalledExtensionRecord } from '../../shared/extensions/types'
import type { ExtensionSecrets } from './extensionSecrets'

export const MAX_KEYS_PER_POOL = 32
const MAX_LABEL_CHARS = 80
const MAX_SECRET_CHARS = 16 * 1024

export type ExtensionKeyPoolErrorCode =
  | 'undeclared_key_pool'
  | 'invalid_key_label'
  | 'invalid_key_secret'
  | 'key_pool_full'
  | 'key_not_found'
  | 'invalid_key_order'
  | 'corrupt_key_pool'

export class ExtensionKeyPoolError extends Error {
  constructor(
    readonly code: ExtensionKeyPoolErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'ExtensionKeyPoolError'
  }
}

const VERIFIED_TRUST_TIERS = new Set<string>(['official', 'verified'])

function isVerifiedTrustTier(trustTier: string | undefined): boolean {
  return typeof trustTier === 'string' && VERIFIED_TRUST_TIERS.has(trustTier)
}

interface StoredKeyPoolEntry {
  id: string
  label: string
  secret: string
  revision: number
  disabled?: boolean
  /** True for keys migrated from legacy `web-tool:*` credentials; only verified/official packages may use them. */
  requireVerifiedTrust?: boolean
  addedAt: string
  updatedAt: string
}

interface StoredKeyPoolFile {
  v: 1
  keys: StoredKeyPoolEntry[]
}

/** One eligible key snapshot taken for a search attempt (contains secret; never log or return to clients). */
export interface KeyPoolCandidate {
  id: string
  label: string
  secret: string
  revision: number
}

export interface ExtensionKeyPoolOptions {
  secrets: Pick<ExtensionSecrets, 'readPool' | 'setPool' | 'deletePool'>
  now?: () => Date
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateLabel(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed || trimmed.length > MAX_LABEL_CHARS) {
    throw new ExtensionKeyPoolError('invalid_key_label', `Key label must be between 1 and ${MAX_LABEL_CHARS} characters.`)
  }
  return trimmed
}

function validateSecret(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed || trimmed.length > MAX_SECRET_CHARS) {
    throw new ExtensionKeyPoolError('invalid_key_secret', 'API key must not be empty.')
  }
  return trimmed
}

function toView(entry: StoredKeyPoolEntry): ExtensionKeyPoolEntryView {
  return {
    id: entry.id,
    label: entry.label,
    revision: entry.revision,
    disabled: entry.disabled === true,
    addedAt: entry.addedAt,
    updatedAt: entry.updatedAt
  }
}

function assertDeclaredKeyPool(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string): void {
  const declared = (record.manifest.contributes?.settings ?? []).some(
    (setting) => setting.key === slot && setting.kind === 'secretPool'
  )
  if (!declared) {
    throw new ExtensionKeyPoolError('undeclared_key_pool', `${record.extensionId} does not declare a key pool named '${slot}'.`)
  }
}

function parsePool(raw: string | undefined): StoredKeyPoolFile {
  if (raw === undefined) return { v: 1, keys: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ExtensionKeyPoolError('corrupt_key_pool', 'Stored key pool data is unreadable.')
  }
  if (!isRecord(parsed) || parsed.v !== 1 || !Array.isArray(parsed.keys)) {
    throw new ExtensionKeyPoolError('corrupt_key_pool', 'Stored key pool data has an unsupported shape.')
  }
  const keys: StoredKeyPoolEntry[] = []
  const seen = new Set<string>()
  for (const item of parsed.keys) {
    if (!isRecord(item)) throw new ExtensionKeyPoolError('corrupt_key_pool', 'Stored key pool contains an invalid entry.')
    const { id, label, secret, revision, disabled, requireVerifiedTrust, addedAt, updatedAt } = item
    if (
      typeof id !== 'string' ||
      !id ||
      seen.has(id) ||
      typeof label !== 'string' ||
      !label ||
      typeof secret !== 'string' ||
      !secret ||
      typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      (disabled !== undefined && typeof disabled !== 'boolean') ||
      (requireVerifiedTrust !== undefined && typeof requireVerifiedTrust !== 'boolean') ||
      typeof addedAt !== 'string' ||
      typeof updatedAt !== 'string'
    ) {
      throw new ExtensionKeyPoolError('corrupt_key_pool', 'Stored key pool contains a malformed entry.')
    }
    seen.add(id)
    keys.push({
      id,
      label,
      secret,
      revision,
      ...(disabled ? { disabled: true } : {}),
      ...(requireVerifiedTrust ? { requireVerifiedTrust: true } : {}),
      addedAt,
      updatedAt
    })
  }
  return { v: 1, keys }
}

export class ExtensionKeyPool {
  private readonly now: () => Date

  constructor(private readonly options: ExtensionKeyPoolOptions) {
    this.now = options.now ?? (() => new Date())
  }

  private readPool(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string): StoredKeyPoolFile {
    assertDeclaredKeyPool(record, slot)
    const raw = this.options.secrets.readPool(record.extensionId, slot)
    return parsePool(raw)
  }

  private writePool(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string, pool: StoredKeyPoolFile): void {
    if (pool.keys.length === 0) {
      this.options.secrets.deletePool(record, slot)
      return
    }
    this.options.secrets.setPool(record, slot, JSON.stringify(pool))
  }

  /** Returns true when at least one more key can be added to `slot`. */
  hasCapacity(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string): boolean {
    return this.readPool(record, slot).keys.length < MAX_KEYS_PER_POOL
  }

  /** Public metadata for all keys in the pool (never includes raw secrets). */
  list(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string): ExtensionKeyPoolEntryView[] {
    return this.readPool(record, slot).keys.map(toView)
  }

  /** Adds a named key at the end of the pool and returns its public metadata. */
  addKey(
    record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>,
    slot: string,
    input: { label: string; secret: string; requireVerifiedTrust?: boolean }
  ): ExtensionKeyPoolEntryView {
    const label = validateLabel(input.label)
    const secret = validateSecret(input.secret)
    const pool = this.readPool(record, slot)
    if (pool.keys.length >= MAX_KEYS_PER_POOL) {
      throw new ExtensionKeyPoolError('key_pool_full', `At most ${MAX_KEYS_PER_POOL} keys can be stored in '${slot}'.`)
    }
    const iso = this.now().toISOString()
    const entry: StoredKeyPoolEntry = {
      id: randomUUID(),
      label,
      secret,
      revision: 1,
      ...(input.requireVerifiedTrust ? { requireVerifiedTrust: true } : {}),
      addedAt: iso,
      updatedAt: iso
    }
    pool.keys.push(entry)
    this.writePool(record, slot, pool)
    return toView(entry)
  }

  /**
   * Idempotently imports a legacy credential into the pool for a verified extension: if an identical secret already
   * exists, it is re-enabled and marked `requireVerifiedTrust`; otherwise a new verified-only entry is added.
   */
  ensureMigratedKey(
    record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest' | 'trustTier'>,
    slot: string,
    input: { label: string; secret: string; secretSha256: string }
  ): ExtensionKeyPoolEntryView {
    const label = validateLabel(input.label)
    const secret = validateSecret(input.secret)
    const pool = this.readPool(record, slot)
    const existing = pool.keys.find((item) => createHash('sha256').update(item.secret).digest('hex') === input.secretSha256)
    const iso = this.now().toISOString()
    if (existing) {
      if (existing.disabled || !existing.requireVerifiedTrust) {
        delete existing.disabled
        existing.requireVerifiedTrust = true
        existing.updatedAt = iso
        this.writePool(record, slot, pool)
      }
      return toView(existing)
    }
    if (pool.keys.length >= MAX_KEYS_PER_POOL) {
      throw new ExtensionKeyPoolError('key_pool_full', `At most ${MAX_KEYS_PER_POOL} keys can be stored in '${slot}'.`)
    }
    const entry: StoredKeyPoolEntry = {
      id: randomUUID(),
      label,
      secret,
      revision: 1,
      requireVerifiedTrust: true,
      addedAt: iso,
      updatedAt: iso
    }
    pool.keys.push(entry)
    this.writePool(record, slot, pool)
    return toView(entry)
  }

  /** Replaces a key's secret value (and optionally its label), bumping `revision` so stale failures cannot disable it. */
  replaceKey(
    record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>,
    slot: string,
    keyId: string,
    input: { secret: string; label?: string }
  ): ExtensionKeyPoolEntryView {
    const secret = validateSecret(input.secret)
    const label = input.label !== undefined ? validateLabel(input.label) : undefined
    const pool = this.readPool(record, slot)
    const entry = pool.keys.find((item) => item.id === keyId)
    if (!entry) throw new ExtensionKeyPoolError('key_not_found', 'That key is no longer in the pool.')
    entry.secret = secret
    if (label !== undefined) entry.label = label
    delete entry.requireVerifiedTrust
    entry.revision += 1
    entry.updatedAt = this.now().toISOString()
    this.writePool(record, slot, pool)
    return toView(entry)
  }

  /** Updates a key's label or enabled/disabled toggle without changing its secret or revision. */
  updateKey(
    record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>,
    slot: string,
    keyId: string,
    patch: { label?: string; disabled?: boolean }
  ): ExtensionKeyPoolEntryView {
    const pool = this.readPool(record, slot)
    const entry = pool.keys.find((item) => item.id === keyId)
    if (!entry) throw new ExtensionKeyPoolError('key_not_found', 'That key is no longer in the pool.')
    if (patch.label !== undefined) entry.label = validateLabel(patch.label)
    if (patch.disabled !== undefined) {
      if (patch.disabled) entry.disabled = true
      else delete entry.disabled
    }
    entry.updatedAt = this.now().toISOString()
    this.writePool(record, slot, pool)
    return toView(entry)
  }

  /** Reorders keys; `orderedIds` must name every key in the pool exactly once. */
  reorderKeys(
    record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>,
    slot: string,
    orderedIds: readonly string[]
  ): ExtensionKeyPoolEntryView[] {
    const pool = this.readPool(record, slot)
    if (orderedIds.length !== pool.keys.length) {
      throw new ExtensionKeyPoolError('invalid_key_order', 'Key order must include every key in the pool.')
    }
    const byId = new Map(pool.keys.map((entry) => [entry.id, entry]))
    const seen = new Set<string>()
    const next: StoredKeyPoolEntry[] = []
    for (const id of orderedIds) {
      if (seen.has(id)) throw new ExtensionKeyPoolError('invalid_key_order', 'Key order contains duplicate key ids.')
      const entry = byId.get(id)
      if (!entry) throw new ExtensionKeyPoolError('invalid_key_order', 'Key order contains an unknown key id.')
      seen.add(id)
      next.push(entry)
    }
    pool.keys = next
    this.writePool(record, slot, pool)
    return next.map(toView)
  }

  /** Removes a key from the pool. Returns true when a key was removed. */
  removeKey(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string, keyId: string): boolean {
    const pool = this.readPool(record, slot)
    const next = pool.keys.filter((entry) => entry.id !== keyId)
    if (next.length === pool.keys.length) return false
    pool.keys = next
    this.writePool(record, slot, pool)
    return true
  }

  /**
   * Takes one ordered snapshot of all enabled, trust-authorized keys for a query (Rule 4). Returns an empty list if
   * the pool is empty or unreadable (fail-closed without leaking secrets).
   */
  snapshotEligibleKeys(
    record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'> & { trustTier?: InstalledExtensionRecord['trustTier'] },
    slot: string
  ): KeyPoolCandidate[] {
    let pool: StoredKeyPoolFile
    try {
      pool = this.readPool(record, slot)
    } catch {
      return []
    }
    return pool.keys
      .filter((entry) => entry.disabled !== true && (!entry.requireVerifiedTrust || isVerifiedTrustTier(record.trustTier)))
      .map((entry) => ({
        id: entry.id,
        label: entry.label,
        secret: entry.secret,
        revision: entry.revision
      }))
  }

  /** Synchronous live lookup right before dispatch (rechecks key presence, enabled state, trust tier, and revision). */
  getLiveKey(
    record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'> & { trustTier?: InstalledExtensionRecord['trustTier'] },
    slot: string,
    keyId: string
  ): KeyPoolCandidate | undefined {
    let pool: StoredKeyPoolFile
    try {
      pool = this.readPool(record, slot)
    } catch {
      return undefined
    }
    const entry = pool.keys.find(
      (item) => item.id === keyId && item.disabled !== true && (!item.requireVerifiedTrust || isVerifiedTrustTier(record.trustTier))
    )
    if (!entry) return undefined
    return {
      id: entry.id,
      label: entry.label,
      secret: entry.secret,
      revision: entry.revision
    }
  }

  /** Returns the current revision of `keyId` (even if disabled), or undefined if the key was removed. */
  getKeyRevision(
    record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>,
    slot: string,
    keyId: string
  ): number | undefined {
    let pool: StoredKeyPoolFile
    try {
      pool = this.readPool(record, slot)
    } catch {
      return undefined
    }
    return pool.keys.find((item) => item.id === keyId)?.revision
  }

  /** Finds an existing key whose secret matches `secretSha256` (used for idempotent migration without exposing secrets). */
  findKeyBySecretHash(
    record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>,
    slot: string,
    secretSha256: string
  ): ExtensionKeyPoolEntryView | undefined {
    const pool = this.readPool(record, slot)
    const match = pool.keys.find((item) => createHash('sha256').update(item.secret).digest('hex') === secretSha256)
    return match ? toView(match) : undefined
  }

  /**
   * Verifies that `keyId` exists in the pool, is usable for `record` (enabled when `requireEnabled` is true and
   * trust-authorized), and its stored secret matches `secretSha256`.
   */
  verifyKeySecretHash(
    record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'> & { trustTier?: InstalledExtensionRecord['trustTier'] },
    slot: string,
    keyId: string,
    secretSha256: string,
    options?: { requireEnabled?: boolean }
  ): boolean {
    const pool = this.readPool(record, slot)
    const entry = pool.keys.find((item) => item.id === keyId)
    if (!entry) return false
    if ((options?.requireEnabled ?? true) && entry.disabled === true) return false
    if (entry.requireVerifiedTrust && !isVerifiedTrustTier(record.trustTier)) return false
    return createHash('sha256').update(entry.secret).digest('hex') === secretSha256
  }
}
