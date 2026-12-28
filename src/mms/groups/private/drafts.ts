import { isDeepStrictEqual } from 'node:util'
import type {
  GroupDraftCalls,
  PrivateDraft,
  PrivateDraftBody,
  PrivateDraftEdit
} from '../../../shared/groupPrivateDrafts'
import { groupMessageTooLong } from '../../../shared/groups'
import { DomainRpcError } from '../../protocol/domainRegistry'

function fields(
  value: unknown,
  required: string[],
  optional: string[] = []
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every((key) => {
      if (typeof key !== 'string' || !(required.includes(key) || optional.includes(key)))
        return false
      const field = Object.getOwnPropertyDescriptor(value, key)
      return field?.enumerable && 'value' in field
    })
  )
}

const id = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
function ids(value: unknown): value is string[] {
  if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) return false
  for (let i = 0; i < value.length; i++) {
    const field = Object.getOwnPropertyDescriptor(value, i)
    if (!field?.enumerable || !id(field.value)) return false
  }
  return new Set(value).size === value.length
}

function body(value: unknown): value is PrivateDraftBody {
  return (
    fields(
      value,
      ['locked', 'text', 'mentions', 'memberIds', 'botIds', 'audienceVersion'],
      ['under', 'conversationId']
    ) &&
    value.locked === true &&
    typeof value.text === 'string' &&
    !groupMessageTooLong(value.text) &&
    !/\p{Cs}/u.test(value.text) &&
    ids(value.mentions) &&
    value.mentions.length <= 32 &&
    ids(value.memberIds) &&
    ids(value.botIds) &&
    typeof value.audienceVersion === 'number' &&
    Number.isSafeInteger(value.audienceVersion) &&
    value.audienceVersion >= 0 &&
    (!Object.hasOwn(value, 'under') || id(value.under)) &&
    (!Object.hasOwn(value, 'conversationId') || id(value.conversationId))
  )
}

export function validDraftInput(
  method: 'groups.private.drafts.save',
  value: unknown
): value is PrivateDraftEdit
export function validDraftInput(method: string, value: unknown): boolean
export function validDraftInput(method: string, value: unknown): boolean {
  const channel = ['groupId', 'channelId']
  if (method === 'groups.private.drafts.list')
    return fields(value, channel) && id(value.groupId) && id(value.channelId)
  return (
    method === 'groups.private.drafts.save' &&
    fields(value, [...channel, 'opId', 'replaces', 'draft']) &&
    id(value.groupId) &&
    id(value.channelId) &&
    id(value.opId) &&
    value.opId !== value.replaces &&
    (value.replaces === null || id(value.replaces)) &&
    (value.draft === null ? value.replaces !== null : body(value.draft))
  )
}

/**
 * Project the authenticated edits of one channel from the owner's encrypted stream. The native client
 * supplies causal order, including local edits still waiting for sync. No timestamps decide between devices.
 * A missing predecessor or a different use of the same id invalidates the view, never the saved edits.
 */
export function privateDrafts(
  channel: GroupDraftCalls['groups.private.drafts.list'][0],
  edits: readonly unknown[],
  saved?: PrivateDraftEdit
): PrivateDraft[] {
  const seen = new Map<string, PrivateDraftEdit>()
  const active = new Map<string, PrivateDraft>()
  const invalid = () => new DomainRpcError('cannot_check', 'Could not verify private drafts')
  for (const edit of edits) {
    if (
      !validDraftInput('groups.private.drafts.save', edit) ||
      edit.groupId !== channel.groupId ||
      edit.channelId !== channel.channelId
    )
      throw invalid()
    const { opId, replaces, draft } = edit
    const previous = seen.get(opId)
    if (previous) {
      if (!isDeepStrictEqual(previous, edit)) throw invalid()
      continue
    }
    if (replaces !== null) {
      if (!seen.get(replaces)?.draft) throw invalid()
      active.delete(replaces)
    }
    seen.set(opId, edit)
    if (draft) active.set(opId, { id: opId, draft })
  }
  if (saved && !isDeepStrictEqual(seen.get(saved.opId), saved)) throw invalid()
  return structuredClone([...active.values()])
}
