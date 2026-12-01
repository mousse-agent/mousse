import { parseThreadLink } from '../../../../shared/threadLink'
import { parseQualifiedId } from '../../../../shared/threadRef'
import { readRefusal, refused, refusalText } from './refusal'
import type { ToolOutcome } from './types'

/**
 * Where a thread a call names lives, as the registry reads it before any check (`ToolRegistry`): a thread's link
 * (`mousse://thread/<id>`), an id qualified with this computer, and a plain id written on another of the user's computers.
 * It only names the thread: what the caller may do there is decided by the checks that follow, as for the id itself.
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
  elsewhere(id: string): Array<{ threadId: string; computer: string }>
}

/** The tools that read a thread: they take its link too, and find a plain id written on another computer. */
const READS_BY_LINK: ReadonlySet<string> = new Set(['thread_read'])

/**
 * The call's arguments with its `threadId` named the way this computer names threads:
 * - `thread_read` takes a thread's link as well as its id;
 * - an id qualified with this computer is its plain id, for every tool (a link copied here carries this computer);
 * - `thread_read` of a plain id that no thread here has, from a thread that is not private, reads the thread another
 *   computer lists with that id; one listed on several is refused with where, and one listed nowhere is left as it is,
 *   so it is refused as before, in the same words as a thread here the caller may not read.
 */
export function homedThreadArgs(tool: string, args: Record<string, unknown>, callerThreadId: string, homes: ThreadHomes | undefined): { args: Record<string, unknown> } | { refused: ToolOutcome } {
  const given = args.threadId
  if (typeof given !== 'string' || !given) return { args }
  const reads = READS_BY_LINK.has(tool)
  let id = (reads ? parseThreadLink(given) : null) ?? given
  const qualified = parseQualifiedId(id)
  let self: string | undefined
  try {
    self = qualified ? homes?.self() : undefined
  } catch {
    self = undefined
  }
  if (qualified && self && qualified.node === self) id = qualified.id
  if (reads && homes && !parseQualifiedId(id) && id !== callerThreadId) {
    let found: Array<{ threadId: string; computer: string }> = []
    try {
      if (!homes.here(id) && !homes.localOnly(callerThreadId)) found = homes.elsewhere(id)
    } catch {
      found = []
    }
    if (found.length === 1) id = found[0]!.threadId
    else if (found.length > 1)
      return {
        refused: refused('invalid_arguments', `Several of the user's computers list a thread with id ${id}: ${found.map((entry) => `${entry.computer} (${entry.threadId})`).join(', ')}. Read the one you mean by its qualified id.`, {
          data: { candidates: found }
        })
      }
  }
  return id === given ? { args } : { args: { ...args, threadId: id } }
}

/**
 * What a refused `thread_read` of a plain id adds when this computer has other computers: where else to look. It is
 * added to every such refusal alike, whether a thread here has the id or not, so it tells nothing about threads here.
 */
const ELSEWHERE_FIX = 'If it is a thread of another of the user\'s computers, none of them lists it for this one now: that computer may be offline and not listed yet, or the thread private or deleted there. Find it with thread_search with computer, and read it by its qualified id (<computer id>:<thread id>).'

export function withElsewhereFix(tool: string, args: Record<string, unknown>, outcome: ToolOutcome, homes: ThreadHomes | undefined): ToolOutcome {
  if (!homes || !READS_BY_LINK.has(tool) || !outcome.isError) return outcome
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
