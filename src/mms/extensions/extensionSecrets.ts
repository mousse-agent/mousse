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

/** Dedicated secret-store name for `secretPool` slots so a replacement manifest cannot read them as ordinary secrets. */
export function extensionKeyPoolSecretName(extensionId: string, slot: string): string {
  return `extpool.${extensionId}.${slot}`
}

export class ExtensionSecrets {
  constructor(private readonly profileRoot: string) {}

  private readExact(name: string): string | undefined {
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

  /** One stored value by its full name; `undefined` unless it is an `ext.` name in the store file (never `extpool.`). */
  read(name: string): string | undefined {
    if (!name.startsWith('ext.')) return undefined
    return this.readExact(name)
  }

  /** Reads a `secretPool` blob from its isolated `extpool.` namespace (never exposed through `read()` or MCP env/headers). */
  readPool(extensionId: string, slot: string): string | undefined {
    if (!extensionId || !slot || slot.includes('.')) return undefined
    return this.readExact(extensionKeyPoolSecretName(extensionId, slot))
  }

  private nameFor(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string): string {
    const setting = (record.manifest.contributes?.settings ?? []).find((item) => item.key === slot)
    if (!setting || !isSecretSettingKind(setting.kind) || setting.kind === 'secretPool') {
      throw new ExtensionSecretError(`${record.extensionId} does not declare a secret named '${slot}'.`)
    }
    return extensionSecretName(record.extensionId, slot)
  }

  private poolNameFor(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string): string {
    const declared = (record.manifest.contributes?.settings ?? []).some(
      (setting) => setting.key === slot && setting.kind === 'secretPool'
    )
    if (!declared) {
      throw new ExtensionSecretError(`${record.extensionId} does not declare a key pool named '${slot}'.`)
    }
    return extensionKeyPoolSecretName(record.extensionId, slot)
  }

  set(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string, value: string): void {
    writeProfileSecret(this.profileRoot, this.nameFor(record, slot), value)
  }

  delete(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string): void {
    deleteProfileSecret(this.profileRoot, this.nameFor(record, slot))
  }

  setPool(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string, value: string): void {
    writeProfileSecret(this.profileRoot, this.poolNameFor(record, slot), value)
  }

  deletePool(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>, slot: string): void {
    deleteProfileSecret(this.profileRoot, this.poolNameFor(record, slot))
  }

  /** Deletes everything stored for the extension (both `ext.` and `extpool.`), whichever version stored it (uninstall). */
  takeAll(extensionId: string): string[] {
    const secretPrefix = extensionSecretName(extensionId, '')
    const poolPrefix = extensionKeyPoolSecretName(extensionId, '')
    // A slot has no dot: `ext.acme.tools.pro.key` belongs to `acme.tools.pro`, not to `acme.tools`.
    return takeProfileSecrets(
      this.profileRoot,
      (name) =>
        (name.startsWith(secretPrefix) && !name.slice(secretPrefix.length).includes('.')) ||
        (name.startsWith(poolPrefix) && !name.slice(poolPrefix.length).includes('.'))
    )
  }

  /** Slot → whether a value is stored. Values never leave MMS. */
  status(record: Pick<InstalledExtensionRecord, 'extensionId' | 'manifest'>): Record<string, boolean> {
    const settings = (record.manifest.contributes?.settings ?? []).filter((setting) => isSecretSettingKind(setting.kind))
    return Object.fromEntries(
      settings.map((setting) => [
        setting.key,
        setting.kind === 'secretPool'
          ? this.readPool(record.extensionId, setting.key) !== undefined
          : this.read(extensionSecretName(record.extensionId, setting.key)) !== undefined
      ])
    )
  }
}
