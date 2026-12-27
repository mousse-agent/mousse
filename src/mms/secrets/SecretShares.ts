import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isKeyName } from '../../shared/automationKeys'
import { secretValueProblem } from '../../shared/secretRequests'
import {
  SECFORM_EXPIRIES,
  SECFORM_MAX_FIELDS,
  secformExpiresAt,
  type SecformAudience,
  type SecformExpiry,
  type SecretShareState,
  type SecretShareView
} from '../../shared/secform'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { ensurePrivateDirectory } from '../data/privateAcl'
import { SecretRequestError } from './SecretRequests'
import { strictSecretFile, type SecretVault } from './SecretVault'

/** One form's record in `secrets/shares.json`: names and times, never a value. */
interface ShareRecord {
  /** The thread the form was opened in: its chat shows the chip. */
  threadId: string
  /** The thread whose agents may use the secrets: the same thread, or a bot's chat. */
  usableIn: string
  botId?: string
  names: string[]
  createdAt: string
  expiresAt?: string
  singleUse?: true
  revokedAt?: string
  /** Single-use names that were used, and so deleted. */
  usedUp?: string[]
}

/**
 * Names a command already uses: a secret under one would replace it inside every command it is given to (`secret_run`
 * sets it as an environment variable).
 */
const RESERVED_NAMES = new Set(['PATH', 'HOME', 'SHELL', 'PWD', 'LANG', 'TERM', 'TMP', 'TEMP', 'TMPDIR', 'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'PROGRAMDATA'])

/** How long an ended form's record stays, so its chip still says what happened. */
const ENDED_RECORD_KEEP_MS = 30 * 24 * 60 * 60 * 1000

export interface SecretSharesOptions {
  profileRoot: string
  vault: SecretVault
  /** Whether a thread exists and is not archived. */
  threadAlive(threadId: string): boolean
  /** A bot's chat thread, when the bot may keep secrets. */
  botHome?(botId: string): { threadId: string; allowed: boolean }
  now?(): number
}

/**
 * The secrets a person shares with `/secform` (asks i121, i125). Each field's value goes once into the vault, the
 * profile's secret store, kept as long as the form chose and usable by the thread or bot it chose; this service keeps
 * which names one form gave and whether they are still kept, expired or revoked, for the chip the chat shows. The
 * service sees values only inside `share`, which hands them straight to the vault.
 */
export class SecretShares extends EventEmitter {
  private readonly path: string
  private readonly now: () => number

  constructor(private readonly options: SecretSharesOptions) {
    super()
    this.path = join(options.profileRoot, 'secrets', 'shares.json')
    this.now = options.now ?? Date.now
  }

  /** Save securely: stores every field or none, and returns the chip's view with the names they are kept under. */
  share(input: { threadId: string; fields: unknown; expiry: unknown; singleUse: unknown; audience: unknown }): SecretShareView & { usableIn: string } {
    const { threadId } = input
    if (!this.options.threadAlive(threadId)) throw new SecretRequestError('not_found', 'This thread is gone.')
    const fields = this.fieldsOf(input.fields)
    if (typeof input.expiry !== 'string' || !(SECFORM_EXPIRIES as readonly string[]).includes(input.expiry)) throw new SecretRequestError('invalid', 'Choose when it expires.')
    const expiry = input.expiry as SecformExpiry
    const singleUse = input.singleUse === true
    const audience = this.audienceOf(input.audience)
    const usableIn = audience.kind === 'bot' ? this.botThread(audience.botId) : threadId
    const now = this.now()
    const expiresAt = secformExpiresAt(expiry, now)
    const shareId = randomUUID()
    const vault = this.options.vault
    // Read before anything is stored, and strictly: it is replaced below, with these records in it.
    vault.openForWrite()
    const records = this.prune(recordsFrom(strictSecretFile(this.path)), vault.sharedNames())
    const names: string[] = []
    try {
      for (const field of fields) {
        const name = vault.freeName(field.name)
        vault.store(name, field.value, {
          keep: expiresAt ? 'day' : 'saved',
          ...(expiresAt ? { expiresAt } : {}),
          threadId: usableIn,
          ...(field.label ? { label: field.label } : {}),
          shareId,
          singleUse
        })
        names.push(name)
      }
    } catch (error) {
      // All or nothing: a field that failed takes back the ones before it.
      this.takeBack(names, error)
    }
    const record: ShareRecord = {
      threadId,
      usableIn,
      ...(audience.kind === 'bot' ? { botId: audience.botId } : {}),
      names,
      createdAt: new Date(now).toISOString(),
      ...(expiresAt ? { expiresAt } : {}),
      ...(singleUse ? { singleUse: true as const } : {})
    }
    try {
      this.write({ ...records, [shareId]: record })
    } catch (error) {
      // No record, no way to revoke them: the values go too, so a share that failed leaves nothing usable behind.
      this.takeBack(names, error)
    }
    this.changed(record)
    return { ...this.view(shareId, record), usableIn }
  }

  /** The forms given in a thread, or for it (a bot's chat: forms whose secrets it may use), oldest first. */
  list(threadId: string): SecretShareView[] {
    return Object.entries(this.read())
      .filter(([, record]) => record.threadId === threadId || record.usableIn === threadId)
      .sort(([, a], [, b]) => a.createdAt.localeCompare(b.createdAt))
      .map(([shareId, record]) => this.view(shareId, record))
  }

  /** Revoke: every secret of the form still kept is deleted now. */
  revoke(threadId: string, shareId: string): SecretShareView {
    this.options.vault.openForWrite()
    const records = this.read()
    const record = records[shareId]
    if (!record || (record.threadId !== threadId && record.usableIn !== threadId)) throw new SecretRequestError('not_found', 'These secrets are no longer listed.')
    // Read strictly: a form is never called revoked while its secrets are still there.
    const shared = this.options.vault.sharedNames()
    for (const name of record.names) if (shared.get(name) === shareId) this.options.vault.delete(name)
    const next = record.revokedAt ? record : { ...record, revokedAt: new Date(this.now()).toISOString() }
    this.write({ ...records, [shareId]: next })
    this.changed(next)
    return this.view(shareId, next)
  }

  /** A single-use secret was used: its form remembers it, so the chip reads expired rather than revoked. */
  usedUp(name: string, shareId: string | undefined): void {
    if (!shareId) return
    const records = this.read()
    const record = records[shareId]
    if (!record || record.usedUp?.includes(name)) return
    this.write({ ...records, [shareId]: { ...record, usedUp: [...(record.usedUp ?? []), name] } })
    this.changed(record)
  }

  /** The store changed (Settings removed one, a sweep expired one): every chip that may read differently is told. */
  storeChanged(): void {
    const threads = new Set(Object.values(this.read()).filter((record) => !record.revokedAt).flatMap((record) => [record.threadId, record.usableIn]))
    for (const threadId of threads) this.emit('changed', { threadId })
  }

  /** Both chats that show a form's chip are told: where it was filled in, and the bot chat that may use it. */
  private changed(record: ShareRecord): void {
    this.emit('changed', { threadId: record.threadId })
    if (record.usableIn !== record.threadId) this.emit('changed', { threadId: record.usableIn })
  }

  private view(shareId: string, record: ShareRecord): SecretShareView {
    return {
      shareId,
      threadId: record.threadId,
      names: [...record.names],
      createdAt: record.createdAt,
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      ...(record.singleUse ? { singleUse: true } : {}),
      ...(record.botId ? { botId: record.botId } : {}),
      state: this.stateOf(shareId, record)
    }
  }

  /**
   * Revoked when taken back on the chip; expired when its time passed or every single-use secret was used; revoked as
   * well when the secrets were deleted some other way (Settings → Secrets).
   */
  private stateOf(shareId: string, record: ShareRecord, shareOf = (name: string) => this.options.vault.shareOf(name)): SecretShareState {
    if (record.revokedAt) return 'revoked'
    if (record.expiresAt && Date.parse(record.expiresAt) <= this.now()) return 'expired'
    const kept = record.names.filter((name) => shareOf(name) === shareId)
    if (kept.length) return 'saved'
    return record.usedUp?.length ? 'expired' : 'revoked'
  }

  private fieldsOf(raw: unknown): Array<{ name: string; label?: string; value: string }> {
    if (!Array.isArray(raw) || raw.length === 0) throw new SecretRequestError('invalid', 'Add a secret.')
    if (raw.length > SECFORM_MAX_FIELDS) throw new SecretRequestError('invalid', `A form holds at most ${SECFORM_MAX_FIELDS} secrets.`)
    const seen = new Set<string>()
    return raw.map((field, index) => {
      const entry = (field && typeof field === 'object' ? field : {}) as Record<string, unknown>
      const where = raw.length > 1 ? ` (field ${index + 1})` : ''
      if (!isKeyName(entry.name)) throw new SecretRequestError('invalid', `Name it with a word like GITHUB_TOKEN${where}.`)
      if (seen.has(entry.name)) throw new SecretRequestError('invalid', `${entry.name} is named twice.`)
      if (RESERVED_NAMES.has(entry.name)) throw new SecretRequestError('invalid', `Commands already use ${entry.name}; name it something else, like MY_${entry.name}.`)
      seen.add(entry.name)
      const problem = secretValueProblem(entry.value)
      // The problem never repeats the value.
      if (problem) throw new SecretRequestError('invalid', `${entry.name}: ${problem}`)
      const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim().slice(0, 120) : undefined
      return { name: entry.name, value: entry.value as string, ...(label ? { label } : {}) }
    })
  }

  private audienceOf(raw: unknown): SecformAudience {
    if (raw === undefined || raw === null) return { kind: 'thread' }
    const entry = (typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    if (entry.kind === 'thread') return { kind: 'thread' }
    if (entry.kind === 'bot' && typeof entry.botId === 'string' && entry.botId && entry.botId.length <= 256) return { kind: 'bot', botId: entry.botId }
    throw new SecretRequestError('invalid', 'Choose who can use it.')
  }

  private botThread(botId: string): string {
    const home = this.options.botHome?.(botId)
    if (!home?.allowed) throw new SecretRequestError('invalid', "That bot is not set up yet, so it can't use secrets.")
    return home.threadId
  }

  /** Ended forms older than a month are forgotten. `shared`: the form of each secret still kept, read strictly. */
  private prune(records: Record<string, ShareRecord>, shared: ReadonlyMap<string, string>): Record<string, ShareRecord> {
    const now = this.now()
    const out: Record<string, ShareRecord> = {}
    for (const [shareId, record] of Object.entries(records)) {
      const ended = this.stateOf(shareId, record, (name) => shared.get(name)) !== 'saved'
      if (ended && now - Date.parse(record.createdAt) > ENDED_RECORD_KEEP_MS) continue
      out[shareId] = record
    }
    return out
  }

  private read(): Record<string, ShareRecord> {
    try {
      return recordsFrom(strictSecretFile(this.path))
    } catch {
      return {}
    }
  }

  /**
   * Takes back the values a failed share stored, trying every one even when one fails (the failure that stopped the share,
   * a full secrets folder, can stop a deletion too), then throws: the share's own error when all went, or one that names
   * what is left, so the owner can remove it in Settings → Secrets. Never returns.
   */
  private takeBack(names: readonly string[], cause: unknown): never {
    const left = names.filter((name) => {
      try {
        this.options.vault.delete(name)
        return false
      } catch {
        return true
      }
    })
    if (!left.length) throw cause
    throw new SecretRequestError('not_saved', `The secrets were not shared, and ${left.join(', ')} could not be removed. Remove ${left.length === 1 ? 'it' : 'them'} in Settings → Secrets.`)
  }

  private write(records: Record<string, ShareRecord>): void {
    ensurePrivateDirectory(join(this.options.profileRoot, 'secrets'))
    atomicWriteJsonSync(this.path, records, { mode: 0o600 })
  }
}

/** The forms `shares.json` holds; an entry that is not one is left out. */
function recordsFrom(parsed: Record<string, unknown>): Record<string, ShareRecord> {
  const out: Record<string, ShareRecord> = {}
  for (const [shareId, raw] of Object.entries(parsed)) {
    const entry = (raw && typeof raw === 'object' ? raw : {}) as Partial<ShareRecord>
    if (typeof entry.threadId !== 'string' || typeof entry.usableIn !== 'string' || typeof entry.createdAt !== 'string' || !Array.isArray(entry.names)) continue
    out[shareId] = {
      threadId: entry.threadId,
      usableIn: entry.usableIn,
      ...(typeof entry.botId === 'string' ? { botId: entry.botId } : {}),
      names: entry.names.filter(isKeyName),
      createdAt: entry.createdAt,
      ...(typeof entry.expiresAt === 'string' ? { expiresAt: entry.expiresAt } : {}),
      ...(entry.singleUse === true ? { singleUse: true as const } : {}),
      ...(typeof entry.revokedAt === 'string' ? { revokedAt: entry.revokedAt } : {}),
      ...(Array.isArray(entry.usedUp) ? { usedUp: entry.usedUp.filter(isKeyName) } : {})
    }
  }
  return out
}
