import { ROUTED_KEY_RULE } from '../../shared/bridge/refDeclarations'
import type { NodeId } from '../../shared/net'
import { parseRef, threadRefLink, type ComputerId, type Ref } from '../../shared/ref'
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
  if (parseRef(threadId)) return threadRefLink(parseRef(threadId)!)
  const qualified = parseQualifiedId(threadId)
  const here = !qualified || qualified.node === places.selfNode?.()
  const id = qualified?.id ?? threadId
  const computer = here ? places.self() : places.computers?.()?.computerOf(qualified!.node as NodeId)
  if (!computer) return threadLink(threadId)
  try {
    return threadRefLink({ computer, id })
  } catch {
    return threadLink(threadId)
  }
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
 * Throws a reference it can't open with its sentence. Params with no reference come back as they are.
 */
export function refTargetsToIds(places: ThreadRefPlaces, params: unknown): unknown {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return params
  let out: Record<string, unknown> | undefined
  for (const key of ROUTED_KEY_RULE.params.threads) {
    const value = (params as Record<string, unknown>)[key]
    const ref = parseRef(value)
    if (!ref) continue
    const opening = openThreadRef(places, ref)
    if ('failed' in opening) throw refFailure(opening.failed, value as string)
    out ??= { ...(params as Record<string, unknown>) }
    out[key] = opening.threadId
  }
  return out ?? params
}
