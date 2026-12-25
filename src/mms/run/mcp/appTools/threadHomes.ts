import { parseThreadLink } from '../../../../shared/threadLink'
import { parseQualifiedId } from '../../../../shared/threadRef'
import { parseRef, type Ref } from '../../../../shared/ref'
import type { ThreadRefOpening } from '../../../refs/threadRefs'
import { readRefusal, refused, refusalText } from './refusal'
import type { McpCaller, ToolOutcome } from './types'

/**
 * Where a thread a call names lives, as the registry reads it (`ToolRegistry`): a thread's link (`mousse://thread/<id>`),
 * an id qualified with this computer, and a plain id written on another of the user's computers. It only names the
 * thread: what the caller may do there is decided by the checks, as for the id itself.
 */
export interface ThreadHomes {
  /** This computer's node, when it has one: an id qualified with it names a thread here. */
  self(): string | undefined
  /** Whether this computer has another of the user's computers now. */
  paired(): boolean
  /** Whether a thread here has this id: any thread, a private one too, so a thread here always wins. */
  here(threadId: string): boolean
  /** Whether the thread is private: its agents do not reach other computers, so no plain id is looked for there. */
  localOnly(threadId: string): boolean
  /** The threads of the user's other computers with this id there, from the lists they share with this one. */
  elsewhere(caller: Pick<McpCaller, 'threadId' | 'runId'>, id: string): Array<{ threadId: string; computer: string }>
  /** Where a thread reference (`cmp_<computer>:<thread>`) opens (`openThreadRef`); absent when no reference can be read. */
  ref?(ref: Ref): ThreadRefOpening
}

/** The tools that read a thread: they take its link too, and find a plain id written on another computer. */
const READS_BY_LINK: ReadonlySet<string> = new Set(['thread_read'])

/** A call's `threadId` as this computer names it, before any check (`declaredThreadArgs`). */
export interface DeclaredThread {
  args: Record<string, unknown>
  /** The call named this computer itself (its node in the id or the link): the thread is here or nowhere. */
  here: boolean
  /** A reference the call named that can't be opened, refused with `resolve`'s sentence before any check. */
  refused?: ToolOutcome
}

/** The arguments that name a thread by its id: `threadId`, any `…ThreadId`, and a `thread` address given as one. */
const isThreadKey = (key: string): boolean => key === 'threadId' || key === 'thread' || key.endsWith('ThreadId')

/**
 * Every thread a call names by its reference (`cmp_<computer>:<thread>`, a copied link), as this computer names it: its
 * own id for a thread here, `<pairing>:<thread>` for one on another computer, which the tools then read there as they
 * do any qualified id. A reference that can't be opened refuses the call with `resolve`'s sentence.
 */
function withRefsNamed(tool: string, args: Record<string, unknown>, homes: ThreadHomes | undefined): { args: Record<string, unknown>; here: boolean; refused?: ToolOutcome } {
  let out: Record<string, unknown> | undefined
  let here = false
  for (const [key, given] of Object.entries(args)) {
    if (!isThreadKey(key) || typeof given !== 'string') continue
    const ref = parseRef((READS_BY_LINK.has(tool) ? parseThreadLink(given) : null) ?? given)
    if (!ref) continue
    let opening: ThreadRefOpening | undefined
    try {
      opening = homes?.ref?.(ref)
    } catch {
      opening = undefined
    }
    if (!opening) return { args, here: false, refused: refused('unavailable', 'Thread references can\'t be read here now. Use the thread\'s id.', { retry: 'later' }) }
    if ('failed' in opening) {
      const offline = opening.failed.reason === 'offline'
      return { args, here: false, refused: refused(offline ? 'unavailable' : 'failed', opening.failed.sentence, { retry: offline ? 'later' : 'never' }) }
    }
    out ??= { ...args }
    out[key] = opening.threadId
    if (key === 'threadId' && !parseQualifiedId(opening.threadId)) here = true
  }
  return { args: out ?? args, here }
}

/**
 * The call's arguments with its `threadId` named the way this computer names threads, before any check, from the words
 * of the call alone (no list is read): `thread_read` takes a thread's link as well as its id, and an id qualified with
 * this computer is its plain id, for every tool, and stays this computer's (`here`).
 */
export function declaredThreadArgs(tool: string, named: Record<string, unknown>, homes: ThreadHomes | undefined): DeclaredThread {
  const refs = withRefsNamed(tool, named, homes)
  if (refs.refused) return { args: named, here: false, refused: refs.refused }
  if (refs.here) return { args: refs.args, here: true }
  const args = refs.args
  const given = args.threadId
  if (typeof given !== 'string' || !given) return { args, here: false }
  let id = (READS_BY_LINK.has(tool) ? parseThreadLink(given) : null) ?? given
  const qualified = parseQualifiedId(id)
  let self: string | undefined
  try {
    self = qualified ? homes?.self() : undefined
  } catch {
    self = undefined
  }
  const here = Boolean(qualified && self && qualified.node === self)
  if (here) id = qualified!.id
  return { args: id === given ? args : { ...args, threadId: id }, here }
}

/** Where a plain id another computer lists is read (`locatedThreadArgs`). */
export interface LocatedThread {
  args: Record<string, unknown>
  /** Several computers list it: the call keeps the plain id, and only a refusal of it for not being here names them. */
  candidates?: Array<{ threadId: string; computer: string }>
}

/**
 * `thread_read` of a plain id that no thread here has, from a thread that is not private: the thread another computer
 * lists with that id, from the lists it shares with this one. Asked only once the call may read threads at all (a bot's
 * grant), so nothing a list holds is read for a call its grant refuses. An id that named this computer (`here`) is never
 * looked for elsewhere; one listed nowhere is left as it is.
 */
export function locatedThreadArgs(tool: string, declared: DeclaredThread, caller: Pick<McpCaller, 'threadId' | 'runId'>, homes: ThreadHomes | undefined): LocatedThread {
  const { args, here } = declared
  const id = args.threadId
  if (here || !homes || !READS_BY_LINK.has(tool) || typeof id !== 'string' || !id || parseQualifiedId(id) || id === caller.threadId) return { args }
  let found: Array<{ threadId: string; computer: string }> = []
  try {
    if (!homes.here(id) && !homes.localOnly(caller.threadId)) found = homes.elsewhere(caller, id)
  } catch {
    found = []
  }
  if (found.length === 1) return { args: { ...args, threadId: found[0]!.threadId } }
  return found.length > 1 ? { args, candidates: found } : { args }
}

/**
 * The refusal of a plain id several computers list, in place of the refusal of it for not being here (`scope_denied`):
 * the checks ran on it first, so a call refused for anything else (a bot's grant) keeps that refusal and names nothing.
 */
export function withCandidates(id: string, outcome: ToolOutcome, candidates: LocatedThread['candidates']): ToolOutcome {
  if (!candidates?.length || !outcome.isError || readRefusal(outcome.text)?.code !== 'scope_denied') return outcome
  return refused('invalid_arguments', `Several of the user's computers list a thread with id ${id}: ${candidates.map((entry) => `${entry.computer} (${entry.threadId})`).join(', ')}. Read the one you mean by its qualified id.`, {
    data: { candidates }
  })
}

/**
 * What a refused `thread_read` of a plain id adds when this computer has other computers: where else to look. It is
 * added to every such refusal alike, whether a thread here has the id or not, so it tells nothing about threads here.
 * An id that named this computer gets none: it names a thread here.
 */
const ELSEWHERE_FIX = 'If it is a thread of another of the user\'s computers, none of them lists it for this one now: that computer may be offline and not listed yet, or the thread private or deleted there. Find it with thread_search with computer, and read it by its qualified id (<computer id>:<thread id>).'

export function withElsewhereFix(tool: string, declared: DeclaredThread, outcome: ToolOutcome, homes: ThreadHomes | undefined): ToolOutcome {
  const { args, here } = declared
  if (here || !homes || !READS_BY_LINK.has(tool) || !outcome.isError) return outcome
  if (typeof args.threadId !== 'string' || parseQualifiedId(args.threadId)) return outcome
  let paired = false
  try {
    paired = homes.paired()
  } catch {
    paired = false
  }
  if (!paired) return outcome
  const refusal = readRefusal(outcome.text)
  if (!refusal || refusal.code !== 'scope_denied') return outcome
  let data: Record<string, unknown> | undefined
  try {
    data = (JSON.parse(outcome.text) as { data?: Record<string, unknown> }).data
  } catch {
    data = undefined
  }
  const { code, message, ...rest } = refusal
  return { ...outcome, text: refusalText(code, message, { ...rest, fix: rest.fix ? `${rest.fix} ${ELSEWHERE_FIX}` : ELSEWHERE_FIX, ...(data ? { data } : {}) }) }
}
