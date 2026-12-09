/**
 * Trust primitives for Mousse Extensions: detached Ed25519 catalog signatures, SHA-256 digests, catalog freshness
 * (monotonic `catalogVersion`, `expiresAt`) and revocation matching.
 *
 * Node-only (`node:crypto`). Never import this from `src/shared/`: renderer bundles must not pull Node crypto.
 * Design: `docs/plans/mousse-extensions.md` §3.2.
 */
import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto'
import { validateCatalogSignatureEnvelope } from '../../shared/extensions/manifest'
import type {
  ExtensionCatalog,
  ExtensionRegistryConfig,
  ExtensionRevocationEntry
} from '../../shared/extensions/types'

/** The id of the built-in Mousse registry. */
export const OFFICIAL_REGISTRY_ID = 'mousse-official'

/** Key id of the official registry's current signing key. */
export const OFFICIAL_REGISTRY_KEY_ID = 'mousse-2026'

/**
 * Pinned `keyId → SPKI PEM` Ed25519 keys of the official registry. Several keys allow zero-downtime rotation: pin the
 * next key beside this one, ship a release, then sign with it. A catalog signed by any other key id fails
 * (`unknown_key`). The private half is held by the Mousse team, never in this repository.
 */
export const OFFICIAL_REGISTRY_PUBLIC_KEYS: Readonly<Record<string, string>> = Object.freeze({
  [OFFICIAL_REGISTRY_KEY_ID]: [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAVIysvahqfAeCejAYN2cjWHQXIEA8aKPbBG6RtveE1ZM=',
    '-----END PUBLIC KEY-----',
    ''
  ].join('\n')
})

/** Env var (SPKI PEM) that pins a local or staging official registry key instead of the built-in one. */
export const OFFICIAL_REGISTRY_PUBLIC_KEY_ENV = 'MOUSSE_OFFICIAL_EXTENSION_REGISTRY_PUBLIC_KEY'
/** Optional key id for that override (default `OFFICIAL_REGISTRY_KEY_ID`). */
export const OFFICIAL_REGISTRY_KEY_ID_ENV = 'MOUSSE_OFFICIAL_EXTENSION_REGISTRY_KEY_ID'

/**
 * The official registry's pinned keys: the built-in ones, or only the env override when one is set (a dev or staging
 * registry is signed by its own key, and the production key must then not also be trusted for it). An override that
 * is not an Ed25519 SPKI PEM throws, so a typo never silently falls back to trusting nothing or everything.
 */
export function officialRegistryPublicKeys(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const pem = env[OFFICIAL_REGISTRY_PUBLIC_KEY_ENV]?.trim()
  if (!pem) return { ...OFFICIAL_REGISTRY_PUBLIC_KEYS }
  const keyId = env[OFFICIAL_REGISTRY_KEY_ID_ENV]?.trim() || OFFICIAL_REGISTRY_KEY_ID
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) throw new ExtensionTrustError('invalid_public_key', `${OFFICIAL_REGISTRY_KEY_ID_ENV} is not a valid key id.`)
  const normalized = `${pem.replace(/\\n/g, '\n')}\n`
  parseEd25519PublicKey(normalized)
  return { [keyId]: normalized }
}

export const OFFICIAL_REGISTRY_CONFIG: Readonly<ExtensionRegistryConfig> = Object.freeze({
  id: OFFICIAL_REGISTRY_ID,
  name: 'Mousse Extensions',
  catalogUrl: 'https://raw.githubusercontent.com/mousse-agent/mousse-extensions/main/dist/registry.json',
  signatureUrl: 'https://raw.githubusercontent.com/mousse-agent/mousse-extensions/main/dist/registry.sig.json',
  publicKeys: { ...OFFICIAL_REGISTRY_PUBLIC_KEYS },
  official: true,
  enabled: true,
  addedAt: '2026-12-01T00:00:00.000Z'
})

export type ExtensionTrustErrorCode =
  | 'invalid_signature_envelope'
  | 'unknown_key'
  | 'invalid_public_key'
  | 'signature_invalid'
  | 'catalog_rollback'
  | 'catalog_expired'
  | 'revoked'

export class ExtensionTrustError extends Error {
  constructor(readonly code: ExtensionTrustErrorCode, message: string) {
    super(message)
    this.name = 'ExtensionTrustError'
  }
}

/** Parses an SPKI PEM and refuses anything that is not an Ed25519 public key. */
export function parseEd25519PublicKey(pem: string): KeyObject {
  let key: KeyObject
  try {
    key = createPublicKey({ key: pem, format: 'pem' })
  } catch {
    throw new ExtensionTrustError('invalid_public_key', 'The registry public key is not a valid SPKI PEM key.')
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new ExtensionTrustError('invalid_public_key', 'The registry public key must be an Ed25519 key.')
  }
  return key
}

/**
 * Verifies `registry.sig.json` (a raw detached Ed25519 signature) over the exact bytes of `registry.json`. Throws an
 * `ExtensionTrustError` unless the envelope is well formed, names a pinned key, and the signature verifies.
 */
export function verifyCatalogSignature(
  rawCatalogBytes: Uint8Array,
  signatureEnvelope: unknown,
  publicKeys: Readonly<Record<string, string>>
): { keyId: string } {
  const parsed = validateCatalogSignatureEnvelope(signatureEnvelope)
  if (!parsed.ok) throw new ExtensionTrustError('invalid_signature_envelope', `Invalid registry signature: ${parsed.errors.join('; ')}`)
  const { keyId, signatureBase64 } = parsed.envelope
  const pem = Object.prototype.hasOwnProperty.call(publicKeys, keyId) ? publicKeys[keyId] : undefined
  if (!pem) throw new ExtensionTrustError('unknown_key', `The registry was signed with key '${keyId}', which is not pinned.`)
  const key = parseEd25519PublicKey(pem)
  const ok = cryptoVerify(null, Buffer.from(rawCatalogBytes), key, Buffer.from(signatureBase64, 'base64'))
  if (!ok) throw new ExtensionTrustError('signature_invalid', 'The registry signature does not match its catalog.')
  return { keyId }
}

/** Lower-case hex SHA-256 of bytes, or of everything a stream (any async iterable of chunks) yields. */
export async function sha256Hex(input: Uint8Array | AsyncIterable<Uint8Array | string>): Promise<string> {
  const hash = createHash('sha256')
  if (input instanceof Uint8Array) return hash.update(input).digest('hex')
  for await (const chunk of input) hash.update(chunk)
  return hash.digest('hex')
}

export function sha256HexSync(input: Uint8Array | string): string {
  return createHash('sha256').update(input).digest('hex')
}

export interface CatalogFreshness {
  /** Past `expiresAt`: browsing works, new remote installs and updates do not. Installed extensions keep running. */
  stale: boolean
  /** What to persist as `lastSeenCatalogVersion`. */
  catalogVersion: number
  revocations: ExtensionRevocationEntry[]
}

/**
 * Freshness of a verified catalog: rejects a `catalogVersion` older than the last one seen (anti-rollback) and reports
 * whether it is past `expiresAt`. The returned revocations are the kill-list to apply to installed extensions.
 */
export function verifyCatalogFreshnessAndRevocations(
  catalog: ExtensionCatalog,
  prevCatalogVersion: number | undefined,
  now: Date
): CatalogFreshness {
  if (prevCatalogVersion !== undefined && catalog.catalogVersion < prevCatalogVersion) {
    throw new ExtensionTrustError(
      'catalog_rollback',
      `The registry served catalog version ${catalog.catalogVersion}, older than version ${prevCatalogVersion} already seen.`
    )
  }
  return { stale: isCatalogExpired(catalog.expiresAt, now), catalogVersion: catalog.catalogVersion, revocations: catalog.revocations }
}

export function isCatalogExpired(expiresAt: string, now: Date): boolean {
  const at = Date.parse(expiresAt)
  return !Number.isFinite(at) || now.getTime() >= at
}

/** Throws `catalog_expired` when a cached catalog is too old to install or update from. */
export function assertCatalogUsableForInstall(expiresAt: string, now: Date, registryName: string): void {
  if (isCatalogExpired(expiresAt, now)) {
    throw new ExtensionTrustError(
      'catalog_expired',
      `The ${registryName} catalog has expired. Refresh the marketplace before installing or updating; installed extensions keep working.`
    )
  }
}

export interface RevocationSubject {
  extensionId: string
  version: string
  sha256: string
  publisherId?: string
}

/**
 * The first kill-list row that covers an artifact, or `undefined`. Every field a row names must match: `extensionId`
 * alone covers every version, `version`/`sha256` narrow it, `publisherId` alone covers all of a publisher's packages,
 * `sha256` alone covers that exact package wherever it is listed. A row naming none of them covers nothing.
 */
export function isArtifactRevoked(
  revocations: readonly ExtensionRevocationEntry[],
  subject: RevocationSubject
): ExtensionRevocationEntry | undefined {
  return revocations.find((row) => {
    if (row.extensionId === undefined && row.publisherId === undefined && row.sha256 === undefined) return false
    if (row.extensionId !== undefined && row.extensionId !== subject.extensionId) return false
    if (row.publisherId !== undefined && row.publisherId !== subject.publisherId) return false
    if (row.version !== undefined && row.version !== subject.version) return false
    if (row.sha256 !== undefined && row.sha256.toLowerCase() !== subject.sha256.toLowerCase()) return false
    return true
  })
}

/** Canonical JSON (sorted keys) so two authorities or manifests compare by content. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key]
      if (item !== undefined) out[key] = sortKeys(item)
    }
    return out
  }
  return value
}
