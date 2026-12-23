const SECRET_REF_PATTERN = /\$\{secret:([A-Za-z0-9_.-]+)}/g

export const REDACTED_VALUE = '[redacted]'

export interface IntegrationSecretAdapter {
  resolveEnv(value: string): string
  resolveSecretRef?(ref: string): string | undefined
  /** Whether a reference may be passed raw to external programs/settings. Daemon reads can still mask it. */
  canUseSecretRef?(ref: string): boolean
}

export function extractSecretReferences(value: string): string[] {
  const names = new Set<string>()
  SECRET_REF_PATTERN.lastIndex = 0
  for (const match of value.matchAll(SECRET_REF_PATTERN)) {
    names.add(match[1])
  }
  return Array.from(names)
}

/** Every reference form, in one pattern: a value is read once, so the text a reference stands for is never read again. */
const ONE_PASS = /\$\{secret:([A-Za-z0-9_.-]+)}|\$\{env:([A-Za-z_][A-Za-z0-9_]*)}|\$\{([A-Za-z_][A-Za-z0-9_]*)}|(^|[^A-Za-z0-9_])\$([A-Za-z_][A-Za-z0-9_]*)|%([A-Za-z_][A-Za-z0-9_]*)%/g

/**
 * `value` with its references replaced, in one pass: a secret's or a variable's own text is kept as it is, so a secret
 * holding `${HOME}` stays that text instead of taking a variable's value (#358).
 */
export function resolveEnvValue(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
  secrets?: IntegrationSecretAdapter
): string {
  return value.replace(ONE_PASS, (_match, secret?: string, envName?: string, braced?: string, prefix?: string, bare?: string, percent?: string) => {
    if (secret !== undefined) return secrets?.resolveSecretRef?.(secret) ?? ''
    if (bare !== undefined) return `${prefix ?? ''}${env[bare] ?? ''}`
    return env[(envName ?? braced ?? percent)!] ?? ''
  })
}

export function resolveRecord(
  record: Record<string, string> | undefined,
  secrets: IntegrationSecretAdapter
): Record<string, string> {
  if (!record) return {}
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, secrets.resolveEnv(value)])
  )
}

export function redactSensitiveText(value: string): string {
  return value
    .replace(/(Authorization:\s*)\S+/gi, `$1${REDACTED_VALUE}`)
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/g, `$1${REDACTED_VALUE}`)
    .replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, `$1=${REDACTED_VALUE}`)
}
