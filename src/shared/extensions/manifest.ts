/**
 * Validation for `mousse-extension.json`, `registry.json` and `registry.sig.json`, the effective-authority derivation
 * and diff the install and update gates decide on, and the small semver and platform helpers they need.
 *
 * Browser-safe: Ajv and plain TypeScript only. Signature verification (Node crypto) lives in `src/mms/extensions/`.
 * Schemas compile on first use, so importing this module costs nothing.
 */
import Ajv, { type AnySchema, type ErrorObject, type ValidateFunction } from 'ajv'
import { validateArchiveEntryPath } from './pathSafety'
import {
  EXTENSION_FIXED_PERMISSIONS,
  EXTENSION_KNOWN_CONTRIBUTIONS,
  EXTENSION_PLATFORM_TARGETS,
  type EffectiveAuthority,
  type EffectiveAuthorityDelta,
  type EffectiveAuthorityDiff,
  type EffectiveAuthorityLocalCommand,
  type EffectiveAuthorityPanelCapabilities,
  type ExtensionAccountsSpec,
  type ExtensionMcpServerContribution,
  type ExtensionCatalog,
  type ExtensionCatalogSignatureEnvelope,
  type ExtensionCatalogValidation,
  type ExtensionCommandSpec,
  type ExtensionContributes,
  type ExtensionManifest,
  type ExtensionManifestValidation,
  type ExtensionPermission,
  type ExtensionPlatformTarget
} from './types'

// ---------------------------------------------------------------------------------------------------------------------
// Identifiers and helpers
// ---------------------------------------------------------------------------------------------------------------------

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?'
/** `<publisher>.<name>[.<more>]`, lower case, at most 128 characters. */
export const EXTENSION_ID_PATTERN = new RegExp(`^(?=.{3,128}$)${LABEL}(?:\\.${LABEL})+$`)
export const EXTENSION_PUBLISHER_ID_PATTERN = new RegExp(`^(?=.{1,64}$)${LABEL}$`)
/** Ids of skills, MCP servers and panels inside one extension. */
export const EXTENSION_CONTRIBUTION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/
/** Setting keys; secret keys become `ext.<extensionId>.<key>`. */
export const EXTENSION_SETTING_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const HOSTNAME_PATTERN = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*$`)
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
/** 64 signature bytes in padded base64. */
const ED25519_SIGNATURE_BASE64_PATTERN = /^[A-Za-z0-9+/]{86}==$/
const ISO_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const EXTENSION_ROOT_PREFIX = '${extensionRoot}/'
const SECRET_REFERENCE = /\$\{secret:([^}]*)\}/g
/** Environment variables a package may never set: they make a child process load foreign code. */
const FORBIDDEN_ENV_KEY = /^(?:NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_.*|ELECTRON_RUN_AS_NODE)$/i
/** Largest compressed package a catalog may list. */
export const EXTENSION_ARTIFACT_MAX_BYTES = 1024 * 1024 * 1024

/** Google scopes an `accounts` setting may ask for. */
const GOOGLE_SCOPE_PATTERN = /^(?:https:\/\/www\.googleapis\.com\/auth\/[A-Za-z0-9._\/-]+|https:\/\/mail\.google\.com\/)$/

/** Setting kinds whose value lives in the profile secret store (`ext.<extensionId>.<key>`), never in plain settings. */
export function isSecretSettingKind(kind: string): boolean {
  return kind === 'secret' || kind === 'accounts' || kind === 'secretPool'
}

/** The id of the first MCP server whose env or headers read `${secret:<slotKey>}`. */
export function serverReadingSecret(servers: readonly ExtensionMcpServerContribution[] | undefined, slotKey: string): string | undefined {
  const reference = `\${secret:${slotKey}}`
  return servers?.find((server) => Object.values((server.transport === 'stdio' ? server.env : server.headers) ?? {}).some((value) => value.includes(reference)))?.id
}

/** The profile secret name of an extension's secret slot. */
export function extensionSecretName(extensionId: string, slotKey: string): string {
  return `ext.${extensionId}.${slotKey}`
}

/** The id an extension skill has in Mousse (`SkillDescriptor.id`). */
export function extensionQualifiedSkillId(extensionId: string, skillId: string): string {
  return `ext:${extensionId}:${skillId}`
}

/** A `network:<host>` permission's host, lower case, or `undefined` for other permissions. */
export function networkPermissionHost(permission: string): string | undefined {
  return permission.startsWith('network:') ? permission.slice('network:'.length) : undefined
}

// ---------------------------------------------------------------------------------------------------------------------
// Semver and engine ranges
// ---------------------------------------------------------------------------------------------------------------------

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

/** Strict `MAJOR.MINOR.PATCH[-pre][+build]`; no `v` prefix, no partial versions. */
export function parseSemver(value: string): ParsedSemver | undefined {
  if (typeof value !== 'string') return undefined
  const match = SEMVER_PATTERN.exec(value)
  if (!match) return undefined
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined
  return { major, minor, patch, prerelease: match[4] ? match[4].split('.') : [] }
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return a.length === 0 ? (b.length === 0 ? 0 : 1) : -1
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const left = a[index]
    const right = b[index]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const leftNumeric = /^\d+$/.test(left)
    const rightNumeric = /^\d+$/.test(right)
    if (leftNumeric && rightNumeric) {
      const difference = Number(left) - Number(right)
      if (difference !== 0) return Math.sign(difference)
    } else if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1
    } else if (left !== right) {
      return left < right ? -1 : 1
    }
  }
  return 0
}

function compareParsed(a: ParsedSemver, b: ParsedSemver): number {
  return Math.sign(a.major - b.major) || Math.sign(a.minor - b.minor) || Math.sign(a.patch - b.patch) || comparePrerelease(a.prerelease, b.prerelease)
}

/** Semver precedence (build metadata ignored). Throws on an invalid version. */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left || !right) throw new Error(`Invalid semver: ${!left ? a : b}`)
  return compareParsed(left, right)
}

type Comparator = { op: '>=' | '>' | '<=' | '<' | '='; version: ParsedSemver }

/**
 * Parses a range: whitespace-separated comparators that must all hold, each `>=`, `>`, `<=`, `<`, `=`, `^`, `~` or a
 * bare exact version; `*` matches everything. `||`, hyphen ranges and `x` wildcards are not supported.
 */
function parseRange(range: string): Comparator[] | undefined {
  if (typeof range !== 'string') return undefined
  const trimmed = range.trim()
  if (trimmed === '*') return []
  if (trimmed.length === 0 || trimmed.length > 256) return undefined
  const tokens = trimmed.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/)
  const comparators: Comparator[] = []
  for (const token of tokens) {
    const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token)
    if (!match) return undefined
    const version = parseSemver(match[2]!)
    if (!version) return undefined
    const op = match[1] ?? '='
    if (op === '^') {
      const upper: ParsedSemver =
        version.major > 0
          ? { major: version.major + 1, minor: 0, patch: 0, prerelease: [] }
          : version.minor > 0
            ? { major: 0, minor: version.minor + 1, patch: 0, prerelease: [] }
            : { major: 0, minor: 0, patch: version.patch + 1, prerelease: [] }
      comparators.push({ op: '>=', version }, { op: '<', version: upper })
    } else if (op === '~') {
      comparators.push({ op: '>=', version }, { op: '<', version: { major: version.major, minor: version.minor + 1, patch: 0, prerelease: [] } })
    } else {
      comparators.push({ op: op as Comparator['op'], version })
    }
  }
  return comparators
}

/** Whether `range` is a range `satisfiesEngineRange` understands. */
export function isValidEngineRange(range: string): boolean {
  return parseRange(range) !== undefined
}

/**
 * Whether `mousseVersion` satisfies `range` under plain semver precedence (a prerelease sorts before its release, so
 * `0.3.0-nightly.1` does not satisfy `>=0.3.0`). An invalid version or range never matches.
 */
export function satisfiesEngineRange(mousseVersion: string, range: string): boolean {
  const version = parseSemver(mousseVersion)
  const comparators = parseRange(range)
  if (!version || !comparators) return false
  return comparators.every(({ op, version: bound }) => {
    const order = compareParsed(version, bound)
    switch (op) {
      case '>=':
        return order >= 0
      case '>':
        return order > 0
      case '<=':
        return order <= 0
      case '<':
        return order < 0
      case '=':
        return order === 0
    }
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Platform targets
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The target this computer installs from `targets`: the exact `<platform>-<arch>` (as Node names them, e.g. `darwin`,
 * `arm64`) when offered, else `universal`, else `undefined`.
 */
export function resolveTargetPlatform(
  targets: readonly ExtensionPlatformTarget[],
  platform: string,
  arch: string
): ExtensionPlatformTarget | undefined {
  const exact = `${platform}-${arch}` as ExtensionPlatformTarget
  if (exact !== 'universal' && EXTENSION_PLATFORM_TARGETS.includes(exact) && targets.includes(exact)) return exact
  return targets.includes('universal') ? 'universal' : undefined
}

/** The command a stdio server runs on `target`: a string applies everywhere; a map falls back to its `universal` entry. */
export function resolveCommandForTarget(spec: ExtensionCommandSpec, target: ExtensionPlatformTarget): string | undefined {
  if (typeof spec === 'string') return spec
  return spec[target] ?? spec.universal
}

// ---------------------------------------------------------------------------------------------------------------------
// JSON Schemas
// ---------------------------------------------------------------------------------------------------------------------

const idString = (pattern: RegExp): Record<string, unknown> => ({ type: 'string', pattern: pattern.source })
const text = (maxLength: number, minLength = 1): Record<string, unknown> => ({ type: 'string', minLength, maxLength })
const stringMap = { type: 'object', maxProperties: 64, additionalProperties: { type: 'string', maxLength: 4096 } }
const permissionSchema = {
  anyOf: [{ enum: [...EXTENSION_FIXED_PERMISSIONS] }, { type: 'string', pattern: `^network:${HOSTNAME_PATTERN.source.slice(1)}` }]
}
const commandPath = text(1024)

const manifestSchema: AnySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'id', 'name', 'version', 'publisher', 'engines', 'permissions'],
  properties: {
    schemaVersion: { const: 1 },
    id: idString(EXTENSION_ID_PATTERN),
    name: text(80),
    version: text(256),
    publisher: idString(EXTENSION_PUBLISHER_ID_PATTERN),
    description: text(2000, 0),
    highlights: { type: 'array', maxItems: 5, items: text(80) },
    engines: {
      type: 'object',
      additionalProperties: false,
      required: ['mousse'],
      properties: { mousse: text(256) }
    },
    permissions: { type: 'array', maxItems: 128, uniqueItems: true, items: permissionSchema },
    icon: text(1024),
    screenshots: {
      type: 'array',
      maxItems: 6,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          path: text(1024),
          alt: text(200)
        }
      }
    },
    homepage: text(2048),
    license: text(128),
    contributes: {
      type: 'object',
      // Unknown contribution points are tolerated and reported as `ignoredContributions`.
      additionalProperties: true,
      properties: {
        skills: {
          type: 'array',
          maxItems: 128,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'path'],
            properties: { id: idString(EXTENSION_CONTRIBUTION_ID_PATTERN), path: text(1024) }
          }
        },
        mcpServers: {
          type: 'array',
          maxItems: 32,
          items: {
            type: 'object',
            required: ['id', 'transport'],
            properties: { transport: { enum: ['stdio', 'http', 'sse'] } },
            oneOf: [
              {
                additionalProperties: false,
                required: ['command'],
                properties: {
                  id: idString(EXTENSION_CONTRIBUTION_ID_PATTERN),
                  name: text(80),
                  description: text(2000, 0),
                  private: { type: 'boolean' },
                  transport: { const: 'stdio' },
                  command: {
                    anyOf: [
                      commandPath,
                      {
                        type: 'object',
                        minProperties: 1,
                        additionalProperties: false,
                        properties: Object.fromEntries(EXTENSION_PLATFORM_TARGETS.map(target => [target, commandPath]))
                      }
                    ]
                  },
                  args: { type: 'array', maxItems: 128, items: { type: 'string', maxLength: 4096 } },
                  env: stringMap
                }
              },
              {
                additionalProperties: false,
                required: ['url'],
                properties: {
                  id: idString(EXTENSION_CONTRIBUTION_ID_PATTERN),
                  name: text(80),
                  description: text(2000, 0),
                  private: { type: 'boolean' },
                  transport: { enum: ['http', 'sse'] },
                  url: text(2048),
                  headers: stringMap
                }
              }
            ]
          }
        },
        sidePanels: {
          type: 'array',
          maxItems: 16,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'title', 'entry'],
            properties: {
              id: idString(EXTENSION_CONTRIBUTION_ID_PATTERN),
              title: text(80),
              icon: text(64),
              entry: text(1024),
              scope: { enum: ['thread', 'profile'] },
              keepAlive: { type: 'boolean' },
              summonable: { type: 'boolean' },
              summonDescription: text(500),
              summonPayloadSchema: { type: 'object' },
              capabilities: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  media: { type: 'boolean' },
                  webgl: { type: 'boolean' },
                  workers: { type: 'boolean' },
                  wasm: { type: 'boolean' },
                  connectHosts: { type: 'array', maxItems: 32, uniqueItems: true, items: idString(HOSTNAME_PATTERN) }
                }
              }
            }
          }
        },
        settings: {
          type: 'array',
          maxItems: 64,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key', 'label', 'kind'],
            properties: {
              key: idString(EXTENSION_SETTING_KEY_PATTERN),
              label: text(80),
              kind: { enum: ['string', 'boolean', 'number', 'select', 'secret', 'accounts', 'secretPool'] },
              description: text(2000, 0),
              required: { type: 'boolean' },
              default: { type: ['string', 'number', 'boolean'] },
              options: {
                type: 'array',
                minItems: 1,
                maxItems: 64,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['value', 'label'],
                  properties: { value: text(256), label: text(80) }
                }
              },
              minimum: { type: 'number' },
              maximum: { type: 'number' },
              accounts: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  google: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['scopes'],
                    properties: {
                      scopes: { type: 'array', minItems: 1, maxItems: 32, uniqueItems: true, items: text(256) },
                      setupUrl: text(2048),
                      note: text(200)
                    }
                  },
                  appPassword: {
                    type: 'object',
                    additionalProperties: false,
                    properties: { createUrl: text(2048), note: text(200), noteUrl: text(2048) }
                  }
                }
              }
            }
          }
        },
        searchProviders: {
          type: 'array',
          maxItems: 16,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'server', 'protocolVersion'],
            properties: {
              id: idString(EXTENSION_CONTRIBUTION_ID_PATTERN),
              name: text(80),
              server: idString(EXTENSION_CONTRIBUTION_ID_PATTERN),
              protocolVersion: { const: 1 },
              keyPool: idString(EXTENSION_SETTING_KEY_PATTERN),
              local: { type: 'boolean' },
              destinations: { type: 'array', maxItems: 16, uniqueItems: true, items: text(2048) }
            }
          }
        }
      }
    }
  }
}

const sortedStrings = { type: 'array', maxItems: 256, items: { type: 'string', maxLength: 2048 } }
const effectiveAuthoritySchema: AnySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['permissions', 'localCommands', 'remoteOrigins', 'secretSlots', 'panelCapabilities', 'summonablePanels'],
  properties: {
    permissions: { type: 'array', maxItems: 128, items: permissionSchema },
    localCommands: {
      type: 'array',
      maxItems: 256,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['serverId', 'target', 'command', 'args', 'envKeys'],
        properties: {
          serverId: idString(EXTENSION_CONTRIBUTION_ID_PATTERN),
          target: { enum: [...EXTENSION_PLATFORM_TARGETS] },
          command: commandPath,
          args: { type: 'array', maxItems: 128, items: { type: 'string', maxLength: 4096 } },
          envKeys: sortedStrings
        }
      }
    },
    remoteOrigins: sortedStrings,
    secretSlots: sortedStrings,
    panelCapabilities: {
      type: 'array',
      maxItems: 16,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['panelId', 'scope', 'media', 'webgl', 'workers', 'wasm', 'keepAlive', 'connectHosts'],
        properties: {
          panelId: idString(EXTENSION_CONTRIBUTION_ID_PATTERN),
          scope: { enum: ['thread', 'profile'] },
          media: { type: 'boolean' },
          webgl: { type: 'boolean' },
          workers: { type: 'boolean' },
          wasm: { type: 'boolean' },
          keepAlive: { type: 'boolean' },
          connectHosts: sortedStrings
        }
      }
    },
    summonablePanels: sortedStrings
  }
}

const dateTime = { type: 'string', pattern: ISO_DATE_TIME_PATTERN.source }
/** Most characters, or rows, of what a listing says on its extension's page. */
export const EXTENSION_LISTING_LIMITS = { description: 4000, features: 8, featureTitle: 60, featureDetail: 200, examples: 6, example: 200, notes: 600 } as const

const catalogSchema: AnySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'registryId', 'catalogVersion', 'generatedAt', 'expiresAt', 'publishers', 'extensions', 'revocations'],
  properties: {
    schemaVersion: { const: 1 },
    registryId: idString(EXTENSION_PUBLISHER_ID_PATTERN),
    catalogVersion: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    generatedAt: dateTime,
    expiresAt: dateTime,
    publishers: {
      type: 'array',
      maxItems: 10000,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'displayName', 'trustTier'],
        properties: {
          id: idString(EXTENSION_PUBLISHER_ID_PATTERN),
          displayName: text(80),
          trustTier: { enum: ['official', 'verified', 'community'] },
          verifiedDomain: idString(HOSTNAME_PATTERN)
        }
      }
    },
    extensions: {
      type: 'array',
      maxItems: 10000,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'publisher', 'name', 'summary', 'versions'],
        properties: {
          id: idString(EXTENSION_ID_PATTERN),
          publisher: idString(EXTENSION_PUBLISHER_ID_PATTERN),
          name: text(80),
          summary: text(500),
          categories: { type: 'array', maxItems: 16, items: text(40) },
          iconUrl: text(2048),
          screenshots: {
            type: 'array',
            maxItems: 6,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: {
                url: text(2048),
                alt: text(200)
              }
            }
          },
          homepageUrl: text(2048),
          license: text(128),
          description: text(EXTENSION_LISTING_LIMITS.description),
          features: {
            type: 'array',
            maxItems: EXTENSION_LISTING_LIMITS.features,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['title'],
              properties: {
                title: text(EXTENSION_LISTING_LIMITS.featureTitle),
                detail: text(EXTENSION_LISTING_LIMITS.featureDetail),
                // Any name in this shape, so an icon added later doesn't turn the whole catalog away here.
                icon: { type: 'string', maxLength: 32, pattern: '^[a-z][a-z0-9-]*$' }
              }
            }
          },
          examples: { type: 'array', maxItems: EXTENSION_LISTING_LIMITS.examples, items: text(EXTENSION_LISTING_LIMITS.example) },
          versions: {
            type: 'array',
            minItems: 1,
            maxItems: 1000,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['version', 'publishedAt', 'engines', 'targets'],
              properties: {
                version: text(256),
                publishedAt: dateTime,
                engines: { type: 'object', additionalProperties: false, required: ['mousse'], properties: { mousse: text(256) } },
                yanked: { type: 'boolean' },
                notes: text(EXTENSION_LISTING_LIMITS.notes),
                targets: {
                  type: 'array',
                  minItems: 1,
                  maxItems: EXTENSION_PLATFORM_TARGETS.length,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['target', 'url', 'size', 'sha256', 'effectiveAuthority'],
                    properties: {
                      target: { enum: [...EXTENSION_PLATFORM_TARGETS] },
                      url: text(2048),
                      size: { type: 'integer', minimum: 1, maximum: EXTENSION_ARTIFACT_MAX_BYTES },
                      sha256: { type: 'string', pattern: SHA256_PATTERN.source },
                      effectiveAuthority: effectiveAuthoritySchema
                    }
                  }
                }
              }
            }
          }
        }
      }
    },
    revocations: {
      type: 'array',
      maxItems: 100000,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['reason', 'revokedAt'],
        anyOf: [{ required: ['extensionId'] }, { required: ['publisherId'] }],
        properties: {
          extensionId: idString(EXTENSION_ID_PATTERN),
          version: text(256),
          sha256: { type: 'string', pattern: SHA256_PATTERN.source },
          publisherId: idString(EXTENSION_PUBLISHER_ID_PATTERN),
          reason: text(500),
          revokedAt: dateTime
        }
      }
    }
  }
}

const signatureEnvelopeSchema: AnySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'algorithm', 'keyId', 'signatureBase64'],
  properties: {
    schemaVersion: { const: 1 },
    algorithm: { const: 'ed25519' },
    keyId: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,128}$' },
    signatureBase64: { type: 'string', pattern: ED25519_SIGNATURE_BASE64_PATTERN.source }
  }
}

let compiled:
  | {
      ajv: Ajv
      manifest: ValidateFunction
      catalog: ValidateFunction
      signature: ValidateFunction
    }
  | undefined

function validators(): NonNullable<typeof compiled> {
  if (!compiled) {
    const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true })
    compiled = {
      ajv,
      manifest: ajv.compile(manifestSchema),
      catalog: ajv.compile(catalogSchema),
      signature: ajv.compile(signatureEnvelopeSchema)
    }
  }
  return compiled
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string[] {
  const messages = (errors ?? []).map(error => `${error.instancePath || '/'}: ${error.message ?? 'is invalid'}`)
  return Array.from(new Set(messages)).slice(0, 50)
}

// ---------------------------------------------------------------------------------------------------------------------
// Manifest validation
// ---------------------------------------------------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const value of values) (seen.has(value) ? repeated : seen).add(value)
  return [...repeated]
}

function checkPackagePath(errors: string[], where: string, path: string): void {
  const result = validateArchiveEntryPath(path)
  if (!result.ok || result.isDirectory) errors.push(`${where}: '${path}' is not a safe package-relative path (${result.ok ? 'trailing slash' : result.reason})`)
}

/** Checks `${secret:<slot>}` references in env or header values point at declared `secret` or `accounts` settings (never `secretPool`). */
function checkSecretReferences(
  errors: string[],
  where: string,
  values: Record<string, string> | undefined,
  envSecretSlots: ReadonlySet<string>,
  secretPoolSlots: ReadonlySet<string>
): void {
  for (const [key, value] of Object.entries(values ?? {})) {
    for (const match of value.matchAll(SECRET_REFERENCE)) {
      const slot = match[1]!
      if (secretPoolSlots.has(slot)) {
        errors.push(`${where}.${key}: '\${secret:${slot}}' names a 'secretPool' setting, which Mousse supplies per attempt instead of in environment or headers`)
      } else if (!envSecretSlots.has(slot)) {
        errors.push(`${where}.${key}: '\${secret:${slot}}' does not name a declared secret setting`)
      }
    }
  }
}

/** An `accounts` setting offers at least one way in, asks only for Google scopes, and links only to https pages. */
function checkAccountsSpec(errors: string[], where: string, spec: ExtensionAccountsSpec | undefined, server: string | undefined): void {
  if (!spec || (!spec.google && !spec.appPassword)) {
    errors.push(`${where}: an 'accounts' setting needs accounts.google or accounts.appPassword`)
    return
  }
  if (spec.appPassword && !server) errors.push(`${where}: accounts.appPassword needs an MCP server that reads this setting, to check an account before it is saved`)
  spec.google?.scopes.forEach((scope, index) => {
    if (!GOOGLE_SCOPE_PATTERN.test(scope)) errors.push(`${where}/accounts/google/scopes/${index}: '${scope}' is not a Google API scope (https://www.googleapis.com/auth/... or https://mail.google.com/)`)
  })
  const links: Array<[string, string | undefined]> = [
    ['google/setupUrl', spec.google?.setupUrl],
    ['appPassword/createUrl', spec.appPassword?.createUrl],
    ['appPassword/noteUrl', spec.appPassword?.noteUrl]
  ]
  for (const [path, url] of links) {
    if (url === undefined) continue
    const { problem } = parseHttpsUrl(url)
    if (problem) errors.push(`${where}/accounts/${path}: '${url}' ${problem}`)
  }
}

function checkCommand(errors: string[], where: string, command: string): void {
  if (!command.startsWith(EXTENSION_ROOT_PREFIX)) {
    errors.push(`${where}: '${command}' must start with '${EXTENSION_ROOT_PREFIX}' and run a file inside the package`)
    return
  }
  checkPackagePath(errors, where, command.slice(EXTENSION_ROOT_PREFIX.length))
}

/** Parses an `https:` URL with a host and no credentials, or explains why not. */
function parseHttpsUrl(url: string): { url?: URL; problem?: string } {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { problem: 'is not a valid URL' }
  }
  if (parsed.protocol !== 'https:') return { problem: 'must use https:' }
  if (parsed.username || parsed.password) return { problem: 'must not carry credentials' }
  if (!parsed.hostname) return { problem: 'has no host' }
  return { url: parsed }
}

/** Cross-field rules the JSON Schema cannot express: permission consistency, unique ids, paths, references. */
function semanticManifestErrors(manifest: ExtensionManifest, contributes: ExtensionContributes, ajv: Ajv): string[] {
  const errors: string[] = []
  const permissions = new Set<string>(manifest.permissions)
  const need = (where: string, permission: string, why: string): void => {
    if (!permissions.has(permission)) errors.push(`${where}: ${why} needs the '${permission}' permission`)
  }

  if (!manifest.id.startsWith(`${manifest.publisher}.`)) errors.push(`/id: '${manifest.id}' must start with the publisher id '${manifest.publisher}.'`)
  if (!parseSemver(manifest.version)) errors.push(`/version: '${manifest.version}' is not a strict semver version`)
  if (!isValidEngineRange(manifest.engines.mousse)) errors.push(`/engines/mousse: '${manifest.engines.mousse}' is not a supported version range`)
  if (manifest.icon !== undefined) checkPackagePath(errors, '/icon', manifest.icon)
  manifest.screenshots?.forEach((shot, index) => checkPackagePath(errors, `/screenshots/${index}/path`, shot.path))

  const settings = contributes.settings ?? []
  for (const key of duplicates(settings.map(setting => setting.key))) errors.push(`/contributes/settings: key '${key}' is declared twice`)
  const envSecretSlots = new Set(settings.filter(setting => setting.kind === 'secret' || setting.kind === 'accounts').map(setting => setting.key))
  const secretPoolSlots = new Set(settings.filter(setting => setting.kind === 'secretPool').map(setting => setting.key))
  if (settings.filter(setting => setting.kind === 'accounts').length > 1) errors.push(`/contributes/settings: at most one 'accounts' setting is allowed`)
  settings.forEach((setting, index) => {
    const where = `/contributes/settings/${index}`
    const hasDefault = setting.default !== undefined
    if (isSecretSettingKind(setting.kind)) {
      const label = setting.kind === 'accounts' ? 'n accounts' : setting.kind === 'secretPool' ? ' secret pool' : ' secret'
      need(where, 'secrets', `a${label} setting`)
      if (hasDefault) errors.push(`${where}: a ${setting.kind} setting cannot have a default`)
    }
    if (setting.kind === 'accounts') checkAccountsSpec(errors, where, setting.accounts, serverReadingSecret(contributes.mcpServers, setting.key))
    else if (setting.accounts !== undefined) errors.push(`${where}: only 'accounts' settings take accounts`)
    if (setting.options !== undefined && setting.kind !== 'select') errors.push(`${where}: only 'select' settings take options`)
    if ((setting.minimum !== undefined || setting.maximum !== undefined) && setting.kind !== 'number') errors.push(`${where}: only 'number' settings take minimum/maximum`)
    if (setting.kind === 'select') {
      const values = (setting.options ?? []).map(option => option.value)
      if (values.length === 0) errors.push(`${where}: a 'select' setting needs options`)
      for (const value of duplicates(values)) errors.push(`${where}: option '${value}' is listed twice`)
      if (hasDefault && !values.includes(String(setting.default))) errors.push(`${where}: default is not one of the options`)
    }
    if (hasDefault && (setting.kind === 'string' || setting.kind === 'select') && typeof setting.default !== 'string') errors.push(`${where}: default must be a string`)
    if (hasDefault && setting.kind === 'boolean' && typeof setting.default !== 'boolean') errors.push(`${where}: default must be a boolean`)
    if (setting.kind === 'number') {
      if (hasDefault && typeof setting.default !== 'number') errors.push(`${where}: default must be a number`)
      if (setting.minimum !== undefined && setting.maximum !== undefined && setting.minimum > setting.maximum) errors.push(`${where}: minimum is above maximum`)
      if (typeof setting.default === 'number' && ((setting.minimum !== undefined && setting.default < setting.minimum) || (setting.maximum !== undefined && setting.default > setting.maximum))) {
        errors.push(`${where}: default is outside minimum/maximum`)
      }
    }
  })

  const skills = contributes.skills ?? []
  for (const id of duplicates(skills.map(skill => skill.id))) errors.push(`/contributes/skills: id '${id}' is declared twice`)
  skills.forEach((skill, index) => {
    need(`/contributes/skills/${index}`, 'skills', 'a skill')
    checkPackagePath(errors, `/contributes/skills/${index}/path`, skill.path)
  })

  const servers = contributes.mcpServers ?? []
  for (const id of duplicates(servers.map(server => server.id))) errors.push(`/contributes/mcpServers: id '${id}' is declared twice`)
  servers.forEach((server, index) => {
    const where = `/contributes/mcpServers/${index}`
    if (server.transport === 'stdio') {
      need(where, 'mcp:local-process', 'a stdio MCP server (a local program)')
      const commands = typeof server.command === 'string' ? [['', server.command] as const] : Object.entries(server.command)
      for (const [target, command] of commands) checkCommand(errors, `${where}/command${target ? `/${target}` : ''}`, command!)
      for (const key of Object.keys(server.env ?? {})) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) errors.push(`${where}/env: '${key}' is not a valid variable name`)
        else if (FORBIDDEN_ENV_KEY.test(key)) errors.push(`${where}/env: '${key}' may not be set by an extension`)
      }
      checkSecretReferences(errors, `${where}/env`, server.env, envSecretSlots, secretPoolSlots)
    } else {
      need(where, 'mcp:remote', 'a remote MCP server')
      const { url, problem } = parseHttpsUrl(server.url)
      if (!url) errors.push(`${where}/url: '${server.url}' ${problem}`)
      else need(where, `network:${url.hostname}`, `reaching '${url.hostname}'`)
      checkSecretReferences(errors, `${where}/headers`, server.headers, envSecretSlots, secretPoolSlots)
    }
  })

  const panels = contributes.sidePanels ?? []
  for (const id of duplicates(panels.map(panel => panel.id))) errors.push(`/contributes/sidePanels: id '${id}' is declared twice`)
  panels.forEach((panel, index) => {
    const where = `/contributes/sidePanels/${index}`
    need(where, 'sidePanel', 'a side panel')
    checkPackagePath(errors, `${where}/entry`, panel.entry)
    if (!/\.html?$/i.test(panel.entry)) errors.push(`${where}/entry: '${panel.entry}' must be an .html file`)
    if (panel.keepAlive) need(where, 'sidePanel:keepAlive', 'keepAlive')
    if (panel.summonable) {
      need(where, 'agent:summon-panel', 'an agent-summonable panel')
      if (!panel.summonDescription) errors.push(`${where}: a summonable panel needs a summonDescription`)
    }
    if (panel.summonPayloadSchema !== undefined && !ajv.validateSchema(panel.summonPayloadSchema)) {
      errors.push(`${where}/summonPayloadSchema: is not a valid JSON Schema (${formatAjvErrors(ajv.errors).join('; ')})`)
    }
    const capabilities = panel.capabilities ?? {}
    if (capabilities.media) need(where, 'sidePanel:media', 'media playback')
    for (const host of capabilities.connectHosts ?? []) need(`${where}/capabilities/connectHosts`, `network:${host}`, `connecting to '${host}'`)
  })

  const serverIds = new Set(servers.map(server => server.id))
  const searchProviders = contributes.searchProviders ?? []
  for (const id of duplicates(searchProviders.map(provider => provider.id))) errors.push(`/contributes/searchProviders: id '${id}' is declared twice`)
  searchProviders.forEach((provider, index) => {
    const where = `/contributes/searchProviders/${index}`
    if (!serverIds.has(provider.server)) {
      errors.push(`${where}/server: '${provider.server}' does not name a declared MCP server`)
    }
    if (provider.keyPool !== undefined && !secretPoolSlots.has(provider.keyPool)) {
      errors.push(`${where}/keyPool: '${provider.keyPool}' does not name a declared 'secretPool' setting`)
    }
    provider.destinations?.forEach((destination, destIndex) => {
      const destWhere = `${where}/destinations/${destIndex}`
      let parsed: URL
      try {
        parsed = new URL(destination)
      } catch {
        errors.push(`${destWhere}: '${destination}' is not a valid URL`)
        return
      }
      if (parsed.username || parsed.password) {
        errors.push(`${destWhere}: '${destination}' must not carry credentials`)
        return
      }
      const isLoopbackHttp =
        provider.local === true &&
        parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
      if (parsed.protocol !== 'https:' && !isLoopbackHttp) {
        errors.push(`${destWhere}: '${destination}' must use https:${provider.local ? ' (or http: on loopback for a local provider)' : ''}`)
      }
    })
  })

  return errors
}

/**
 * Validates a parsed `mousse-extension.json`. Unknown keys under `contributes` are dropped from the returned manifest
 * and listed in `ignoredContributions`; everything else that is unknown or inconsistent fails with readable errors.
 */
export function validateExtensionManifest(input: unknown): ExtensionManifestValidation {
  const { ajv, manifest: validate } = validators()
  if (!validate(input)) return { ok: false, errors: formatAjvErrors(validate.errors) }
  const raw = input as unknown as ExtensionManifest & { contributes?: Record<string, unknown> }
  const rawContributes = isObject(raw.contributes) ? raw.contributes : {}
  const known = new Set<string>(EXTENSION_KNOWN_CONTRIBUTIONS)
  const ignoredContributions = Object.keys(rawContributes).filter(key => !known.has(key)).sort()
  const contributes: ExtensionContributes = {}
  for (const key of EXTENSION_KNOWN_CONTRIBUTIONS) {
    if (rawContributes[key] !== undefined) (contributes as Record<string, unknown>)[key] = rawContributes[key]
  }
  const manifest: ExtensionManifest = { ...raw, contributes }
  if (raw.contributes === undefined) delete manifest.contributes
  const errors = semanticManifestErrors(manifest, contributes, ajv)
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, manifest, ignoredContributions, authority: deriveEffectiveAuthority(manifest) }
}

// ---------------------------------------------------------------------------------------------------------------------
// Catalog and signature envelope validation
// ---------------------------------------------------------------------------------------------------------------------

/** Validates a parsed `registry.json` (shape and cross-references). Does not check the signature or freshness. */
export function validateExtensionCatalog(input: unknown): ExtensionCatalogValidation {
  const { catalog: validate } = validators()
  if (!validate(input)) return { ok: false, errors: formatAjvErrors(validate.errors) }
  const catalog = input as unknown as ExtensionCatalog
  const errors: string[] = []
  if (Date.parse(catalog.expiresAt) <= Date.parse(catalog.generatedAt)) errors.push('/expiresAt: must be after generatedAt')
  for (const id of duplicates(catalog.publishers.map(publisher => publisher.id))) errors.push(`/publishers: '${id}' is listed twice`)
  for (const id of duplicates(catalog.extensions.map(entry => entry.id))) errors.push(`/extensions: '${id}' is listed twice`)
  const publishers = new Set(catalog.publishers.map(publisher => publisher.id))
  catalog.extensions.forEach((entry, index) => {
    const where = `/extensions/${index}`
    if (!publishers.has(entry.publisher)) errors.push(`${where}/publisher: '${entry.publisher}' is not a listed publisher`)
    if (!entry.id.startsWith(`${entry.publisher}.`)) errors.push(`${where}/id: '${entry.id}' must start with '${entry.publisher}.'`)
    for (const [field, url] of [['iconUrl', entry.iconUrl], ['homepageUrl', entry.homepageUrl]] as const) {
      if (url !== undefined && !parseHttpsUrl(url).url) errors.push(`${where}/${field}: must be an https: URL`)
    }
    entry.screenshots?.forEach((shot, shotIndex) => {
      const { problem } = parseHttpsUrl(shot.url)
      if (problem) errors.push(`${where}/screenshots/${shotIndex}/url: ${problem}`)
    })
    for (const version of duplicates(entry.versions.map(release => release.version))) errors.push(`${where}/versions: '${version}' is listed twice`)
    entry.versions.forEach((release, versionIndex) => {
      const at = `${where}/versions/${versionIndex}`
      if (!parseSemver(release.version)) errors.push(`${at}/version: '${release.version}' is not a strict semver version`)
      if (!isValidEngineRange(release.engines.mousse)) errors.push(`${at}/engines/mousse: '${release.engines.mousse}' is not a supported version range`)
      for (const target of duplicates(release.targets.map(artifact => artifact.target))) errors.push(`${at}/targets: '${target}' is listed twice`)
      release.targets.forEach((artifact, targetIndex) => {
        const { problem } = parseHttpsUrl(artifact.url)
        if (problem) errors.push(`${at}/targets/${targetIndex}/url: ${problem}`)
      })
    })
  })
  catalog.revocations.forEach((revocation, index) => {
    if (revocation.version !== undefined && !parseSemver(revocation.version)) errors.push(`/revocations/${index}/version: is not a strict semver version`)
  })
  return errors.length > 0 ? { ok: false, errors } : { ok: true, catalog }
}

/** Validates a parsed `registry.sig.json`. */
export function validateCatalogSignatureEnvelope(
  input: unknown
): { ok: true; envelope: ExtensionCatalogSignatureEnvelope } | { ok: false; errors: string[] } {
  const { signature: validate } = validators()
  if (!validate(input)) return { ok: false, errors: formatAjvErrors(validate.errors) }
  return { ok: true, envelope: input as unknown as ExtensionCatalogSignatureEnvelope }
}

// ---------------------------------------------------------------------------------------------------------------------
// Effective authority
// ---------------------------------------------------------------------------------------------------------------------

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const sortedUnique = <T extends string>(values: Iterable<T>): T[] => [...new Set(values)].sort(byString)

/** Normalizes what a (validated) manifest can do into the canonical, sorted `EffectiveAuthority`. */
export function deriveEffectiveAuthority(manifest: ExtensionManifest): EffectiveAuthority {
  const contributes = manifest.contributes ?? {}
  const localCommands: EffectiveAuthorityLocalCommand[] = []
  const remoteOrigins: string[] = []
  for (const server of contributes.mcpServers ?? []) {
    if (server.transport === 'stdio') {
      const entries: Array<[ExtensionPlatformTarget, string]> =
        typeof server.command === 'string'
          ? [['universal', server.command]]
          : (Object.entries(server.command) as Array<[ExtensionPlatformTarget, string]>)
      for (const [target, command] of entries) {
        localCommands.push({ serverId: server.id, target, command, args: [...(server.args ?? [])], envKeys: sortedUnique(Object.keys(server.env ?? {})) })
      }
    } else {
      const { url } = parseHttpsUrl(server.url)
      if (url) remoteOrigins.push(url.origin)
    }
  }
  const panelCapabilities: EffectiveAuthorityPanelCapabilities[] = (contributes.sidePanels ?? []).map(panel => {
    const connectHosts = sortedUnique((panel.capabilities?.connectHosts ?? []).map(host => host.toLowerCase()))
    remoteOrigins.push(...connectHosts.map(host => `https://${host}`))
    return {
      panelId: panel.id,
      scope: panel.scope ?? 'thread',
      media: panel.capabilities?.media === true,
      webgl: panel.capabilities?.webgl === true,
      workers: panel.capabilities?.workers === true,
      wasm: panel.capabilities?.wasm === true,
      keepAlive: panel.keepAlive === true,
      connectHosts
    }
  })
  for (const provider of contributes.searchProviders ?? []) {
    for (const destination of provider.destinations ?? []) {
      const { url } = parseHttpsUrl(destination)
      if (url) {
        remoteOrigins.push(url.origin)
      } else if (provider.local === true) {
        try {
          const parsed = new URL(destination)
          if (
            parsed.protocol === 'http:' &&
            !parsed.username &&
            !parsed.password &&
            (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
          ) {
            remoteOrigins.push(parsed.origin)
          }
        } catch {
          /* invalid URLs are rejected during validation */
        }
      }
    }
  }
  return {
    permissions: sortedUnique<ExtensionPermission>(manifest.permissions),
    localCommands: localCommands.sort((a, b) => byString(a.serverId, b.serverId) || byString(a.target, b.target)),
    remoteOrigins: sortedUnique(remoteOrigins),
    secretSlots: sortedUnique((contributes.settings ?? []).filter(setting => isSecretSettingKind(setting.kind)).map(setting => setting.key)),
    panelCapabilities: panelCapabilities.sort((a, b) => byString(a.panelId, b.panelId)),
    summonablePanels: sortedUnique((contributes.sidePanels ?? []).filter(panel => panel.summonable).map(panel => panel.id))
  }
}

function emptyDelta(): EffectiveAuthorityDelta {
  return { permissions: [], localCommands: [], remoteOrigins: [], secretSlots: [], panelCapabilities: [], summonablePanels: [] }
}

function setDiff<T extends string>(from: readonly T[], to: readonly T[]): T[] {
  const present = new Set(from)
  return to.filter(value => !present.has(value))
}

function keyedDiff<T>(prev: readonly T[], next: readonly T[], key: (item: T) => string) {
  const before = new Map(prev.map(item => [key(item), item]))
  const after = new Map(next.map(item => [key(item), item]))
  const added = next.filter(item => !before.has(key(item)))
  const removed = prev.filter(item => !after.has(key(item)))
  const changed = next.filter(item => {
    const old = before.get(key(item))
    return old !== undefined && JSON.stringify(old) !== JSON.stringify(item)
  })
  return { added, removed, changed, before }
}

/** Whether `next` can do something `prev` could not (a capability turned on, a new host, a wider scope). */
function panelGains(prev: EffectiveAuthorityPanelCapabilities, next: EffectiveAuthorityPanelCapabilities): boolean {
  const flags = ['media', 'webgl', 'workers', 'wasm', 'keepAlive'] as const
  return (
    flags.some(flag => next[flag] && !prev[flag]) ||
    (next.scope === 'profile' && prev.scope !== 'profile') ||
    setDiff(prev.connectHosts, next.connectHosts).length > 0
  )
}

/**
 * Compares two authorities. Any added permission, local command, remote origin, secret slot, panel or summonable panel
 * widens; so does any change to a local command (path, args or env names) and any panel capability gained. Pure
 * narrowing is reported under `removed` / `changed` without widening.
 */
export function diffEffectiveAuthority(prev: EffectiveAuthority, next: EffectiveAuthority): EffectiveAuthorityDiff {
  const added = emptyDelta()
  const removed = emptyDelta()
  added.permissions = setDiff(prev.permissions, next.permissions)
  removed.permissions = setDiff(next.permissions, prev.permissions)
  added.remoteOrigins = setDiff(prev.remoteOrigins, next.remoteOrigins)
  removed.remoteOrigins = setDiff(next.remoteOrigins, prev.remoteOrigins)
  added.secretSlots = setDiff(prev.secretSlots, next.secretSlots)
  removed.secretSlots = setDiff(next.secretSlots, prev.secretSlots)
  added.summonablePanels = setDiff(prev.summonablePanels, next.summonablePanels)
  removed.summonablePanels = setDiff(next.summonablePanels, prev.summonablePanels)

  const commands = keyedDiff(prev.localCommands, next.localCommands, command => `${command.serverId}\u0000${command.target}`)
  added.localCommands = commands.added
  removed.localCommands = commands.removed
  const panels = keyedDiff(prev.panelCapabilities, next.panelCapabilities, panel => panel.panelId)
  added.panelCapabilities = panels.added
  removed.panelCapabilities = panels.removed

  const changed = { localCommands: commands.changed, panelCapabilities: panels.changed }
  const widened =
    Object.values(added).some(list => list.length > 0) ||
    changed.localCommands.length > 0 ||
    changed.panelCapabilities.some(panel => panelGains(panels.before.get(panel.panelId)!, panel))
  return { widened, added, changed, removed }
}
