/**
 * Which fields of a routed call, result or event hold the id of a thread or project of the computer
 * that runs the thread, and how the router rewrites them.
 *
 * On the computer that asks, a thread of another computer is named `<nodeId>:<threadId>` (see
 * `threadRef.ts`). Everything the owner sends back names its threads and projects by their own ids, so
 * the router qualifies them before anything reaches a window, and unqualifies them in what a window
 * sends. The lists below are the whole rule: an id field that is not named here comes through as the
 * owner wrote it. `tests/net/bridge/routed/ids.test.ts` walks real results and events and fails when
 * an owner id is left unqualified.
 */
import { ensureQualified, parseQualifiedId, qualifyId } from '../threadRef'
import { BOT_TAG } from '../botLink'
import { withArchivedAt } from '../archivedAt'
import type { NodeNames } from './nodeNames'

/** Fields that hold a thread id, wherever they are in a result or an event. */
export const ROUTED_THREAD_ID_KEYS: readonly string[] = [
  'threadId',
  'parentThreadId',
  'rootThreadId',
  'childThreadId',
  'originThreadId',
  'sourceThreadId',
  'forkThreadId',
  'forkedFromThreadId',
  'ownerThreadId',
  'workspaceThreadId',
  'createdByThreadId',
  'liveThreadId',
  'mousseThreadId',
  // A lifecycle record calls the thread that owns a resource its owner task.
  'ownerTaskId'
]

/** Fields that hold a project id, wherever they are in a result or an event. */
export const ROUTED_PROJECT_ID_KEYS: readonly string[] = ['projectId', 'createdByProjectId']

/**
 * A place in a value: dot-separated keys, `[]` after a key for every item of an array, and `{}` after
 * the last key when the keys of that map are the ids. The value found there is an id, not a field named
 * like one.
 */
export type IdPath = string

export interface RoutedIdPaths {
  /** Paths whose value is a thread id. */
  threads?: readonly IdPath[]
  /** Paths whose value is a project id. */
  projects?: readonly IdPath[]
}

/** The thread and project objects (`id`) that results and events carry. */
const THREAD_AND_PROJECT: RoutedIdPaths = { threads: ['thread.id'], projects: ['project.id', 'projects[].id'] }

/**
 * Results with an `id` that is a thread or project id (the fields named `…ThreadId` / `projectId`
 * are rewritten for every result and need no entry). A result that is not here has none.
 */
export const ROUTED_RESULT_ID_PATHS: Readonly<Record<string, RoutedIdPaths>> = {
  'threads.get': THREAD_AND_PROJECT,
  'thread.snapshot': { threads: ['thread.id'] },
  'threads.create': THREAD_AND_PROJECT,
  'threads.rename': THREAD_AND_PROJECT,
  'threads.pin': THREAD_AND_PROJECT,
  'threads.archive': THREAD_AND_PROJECT,
  'threads.settle': THREAD_AND_PROJECT,
  'threads.dismissArchiveKept': THREAD_AND_PROJECT,
  'threads.regenerateTitle': THREAD_AND_PROJECT,
  'threads.setWorktreeEnabled': THREAD_AND_PROJECT,
  'threads.setExpiry': THREAD_AND_PROJECT,
  'threads.setHidden': THREAD_AND_PROJECT,
  'threads.setModel': THREAD_AND_PROJECT,
  'threads.setPermissionMode': THREAD_AND_PROJECT,
  // A lifecycle record names its thread `taskId`, and what the thread owns names it `ownerTaskId`.
  'threads.delete': { threads: ['taskId', 'thread.id', 'lifecycle.taskId', 'lifecycle.ownerTaskId'] },
  'threads.inventory': {
    threads: [
      'taskId',
      'thread.id',
      'threads[].id',
      'resources[].ownerTaskId',
      'lifecycles[].taskId',
      'lifecycles[].ownerTaskId',
      'lifecycles[].resources[].ownerTaskId',
      'lifecycle.taskId',
      'lifecycle.ownerTaskId',
      'inventory.taskId',
      'taskNames{}'
    ]
  },
  'thread.fork': { threads: ['thread.id', 'fork.id'] },
  'thread.mergeBack': { threads: ['thread.id'] },
  'projects.open': THREAD_AND_PROJECT,
  'sourceControl.clone': THREAD_AND_PROJECT,
  'projects.rename': THREAD_AND_PROJECT,
  'projects.setSettings': THREAD_AND_PROJECT,
  'projects.quickActions': THREAD_AND_PROJECT,
  'projects.pin': THREAD_AND_PROJECT,
  'projects.remove': { projects: ['projects[].id'] },
  'projects.list': { projects: ['projects[].id'] },
  'projects.match': { projects: ['projectId'] },
  'pullRequests.startThread': { threads: ['thread.id', 'threadId', 'existing[].id'] },
  'composer.options': {},
  'subagents.list': { threads: ['subagents[].threadId'] },
  // The status of every thread that is not idle, by thread id.
  'activity.snapshot': { threads: ['activity{}'] },
  // The snapshot of the private lists stream (not a method): another computer's projects, threads, statuses and marks.
  'lists.snapshot': { threads: ['threads[].id', 'status{}', 'marks{}'], projects: ['projects[].id'] }
}

/** Events with an `id` that is a thread or project id; the same rule as for results. */
export const ROUTED_EVENT_ID_PATHS: Readonly<Record<string, RoutedIdPaths>> = {
  'thread.metadata': { threads: ['thread.id'] },
  'threads.updated': { threads: ['threads[].id'] },
  'threads.row': { threads: ['thread.id', 'removed'] },
  'projects.updated': { projects: ['projects[].id'] }
}

/** Params of a call that name a thread or project, which the router rewrites to the owner's own ids. */
export const ROUTED_PARAM_THREAD_KEYS: readonly string[] = [
  'threadId',
  'originThreadId',
  'sourceThreadId',
  'forkThreadId'
]
export const ROUTED_PARAM_PROJECT_KEYS: readonly string[] = ['projectId']

/** Where a reference to a thread or project hides in a value that is not an id field: a message's text. */
const REFERENCE_BLOCK = /(\[Mousse references data=")([^"]+)("\])/g
const REFERENCE_LINES = /^(\s*(?:Thread|Project) ID: )(\S+)/gm
/** A thread's link in text (`threadLink.ts`): `mousse://thread/<id>`, or `<node>:<id>` for a thread of another computer. */
const THREAD_LINKS = /(mousse:\/\/thread\/)([A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?)/gi
/** Whether text holds a thread's link at all, read without copying it (every streamed message passes here). */
const HAS_THREAD_LINK = /mousse:\/\/thread\//i

/**
 * Results and events that carry a thread's transcript: its messages, its queue and a steer, which the agent and the
 * person wrote. The thread links in their text are named the way this computer names threads, so a link the agent
 * there wrote opens that thread here. Any other text keeps its links as written: a file read from that computer (its
 * `content`) is saved back as it is, and so is what a tool read or wrote (`toolCall`, `activity`).
 */
const TRANSCRIPT_RESULTS: ReadonlySet<string> = new Set([
  'thread.snapshot',
  'thread.messages',
  'thread.changesSince',
  'queue.list',
  'queue.enqueue',
  'queue.edit',
  'queue.remove',
  'queue.reorder',
  'queue.promoteToSteer'
])
const TRANSCRIPT_EVENTS: ReadonlySet<string> = new Set([
  'thread.message',
  'thread.message-updated',
  'thread.messages',
  'queue.updated',
  'turn.steered'
])
/** The parts of a transcript message that hold what a tool read or wrote, not what anyone wrote to a person. */
const TOOL_KEYS: ReadonlySet<string> = new Set(['toolCall', 'activity'])
/**
 * Where a run's final reply is in a result that is not a transcript: `runs.wait`'s `resultText` (`thread_wait`, and the
 * notice of work an agent here asked to hear about), and a `run.result` event's text and a subagent task's result among
 * `runs.events` (`thread_read`). An agent here reads it and may send its links back, so its thread links are named as
 * in a transcript.
 */
const RUN_TEXT_PATHS: Readonly<Record<string, readonly IdPath[]>> = {
  'runs.wait': ['resultText'],
  'runs.events': ['events[].payload.text', 'events[].payload.result.text']
}

export interface QualifyContext {
  /** The computer that runs the thread. */
  node: string
  /** This computer, whose own project ids stay as they are. */
  self?: string
  /**
   * How the owner's node ids and this computer's map to each other (`nodeNames.ts`), on the new networking, where each
   * computer names the others its own way. Absent: node ids are the same on both, and the ids pass as they are.
   */
  names?: NodeNames
  /**
   * A link to one of the owner's threads keeps naming the owner, by its own id (`NodeNames.ownerSelf`), instead of
   * becoming a plain link: for the owner's words in a bot's chat there, whose plain links name this computer's threads
   * when read back here (`botIds.ts`).
   */
  ownerLinksNamed?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The id a reference carries, as this computer names it: the owner's own ids are qualified, and an id
 * the owner holds of this computer's (a reference a person on this computer wrote) is plain again.
 */
function incomingReferenceId(id: string, context: QualifyContext): string {
  const parsed = parseQualifiedId(id)
  if (!parsed) return qualifyId(context.node, id)
  if (!context.names) return parsed.node === context.self ? parsed.id : id
  return renamed(parsed, context.names.incoming(parsed.node), id)
}

/** A qualified id with its node translated (`NodeNames`): plain for `null`, as written when it can't be told. */
function renamed(parsed: { node: string; id: string }, node: string | null | undefined, written: string): string {
  if (node === null) return parsed.id
  return node === undefined ? written : qualifyId(node, parsed.id)
}

/** An id field of the owner's, as this computer names it: its own ids qualified, one that names a computer translated. */
function incomingId(id: string, context: QualifyContext): string {
  return context.names && parseQualifiedId(id) ? incomingReferenceId(id, context) : ensureQualified(context.node, id)
}

/** The id a reference carries to the owner: its own ids are plain, and this computer's are qualified with it. */
function outgoingReferenceId(id: string, context: QualifyContext): string {
  const parsed = parseQualifiedId(id)
  if (parsed) {
    if (!context.names) return parsed.node === context.node ? parsed.id : id
    return renamed(parsed, context.names.outgoing(parsed.node), id)
  }
  if (!context.self) return id
  return qualifyId((context.names && context.names.outgoing(context.self)) || context.self, id)
}

/**
 * A thread link in text, on its way in or out: a link that names its computer keeps it, whichever computer that is, so
 * a link to a thread here stays a link to a thread here and is never read as a plain id that might be found elsewhere. A
 * plain link is qualified with the computer that wrote it (`writer`), as a link written before links carried their
 * computer names that computer's thread.
 */
function linkId(id: string, writer: string | undefined): string {
  return parseQualifiedId(id) || !writer ? id : qualifyId(writer, id)
}

/**
 * A thread link from the owner: with `names` (each computer names the others its own way) its computer is translated as a
 * reference's is, so a link to a thread here comes plain; without, `linkId`.
 */
function incomingLinkId(id: string, context: QualifyContext): string {
  return context.names ? incomingReferenceId(id, context) : linkId(id, context.node)
}

/** A thread link to the owner, the other way round. */
function outgoingLinkId(id: string, context: QualifyContext): string {
  if (!context.names) return linkId(id, context.self)
  const parsed = parseQualifiedId(id)
  const ownerSelf = context.ownerLinksNamed ? context.names.ownerSelf : undefined
  if (parsed && ownerSelf && context.names.outgoing(parsed.node) === null) return qualifyId(ownerSelf, parsed.id)
  return outgoingReferenceId(id, context)
}

function mapReferenceText(
  content: string,
  map: (id: string) => string
): string {
  if (!content.includes('[Mousse references')) return content
  return content
    .replace(REFERENCE_BLOCK, (whole, open: string, encoded: string, close: string) => {
      try {
        const references = JSON.parse(decodeURIComponent(encoded)) as unknown
        if (!Array.isArray(references)) return whole
        const rewritten = references.map((reference) => {
          if (!isRecord(reference)) return reference
          const copy: Record<string, unknown> = { ...reference }
          for (const key of ['threadId', 'projectId'])
            if (typeof copy[key] === 'string') copy[key] = map(copy[key] as string)
          return copy
        })
        return `${open}${encodeURIComponent(JSON.stringify(rewritten))}${close}`
      } catch {
        return whole
      }
    })
    .replace(REFERENCE_LINES, (_line, prefix: string, id: string) => `${prefix}${map(id)}`)
}

/** Every thread link in `content`, its id mapped; a link whose id is not a thread's stays as written. */
function mapThreadLinks(content: string, map: (id: string) => string): string {
  if (!HAS_THREAD_LINK.test(content)) return content
  return content.replace(THREAD_LINKS, (whole, prefix: string, id: string) =>
    id.includes(':') && !parseQualifiedId(id) ? whole : `${prefix}${map(id)}`
  )
}

/**
 * Every bot tag in `content` (`[@Name](mousse://bot/<id>)`, `botLink.ts`) whose id names no computer, qualified with the
 * computer that wrote it (`writer`), so the chat here draws that computer's bot. A tag that names its computer keeps it;
 * any other bot link stays as written.
 */
function qualifyBotTags(content: string, writer: string, names?: NodeNames): string {
  return mapBotTags(content, (id) => {
    const parsed = parseQualifiedId(id)
    // With `names`, a tag that names a computer is translated like a thread link (`incomingReferenceId`).
    return !parsed ? qualifyId(writer, id) : names ? renamed(parsed, names.incoming(parsed.node), id) : id
  })
}

/** Every bot tag in `content` (`[@Name](mousse://bot/<id>)`), its id mapped. */
function mapBotTags(content: string, map: (id: string) => string): string {
  if (!content.includes('mousse://bot/')) return content
  return content.replace(BOT_TAG, (whole, _name: string, id: string) => {
    const next = map(id)
    if (next === id) return whole
    const at = whole.lastIndexOf(`mousse://bot/${id}`)
    return `${whole.slice(0, at)}mousse://bot/${next}${whole.slice(at + 'mousse://bot/'.length + id.length)}`
  })
}

/**
 * Text the owner sent: its references, and with `links` its thread links and bot tags too, named the way this computer
 * names them.
 */
function qualifyReferenceText(content: string, context: QualifyContext, links: boolean): string {
  const named = mapReferenceText(content, (id) => incomingReferenceId(id, context))
  return links ? qualifyBotTags(mapThreadLinks(named, (id) => incomingLinkId(id, context)), context.node, context.names) : named
}

/**
 * Text a bot of another computer wrote (`botIds.ts`): its plain thread links named with that computer (`writer`), as in a
 * transcript, so a link to a thread the bot started opens that thread here. A link that names its computer keeps it.
 */
export function qualifyThreadLinks(content: string, writer: string, names?: NodeNames): string {
  return mapThreadLinks(content, (id) => incomingLinkId(id, { node: writer, ...(names ? { names } : {}) }))
}

/**
 * Text a person here wrote, stored on another computer (an owner's message in a bot's chat there): its plain links stay
 * this computer's, and a link that names a computer is translated back from that computer's ids (`names`).
 */
export function translateThreadLinks(content: string, names: NodeNames): string {
  return mapThreadLinks(content, (id) => {
    const parsed = parseQualifiedId(id)
    return parsed ? renamed(parsed, names.incoming(parsed.node), id) : id
  })
}

/**
 * A message this computer sends to the owner, with the thread and project references it carries named the way the owner
 * names them, and its plain thread links named with this computer (`linkId`; a link that names a computer keeps it).
 * Without it a reference to a thread of this computer would come back qualified with the owner's node, pointing at a
 * thread that is not there, and the owner's agent would take it for one of its own.
 */
export function outgoingMessageText(content: string, context: QualifyContext): string {
  const text = mapThreadLinks(mapReferenceText(content, (id) => outgoingReferenceId(id, context)), (id) => outgoingLinkId(id, context))
  const names = context.names
  if (!names) return text
  // A bot tag that names a computer, named as the owner names it; a plain tag goes as written, as before.
  return mapBotTags(text, (id) => {
    const parsed = parseQualifiedId(id)
    return parsed ? renamed(parsed, names.outgoing(parsed.node), id) : id
  })
}

/** The value at `path`, rewritten in place of a copy; every other part is shared with `value`. */
function rewriteAt(
  value: unknown,
  path: readonly string[],
  rewrite: (id: string) => string
): unknown {
  if (!path.length) return typeof value === 'string' ? rewrite(value) : value
  const [head, ...rest] = path
  // `name{}`: the keys of the map at `name` are the ids.
  if (head.endsWith('{}') && !rest.length) {
    const mapKey = head.slice(0, -2)
    if (!isRecord(value) || !isRecord(value[mapKey])) return value
    const renamed: Record<string, unknown> = {}
    for (const [id, entry] of Object.entries(value[mapKey] as Record<string, unknown>)) renamed[rewrite(id)] = entry
    return { ...value, [mapKey]: renamed }
  }
  const each = head.endsWith('[]')
  const key = each ? head.slice(0, -2) : head
  if (!isRecord(value) || !(key in value)) return value
  const inner = value[key]
  if (each) {
    if (!Array.isArray(inner)) return value
    return { ...value, [key]: inner.map((item) => rewriteAt(item, rest, rewrite)) }
  }
  const next = rewriteAt(inner, rest, rewrite)
  return next === inner ? value : { ...value, [key]: next }
}

/**
 * The record of a thread's `startedFrom` names a project of the computer that asked (`node`), not of
 * the one that runs the thread: it is qualified with that node, and left alone when it is this one.
 */
function qualifyStartedFrom(value: Record<string, unknown>, context: QualifyContext): unknown {
  const startedFrom = value.startedFrom
  if (!isRecord(startedFrom) || typeof startedFrom.projectId !== 'string') return value
  const written = typeof startedFrom.node === 'string' ? startedFrom.node : undefined
  // `node` is the owner's id for that computer: with `names`, as this computer names it (`null`: this one).
  const translated = written && context.names ? context.names.incoming(written) : written
  // `undefined`: a computer this one can't match keeps the id written there.
  const origin = translated === undefined ? written : translated
  if (!origin || origin === context.self || parseQualifiedId(startedFrom.projectId)) return value
  return { ...value, startedFrom: { ...startedFrom, projectId: qualifyId(origin, startedFrom.projectId) } }
}

/**
 * The sender of a message an agent on another computer sent (`AgentOrigin.from { node, thread, run, title }`) names that
 * computer's thread and run by its own ids. They are never rewritten: unchanged on every computer, so on the computer
 * named by `node` they are its own plain ids, and anywhere else `node` says whose they are. An agent origin from another
 * computer never carries `threadId` (a foreign id there would be qualified with the owner and name a thread that does not
 * exist), so the walk does not enter `from`.
 */
function isRemoteAgentFrom(parent: Record<string, unknown>, key: string, inner: unknown): boolean {
  return key === 'from' && parent.kind === 'agent' && isRecord(inner) && typeof inner.node === 'string'
}

/** Keys whose objects are threads or projects, so that their `id` is an id of one. */
const ID_OBJECT_KEYS: Readonly<Record<string, 'thread' | 'project'>> = {
  thread: 'thread',
  threads: 'thread',
  project: 'project',
  projects: 'project'
}

/**
 * `value` with the owner's ids qualified. `transcript`: `value` is (or holds) a thread's transcript, whose text also names
 * threads by their links (`TRANSCRIPT_RESULTS`).
 */
function walk(value: unknown, context: QualifyContext, depth: number, transcript = false): unknown {
  if (depth > 64) return value
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((item) => {
      const next = walk(item, context, depth + 1, transcript)
      if (next !== item) changed = true
      return next
    })
    return changed ? out : value
  }
  if (!isRecord(value)) return value
  let out: Record<string, unknown> | undefined
  const set = (key: string, next: unknown): void => {
    out ??= { ...value }
    out[key] = next
  }
  for (const [key, inner] of Object.entries(value)) {
    if (
      typeof inner === 'string' &&
      (ROUTED_THREAD_ID_KEYS.includes(key) || ROUTED_PROJECT_ID_KEYS.includes(key))
    ) {
      const next = incomingId(inner, context)
      if (next !== inner) set(key, next)
      continue
    }
    if (key === 'startedFrom') continue
    if (isRemoteAgentFrom(value, key, inner)) continue
    // A reference to a thread or project is identified `thread:<id>` / `project:<id>`.
    if (key === 'reference' && isRecord(inner) && typeof inner.id === 'string') {
      const found = /^(thread|project):(.+)$/.exec(inner.id)
      const named = found ? { ...inner, id: `${found[1]}:${incomingId(found[2], context)}` } : inner
      const next = walk(named, context, depth + 1, transcript)
      if (next !== inner) set(key, next)
      continue
    }
    // An object under `thread`, `threads`, `project` or `projects` is a thread or a project: its `id` is the id.
    if (ID_OBJECT_KEYS[key] && (isRecord(inner) || Array.isArray(inner))) {
      // A thread from a computer that runs an older Mousse carries its archive time as `settledAt`.
      const named = (item: unknown): unknown =>
        isRecord(item) && typeof item.id === 'string'
          ? { ...(ID_OBJECT_KEYS[key] === 'thread' ? withArchivedAt(item) : item), id: incomingId(item.id, context) }
          : item
      const next = walk(Array.isArray(inner) ? inner.map(named) : named(inner), context, depth + 1, transcript)
      if (next !== inner) set(key, next)
      continue
    }
    // A steer's words, and a reply's words beside an applet (`presentationParts`), come as `text`.
    if ((key === 'content' || (transcript && key === 'text')) && typeof inner === 'string') {
      const next = qualifyReferenceText(inner, context, transcript)
      if (next !== inner) set(key, next)
      continue
    }
    const next = walk(inner, context, depth + 1, transcript && !TOOL_KEYS.has(key))
    if (next !== inner) set(key, next)
  }
  const result = out ?? value
  return 'startedFrom' in result ? qualifyStartedFrom(result, context) : result
}

function rewritePaths(
  value: unknown,
  paths: RoutedIdPaths | undefined,
  context: QualifyContext
): unknown {
  let out = value
  // Only qualified here: the walk that follows translates an id that names a computer (`incomingId`), once.
  for (const path of paths?.threads ?? [])
    out = rewriteAt(out, path.split('.'), (id) => ensureQualified(context.node, id))
  for (const path of paths?.projects ?? [])
    out = rewriteAt(out, path.split('.'), (id) => ensureQualified(context.node, id))
  return out
}

/** A result of the routed `method`, with every thread and project of the owner named by a qualified id. */
export function qualifyRoutedResult(method: string, value: unknown, context: QualifyContext): unknown {
  let out = walk(rewritePaths(value, ROUTED_RESULT_ID_PATHS[method], context), context, 0, TRANSCRIPT_RESULTS.has(method))
  for (const path of RUN_TEXT_PATHS[method] ?? [])
    out = rewriteAt(out, path.split('.'), (text) => qualifyReferenceText(text, context, true))
  return out
}

/** An event of the owner (by its local name), qualified like a result. */
export function qualifyRoutedEvent(type: string, data: unknown, context: QualifyContext): unknown {
  return walk(rewritePaths(data, ROUTED_EVENT_ID_PATHS[type], context), context, 0, TRANSCRIPT_EVENTS.has(type))
}

/** The qualified ids a call names, unqualified, and the computers they belong to. */
export interface UnqualifiedParams {
  params: Record<string, unknown>
  /** Every computer a qualified id in the call names, once each. A call that names none stays here. */
  nodes: string[]
  /** Whether the call also names a thread or project of this computer (a plain id). */
  hasLocal: boolean
}

/** A key that holds an id or a list of ids (`threadId`, `orderedIds`, `sourceThreadId`...). */
const ID_KEY = /Ids?$/
/** A key that names a thread or a project, so a plain id there is one of this computer's. */
const THREAD_OR_PROJECT_KEY = /(Thread|Project)Ids?$|^(threadIds?|projectIds?)$/
/** Free text is never read for ids: a message that happens to hold one is only text. */
const TEXT_KEYS = new Set([
  'content',
  'text',
  'message',
  'title',
  'name',
  'query',
  'summary',
  'reason',
  'comment',
  'description',
  'body',
  'data',
  'answers',
  'state',
  'draftInput',
  'feedback'
])
const MAX_DEPTH = 6

/**
 * Splits the ids a call names into the computer each belongs to and the id there. An id is found in any
 * field whose name ends in `Id` or `Ids`, at any depth and inside arrays, so a qualified id cannot slip
 * past routing (or the refusal of a connection that may not route) by being somewhere unexpected. A
 * call that names ids of more than one computer, or of one computer and this one, is refused.
 */
export function unqualifyRoutedParams(params: Record<string, unknown>): UnqualifiedParams {
  const nodes = new Set<string>()
  let hasLocal = false
  const visit = (value: unknown, key: string, depth: number): unknown => {
    if (depth > MAX_DEPTH) return value
    if (typeof value === 'string') {
      if (!ID_KEY.test(key)) return value
      const parsed = parseQualifiedId(value)
      if (parsed) {
        nodes.add(parsed.node)
        return parsed.id
      }
      if (THREAD_OR_PROJECT_KEY.test(key) && value) hasLocal = true
      return value
    }
    if (Array.isArray(value)) return value.length > 10_000 ? value : value.map((item) => visit(item, key, depth + 1))
    if (!isRecord(value)) return value
    const out: Record<string, unknown> = {}
    for (const [name, inner] of Object.entries(value)) out[name] = TEXT_KEYS.has(name) ? inner : visit(inner, name, depth + 1)
    return out
  }
  const out = visit(params, '', 0) as Record<string, unknown>
  return { params: out, nodes: [...nodes], hasLocal }
}
