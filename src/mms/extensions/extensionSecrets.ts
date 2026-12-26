/**
 * An extension's secrets: `ext.<extensionId>.<slot>` entries of the profile's secret store, for slots its manifest
 * declares as `kind: 'secret'` or `kind: 'accounts'` settings. Reads go to the store file only: unlike the general secret adapter there is no
 * fallback to the daemon's environment, so an extension can never read `OPENAI_API_KEY` or any other variable.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { extensionSecretName, isSecretSettingKind } from '../../shared/extensions/manifest'
import type { InstalledExtensionRecord } from '../../shared/extensions/types'
import { deleteProfileSecret, takeProfileSecrets, writeProfileSecret } from '../profiles/secrets'

export class ExtensionSecretError extends Error {
  readonly code = 'undeclared_secret_slot'
  constructor(message: string) {
    super(message)
    this.name = 'ExtensionSecretError'
  }
}

export function declaredSecretSlots(record: Pick<InstalledExtensionRecord, 'manifest'>): string[] {
  return (record.manifest.contributes?.settings ?? []).filter((setting) => isSecretSettingKind(setting.kind)).map((setting) => setting.key)
}

export class ExtensionSecrets {
  constructor(private readonly profileRoot: string) {}

  /** One stored value by its full name; `undefined` unless it is an `ext.` name in the store file. */
  read(name: string): string | undefined {
    if (!name.startsWith('ext.')) return undefined
    const file = join(this.profileRoot, 'secrets', 'refs.json')
    if (!existsSync(file)) return undefined
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
      const value = Object.prototype.hasOwnProperty.call(parsed, name) ? (parsed as Record<string, unknown>)[name] : undefined
      return typeof value === 'string' && value.length > 0 ? value : undefined
    } catch {
      return undefined
    }
  }

  private nameFor(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string): string {
    if (!declaredSecretSlots(record).includes(slot)) {
      throw new ExtensionSecretError(`${record.extensionId} does not declare a secret named '${slot}'.`)
    }
    return extensionSecretName(record.extensionId, slot)
  }

  set(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string, value: string): void {
    writeProfileSecret(this.profileRoot, this.nameFor(record, slot), value)
  }

  delete(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string): void {
    deleteProfileSecret(this.profileRoot, this.nameFor(record, slot))
  }

  /** Deletes everything stored for the extension, whichever version stored it (uninstall), and returns those values. */
  takeAll(extensionId: string): string[] {
    const prefix = extensionSecretName(extensionId, '')
    // A slot has no dot: `ext.acme.tools.pro.key` belongs to `acme.tools.pro`, not to `acme.tools`.
    return takeProfileSecrets(this.profileRoot, (name) => name.startsWith(prefix) && !name.slice(prefix.length).includes('.'))
  }

  /** Slot → whether a value is stored. Values never leave MMS. */
  status(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>): Record<string, boolean> {
    return Object.fromEntries(declaredSecretSlots(record).map((slot) => [slot, this.read(extensionSecretName(record.extensionId, slot)) !== undefined]))
  }
}
