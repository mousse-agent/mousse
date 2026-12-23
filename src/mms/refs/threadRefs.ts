import { ROUTED_KEY_RULE } from '../../shared/bridge/refDeclarations'
import type { NodeId } from '../../shared/net'
import { formatRef, isComputerId, isLocalId, parseRef, threadRefLink, type ComputerId, type Ref } from '../../shared/ref'
import { threadLink } from '../../shared/threadLink'
import { parseQualifiedId, qualifyId } from '../../shared/threadRef'
import { DomainRpcError } from '../protocol/domainRegistry'
import { resolveSentence, type EngineComputers, type ResolveReason } from '../netEngine/computers'

/**
 * Thread references (`cmp_<computer>:<thread>`, `docs/plans/computer-ids.md`) at this computer's edge, before the edge
 * codec (slices 10–11): what Copy link writes, and the id the window and the router know a reference by. Windows and
 * the router still name another computer's thread by this computer's pairing (`<nod_…>:<thread>`), so a reference is
 * turned into that id here, and every failure is one of `resolve`'s, with its sentence (rule 9).
 */
export interface ThreadRefPlaces {
  /** This computer's id; null when its key could not be loaded. */
  self(): ComputerId | null
  /** The old networking's id for this computer, which a window may qualify its own threads with (`homeThreadId`). */
  selfNode?(): string | undefined
  /**
   * The join of computer ids and pairings: live while networking runs, as stored while it is off (none then is online);
   * undefined when networking has no storage open, so no other computer is known.
   */
  computers?(): Pick<EngineComputers, 'resolve' | 'computerOf' | 'notFound'> | undefined
  /** Whether a pairing can be called now. */
  online(pairing: NodeId): boolean
  /** Whether a thread of this computer is gone. */
  deletedHere?(id: string): boolean
}

/** What `threadRefPlacesOf` reads of a profile: its computer key, its old and new networking, and its peers. */
export interface ThreadRefProfile {
  readonly computer?: { id(): ComputerId | null }
  readonly net?: { runtime(): { identity: { self(): { node: string } | null | undefined } } }
  readonly netEngine?: { computers(): Pick<EngineComputers, 'resolve' | 'computerOf' | 'notFound' | 'pairingOf'> | undefined }
  readonly peers?: { online(pairing: NodeId): boolean }
}

/**
 * Where a profile's references open: its own id, its pairings, and which can be called. One for every edge that takes
 * a reference: the window and command line (`handlers.ts`) and the agent tools (`threadHomes.ts`).
 */
export function threadRefPlacesOf(profile: ThreadRefProfile, deletedHere?: (id: string) => boolean): ThreadRefPlaces {
  return {
    self: () => profile.computer?.id() ?? null,
    selfNode: () => {
      try {
        return profile.net?.runtime().identity.self()?.node
      } catch {
        return undefined
      }
    },
    computers: () => profile.netEngine?.computers(),
    online: (pairing) => profile.peers?.online(pairing) ?? false,
    ...(deletedHere ? { deletedHere } : {})
  }
}

/**
 * What this computer calls the computer with the public id `computer` (`QualifyContext.placeOf`): `here`, its own pairing
 * with it, null when it has none, and undefined when that can't be told (no public id, or networking has no storage open).
 */
export function placeOfComputer(profile: ThreadRefProfile, computer: string): string | null | undefined {
  if (!isComputerId(computer)) return undefined
  if (profile.computer?.id() === computer) return 'here'
  const computers = profile.netEngine?.computers()
  return computers ? (computers.pairingOf(computer) ?? null) : undefined
}

/** Where a reference opens, as the window names threads: its id here, or a failure and its sentence. */
export type ThreadRefOpening =
  | {
      /** This computer's own id for a thread here, or `<pairing>:<thread>` for one on another computer. */
      threadId: string
      /** What to say when the computer that has it answers `not_found`. */
      notFound?: string
    }
  | { failed: { reason: ResolveReason; sentence: string } }

/**
 * The link Copy link writes for a thread the window names `threadId`: `mousse://thread/cmp_<computer>:<thread>`, for a
 * thread here or on another computer once that computer's id is known; otherwise the link as today.
 */
export function threadRefLinkOf(places: ThreadRefPlaces, threadId: string): string {
  return knownThreadRefLink(places, threadId) ?? threadLink(threadId)
}

/**
 * `threadRefLinkOf`'s reference, or undefined while this computer can't name the thread's computer by its id (its own id
 * could not be loaded, or that computer has not proven its id yet).
 */
export function knownThreadRefLink(places: ThreadRefPlaces, threadId: string): string | undefined {
  if (parseRef(threadId)) return threadRefLink(parseRef(threadId)!)
  const qualified = parseQualifiedId(threadId)
  const here = !qualified || qualified.node === places.selfNode?.()
  const id = qualified?.id ?? threadId
  const computer = here ? places.self() : places.computers?.()?.computerOf(qualified!.node as NodeId)
  if (!computer) return undefined
  try {
    return threadRefLink({ computer, id })
  } catch {
    return undefined
  }
}

/**
 * The reference link the agent tools give a thread (`thread.ts`, `linkOf`), or undefined to keep the link they gave before.
 * A thread on another computer is named by that computer's id once it has proven it. A thread here is named by this
 * computer's id once one of `others` (the user's other computers, by this computer's pairing ids) is paired on the new
 * networking: such a computer names this one by an id of its own, so only the computer id finds it there. Computers of
 * the old networking all name this one by its node, which the old link carries.
 */
export function agentThreadRefLink(places: ThreadRefPlaces, threadId: string, others: () => readonly string[] | undefined): string | undefined {
  if (!parseQualifiedId(threadId) && !parseRef(threadId)) {
    const computers = places.computers?.()
    if (!computers || !others()?.some((node) => computers.computerOf(node as NodeId))) return undefined
  }
  return knownThreadRefLink(places, threadId)
}

/**
 * What text sent to `target` (another computer, by this computer's pairing id) calls this computer's thread `threadId`,
 * or undefined when no thread here has that id (`deletedHere`), so the text keeps it as written. A computer paired on the
 * new networking names this one by an id of its own, so only the reference `cmp_<computer>:<thread>` opens there; one of
 * the old networking knows this one by its node (`agentThreadRefLink` chooses the same way).
 */
export function outgoingThreadId(places: ThreadRefPlaces, target: string, threadId: string): string | undefined {
  if (!isLocalId(threadId) || places.deletedHere?.(threadId)) return undefined
  const computer = places.computers?.()?.computerOf(target as NodeId) ? places.self() : null
  if (computer) return formatRef({ computer, id: threadId })
  const node = places.selfNode?.()
  return node ? qualifyId(node, threadId) : undefined
}

/** Where `ref` opens: here, through this computer's pairing with its computer, or the reason it can't. */
export function openThreadRef(places: ThreadRefPlaces, ref: Ref): ThreadRefOpening {
  const self = places.self()
  if (self && ref.computer === self)
    return places.deletedHere?.(ref.id) ? { failed: { reason: 'deleted_here', sentence: resolveSentence('deleted_here', '') } } : { threadId: ref.id }
  const computers = places.computers?.()
  // No pairings are known here: no other computer is one this device is connected to.
  if (!computers) return { failed: { reason: 'unknown_computer', sentence: resolveSentence('unknown_computer', '') } }
  const resolved = computers.resolve(ref, { self: self ?? ('' as ComputerId), online: places.online })
  if (resolved.outcome === 'here') return { threadId: ref.id }
  if (resolved.outcome === 'failed') return { failed: { reason: resolved.reason, sentence: resolved.sentence } }
  return { threadId: qualifyId(resolved.pairing, ref.id), notFound: computers.notFound(ref.computer).sentence }
}

/** The error a call that names a reference it can't open fails with: its reason's code and sentence. */
export function refFailure(failed: { reason: ResolveReason; sentence: string }, ref: string): DomainRpcError {
  const code = failed.reason === 'offline' ? 'computer_offline' : failed.reason === 'deleted_here' ? 'thread_not_found' : 'unknown_computer'
  return new DomainRpcError(code, failed.sentence, { ref, reason: failed.reason })
}

/**
 * A call's thread params (`threadId` and the like) with each reference turned into the id this computer routes by:
 * its own id for a thread here, `<pairing>:<thread>` for one on another computer, which the router then sends there.
 * Throws a reference it can't open with its sentence. Params with no reference come back as they are. `notFound` is
 * what a `not_found` from that other computer says ("Deleted, or Laptop doesn't share it with this device.").
 */
export function refTargets(places: ThreadRefPlaces, params: unknown): { params: unknown; notFound?: string } {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return { params }
  let out: Record<string, unknown> | undefined
  let notFound: string | undefined
  const opened = (value: unknown): unknown => {
    const ref = parseRef(value)
    if (!ref) return value
    const opening = openThreadRef(places, ref)
    if ('failed' in opening) throw refFailure(opening.failed, value as string)
    notFound ??= opening.notFound
    return opening.threadId
  }
  for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
    if (!isThreadParam(key)) continue
    const next = Array.isArray(value) ? value.map(opened) : opened(value)
    if (Array.isArray(value) ? (next as unknown[]).every((entry, index) => entry === value[index]) : next === value) continue
    out ??= { ...(params as Record<string, unknown>) }
    out[key] = next
  }
  return { params: out ?? params, ...(notFound ? { notFound } : {}) }
}

/** A param that names a thread by its id, or a list of them (`threadIds`): the declared ones and their kin. */
const isThreadParam = (key: string): boolean =>
  ROUTED_KEY_RULE.params.threads.includes(key) || ROUTED_KEY_RULE.threads.includes(key) || /(^t|T)hreadIds?$/.test(key)

/** `refTargets`' params alone. */
export function refTargetsToIds(places: ThreadRefPlaces, params: unknown): unknown {
  return refTargets(places, params).params
}

/** A `not_found` from the computer a reference was sent to, said with `notFound`'s sentence; any other error as it is. */
export function withRefNotFound(error: unknown, notFound: string | undefined): unknown {
  if (!notFound || (error as { code?: unknown } | null)?.code !== 'thread_not_found') return error
  return new DomainRpcError('thread_not_found', notFound, (error as { details?: unknown }).details)
}
