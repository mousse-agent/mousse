/**
 * Which fields of a routed call, result or event hold the id of a thread or project of the computer
 * that runs the thread, and how the router rewrites them.
 *
 * On the computer that asks, a thread of another computer is named `<nodeId>:<threadId>` (see
 * `threadRef.ts`). Everything the owner sends back names its threads and projects by their own ids, so
 * the router qualifies them before anything reaches a window, and unqualifies them in what a window
 * sends. The lists below are the whole rule: an id field that is not named here comes through as the
 * owner wrote it. Which fields those are is declared, not listed here: a routed row's result on its row
 * (`RoutedRow.refs`), an event in `ROUTED_EVENT_REFS`, and the fields found by name in `ROUTED_KEY_RULE`
 * (`refDeclarations.ts`). `tests/net/bridge/routed/ids.test.ts` walks real results and events and fails when
 * an owner id is left unqualified.
 */
import { ensureQualified, parseQualifiedId, qualifyId } from '../threadRef'
import { BOT_TAG } from '../botLink'
import { parseRef } from '../ref'
import { ROUTED_METHODS } from './routed'
import {
  ROUTED_EVENT_REFS,
  ROUTED_KEY_RULE,
  ROUTED_OTHER_RESULT_REFS,
  type EventRefs,
  type MethodRefs,
  type RefPaths,
  type QualifiedEventType
} from './refDeclarations'

/** Fields that hold a thread id, wherever they are in a result or an event (`ROUTED_KEY_RULE`). */
export const ROUTED_THREAD_ID_KEYS: readonly string[] = ROUTED_KEY_RULE.threads

/** Fields that hold a project id, wherever they are in a result or an event (`ROUTED_KEY_RULE`). */
export const ROUTED_PROJECT_ID_KEYS: readonly string[] = ROUTED_KEY_RULE.projects

/** Params of a call that name a thread or project, which the router rewrites to the owner's own ids. */
export const ROUTED_PARAM_THREAD_KEYS: readonly string[] = ROUTED_KEY_RULE.params.threads
export const ROUTED_PARAM_PROJECT_KEYS: readonly string[] = ROUTED_KEY_RULE.params.projects

/** Where a reference to a thread or project hides in a value that is not an id field: a message's text. */
const REFERENCE_BLOCK = /(\[Mousse references data=")([^"]+)("\])/g
const REFERENCE_LINES = /^(\s*(?:Thread|Project) ID: )(\S+)/gm
/** A thread's link in text (`threadLink.ts`): `mousse://thread/<id>`, or `<node>:<id>` for a thread of another computer. */
const THREAD_LINKS = /(mousse:\/\/thread\/)([A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?)/gi
/** Whether text holds a thread's link at all, read without copying it (every streamed message passes here). */
const HAS_THREAD_LINK = /mousse:\/\/thread\//i

/** The parts of a transcript message that hold what a tool read or wrote, not what anyone wrote to a person. */
const TOOL_KEYS: ReadonlySet<string> = new Set(ROUTED_KEY_RULE.transcriptSkips)

export interface QualifyContext {
  /** The computer that runs the thread. */
  node: string
  /** This computer, whose own project ids stay as they are. */
  self?: string
  /**
   * What text sent to `node` calls this computer's thread `threadId`, in a form that opens there (`outgoingThreadId`);
   * undefined when no thread here has that id. Without it, any plain id is taken for a thread here and named with `self`.
   */
  threadHere?(threadId: string): string | undefined
  /**
   * What this computer calls the computer with a public id (`cmp_…`): `here` for itself, its own pairing for one it is
   * paired with, null for one it is not; undefined when it can't tell.
   */
  placeOf?(computer: string): string | null | undefined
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
  if (parsed) return parsed.node === context.self ? parsed.id : id
  return parseRef(id) ? id : qualifyId(context.node, id)
}

/** The id a reference carries to the owner: its own ids are plain, and this computer's name it. */
function outgoingReferenceId(id: string, context: QualifyContext, kind: 'thread' | 'project'): string {
  const parsed = parseQualifiedId(id)
  if (parsed) return parsed.node === context.node ? parsed.id : id
  if (parseRef(id)) return id
  return (kind === 'thread' ? context.threadHere?.(id) : undefined) ?? (context.self ? qualifyId(context.self, id) : id)
}

/** What text sent to the owner calls this computer's thread `threadId`; undefined when it can't be named there. */
export function outgoingThreadName(threadId: string, context: QualifyContext): string | undefined {
  if (context.threadHere) return context.threadHere(threadId)
  return context.self ? qualifyId(context.self, threadId) : undefined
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

function mapReferenceText(
  content: string,
  map: (id: string, kind: 'thread' | 'project') => string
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
          for (const [key, kind] of [['threadId', 'thread'], ['projectId', 'project']] as const)
            if (typeof copy[key] === 'string') copy[key] = map(copy[key] as string, kind)
          return copy
        })
        return `${open}${encodeURIComponent(JSON.stringify(rewritten))}${close}`
      } catch {
        return whole
      }
    })
    .replace(REFERENCE_LINES, (_line, prefix: string, id: string) => `${prefix}${map(id, /thread/i.test(prefix) ? 'thread' : 'project')}`)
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
function qualifyBotTags(content: string, writer: string): string {
  if (!content.includes('mousse://bot/')) return content
  return content.replace(BOT_TAG, (whole, _name: string, id: string) => {
    if (parseQualifiedId(id)) return whole
    const at = whole.lastIndexOf(`mousse://bot/${id}`)
    return `${whole.slice(0, at)}mousse://bot/${qualifyId(writer, id)}${whole.slice(at + 'mousse://bot/'.length + id.length)}`
  })
}

/**
 * Text the owner sent: its references, and with `links` its thread links and bot tags too, named the way this computer
 * names them.
 */
function qualifyReferenceText(content: string, context: QualifyContext, links: boolean): string {
  const named = mapReferenceText(content, (id) => incomingReferenceId(id, context))
  return links ? qualifyBotTags(mapThreadLinks(named, (id) => linkId(id, context.node)), context.node) : named
}

/**
 * Text a bot of another computer wrote (`botIds.ts`): its plain thread links named with that computer (`writer`), as in a
 * transcript, so a link to a thread the bot started opens that thread here. A link that names its computer keeps it.
 */
export function qualifyThreadLinks(content: string, writer: string): string {
  return mapThreadLinks(content, (id) => linkId(id, writer))
}

/**
 * A message this computer sends to the owner, with the thread and project references it carries named the way the owner
 * names them, and its plain links to threads here named so that they open there (`outgoingThreadName`; a link that names
 * a computer, or no thread here, stays as written).
 * Without it a reference to a thread of this computer would come back qualified with the owner's node, pointing at a
 * thread that is not there, and the owner's agent would take it for one of its own.
 */
export function outgoingMessageText(content: string, context: QualifyContext): string {
  return mapThreadLinks(mapReferenceText(content, (id, kind) => outgoingReferenceId(id, context, kind)), (id) =>
    parseQualifiedId(id) ? id : outgoingThreadName(id, context) ?? id)
}

/**
 * A further computer the owner names (`RefPaths.computers`), as this computer names it. The owner's `node` and `ref` hold
 * its private pairing id for that computer, which means nothing here; `computer`, the public id, says which one it is.
 * `local`: it is this computer, and `ref` a thread's own id here. `unpaired`: this computer has no way to it, so no `ref`.
 */
function computerHere(value: unknown, context: QualifyContext): unknown {
  if (!isRecord(value) || typeof value.node !== 'string') return value
  const { ref, ...rest } = value
  const thread = typeof ref === 'string' ? parseQualifiedId(ref) : undefined
  const place = typeof value.computer === 'string' ? context.placeOf?.(value.computer) : undefined
  // Without a public id (older networking) every computer names this one by the same node.
  if (place === 'here' || (context.self && (value.node === context.self || thread?.node === context.self)))
    return { ...value, ...(thread ? { ref: thread.id } : {}), local: true }
  if (place === undefined) return value
  if (place === null) return { ...rest, unpaired: true }
  return { ...value, node: place, ...(thread ? { ref: qualifyId(place, thread.id) } : {}) }
}

/** The value at `path`, rewritten in place of a copy; every other part is shared with `value`. */
function rewriteAt(
  value: unknown,
  path: readonly string[],
  rewrite: (id: string) => string
): unknown {
  return replaceAt(value, path, (found) => (typeof found === 'string' ? rewrite(found) : found), rewrite)
}

function replaceAt(
  value: unknown,
  path: readonly string[],
  replace: (found: unknown) => unknown,
  rewrite: (id: string) => string = (id) => id
): unknown {
  if (!path.length) return replace(value)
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
    return { ...value, [key]: inner.map((item) => replaceAt(item, rest, replace, rewrite)) }
  }
  const next = replaceAt(inner, rest, replace, rewrite)
  return next === inner ? value : { ...value, [key]: next }
}

/**
 * The computer that started a thread or last sent in it (`startedFrom`, `sentFrom`), or whose agent sent a message
 * (`AgentOrigin.from`), as this computer names it: the owner's `node` is its private pairing id for that computer, and
 * `computer`, the public id, says which one it is, so what came from here is known as this computer's. The project it
 * names is that computer's, not the owner's: it is qualified with that computer, and left alone when it is this one.
 */
function qualifyFrom(from: unknown, context: QualifyContext): unknown {
  if (!isRecord(from) || typeof from.node !== 'string') return from
  const place = typeof from.computer === 'string' ? context.placeOf?.(from.computer) : undefined
  const node = (place === 'here' ? context.self : place) ?? from.node
  const projectId = typeof from.projectId === 'string' && node !== context.self ? ensureQualified(node, from.projectId) : from.projectId
  if (node === from.node && projectId === from.projectId) return from
  return { ...from, node, ...(projectId === undefined ? {} : { projectId }) }
}

/**
 * The sender of a message an agent on another computer sent (`AgentOrigin.from { node, thread, run, title }`) names that
 * computer's thread and run by its own ids. They are never rewritten: unchanged on every computer, so on the computer
 * named by `node` they are its own plain ids, and anywhere else `node` says whose they are (`qualifyFrom`). An agent
 * origin from another computer never carries `threadId` (a foreign id there would be qualified with the owner and name a
 * thread that does not exist), so the walk does not enter `from`.
 */
function isRemoteAgentFrom(parent: Record<string, unknown>, key: string, inner: unknown): boolean {
  return key === ROUTED_KEY_RULE.pointers.agentFrom && parent.kind === 'agent' && isRecord(inner) && typeof inner.node === 'string'
}

/** The fields of a thread that `qualifyFrom` names. */
const FROM_KEYS: readonly string[] = [ROUTED_KEY_RULE.pointers.startedFrom, ROUTED_KEY_RULE.pointers.sentFrom]

/** Keys whose objects are threads or projects, so that their `id` is an id of one. */
const ID_OBJECT_KEYS = ROUTED_KEY_RULE.objects

/**
 * `value` with the owner's ids qualified. `transcript`: `value` is (or holds) a thread's transcript, whose text also names
 * threads by their links (`RefPaths.transcript`).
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
      const next = ensureQualified(context.node, inner)
      if (next !== inner) set(key, next)
      continue
    }
    if (FROM_KEYS.includes(key) || isRemoteAgentFrom(value, key, inner)) {
      const next = qualifyFrom(inner, context)
      if (next !== inner) set(key, next)
      continue
    }
    // A reference to a thread or project is identified `thread:<id>` / `project:<id>`.
    if (key === ROUTED_KEY_RULE.reference && isRecord(inner) && typeof inner.id === 'string') {
      const found = /^(thread|project):(.+)$/.exec(inner.id)
      const renamed = found ? { ...inner, id: `${found[1]}:${ensureQualified(context.node, found[2])}` } : inner
      const next = walk(renamed, context, depth + 1, transcript)
      if (next !== inner) set(key, next)
      continue
    }
    // An object under `thread`, `threads`, `project` or `projects` is a thread or a project: its `id` is the id.
    if (ID_OBJECT_KEYS[key] && (isRecord(inner) || Array.isArray(inner))) {
      const named = (item: unknown): unknown =>
        isRecord(item) && typeof item.id === 'string'
          ? { ...item, id: ensureQualified(context.node, item.id) }
          : item
      const next = walk(Array.isArray(inner) ? inner.map(named) : named(inner), context, depth + 1, transcript)
      if (next !== inner) set(key, next)
      continue
    }
    // A steer's words, and a reply's words beside an applet (`presentationParts`), come as `text`.
    if ((key === ROUTED_KEY_RULE.text || (transcript && key === ROUTED_KEY_RULE.transcriptText)) && typeof inner === 'string') {
      const next = qualifyReferenceText(inner, context, transcript)
      if (next !== inner) set(key, next)
      continue
    }
    const next = walk(inner, context, depth + 1, transcript && !TOOL_KEYS.has(key))
    if (next !== inner) set(key, next)
  }
  return out ?? value
}

function rewritePaths(value: unknown, paths: RefPaths | undefined, context: QualifyContext): unknown {
  let out = value
  for (const path of paths?.threads ?? [])
    out = rewriteAt(out, path.split('.'), (id) => ensureQualified(context.node, id))
  for (const path of paths?.projects ?? [])
    out = rewriteAt(out, path.split('.'), (id) => ensureQualified(context.node, id))
  for (const path of paths?.computers ?? []) out = replaceAt(out, path.split('.'), (found) => computerHere(found, context))
  return out
}

/** A value whose reference fields are `paths`, and the fields of `ROUTED_KEY_RULE` when `keys` names it. */
function qualifyDeclared(value: unknown, keys: boolean, paths: RefPaths | undefined, context: QualifyContext): unknown {
  let out = rewritePaths(value, paths, context)
  if (keys) out = walk(out, context, 0, paths?.transcript === true)
  for (const path of paths?.text ?? [])
    out = rewriteAt(out, path.split('.'), (text) => qualifyReferenceText(text, context, true))
  return out
}

/** What the result of `method` declares: its routed row's `refs`, or the declaration of a result that is not a row's. */
function resultRefs(method: string): MethodRefs | undefined {
  if (Object.hasOwn(ROUTED_METHODS, method)) return ROUTED_METHODS[method].refs
  return Object.hasOwn(ROUTED_OTHER_RESULT_REFS, method)
    ? ROUTED_OTHER_RESULT_REFS[method as keyof typeof ROUTED_OTHER_RESULT_REFS]
    : undefined
}

/**
 * A result of the routed `method`, with every thread and project of the owner named by a qualified id. A result with no
 * declaration is read by the key rule alone.
 */
export function qualifyRoutedResult(method: string, value: unknown, context: QualifyContext): unknown {
  const refs = resultRefs(method)
  if (refs === 'none') return value
  return qualifyDeclared(value, !refs || refs.keys === 'routed', refs?.result, context)
}

/** An event of the owner (by its local name), qualified like a result. */
export function qualifyRoutedEvent(type: QualifiedEventType, data: unknown, context: QualifyContext): unknown {
  const refs = ROUTED_EVENT_REFS[type] as EventRefs
  if (refs === 'none') return data
  return qualifyDeclared(data, refs.keys === 'routed', refs, context)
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
const ID_KEY = ROUTED_KEY_RULE.params.idKey
/** A key that names a thread or a project, so a plain id there is one of this computer's. */
const THREAD_OR_PROJECT_KEY = ROUTED_KEY_RULE.params.localKey
/** Free text is never read for ids: a message that happens to hold one is only text. */
const TEXT_KEYS: ReadonlySet<string> = new Set(ROUTED_KEY_RULE.params.plain)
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
