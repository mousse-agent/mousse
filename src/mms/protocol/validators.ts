import { knownAppError, parseErrorInfo } from '../../shared/errors'
import { normalizeDriverPath } from '../../shared/computerUse'
/**
 * Runtime validators for protocol envelopes and method params.
 * Untrusted frame fields must not drive file/tool access before validation.
 */

import { isExpiryPreset } from '../../shared/threadExpiry'
import type { ThreadAnsweredAsInput } from '../../shared/types'
import { isKeyName, MAX_KEYS_PER_AUTOMATION } from '../../shared/automationKeys'
import { parseTellMe, isThreadEventKind, THREAD_EVENT_KINDS, type ChatImageAttachment, type ChatMode, type ScheduledJobAgent, type ScheduledJobWorkspace, type TellMe, type ThreadEventKind } from '../../shared/types'
import { PROVIDER_DRIVER_KINDS, type ModelOverride } from '../../shared/providerInstances'
import { upgradeSelection } from '../../shared/modelSelection'
import { GUARDRAIL_RANGES, MAX_USAGE_LIMIT_PAUSE_CAP, isSpeechSpeed } from '../../shared/settings'
import { parsePillSettings } from '../../shared/pill'
import { SPEECH_SPEEDS } from '../../shared/speechRelay'
import { MAX_GOAL_TURN_LIMIT } from '../../shared/threadGoal'
import { imageTypeOfBase64, isCanonicalBase64, withoutImageDataUrl } from '../../shared/inlineImageData'
import { isPermissionMode, type PermissionMode } from '../../shared/permissionMode'
import {
  MODEL_PREFS_MAX_IDS,
  RESERVED_AGENT_IDS,
  reservedAgentMessage,
  type AddInstanceInput,
  type CustomModel,
  type HarnessDriverKind,
  type InstanceConfigPatch,
  type ModelCapabilities,
  type ModelPrefsPatch,
  type ProviderScope,
  type RegistrySourcePatch,
  type SignInResponse
} from '../../shared/harness/types'
import { parseCliConfigPatch } from '../harness/cliConfig'
import { cronProblem } from '../scheduled/computeNextRun'
import { isMeetingId, MEETING_CHUNK_BYTES, MEETING_SOURCES, type MeetingSegment, type MeetingSource, type MeetingWireChunk } from '../meetings/types'
import {
  parseClientCommandResponse,
  parseServerCommandCancel,
  parseServerCommandRequest
} from './connectionCommandValidate'
import {
  MMS_PROTOCOL_CHUNK_BYTES,
  MMS_PROTOCOL_MAX_INBOUND_ENVELOPE_BYTES,
  MMS_PROTOCOL_MAX_ID_LENGTH,
  maxConnectionEventBytes,
  PROTOCOL_CONNECTION_EVENT_TYPES,
  MMS_PROTOCOL_MAX_IMAGE_DATA_CHARS,
  MMS_PROTOCOL_MAX_IMAGES,
  MMS_PROTOCOL_MAX_MESSAGE_IMAGE_DATA_CHARS,
  MMS_PROTOCOL_MAX_METHOD_LENGTH,
  MMS_PROTOCOL_MAX_ORDERED_IDS,
  MMS_PROTOCOL_MAX_OWNER_TOKEN_LENGTH,
  MMS_PROTOCOL_MAX_TEXT_LENGTH,
  MMS_PROTOCOL_VERSION,
  PROTOCOL_METHODS,
  type ProtocolClientType,
  type ProtocolEnvelope,
  type ProtocolEvent,
  type ProtocolHello,
  type ProtocolHelloOk,
  type ProtocolMethod,
  type ProtocolRequest,
  type ProtocolResponse
} from './types'

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function isFiniteNonNegativeNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
}

export function asMeetingId(value: unknown): string {
  if (!isMeetingId(value)) throw invalidParams('Invalid meeting id.')
  return value
}

export function asMeetingSources(value: unknown): MeetingSource[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MEETING_SOURCES.length ||
      !value.every(source => MEETING_SOURCES.includes(source)) || new Set(value).size !== value.length)
    throw invalidParams('Choose at least one distinct meeting audio source.')
  return [...value]
}

const MAX_MEETING_SEGMENT_TEXT = 16_384

export function asMeetingSegment(value: unknown): MeetingSegment {
  if (!isObject(value) || Object.keys(value).some(key => !['start', 'end', 'source', 'text'].includes(key)))
    throw invalidParams('A transcript segment needs start, end, source and text.')
  const { text } = value
  const timing = asMeetingTiming(value)
  if (!isBoundedString(text, MAX_MEETING_SEGMENT_TEXT, { nonEmpty: true }))
    throw invalidParams('A transcript segment needs text of at most 16,384 characters.')
  return { ...timing, text }
}

function asMeetingTiming(value: Record<string, unknown>): Omit<MeetingSegment, 'text'> {
  const { start, end, source } = value
  if (!isFiniteNonNegativeNumber(start) || !isFiniteNonNegativeNumber(end) || end < start ||
      end > Number.MAX_SAFE_INTEGER)
    throw invalidParams('Invalid transcript segment times.')
  if (source !== 'You' && source !== 'Others')
    throw invalidParams('Invalid transcript segment source.')
  return { start, end, source }
}

export function asMeetingAudio(value: unknown): MeetingWireChunk {
  if (!isObject(value) || Object.keys(value).some(key => !['start', 'end', 'source', 'pcm'].includes(key)))
    throw invalidParams('Expected a meeting audio chunk.')
  const { pcm } = value
  if (typeof pcm !== 'string' || pcm.length === 0 || pcm.length > 4 * Math.ceil(MEETING_CHUNK_BYTES / 3) ||
      pcm.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(pcm))
    throw invalidParams('Invalid meeting audio.')
  const bytes = Buffer.byteLength(pcm, 'base64')
  if (bytes === 0 || bytes > MEETING_CHUNK_BYTES || bytes % Float32Array.BYTES_PER_ELEMENT !== 0)
    throw invalidParams('Invalid meeting audio size.')
  return { ...asMeetingTiming(value), pcm }
}

export function isBoundedString(
  v: unknown,
  maxLen: number,
  opts?: { nonEmpty?: boolean }
): v is string {
  if (typeof v !== 'string') return false
  if (opts?.nonEmpty && !v.trim()) return false
  return v.length <= maxLen
}

function isClientType(v: unknown): v is ProtocolClientType {
  return v === 'cli' || v === 'gui' || v === 'test' || v === 'unknown'
}

/** Parse and shape-check an untrusted envelope. Returns null if invalid. */
export function parseEnvelope(raw: unknown): ProtocolEnvelope | null {
  if (!isObject(raw) || typeof raw.kind !== 'string') return null
  switch (raw.kind) {
    case 'envelope_chunk': {
      if (Object.keys(raw).some(key => !['kind', 'transferId', 'index', 'totalBytes', 'data'].includes(key)) ||
          !isBoundedString(raw.transferId, 64, { nonEmpty: true }) ||
          !Number.isSafeInteger(raw.index) || (raw.index as number) < 0 ||
          !Number.isSafeInteger(raw.totalBytes) || (raw.totalBytes as number) < 1 ||
          (raw.totalBytes as number) > MMS_PROTOCOL_MAX_INBOUND_ENVELOPE_BYTES ||
          !isBoundedString(raw.data, Math.ceil(MMS_PROTOCOL_CHUNK_BYTES / 3) * 4, { nonEmpty: true }) ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(raw.data)) return null
      return raw as unknown as import('./types').ProtocolEnvelopeChunk
    }

    case 'connection_event': {
      if (
        Object.keys(raw).some(
          key => !['kind', 'type', 'profileId', 'profileEpoch', 'data'].includes(key)
        ) ||
        !PROTOCOL_CONNECTION_EVENT_TYPES.includes(raw.type as never) ||
        !isBoundedString(raw.profileId, 128, { nonEmpty: true }) ||
        !Number.isSafeInteger(raw.profileEpoch) ||
        (raw.profileEpoch as number) < 1
      ) {
        return null
      }
      try {
        if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > maxConnectionEventBytes(raw.type as import('./types').ProtocolConnectionEventType)) {
          return null
        }
      } catch {
        return null
      }
      return {
        kind: 'connection_event',
        type: raw.type as import('./types').ProtocolConnectionEventType,
        profileId: raw.profileId,
        profileEpoch: raw.profileEpoch as number,
        data: raw.data
      }
    }
    case 'hello': {
      if (
        typeof raw.protocolVersion !== 'number' ||
        !Number.isFinite(raw.protocolVersion) ||
        !isBoundedString(raw.ownerToken, MMS_PROTOCOL_MAX_OWNER_TOKEN_LENGTH, {
          nonEmpty: true
        }) ||
        !isClientType(raw.clientType)
      ) {
        return null
      }
      if (raw.clientBuild !== undefined && typeof raw.clientBuild !== 'string') return null
      if (
        raw.requestedCapabilities !== undefined &&
        (!Array.isArray(raw.requestedCapabilities) ||
          !raw.requestedCapabilities.every((item) => typeof item === 'string'))
      ) {
        return null
      }
      const hello: ProtocolHello = {
        kind: 'hello',
        protocolVersion: raw.protocolVersion,
        ownerToken: raw.ownerToken,
        clientType: raw.clientType,
        ...(typeof raw.clientBuild === 'string' ? { clientBuild: raw.clientBuild } : {}),
        ...(Array.isArray(raw.requestedCapabilities)
          ? { requestedCapabilities: raw.requestedCapabilities as string[] }
          : {})
      }
      return hello
    }
    case 'hello_ok': {
      if (
        typeof raw.protocolVersion !== 'number' ||
        !Number.isFinite(raw.protocolVersion) ||
        typeof raw.instanceId !== 'string' ||
        !raw.instanceId ||
        !Array.isArray(raw.capabilities) ||
        !raw.capabilities.every((c) => typeof c === 'string') ||
        !isFiniteNonNegativeNumber(raw.globalSequence)
      ) {
        return null
      }
      const ok: ProtocolHelloOk = {
        kind: 'hello_ok',
        protocolVersion: raw.protocolVersion,
        instanceId: raw.instanceId,
        capabilities: raw.capabilities as string[],
        globalSequence: raw.globalSequence,
        ...(typeof raw.serverVersion === 'string' ? { serverVersion: raw.serverVersion } : {}),
        ...(typeof raw.serverBuild === 'string' ? { serverBuild: raw.serverBuild } : {})
      }
      return ok
    }
    case 'hello_err': {
      if (typeof raw.code !== 'string' || typeof raw.message !== 'string') return null
      return { kind: 'hello_err', code: raw.code, message: raw.message }
    }
    case 'req': {
      if (
        !isBoundedString(raw.id, MMS_PROTOCOL_MAX_ID_LENGTH, { nonEmpty: true }) ||
        !isBoundedString(raw.method, MMS_PROTOCOL_MAX_METHOD_LENGTH, { nonEmpty: true })
      ) {
        return null
      }
      const req: ProtocolRequest = {
        kind: 'req',
        id: raw.id,
        method: raw.method,
        ...(raw.params !== undefined ? { params: raw.params } : {})
      }
      return req
    }
    case 'res': {
      if (!isBoundedString(raw.id, MMS_PROTOCOL_MAX_ID_LENGTH, { nonEmpty: true })) return null
      if (typeof raw.ok !== 'boolean') return null
      if (raw.ok === false) {
        if (
          raw.error !== undefined &&
          (!isObject(raw.error) ||
            typeof raw.error.code !== 'string' ||
            typeof raw.error.message !== 'string')
        ) {
          return null
        }
      }
      const res: ProtocolResponse = {
        kind: 'res',
        id: raw.id,
        ok: raw.ok,
        ...(raw.result !== undefined ? { result: raw.result } : {}),
        ...(isObject(raw.error) &&
        typeof raw.error.code === 'string' &&
        typeof raw.error.message === 'string'
          ? {
              error: {
                code: raw.error.code,
                message: raw.error.message,
                ...(raw.error.details !== undefined ? { details: raw.error.details } : {}),
                ...(parseErrorInfo(raw.error.errorInfo) ? { errorInfo: parseErrorInfo(raw.error.errorInfo) } : {})
              }
            }
          : {})
      }
      return res
    }
    case 'event': {
      if (
        !isFiniteNonNegativeNumber(raw.sequence) ||
        typeof raw.type !== 'string' ||
        !raw.type ||
        typeof raw.ts !== 'string' ||
        !raw.ts
      ) {
        return null
      }
      if (raw.threadId !== undefined && typeof raw.threadId !== 'string') return null
      if (raw.profileId !== undefined && typeof raw.profileId !== 'string') return null
      if (raw.epoch !== undefined && !isFiniteNonNegativeNumber(raw.epoch)) return null
      const event: ProtocolEvent = {
        kind: 'event',
        sequence: raw.sequence,
        type: raw.type,
        data: raw.data,
        ts: raw.ts,
        ...(typeof raw.threadId === 'string' ? { threadId: raw.threadId } : {}),
        ...(typeof raw.profileId === 'string' ? { profileId: raw.profileId } : {}),
        ...(typeof raw.epoch === 'number' ? { epoch: raw.epoch } : {})
      }
      return event
    }
    case 'error': {
      if (typeof raw.code !== 'string' || typeof raw.message !== 'string') return null
      return { kind: 'error', code: raw.code, message: raw.message }
    }
    case 'server_req':
      return parseServerCommandRequest(raw)
    case 'client_res':
      return parseClientCommandResponse(raw)
    case 'server_cancel':
      return parseServerCommandCancel(raw)
    default:
      return null
  }
}

export function isAllowlistedMethod(method: string): method is ProtocolMethod {
  return (PROTOCOL_METHODS as readonly string[]).includes(method)
}

export function validateHello(raw: unknown): {
  ok: true
  hello: ProtocolHello
} | { ok: false; code: string; message: string } {
  const env = parseEnvelope(raw)
  if (!env || env.kind !== 'hello') {
    return { ok: false, code: 'invalid_hello', message: 'First frame must be hello' }
  }
  if (env.protocolVersion !== MMS_PROTOCOL_VERSION) {
    return {
      ok: false,
      code: 'protocol_version',
      message: `Unsupported protocol version ${env.protocolVersion}; server is ${MMS_PROTOCOL_VERSION}`
    }
  }
  if (!env.ownerToken.trim()) {
    return { ok: false, code: 'auth', message: 'ownerToken required' }
  }
  return { ok: true, hello: env }
}

export function validateRequest(raw: unknown, domainMethods?: ReadonlySet<string>): {
  ok: true
  req: ProtocolRequest
} | { ok: false; code: string; message: string } {
  const env = parseEnvelope(raw)
  if (!env || env.kind !== 'req') {
    return { ok: false, code: 'invalid_request', message: 'Expected kind=req' }
  }
  if (!isAllowlistedMethod(env.method) && !domainMethods?.has(env.method)) {
    return { ok: false, code: 'method_not_allowed', message: `Method not allowed: ${env.method}` }
  }
  return { ok: true, req: env }
}

export function asString(v: unknown, name: string, maxLen = MMS_PROTOCOL_MAX_TEXT_LENGTH): string {
  if (typeof v !== 'string' || !v.trim()) throw invalidParams(`${name} must be a non-empty string`)
  if (v.length > maxLen) throw invalidParams(`${name} exceeds max length ${maxLen}`)
  return v
}

export function asOptionalString(v: unknown, maxLen = MMS_PROTOCOL_MAX_TEXT_LENGTH): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw invalidParams('expected string')
  if (v.length > maxLen) throw invalidParams(`string exceeds max length ${maxLen}`)
  return v
}

export function asThreadAnsweredAs(v: unknown): ThreadAnsweredAsInput | undefined {
  if (v === undefined) return undefined
  if (!isObject(v)) throw invalidParams('answeredAs must be an object')
  if (v.kind !== 'quick_chat' && v.kind !== 'meeting_notes')
    throw invalidParams('answeredAs.kind must be quick_chat or meeting_notes')
  return { botId: asString(v.botId, 'answeredAs.botId', 256), kind: v.kind }
}

// Optional secret/token fields: the renderer always sends the full draft, so
// empty means "unchanged", not an error. Blank is dropped to undefined.
function asOptionalNonEmptyString(v: unknown, name: string, maxLen = MMS_PROTOCOL_MAX_TEXT_LENGTH): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || !v.trim()) return undefined
  if (v.length > maxLen) throw invalidParams(`${name} exceeds max length ${maxLen}`)
  return v
}

export function asBoolean(v: unknown, name: string): boolean {
  if (typeof v !== 'boolean') throw invalidParams(`${name} must be a boolean`)
  return v
}

export function asOptionalBoolean(v: unknown, name: string): boolean | undefined {
  if (v === undefined || v === null) return undefined
  return asBoolean(v, name)
}

export function asFiniteNonNegative(v: unknown, name: string): number {
  if (!isFiniteNonNegativeNumber(v)) {
    throw invalidParams(`${name} must be a finite nonnegative number`)
  }
  return v
}

export function asStringArray(
  v: unknown,
  name: string,
  opts?: { unique?: boolean; maxItems?: number; maxItemLen?: number }
): string[] {
  const maxItems = opts?.maxItems ?? MMS_PROTOCOL_MAX_ORDERED_IDS
  const maxItemLen = opts?.maxItemLen ?? MMS_PROTOCOL_MAX_ID_LENGTH
  if (!Array.isArray(v)) throw invalidParams(`${name} must be string[]`)
  if (v.length > maxItems) throw invalidParams(`${name} exceeds max items ${maxItems}`)
  const out: string[] = []
  const seen = new Set<string>()
  for (const x of v) {
    if (typeof x !== 'string' || !x.trim()) {
      throw invalidParams(`${name} must be non-empty strings`)
    }
    if (x.length > maxItemLen) throw invalidParams(`${name} item exceeds max length`)
    if (opts?.unique) {
      if (seen.has(x)) throw invalidParams(`${name} must not contain duplicates`)
      seen.add(x)
    }
    out.push(x)
  }
  return out
}

const BUILTIN_MODES = new Set(['agent', 'build'])

function invalidParams(message: string) {
  return knownAppError({ code: 'invalid_params', message }, { category: 'invalid', retryable: false })
}

/** An image, or a message's images together, past what a message may carry (`shared/imageLimits.ts`). */
function imageTooLarge(message: string, image?: string) {
  return knownAppError({ code: 'image_too_large', message, ...(image ? { details: { image } } : {}) }, { category: 'invalid', retryable: false })
}

/** Validate ChatMode from untrusted input. */
export function asChatMode(v: unknown, name = 'mode'): ChatMode {
  if (typeof v === 'string') {
    if (!BUILTIN_MODES.has(v)) {
      throw invalidParams(`${name} must be agent|build or { type: 'skill', skillId }`)
    }
    return v
  }
  if (isObject(v) && v.type === 'skill' && typeof v.skillId === 'string' && v.skillId.trim()) {
    if (v.skillId.length > MMS_PROTOCOL_MAX_ID_LENGTH) {
      throw invalidParams(`${name}.skillId exceeds max length`)
    }
    return { type: 'skill', skillId: v.skillId }
  }
  throw invalidParams(`${name} must be agent|build or { type: 'skill', skillId }`)
}

export function asOptionalChatMode(v: unknown, name = 'mode'): ChatMode | undefined {
  if (v === undefined || v === null) return undefined
  return asChatMode(v, name)
}

/** An image whose data is not base64 of its bytes. */
function unreadableImage(image: string) {
  return knownAppError(
    { code: 'image_unreadable', message: `${image} could not be read as an image. Attach it again.`, details: { image } },
    { category: 'invalid', retryable: false }
  )
}

/**
 * Validate images: shape, size within frame constraints, and data that is canonical base64 of a PNG, JPEG, GIF or
 * WebP (`shared/inlineImageData.ts`). A `data:` URL in place of the base64 is taken as the base64 after its comma, and
 * each image's type is the one its bytes have.
 */
export function asChatImages(v: unknown, name = 'images'): ChatImageAttachment[] {
  if (!Array.isArray(v)) throw invalidParams(`${name} must be an array`)
  if (v.length > MMS_PROTOCOL_MAX_IMAGES) {
    throw invalidParams(`${name} exceeds max ${MMS_PROTOCOL_MAX_IMAGES} images`)
  }
  const out: ChatImageAttachment[] = []
  let total = 0
  for (let i = 0; i < v.length; i++) {
    const item = v[i]
    if (!isObject(item)) throw invalidParams(`${name}[${i}] must be an object`)
    if (typeof item.name !== 'string' || !item.name.trim()) {
      throw invalidParams(`${name}[${i}].name must be a non-empty string`)
    }
    if (item.name.length > 512) throw invalidParams(`${name}[${i}].name too long`)
    if (typeof item.mimeType !== 'string' || !item.mimeType.trim()) {
      throw invalidParams(`${name}[${i}].mimeType must be a non-empty string`)
    }
    if (item.mimeType.length > 128) throw invalidParams(`${name}[${i}].mimeType too long`)
    if (typeof item.data !== 'string' || !item.data) {
      throw invalidParams(`${name}[${i}].data must be a non-empty string`)
    }
    // An older phone build sends the whole `data:` URL; only the base64 after its comma is the image.
    const data = withoutImageDataUrl(item.data)
    if (data.length > MMS_PROTOCOL_MAX_IMAGE_DATA_CHARS) {
      throw imageTooLarge(`${item.name} is larger than one image may be.`, item.name)
    }
    total += data.length
    if (total > MMS_PROTOCOL_MAX_MESSAGE_IMAGE_DATA_CHARS) {
      throw imageTooLarge('These images are larger together than one message may carry.')
    }
    // Refused here, before the message is saved, rather than kept as text that never shows, or refused by the
    // provider once its turn has started. The image's type is what its bytes say, never what the sender claimed.
    if (!data || !isCanonicalBase64(data)) throw unreadableImage(item.name)
    const mimeType = imageTypeOfBase64(data)
    if (!mimeType) {
      throw knownAppError(
        { code: 'image_unsupported', message: `${item.name} is not a JPEG, PNG, GIF or WebP image.`, details: { image: item.name } },
        { category: 'invalid', retryable: false }
      )
    }
    out.push({ name: item.name, mimeType, data })
  }
  return out
}

export function asOptionalChatImages(
  v: unknown,
  name = 'images'
): ChatImageAttachment[] | undefined {
  if (v === undefined || v === null) return undefined
  return asChatImages(v, name)
}

export function asAfterSequence(v: unknown): number {
  if (v === undefined || v === null) return 0
  return asFiniteNonNegative(v, 'afterSequence')
}

// ── Nested payload validators (no `as never` into services) ─────────────────

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Reject prototype-pollution keys and force plain objects. */
export function asPlainObject(v: unknown, name: string): Record<string, unknown> {
  if (!isObject(v)) throw new Error(`${name} must be an object`)
  if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) {
    // Allow plain JSON objects only.
    const proto = Object.getPrototypeOf(v)
    if (proto !== null && proto !== Object.prototype) {
      throw new Error(`${name} must be a plain object`)
    }
  }
  for (const key of Object.keys(v)) {
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`${name} contains forbidden key`)
  }
  return v
}

export function asScope(v: unknown, name = 'scope'): 'global' | 'project' {
  if (v !== 'global' && v !== 'project') throw new Error(`${name} must be global|project`)
  return v
}

// ── Harness gateway (`providers.snapshots`, `providers.instances.*`) ────────

const MAX_INSTANCE_ID = 128
const MAX_MODEL_ID = 256
const MAX_MODEL_PREF_ITEMS = MODEL_PREFS_MAX_IDS
const MAX_CUSTOM_MODELS = 200

function assertKnownKeys(o: Record<string, unknown>, name: string, allowed: readonly string[]): void {
  for (const key of Object.keys(o)) {
    if (!allowed.includes(key)) throw invalidParams(`${name} contains unknown field: ${key}`)
  }
}

export function asInstanceId(v: unknown, name = 'instanceId'): string {
  return asString(v, name, MAX_INSTANCE_ID)
}

export function asProviderScope(v: unknown, name = 'scope'): ProviderScope {
  const o = asPlainObject(v, name)
  if (o.kind === 'device') {
    assertKnownKeys(o, name, ['kind'])
    return { kind: 'device' }
  }
  if (o.kind === 'project') {
    assertKnownKeys(o, name, ['kind', 'projectId'])
    return { kind: 'project', projectId: asString(o.projectId, `${name}.projectId`, 256) }
  }
  throw invalidParams(`${name}.kind must be device|project`)
}

export function asHarnessDriverKind(v: unknown, name = 'driver'): HarnessDriverKind {
  if (typeof v !== 'string' || !(PROVIDER_DRIVER_KINDS as readonly string[]).includes(v)) {
    throw invalidParams(`${name} must be one of ${PROVIDER_DRIVER_KINDS.join('|')}`)
  }
  return v as HarnessDriverKind
}

function asNullableTrimmed(v: unknown, name: string, maxLen: number): string | null {
  if (v === null) return null
  if (typeof v !== 'string') throw invalidParams(`${name} must be a string or null`)
  const trimmed = v.trim()
  if (trimmed.length > maxLen) throw invalidParams(`${name} exceeds max length ${maxLen}`)
  return trimmed || null
}

export function asInstanceConfigPatch(v: unknown, name = 'patch'): InstanceConfigPatch {
  if (v === undefined || v === null) return {}
  const o = asPlainObject(v, name)
  // `engine` (the removed Pi engine setting) is still accepted from an older client, and ignored.
  assertKnownKeys(o, name, ['displayName', 'home', 'binaryPath', 'args', 'env', 'loginMethod', 'source', 'setup', 'engine', 'useOlderSettings', 'provider', 'telemetry', 'promptCacheHour'])
  if (o.useOlderSettings !== undefined) {
    if (o.useOlderSettings !== true) throw invalidParams(`${name}.useOlderSettings must be true`)
    return { useOlderSettings: true }
  }
  // binaryPath, args and env share the CLI launch-settings limits.
  const patch: InstanceConfigPatch = { ...parseCliConfigPatch({ binaryPath: o.binaryPath, args: o.args, env: o.env }) }
  if (o.displayName !== undefined) patch.displayName = asNullableTrimmed(o.displayName, `${name}.displayName`, 80)
  if (o.loginMethod !== undefined) patch.loginMethod = asNullableTrimmed(o.loginMethod, `${name}.loginMethod`, 64)
  if (o.home !== undefined) {
    if (o.home !== 'default' && o.home !== 'private') throw invalidParams(`${name}.home must be default|private`)
    patch.home = o.home
  }
  if (o.source !== undefined) patch.source = asRegistrySource(o.source, `${name}.source`)
  if (o.setup !== undefined) {
    if (o.setup !== 'managed' && o.setup !== 'existing') throw invalidParams(`${name}.setup must be managed|existing`)
    patch.setup = o.setup
  }
  if (o.telemetry !== undefined) {
    if (o.telemetry !== 'off' && o.telemetry !== 'agent_setting') throw invalidParams(`${name}.telemetry must be off|agent_setting`)
    patch.telemetry = o.telemetry
  }
  if (o.promptCacheHour !== undefined) {
    if (o.promptCacheHour !== null && typeof o.promptCacheHour !== 'boolean') throw invalidParams(`${name}.promptCacheHour must be a boolean or null`)
    patch.promptCacheHour = o.promptCacheHour
  }
  if (o.provider !== undefined) {
    const provider = asString(o.provider, `${name}.provider`, 64)
    if (!PROVIDER_ID.test(provider)) throw invalidParams(`${name}.provider is not a provider id`)
    patch.provider = provider
  }
  return patch
}

const REGISTRY_AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** A model API's provider id (`pi:<provider>`). */
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const REGISTRY_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/

/** An ACP registry agent to install: ids and versions that can be path segments only. */
function asRegistrySource(v: unknown, name: string): RegistrySourcePatch {
  const o = asPlainObject(v, name)
  assertKnownKeys(o, name, ['kind', 'agentId', 'version', 'distribution', 'consent'])
  if (o.kind !== 'registry') throw invalidParams(`${name}.kind must be registry`)
  const agentId = asString(o.agentId, `${name}.agentId`, 64)
  if (!REGISTRY_AGENT_ID.test(agentId)) throw invalidParams(`${name}.agentId is not a registry agent id`)
  if (RESERVED_AGENT_IDS.has(agentId)) throw invalidParams(reservedAgentMessage(agentId))
  const version = asString(o.version, `${name}.version`, 64)
  if (!REGISTRY_VERSION.test(version)) throw invalidParams(`${name}.version is not a registry version`)
  if (o.distribution !== 'binary' && o.distribution !== 'npx') throw invalidParams(`${name}.distribution must be binary|npx`)
  const source: RegistrySourcePatch = { kind: 'registry', agentId, version, distribution: o.distribution }
  if (o.consent !== undefined) {
    const consent = asPlainObject(o.consent, `${name}.consent`)
    assertKnownKeys(consent, `${name}.consent`, ['version', 'artifactUrl'])
    source.consent = { version: asString(consent.version, `${name}.consent.version`, 64), artifactUrl: asString(consent.artifactUrl, `${name}.consent.artifactUrl`, 2_048) }
  }
  return source
}

export function asAddInstanceInput(v: unknown): AddInstanceInput {
  const o = asPlainObject(v, 'params')
  const driver = asHarnessDriverKind(o.driver)
  const config = asInstanceConfigPatch(o.config, 'config')
  let slug: string | undefined
  if (o.slug !== undefined) {
    slug = asString(o.slug, 'slug', 32)
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(slug)) throw invalidParams('slug must be lowercase letters, digits and inner dashes')
  }
  if (o.signIn !== undefined && o.signIn !== 'ambient') throw invalidParams('signIn must be ambient')
  return { driver, ...(Object.keys(config).length > 0 ? { config } : {}), ...(slug ? { slug } : {}), ...(o.signIn ? { signIn: 'ambient' as const } : {}) }
}

function asModelCapabilities(v: unknown, name: string): ModelCapabilities {
  const o = asPlainObject(v, name)
  assertKnownKeys(o, name, ['efforts', 'images', 'contextWindow'])
  const contextWindow = asOptionalBoundedInt(o.contextWindow, `${name}.contextWindow`, { min: 1, max: 100_000_000 })
  return {
    efforts: asStringArray(o.efforts ?? [], `${name}.efforts`, { unique: true, maxItems: 16, maxItemLen: 32 }),
    images: asBoolean(o.images, `${name}.images`),
    ...(contextWindow !== undefined ? { contextWindow } : {})
  }
}

function asCustomModels(v: unknown, name: string): CustomModel[] {
  if (!Array.isArray(v)) throw invalidParams(`${name} must be an array`)
  if (v.length > MAX_CUSTOM_MODELS) throw invalidParams(`${name} exceeds max items ${MAX_CUSTOM_MODELS}`)
  const seen = new Set<string>()
  return v.map((entry, index) => {
    const path = `${name}[${index}]`
    const o = asPlainObject(entry, path)
    assertKnownKeys(o, path, ['id', 'label', 'capabilities'])
    const id = asString(o.id, `${path}.id`, MAX_MODEL_ID).trim()
    if (seen.has(id)) throw invalidParams(`${name} must not contain duplicate ids`)
    seen.add(id)
    const label = asOptionalString(o.label, 200)?.trim()
    return { id, ...(label ? { label } : {}), capabilities: asModelCapabilities(o.capabilities, `${path}.capabilities`) }
  })
}

export function asModelPrefsPatch(v: unknown, name = 'patch'): ModelPrefsPatch {
  const o = asPlainObject(v, name)
  assertKnownKeys(o, name, ['hidden', 'order', 'favorites', 'custom', 'star', 'unstar', 'hide', 'unhide'])
  const list = (value: unknown, key: string): string[] =>
    asStringArray(value, `${name}.${key}`, { unique: true, maxItems: MAX_MODEL_PREF_ITEMS, maxItemLen: MAX_MODEL_ID })
  const patch: ModelPrefsPatch = {}
  if (o.hidden !== undefined) patch.hidden = list(o.hidden, 'hidden')
  if (o.order !== undefined) patch.order = list(o.order, 'order')
  if (o.favorites !== undefined) patch.favorites = list(o.favorites, 'favorites')
  if (o.custom !== undefined) patch.custom = asCustomModels(o.custom, `${name}.custom`)
  for (const key of ['star', 'unstar', 'hide', 'unhide'] as const) if (o[key] !== undefined) patch[key] = list(o[key], key)
  return patch
}

export function asSignInResponse(v: unknown): SignInResponse {
  const o = asPlainObject(v, 'response')
  assertKnownKeys(o, 'response', ['promptId', 'kind', 'value'])
  const kind = o.kind
  if (kind !== 'input' && kind !== 'select' && kind !== 'redirect_url' && kind !== 'cancel') {
    throw invalidParams('response.kind must be input|select|redirect_url|cancel')
  }
  const promptId = asOptionalString(o.promptId, 256)
  if (kind !== 'cancel' && !promptId) throw invalidParams('response.promptId is required')
  const value = asOptionalString(o.value, 64 * 1024)
  if ((kind === 'select' || kind === 'redirect_url') && !value) throw invalidParams(`response.value is required for ${kind}`)
  return {
    kind,
    ...(promptId ? { promptId } : {}),
    ...(value !== undefined ? { value } : {})
  }
}

export function asTaskStatus(
  v: unknown,
  name = 'status'
): 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled' | 'interrupted' {
  const allowed = new Set([
    'pending',
    'in_progress',
    'completed',
    'failed',
    'cancelled',
    'interrupted'
  ])
  if (typeof v !== 'string' || !allowed.has(v)) {
    throw new Error(`${name} must be a valid task status`)
  }
  return v as
    | 'pending'
    | 'in_progress'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'interrupted'
}

export function asOptionalTaskStatus(
  v: unknown,
  name = 'status'
): ReturnType<typeof asTaskStatus> | undefined {
  if (v === undefined || v === null) return undefined
  return asTaskStatus(v, name)
}

export function asBoundedInt(
  v: unknown,
  name: string,
  opts: { min: number; max: number }
): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
    throw invalidParams(`${name} must be an integer`)
  }
  if (v < opts.min || v > opts.max) {
    throw invalidParams(`${name} must be between ${opts.min} and ${opts.max}`)
  }
  return v
}

export function asOptionalBoundedInt(
  v: unknown,
  name: string,
  opts: { min: number; max: number }
): number | undefined {
  if (v === undefined || v === null) return undefined
  return asBoundedInt(v, name, opts)
}

export function asIsoDateString(v: unknown, name: string): string {
  const s = asString(v, name, 64)
  const t = Date.parse(s)
  if (!Number.isFinite(t)) throw new Error(`${name} must be a valid ISO date string`)
  return s
}

export function asJobSchedule(v: unknown, name = 'schedule'): {
  kind: 'once' | 'interval' | 'cron' | 'manual'
  runAt?: string
  minutes?: number
  expr?: string
} {
  const o = asPlainObject(v, name)
  const kind = o.kind
  if (kind !== 'once' && kind !== 'interval' && kind !== 'cron' && kind !== 'manual') {
    throw new Error(`${name}.kind must be once|interval|cron|manual`)
  }
  // No clock: the job runs only when it is started.
  if (kind === 'manual') return { kind }
  if (kind === 'once') {
    const runAt = asIsoDateString(o.runAt, `${name}.runAt`)
    return { kind, runAt }
  }
  if (kind === 'interval') {
    const minutes = asBoundedInt(o.minutes, `${name}.minutes`, { min: 1, max: 60 * 24 * 365 })
    return { kind, minutes }
  }
  const expr = asString(o.expr, `${name}.expr`, 256)
  // Lightweight cron shape: 5 fields
  if (expr.split(/\s+/).filter(Boolean).length < 5) {
    throw new Error(`${name}.expr must be a cron expression with at least 5 fields`)
  }
  // A malformed field (a step of 0, a value out of range) is refused here, never searched.
  const problem = cronProblem(expr)
  if (problem) throw new Error(`${name}.expr: ${problem}`)
  return { kind, expr }
}

export type CreateScheduledJobInputValidated = {
  name: string
  prompt: string
  schedule: ReturnType<typeof asJobSchedule>
  threadId?: string
  projectId?: string
  createThread?: boolean
  selection?: ModelOverride
  agent?: ScheduledJobAgent
  permissionMode?: PermissionMode
  workspace?: ScheduledJobWorkspace
  repeat?: { times?: number }
  tellMe?: TellMe
  threadEvent?: { threadId: string; events: ThreadEventKind[]; number?: number }
  keys?: string[]
}

/** The saved keys a job names: up to 20 distinct key names (never values). */
export function asJobKeys(v: unknown, name = 'keys'): string[] {
  if (!Array.isArray(v) || v.length > MAX_KEYS_PER_AUTOMATION) throw new Error(`${name} must list at most ${MAX_KEYS_PER_AUTOMATION} key names`)
  const keys: string[] = []
  for (const entry of v) {
    if (!isKeyName(entry)) throw new Error(`${name} must be names like GITHUB_TOKEN`)
    if (!keys.includes(entry)) keys.push(entry)
  }
  return keys
}

/** What on a pull request wakes a thread-event job: one to four distinct event kinds. */
export function asThreadEvents(v: unknown, name = 'threadEvent.events'): ThreadEventKind[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > THREAD_EVENT_KINDS.length) throw new Error(`${name} must list 1 to 4 events`)
  const events: ThreadEventKind[] = []
  for (const entry of v) {
    if (!isThreadEventKind(entry)) throw new Error(`${name} must be checks_failed|checks_passed|review|comment`)
    if (!events.includes(entry)) events.push(entry)
  }
  return events
}

/** A thread-event trigger as a request names it: the thread its pull request is linked to, and the events. */
export function asThreadEventInput(v: unknown): { threadId: string; events: ThreadEventKind[]; number?: number } {
  const o = asPlainObject(v, 'threadEvent')
  for (const key of Object.keys(o)) if (key !== 'threadId' && key !== 'events' && key !== 'number') throw new Error(`threadEvent.${key} is not allowed`)
  const number = asOptionalBoundedInt(o.number, 'threadEvent.number', { min: 1, max: 100_000_000 })
  return { threadId: asString(o.threadId, 'threadEvent.threadId', 256), events: asThreadEvents(o.events), ...(number !== undefined ? { number } : {}) }
}

/** The provider instance and model a job runs on. The instance and model are checked against the profile later. */
export function asJobSelection(v: unknown, name = 'selection'): ModelOverride {
  const o = asPlainObject(v, name)
  const instanceId = asOptionalString(o.instanceId, 256)
  // An empty provider is the stored shape of a selection that names only its instance.
  const llmProvider = o.llmProvider === undefined || o.llmProvider === '' ? undefined : asString(o.llmProvider, `${name}.llmProvider`, 256)
  const model = asString(o.model, `${name}.model`, 512)
  const effort = asOptionalString(o.effort, 64)
  if (!instanceId && !llmProvider) throw new Error(`${name}.instanceId or ${name}.llmProvider is required`)
  // A level packed into the model (an older client) is moved into its own field.
  return upgradeSelection({ ...(instanceId ? { instanceId } : {}), llmProvider: llmProvider ?? '', model, ...(effort ? { effort } : {}) })
}

/**
 * A job's retired `mode` field, from a client older than this one: `agent` (or `null` in a patch) was the default and is
 * dropped; anything else, `plan` included, is refused, since the job would run with more than the client asked for.
 */
function assertRetiredJobMode(v: unknown, name: string): void {
  if (v !== undefined && v !== null && v !== 'agent') throw new Error(`${name} is no longer supported: a job runs as an agent turn`)
}

/** A job's permission mode. The job's ceiling has no validator: no request may carry one (the key is refused). */
export function asJobPermissionMode(v: unknown, name = 'permissionMode'): PermissionMode {
  if (!isPermissionMode(v)) throw new Error(`${name} must be ask|accept_edits|auto|full`)
  return v
}

export function asJobWorkspace(v: unknown, name = 'workspace'): ScheduledJobWorkspace {
  const o = asPlainObject(v, name)
  if (o.kind === 'project' || o.kind === 'newWorktree') return { kind: o.kind }
  if (o.kind === 'worktree') return { kind: 'worktree', path: asString(o.path, `${name}.path`, 4096) }
  throw new Error(`${name}.kind must be project|newWorktree|worktree`)
}

/** A job's Tell me: the lowest report level that notifies (the words saved before levels are read too). */
export function asTellMe(v: unknown, name = 'tellMe'): TellMe {
  const level = parseTellMe(v)
  if (!level) throw new Error(`${name} must be needs_you|look|fyi|every`)
  return level
}

/** A job's saved agent: `{ definitionId }` and nothing else. */
export function asJobAgent(v: unknown): ScheduledJobAgent {
  const o = asPlainObject(v, 'agent')
  for (const key of Object.keys(o)) if (key !== 'definitionId') throw new Error(`agent.${key} is not allowed`)
  return { definitionId: asString(o.definitionId, 'agent.definitionId', 256) }
}

export function asCreateScheduledJobInput(v: unknown): CreateScheduledJobInputValidated {
  const o = asPlainObject(v, 'input')
  const input: CreateScheduledJobInputValidated = {
    name: asString(o.name, 'name', 256),
    prompt: asString(o.prompt, 'prompt'),
    schedule: asJobSchedule(o.schedule, 'schedule')
  }
  const threadId = asOptionalString(o.threadId, 256)
  if (threadId) input.threadId = threadId
  const projectId = asOptionalString(o.projectId, 256)
  if (projectId) input.projectId = projectId
  if (o.createThread !== undefined) input.createThread = asBoolean(o.createThread, 'createThread')
  if (o.selection !== undefined) input.selection = asJobSelection(o.selection)
  if (o.agent !== undefined) input.agent = asJobAgent(o.agent)
  assertRetiredJobMode(o.mode, 'mode')
  if (o.permissionMode !== undefined) input.permissionMode = asJobPermissionMode(o.permissionMode)
  if (o.workspace !== undefined) input.workspace = asJobWorkspace(o.workspace)
  if (o.tellMe !== undefined) input.tellMe = asTellMe(o.tellMe)
  if (o.threadEvent !== undefined) input.threadEvent = asThreadEventInput(o.threadEvent)
  if (o.keys !== undefined) input.keys = asJobKeys(o.keys)
  if (o.repeat !== undefined) {
    const r = asPlainObject(o.repeat, 'repeat')
    const times = asOptionalBoundedInt(r.times, 'repeat.times', { min: 1, max: 10_000 })
    input.repeat = times !== undefined ? { times } : {}
  }
  // Reject unknown top-level keys beyond allowlist
  const allowed = new Set([
    'name',
    'prompt',
    'schedule',
    'threadId',
    'projectId',
    'createThread',
    'selection',
    'agent',
    'mode',
    'permissionMode',
    'workspace',
    'repeat',
    'tellMe',
    'threadEvent',
    'keys'
  ])
  for (const key of Object.keys(o)) {
    if (!allowed.has(key)) throw new Error(`input.${key} is not allowed`)
  }
  return input
}

export function asScheduledJobPatch(v: unknown): {
  name?: string
  prompt?: string
  schedule?: ReturnType<typeof asJobSchedule>
  enabled?: boolean
  threadId?: string | null
  projectId?: string | null
  createThread?: boolean
  selection?: ModelOverride | null
  agent?: ScheduledJobAgent | null
  permissionMode?: PermissionMode | null
  workspace?: ScheduledJobWorkspace | null
  repeat?: { times?: number } | null
  tellMe?: TellMe
  threadEvent?: { events: ThreadEventKind[] }
  keys?: string[] | null
} {
  const o = asPlainObject(v, 'patch')
  const allowed = new Set([
    'name',
    'prompt',
    'schedule',
    'enabled',
    'threadId',
    'projectId',
    'createThread',
    'selection',
    'agent',
    'mode',
    'permissionMode',
    'workspace',
    'repeat',
    'tellMe',
    'threadEvent',
    'keys'
  ])
  for (const key of Object.keys(o)) {
    if (!allowed.has(key)) throw new Error(`patch.${key} is not allowed`)
  }
  assertRetiredJobMode(o.mode, 'patch.mode')
  const patch: ReturnType<typeof asScheduledJobPatch> = {}
  if (o.name !== undefined) patch.name = asString(o.name, 'name', 256)
  if (o.prompt !== undefined) patch.prompt = asString(o.prompt, 'prompt')
  if (o.schedule !== undefined) patch.schedule = asJobSchedule(o.schedule, 'schedule')
  if (o.enabled !== undefined) patch.enabled = asBoolean(o.enabled, 'enabled')
  if (o.threadId === null) patch.threadId = null
  else if (o.threadId !== undefined) patch.threadId = asString(o.threadId, 'threadId', 256)
  if (o.projectId === null) patch.projectId = null
  else if (o.projectId !== undefined) patch.projectId = asString(o.projectId, 'projectId', 256)
  if (o.createThread !== undefined) patch.createThread = asBoolean(o.createThread, 'createThread')
  // `null` clears the field: the job goes back to the default.
  if (o.selection === null) patch.selection = null
  else if (o.selection !== undefined) patch.selection = asJobSelection(o.selection)
  if (o.permissionMode === null) patch.permissionMode = null
  else if (o.permissionMode !== undefined) patch.permissionMode = asJobPermissionMode(o.permissionMode)
  if (o.workspace === null) patch.workspace = null
  else if (o.workspace !== undefined) patch.workspace = asJobWorkspace(o.workspace)
  if (o.tellMe !== undefined) patch.tellMe = asTellMe(o.tellMe)
  if (o.threadEvent !== undefined) {
    const t = asPlainObject(o.threadEvent, 'threadEvent')
    for (const key of Object.keys(t)) if (key !== 'events') throw new Error(`threadEvent.${key} is not allowed`)
    patch.threadEvent = { events: asThreadEvents(t.events) }
  }
  if (o.keys === null) patch.keys = null
  else if (o.keys !== undefined) patch.keys = asJobKeys(o.keys)
  if (o.agent === null) patch.agent = null
  else if (o.agent !== undefined) patch.agent = asJobAgent(o.agent)
  if (o.repeat === null) patch.repeat = null
  else if (o.repeat !== undefined) {
    const r = asPlainObject(o.repeat, 'repeat')
    const times = asOptionalBoundedInt(r.times, 'repeat.times', { min: 1, max: 10_000 })
    patch.repeat = times !== undefined ? { times } : {}
  }
  return patch
}

/** Settings patch: only known top-level sections; reject pollution; bound strings. */
export function asSettingsPartial(v: unknown): Record<string, unknown> {
  const o = asPlainObject(v, 'partial')
  const allowed = new Set([
    'profile',
    'appearance',
    'notifications',
    'shortcuts',
    'pill',
    'speech',
    'permissions',
    'context',
    'agentAccess',
    'runs',
    'guardrails',
    'provider',
    'title',
    'botModel',
    'bots',
    'experimental',
    'errorReports',
    'branches',
    'agents',
    'integrations'
  ])
  for (const key of Object.keys(o)) {
    if (!allowed.has(key)) throw new Error(`partial.${key} is not allowed`)
  }
  // Deep walk for forbidden keys + string length bounds
  const walk = (node: unknown, path: string, depth: number): unknown => {
    if (depth > 8) throw new Error(`${path} exceeds max depth`)
    if (typeof node === 'string') {
      if (node.length > MMS_PROTOCOL_MAX_TEXT_LENGTH) {
        throw new Error(`${path} exceeds max length`)
      }
      return node
    }
    if (typeof node === 'number' || typeof node === 'boolean' || node === null) return node
    if (Array.isArray(node)) {
      if (node.length > 200) throw new Error(`${path} array too large`)
      return node.map((item, i) => walk(item, `${path}[${i}]`, depth + 1))
    }
    if (isObject(node)) {
      const plain = asPlainObject(node, path)
      const out: Record<string, unknown> = {}
      for (const [k, val] of Object.entries(plain)) {
        out[k] = walk(val, `${path}.${k}`, depth + 1)
      }
      return out
    }
    throw new Error(`${path} has unsupported type`)
  }
  const walked = walk(o, 'partial', 0) as Record<string, unknown>
  if (walked.pill !== undefined) {
    parsePillSettings(walked.pill, process.platform, (path, expected) => {
      throw new Error(`partial.${path} ${expected}`)
    })
  }
  if (walked.speech !== undefined) {
    const speech = asPlainObject(walked.speech, 'partial.speech')
    for (const key of Object.keys(speech)) if (key !== 'speed') throw new Error(`partial.speech.${key} is not allowed`)
    if (speech.speed !== undefined && !isSpeechSpeed(speech.speed)) throw new Error(`partial.speech.speed must be one of ${SPEECH_SPEEDS.join(', ')}`)
  }
  if (walked.agentAccess !== undefined) assertAgentAccessPatch(walked.agentAccess)
  if (walked.permissions !== undefined) assertPermissionsPatch(walked.permissions)
  if (walked.runs !== undefined) assertRunsPatch(walked.runs)
  if (walked.guardrails !== undefined) assertGuardrailsPatch(walked.guardrails)
  if (walked.errorReports !== undefined) assertErrorReportsPatch(walked.errorReports)
  if (walked.branches !== undefined) assertBranchesPatch(walked.branches)
  return walked
}

/** Branch naming: a mode, a prefix and instructions; the daemon normalizes the prefix. */
function assertBranchesPatch(value: unknown): void {
  const patch = asPlainObject(value, 'partial.branches')
  for (const [key, item] of Object.entries(patch)) {
    if (key === 'mode') {
      if (item !== 'static' && item !== 'semantic' && item !== 'custom') throw new Error('partial.branches.mode is not a naming mode')
    } else if (key === 'prefix' || key === 'instructions') {
      if (typeof item !== 'string') throw new Error(`partial.branches.${key} must be a string`)
    } else throw new Error(`partial.branches.${key} is not allowed`)
  }
}

/** Error reports: two switches. */
function assertErrorReportsPatch(value: unknown): void {
  const patch = asPlainObject(value, 'partial.errorReports')
  for (const [key, item] of Object.entries(patch)) {
    if (key !== 'enabled' && key !== 'anonymous') throw new Error(`partial.errorReports.${key} is not allowed`)
    if (typeof item !== 'boolean') throw new Error(`partial.errorReports.${key} must be a boolean`)
  }
}

/** The default permission mode decides what new threads may do without asking, so an unknown mode is refused. */
function assertPermissionsPatch(value: unknown): void {
  const patch = asPlainObject(value, 'partial.permissions')
  for (const key of Object.keys(patch)) {
    if (key !== 'defaultMode') throw new Error(`partial.permissions.${key} is not allowed`)
  }
  if (patch.defaultMode !== undefined && !isPermissionMode(patch.defaultMode))
    throw new Error('partial.permissions.defaultMode must be ask, accept_edits, auto or full')
}

/** Each guardrail is a whole number in its range (`GUARDRAIL_RANGES`); anything else is refused, not guessed at. */
function assertGuardrailsPatch(value: unknown): void {
  const patch = asPlainObject(value, 'partial.guardrails')
  for (const [key, item] of Object.entries(patch)) {
    const range = (GUARDRAIL_RANGES as Record<string, { min: number; max: number } | undefined>)[key]
    if (!range) throw new Error(`partial.guardrails.${key} is not allowed`)
    if (!Number.isInteger(item) || (item as number) < range.min || (item as number) > range.max)
      throw new Error(`partial.guardrails.${key} must be a whole number from ${range.min} to ${range.max}`)
  }
}

function assertRunsPatch(value: unknown): void {
  const patch = asPlainObject(value, 'partial.runs')
  for (const key of Object.keys(patch)) {
    if (key !== 'resumeAfterUsageLimit' && key !== 'usageLimitPauseCap' && key !== 'newThreadWorktree' && key !== 'privateThreadExpiry' && key !== 'goalTurnLimit' && key !== 'keepAwake' && key !== 'steerRelease' && key !== 'newThreadPicker') throw new Error(`partial.runs.${key} is not allowed`)
  }
  // How a held steer is released, per provider instance (docs/design/steer-and-interruptions.md §2.3.2).
  if (patch.steerRelease !== undefined) {
    const release = asPlainObject(patch.steerRelease, 'partial.runs.steerRelease')
    for (const [instanceId, mode] of Object.entries(release))
      if (mode !== 'best_effort' && mode !== 'strict') throw new Error(`partial.runs.steerRelease.${instanceId} must be best_effort or strict`)
  }
  if (patch.newThreadWorktree !== undefined && typeof patch.newThreadWorktree !== 'boolean')
    throw new Error('partial.runs.newThreadWorktree must be a boolean')
  if (patch.privateThreadExpiry !== undefined && patch.privateThreadExpiry !== 'never' && !isExpiryPreset(patch.privateThreadExpiry))
    throw new Error('partial.runs.privateThreadExpiry must be never, 1h, 24h, 7d or 30d')
  if (patch.keepAwake !== undefined && typeof patch.keepAwake !== 'boolean')
    throw new Error('partial.runs.keepAwake must be a boolean')
  if (patch.newThreadPicker !== undefined && typeof patch.newThreadPicker !== 'boolean')
    throw new Error('partial.runs.newThreadPicker must be a boolean')
  if (patch.resumeAfterUsageLimit !== undefined && typeof patch.resumeAfterUsageLimit !== 'boolean')
    throw new Error('partial.runs.resumeAfterUsageLimit must be a boolean')
  if (patch.usageLimitPauseCap !== undefined && (!Number.isInteger(patch.usageLimitPauseCap) || (patch.usageLimitPauseCap as number) < 1 || (patch.usageLimitPauseCap as number) > MAX_USAGE_LIMIT_PAUSE_CAP))
    throw new Error(`partial.runs.usageLimitPauseCap must be a whole number from 1 to ${MAX_USAGE_LIMIT_PAUSE_CAP}`)
  if (patch.goalTurnLimit !== undefined && (!Number.isInteger(patch.goalTurnLimit) || (patch.goalTurnLimit as number) < 1 || (patch.goalTurnLimit as number) > MAX_GOAL_TURN_LIMIT))
    throw new Error(`partial.runs.goalTurnLimit must be a whole number from 1 to ${MAX_GOAL_TURN_LIMIT}`)
}

const AGENT_ACCESS_PATCH_KEYS: ReadonlySet<string> = new Set(['level', 'projectIds', 'projectsUnreadable', 'remoteSubagents', 'computers', 'fromOtherDevices', 'answerApprovals', 'computerUse', 'computerDriver'])

/** `agentAccess` widens what agents may do, so a malformed patch is refused rather than guessed at. */
function assertAgentAccessPatch(value: unknown): void {
  const patch = asPlainObject(value, 'partial.agentAccess')
  for (const key of Object.keys(patch)) {
    // `level`, `projectIds` and `projectsUnreadable` are the removed access level's, `remoteSubagents`, `computers` and
    // `fromOtherDevices` the removed switches for the user's other computers, and `answerApprovals` the removed approvals
    // switch: an older client may still send them, and they are dropped.
    if (!AGENT_ACCESS_PATCH_KEYS.has(key)) throw new Error(`partial.agentAccess.${key} is not allowed`)
  }
  if (patch.computerUse !== undefined && typeof patch.computerUse !== 'boolean') throw new Error('partial.agentAccess.computerUse must be a boolean')
  // An empty string clears the chosen driver; anything else must be an absolute path.
  if (patch.computerDriver !== undefined && patch.computerDriver !== '' && normalizeDriverPath(patch.computerDriver) === undefined)
    throw new Error('partial.agentAccess.computerDriver must be an absolute path')
}

export function asStringEnvMap(v: unknown, name = 'env'): Record<string, string> {
  const o = asPlainObject(v, name)
  const out: Record<string, string> = {}
  const keys = Object.keys(o)
  if (keys.length > 64) throw new Error(`${name} has too many keys`)
  for (const key of keys) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.length > 128) {
      throw new Error(`${name} key invalid`)
    }
    if (typeof o[key] !== 'string' || (o[key] as string).length > 4096) {
      throw new Error(`${name}.${key} must be a string ≤4096`)
    }
    out[key] = o[key] as string
  }
  return out
}

export function asOptionalStringEnvMap(
  v: unknown,
  name = 'env'
): Record<string, string> | undefined {
  if (v === undefined || v === null) return undefined
  return asStringEnvMap(v, name)
}

export function asAnswersMap(v: unknown): Record<string, string | string[]> {
  const o = asPlainObject(v, 'answers')
  const out: Record<string, string | string[]> = {}
  const keys = Object.keys(o)
  if (keys.length > 64) throw new Error('answers has too many keys')
  for (const key of keys) {
    if (key.length > 256) throw new Error('answers key too long')
    const val = o[key]
    if (typeof val === 'string') {
      if (val.length > MMS_PROTOCOL_MAX_TEXT_LENGTH) throw new Error('answer too long')
      out[key] = val
    } else if (Array.isArray(val)) {
      out[key] = asStringArray(val, `answers.${key}`, { maxItems: 32, maxItemLen: 1024 })
    } else {
      throw new Error(`answers.${key} must be string or string[]`)
    }
  }
  return out
}

/** Images sent with an answer, by question id (`orchestrator.answerQuestions`): at most as many images as one message takes. */
export function asOptionalAnswerAttachments(v: unknown): Record<string, ChatImageAttachment[]> | undefined {
  if (v === undefined || v === null) return undefined
  const o = asPlainObject(v, 'attachments')
  const keys = Object.keys(o)
  if (keys.length > 64) throw invalidParams('attachments has too many keys')
  // No prototype: a question id such as `constructor` is an ordinary key here.
  const out = Object.create(null) as Record<string, ChatImageAttachment[]>
  let total = 0
  let chars = 0
  for (const key of keys) {
    if (!key || key.length > 256) throw invalidParams('attachments key must be a question id')
    const images = asChatImages(o[key], `attachments.${key}`)
    total += images.length
    if (total > MMS_PROTOCOL_MAX_IMAGES) throw invalidParams(`attachments exceed max ${MMS_PROTOCOL_MAX_IMAGES} images`)
    for (const image of images) chars += image.data.length
    if (chars > MMS_PROTOCOL_MAX_MESSAGE_IMAGE_DATA_CHARS) throw imageTooLarge('These images are larger together than one message may carry.')
    if (images.length) out[key] = images
  }
  return Object.keys(out).length ? out : undefined
}

export function asCursorMcpConfigPatch(v: unknown): Record<string, unknown> {
  const o = asPlainObject(v, 'patch')
  // Bound size of serialized patch
  const json = JSON.stringify(o)
  if (json.length > 200_000) throw new Error('patch exceeds max size')
  const walk = (node: unknown, depth: number): void => {
    if (depth > 12) throw new Error('patch nesting too deep')
    if (Array.isArray(node)) {
      if (node.length > 200) throw new Error('patch array too large')
      for (const item of node) walk(item, depth + 1)
      return
    }
    if (isObject(node)) {
      asPlainObject(node, 'patch')
      for (const val of Object.values(node)) walk(val, depth + 1)
    }
  }
  walk(o, 0)
  return o
}
