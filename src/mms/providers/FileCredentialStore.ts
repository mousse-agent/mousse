import { readFileSync } from 'fs'
import type { Credential, CredentialStore } from '@earendil-works/pi-ai'
import { atomicWriteFileSync } from '../data/AtomicFs'
import { withFileLock } from '../scheduled/fileLock'
import { createSecretCodec, savedElsewhere, type SecretCodec } from './secretCodec'
import { openSecretFile, sealSecretFile, SecretFileError, setAsideSecretFile } from './secretFile'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCredential(value: unknown): value is Credential {
  if (!isRecord(value)) return false
  if (value.type === 'api_key') {
    return (value.key === undefined || typeof value.key === 'string') &&
      (value.env === undefined || (isRecord(value.env) && Object.values(value.env).every((v) => typeof v === 'string')))
  }
  return value.type === 'oauth' && typeof value.refresh === 'string' &&
    typeof value.access === 'string' && typeof value.expires === 'number' && Number.isFinite(value.expires)
}

/** True when a credential update changes account identity or key (not a routine OAuth access-token refresh). */
function credentialIdentityChanged(previous: Credential | undefined, next: Credential): boolean {
  if (!previous || previous.type !== next.type) return true
  if (next.type === 'api_key' && previous.type === 'api_key') {
    return previous.key !== next.key || JSON.stringify(previous.env ?? {}) !== JSON.stringify(next.env ?? {})
  }
  const prevId = (previous as unknown as Record<string, unknown>).credentialId
  const nextId = (next as unknown as Record<string, unknown>).credentialId
  return prevId !== nextId
}

export class FileCredentialStore implements CredentialStore {
  private data = new Map<string, Credential>()
  private chain: Promise<unknown> = Promise.resolve()
  private source: string | null = null
  private encrypted = false

  constructor(
    private readonly path: string,
    private readonly codec: SecretCodec = createSecretCodec(),
    private readonly onChange?: (providerId: string) => void
  ) {
    this.load()
  }

  private failure(reason: string): Error {
    // Never include parser/codec errors: they may contain credential material.
    return new Error(`Cannot use provider credentials at ${this.path}: ${reason}. The credential file was not changed. Open Mousse with the original OS account and Electron data directory, or restore a verified backup before retrying.`)
  }

  private readSource(): string | null {
    try {
      return readFileSync(this.path, 'utf-8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw this.failure('the file could not be read')
    }
  }

  private secretFile<T>(fn: () => T): T {
    try { return fn() } catch (error) {
      if (error instanceof SecretFileError) throw this.failure(error.reason)
      throw error
    }
  }

  private load(): void {
    this.source = this.readSource()
    // Reading a missing store must not create or overwrite anything.
    if (this.source === null) return
    const source = this.source
    let opened: ReturnType<typeof openSecretFile>
    try {
      opened = openSecretFile(source, this.codec)
    } catch (error) {
      if (!(error instanceof SecretFileError)) throw error
      if (error.kind !== 'unavailable' || !savedElsewhere(this.codec)) throw this.failure(error.reason)
      // Saved through a keychain item this build never asks: sign in again.
      setAsideSecretFile(this.path)
      this.source = null
      return
    }
    const { value: parsed, encrypted } = opened
    this.encrypted = encrypted
    if (!isRecord(parsed) || !Object.values(parsed).every(isCredential)) {
      throw this.failure('the credential structure is invalid')
    }
    this.data = new Map(Object.entries(parsed) as [string, Credential][])
  }

  listProviderIds(): string[] { return [...this.data.keys()] }
  has(providerId: string): boolean { return this.data.has(providerId) }
  async list() {
    return [...this.data.entries()].map(([providerId, credential]) => ({ providerId, type: credential.type }))
  }
  get(providerId: string): Credential | undefined {
    const value = this.data.get(providerId)
    return value === undefined ? undefined : structuredClone(value)
  }
  /** Whether the current file is encrypted (not merely whether encryption is available). */
  isEncryptedAtRest(): boolean { return this.encrypted }

  private persist(next: Map<string, Credential>): void {
    const serialized = JSON.stringify(Object.fromEntries(next), null, 2)
    const { stored, encrypted } = this.secretFile(() => sealSecretFile(serialized, this.codec, this.encrypted))
    // Serialize cooperating writers and reject stale instances rather than losing
    // updates made while an asynchronous OAuth refresh/login was in flight.
    withFileLock(`${this.path}.lock`, () => {
      if (this.readSource() !== this.source) {
        throw this.failure('another writer changed the file; reconnect to the owning daemon before retrying')
      }
      try { atomicWriteFileSync(this.path, stored, { mode: 0o600 }) } catch {
        throw this.failure('the credential update could not be written')
      }
      this.source = stored
      this.encrypted = encrypted
      this.data = next
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task)
    this.chain = next.catch(() => {})
    return next
  }

  async read(providerId: string): Promise<Credential | undefined> { return this.get(providerId) }

  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>): Promise<Credential | undefined> {
    return this.enqueue(async () => {
      const current = this.get(providerId)
      let next = await fn(current)
      if (next === undefined) return this.get(providerId)
      if (!isCredential(next)) throw this.failure('the replacement credential structure is invalid')
      // A refreshed sign-in keeps the id Mousse minted for it (the account identity of tokens that
      // name none); a new sign-in brings its own.
      const kept = (current as unknown as Record<string, unknown> | undefined)?.credentialId
      if (next.type === 'oauth' && current?.type === 'oauth' && typeof kept === 'string' && (next as unknown as Record<string, unknown>).credentialId === undefined)
        next = { ...next, credentialId: kept } as typeof next
      const updated = new Map(this.data)
      updated.set(providerId, structuredClone(next))
      this.persist(updated)
      if (credentialIdentityChanged(current, next)) {
        try { this.onChange?.(providerId) } catch { /* a listener must not break credential persistence */ }
      }
      return this.get(providerId)
    })
  }

  /** Saves the credentials this store lacks, in one write. What it has stays as it is. */
  addMissing(credentials: Iterable<readonly [string, Credential]>): void {
    const updated = new Map(this.data)
    for (const [providerId, credential] of credentials) if (!updated.has(providerId)) updated.set(providerId, structuredClone(credential))
    if (updated.size !== this.data.size) this.persist(updated)
  }

  delete(providerId: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.data.has(providerId)) return
      const updated = new Map(this.data)
      updated.delete(providerId)
      this.persist(updated)
      try { this.onChange?.(providerId) } catch { /* a listener must not break credential persistence */ }
    })
  }
}
