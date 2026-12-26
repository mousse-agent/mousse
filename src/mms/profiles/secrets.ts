import { SecretBindings } from '../secrets/SecretBindings'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  resolveEnvValue,
  type IntegrationSecretAdapter
} from '../integrations/secrets'
import { isKeyName } from '../../shared/automationKeys'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { ensurePrivateDirectory } from '../data/privateAcl'

/**
 * Profile-scoped secret resolver. New profiles never read arbitrary process.env.
 * Default may explicitly inherit a captured environment overlay for legacy imports.
 */
export function createProfileSecretAdapter(options: {
  profileRoot: string
  inheritProcessEnv: boolean
  environment?: NodeJS.ProcessEnv
}): IntegrationSecretAdapter {
  const filePath = join(options.profileRoot, 'secrets', 'refs.json')
  const bindings = new SecretBindings(options.profileRoot)
  const environment: NodeJS.ProcessEnv = options.inheritProcessEnv ? options.environment ?? process.env : {}

  const readFileSecrets = (): Record<string, string> => {
    if (!existsSync(filePath)) return {}
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const out: Record<string, string> = Object.create(null)
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'string') out[key] = value
      }
      return out
    } catch {
      return {}
    }
  }

  // `${secret:NAME}` in a tool's settings reads only a saved key (a key name) from the profile's secret store; any other
  // ref, such as an automation's webhook signing secret (`scheduled-webhook-<id>`), reads the inherited overlay only.
  const toolSecrets: IntegrationSecretAdapter = {
    resolveEnv: (value) => value,
    resolveSecretRef: (ref) => {
      // Refuse before resolving, including an inherited environment fallback. Daemon-only reads remain available for masking.
      const binding = bindings.get(ref)
      if (binding) throw new Error(`${ref} is bound to ${binding.service ?? new URL(binding.origin).host}; use secret_fetch.`)
      return (isKeyName(ref) ? readFileSecrets()[ref] : undefined) ?? environment[ref]
    }
  }
  return {
    resolveEnv(value: string): string {
      return resolveEnvValue(value, environment, toolSecrets)
    },
    canUseSecretRef: (ref) => !bindings.get(ref),
    // The daemon's own lookups (a webhook's secret by its ref) read the whole store.
    resolveSecretRef(ref: string): string | undefined {
      const fromFile = readFileSecrets()[ref]
      if (fromFile !== undefined) return fromFile
      return environment[ref]
    }
  }
}

/** The saved keys' names in the profile's secret store (never their values); other entries, such as webhook secrets, are left out. */
export function listProfileKeyNames(profileRoot: string): string[] {
  const filePath = join(profileRoot, 'secrets', 'refs.json')
  if (!existsSync(filePath)) return []
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    return Object.entries(parsed as Record<string, unknown>).filter(([name, value]) => isKeyName(name) && typeof value === 'string' && value.length > 0).map(([name]) => name).sort()
  } catch {
    return []
  }
}

/** Mutations must never return parser excerpts from a file containing credentials. */
function readSecretStoreForWrite(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
    return parsed as Record<string, string>
  } catch {
    throw new Error('The secret store could not be read. Nothing was stored.')
  }
}

export function writeProfileSecret(profileRoot: string, name: string, value: string): void {
  const dir = join(profileRoot, 'secrets')
  // Private to this account on Windows too, before any secret is written into it.
  ensurePrivateDirectory(dir)
  const filePath = join(dir, 'refs.json')
  const current = readSecretStoreForWrite(filePath)
  current[name] = value
  atomicWriteJsonSync(filePath, current, { mode: 0o600 })
}

/** Removes a secret written by `writeProfileSecret`; a missing name or file is not an error. */
export function deleteProfileSecret(profileRoot: string, name: string): void {
  takeProfileSecrets(profileRoot, (stored) => stored === name)
}

/** Removes every secret whose name matches, in one write, and returns the values that were stored. */
export function takeProfileSecrets(profileRoot: string, matches: (name: string) => boolean): string[] {
  const filePath = join(profileRoot, 'secrets', 'refs.json')
  if (!existsSync(filePath)) return []
  const current = Object.entries(readSecretStoreForWrite(filePath))
  const kept = current.filter(([name]) => !matches(name))
  if (kept.length < current.length) atomicWriteJsonSync(filePath, Object.fromEntries(kept), { mode: 0o600 })
  return current.filter(([name]) => matches(name)).map(([, value]) => value)
}
