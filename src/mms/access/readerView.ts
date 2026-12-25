import {
  READER_APPLET_MIME,
  type Person,
  type ReaderApplet,
  type ReaderAttachment,
  type ReaderLists,
  type ReaderMessage,
  type ReaderMessages,
  type ReaderProject,
  type ReaderRun,
  type ReaderSearchResult,
  type ReaderTask,
  type ReaderThread,
  type ReaderThreadState
} from '../../shared/accessByPerson'
import { agentMessageWords, isPersonsReviewQuestion } from '../../shared/agentMessageWords'
import { redactAppletFences, type AppletReference } from '../../shared/applets'
import { appendedAttachedFilesMarker, replaceAttachedFilesMarkers, type AttachedFileEntry } from '../../shared/attachedFilesMarker'
import { showChatOnly } from '../../shared/chatOnly'
import { extractChatReferences } from '../../shared/chatReferences'
import { NetError } from '../../shared/net'
import { isSideChatThread, isSubagentThread } from '../../shared/threadLineage'
import type { ChatMessage, Thread } from '../../shared/types'
import { remoteFileType } from '../bridge/remote/botFiles'
import { MmsRemoteBackend } from '../bridge/remote/MmsBackend'
import { personSees } from '../data/localOnlyThreads'
import type { MmsProfileServices } from '../MmsProfileServices'
import { AGENT_MESSAGE_PREFIX, BOT_MESSAGE_PREFIX } from '../run/mcp/appTools/agentMessage'
import { maskedCopy, type SecretMasker } from '../secrets/secretMasking'

/**
 * What somebody who may only read gets (`docs/plans/access-by-person.md`, "What a reader gets"). Each answer is written
 * out field by field from the record, never copied and cut down, so a field added to a record later stays here.
 */

export type ReaderServices = Pick<
  MmsProfileServices,
  'projects' | 'threads' | 'orchestrator' | 'threadRuntimes' | 'runEngine' | 'applets' | 'secretVault'
>

/** Transcripts one search reads when the index can't answer, as for any other computer. */
const SEARCH_MESSAGE_THREADS = 100
const SNIPPET_AROUND = 40
const atMost = (limit = 50): number => Math.max(1, Math.min(limit, 200))

/** Where an attachment is read: the call that reads it here, or an applet, whole. */
export type ReaderAttachmentSource =
  | { method: 'thread.messageImage'; params: { threadId: string; messageId: string; index: number } }
  | { method: 'thread.attachedFile'; params: { threadId: string; path: string } }
  | { method: 'thread.handedFile'; params: { threadId: string; messageId: string; fileId: string } }
  | { applet: ReaderApplet }

/**
 * The record of an answer to a question or approval, which has the command it was for in it. A dismissal has no mark of
 * its own, nor has an answer kept before `questionAnswers` was.
 */
const isAnswerRecord = ({ role, content, questionAnswers }: ChatMessage): boolean =>
  role === 'user' && (!!questionAnswers || /^\s*(?:Dismissed question: |Q: [^]*\nA: )/.test(content))

/**
 * Whether the row is something a person typed or the agent answered. What Mousse notes on its own names other threads and
 * bots. A reply counts once it is finished, piece by piece: half a secret can't be told from other text.
 */
function isReadersMessage(message: ChatMessage): boolean {
  if (message.role !== 'user' && message.role !== 'assistant') return false
  if (message.kind !== undefined && message.kind !== 'message' && message.kind !== 'plan_card') return false
  // Another agent's or a bot's, by who sent it, and by its first words where it was kept before that was.
  if (message.origin && !isPersonsReviewQuestion(message.content, message.origin)) return false
  if (message.role === 'user' && [AGENT_MESSAGE_PREFIX, BOT_MESSAGE_PREFIX].some((prefix) => message.content.trimStart().startsWith(prefix))) return false
  return !(
    message.streaming ||
    message.hidden ||
    message.error ||
    message.subagentNotice ||
    message.backgroundNotice ||
    message.settleNotice ||
    message.launchedThread ||
    message.secretShare ||
    message.ownerRelay ||
    isAnswerRecord(message)
  )
}

/**
 * A person's words and the files they attached, without what the composer wrote around them. Its own list of files goes
 * first, last in the text but for the voice messages: a code block left open above would hide it as part of the block.
 */
function promptOf(message: ChatMessage): { text: string; files: AttachedFileEntry[] } {
  const words = extractChatReferences(agentMessageWords(message.content, message.origin))
    .text.replace(/\[Selected browser element\][\s\S]*?(\[\/Selected browser element\]|$)/g, '')
    .trimEnd()
  const voice = /(?:^|\n\n)\[Voice message \([^\n]*\]$/.exec(words)?.[0] ?? ''
  const typed = words.slice(0, words.length - voice.length)
  const own = appendedAttachedFilesMarker(typed)
  const files: AttachedFileEntry[] = []
  const text = replaceAttachedFilesMarkers(own ? own.text : typed, (entries) => {
    files.push(...entries)
    return ''
  })
  return { text: (text + voice).replace(/^\[Image attachment\]/, '').trim(), files: [...files, ...(own?.entries ?? [])] }
}

const appletsOf = (message: ChatMessage): AppletReference[] =>
  message.role !== 'assistant' || message.incomplete
    ? []
    : (message.presentationParts ?? []).flatMap((part) => (part.type === 'applet' ? [part.reference] : []))

const fileName = (path: string): string => path.split(/[\\/]/).pop() || 'file'

function attachmentsOf(threadId: string, message: ChatMessage): Array<ReaderAttachment & { source: ReaderAttachmentSource | AppletReference }> {
  const messageId = message.id
  const files = message.role === 'user' ? promptOf(message).files : []
  return [
    ...(message.images ?? []).map((image, index) => ({
      id: `image:${index}`,
      name: fileName(image.name),
      mime: image.mimeType,
      size: image.data ? Buffer.byteLength(image.data, 'base64') : 0,
      source: { method: 'thread.messageImage' as const, params: { threadId, messageId, index } }
    })),
    ...files.flatMap((file, index) => file.path === undefined ? [] : [{
      id: `file:${index}`,
      name: fileName(file.name),
      mime: remoteFileType(file.name).mime,
      size: 0,
      source: { method: 'thread.attachedFile' as const, params: { threadId, path: file.path } }
    }]),
    ...(message.handedFiles ?? []).map((file) => ({
      id: file.id,
      name: fileName(file.name),
      mime: remoteFileType(file.path).mime,
      size: file.size,
      source: { method: 'thread.handedFile' as const, params: { threadId, messageId, fileId: file.id } }
    })),
    ...appletsOf(message).map((applet) => ({
      id: `applet:${applet.appletId}:${applet.revisionId}`,
      name: applet.title,
      mime: READER_APPLET_MIME,
      size: 0,
      source: applet
    }))
  ]
}

/**
 * The message as a reader gets it, its secrets hidden by `mask`; undefined for one that isn't theirs to read, or that
 * says nothing.
 */
export function readerMessage(threadId: string, message: ChatMessage, mask: SecretMasker): ReaderMessage | undefined {
  if (!isReadersMessage(message)) return undefined
  const content = mask(message.role === 'user' ? promptOf(message).text : showChatOnly(redactAppletFences(message.content)))
  const attachments = attachmentsOf(threadId, message).map(({ id, name, mime, size }): ReaderAttachment => ({ id, name: mask(name), mime, size }))
  if (!content && !attachments.length) return undefined
  return {
    id: message.id,
    role: message.role,
    content,
    timestamp: message.timestamp,
    ...(attachments.length ? { attachments } : {})
  }
}

/** The words of `query`, as the search reads them. */
const wordsOf = (query: string): string[] => [...new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 12)

function snippetOf(content: string, words: readonly string[]): string | undefined {
  const lower = content.toLowerCase()
  const found = words.map((word) => lower.indexOf(word)).filter((at) => at >= 0)
  if (!found.length) return undefined
  const at = Math.min(...found)
  const start = Math.max(0, at - SNIPPET_AROUND)
  const end = Math.min(content.length, at + 2 * SNIPPET_AROUND)
  return `${start ? '…' : ''}${content.slice(start, end).replace(/\s+/g, ' ').trim()}${end < content.length ? '…' : ''}`
}

/**
 * Everything a reader may ask for, one method each. `who` says who reads. It is asked again after everything that takes
 * time, so nobody is given what they may no longer read. A thread that isn't theirs to see is refused as one that isn't
 * there.
 */
export class ReaderView {
  constructor(
    private readonly services: ReaderServices,
    private readonly who: () => Person,
    private readonly backend = new MmsRemoteBackend(services as MmsProfileServices)
  ) {}

  /** Throws unless who reads may see the thread now. */
  check(threadId: string): void {
    const row = this.services.threads.getThread(threadId)
    if (!row || !personSees(this.services.threads).sees(this.who(), threadId, row)) throw new NetError('stream_unknown', 'Thread not found.')
  }

  /**
   * Hides every secret of the profile, and with `threadId` those of the thread, also one its running turn may show the
   * owner. Only for what was written out for a reader. Throws when the secrets can't be read.
   */
  masker(threadId?: string): SecretMasker {
    const { secretVault } = this.services
    const all = secretVault.strictMasker(threadId ? [threadId] : [])
    const own = threadId ? secretVault.maskerFor(threadId) : undefined
    return (text) => {
      const masked = all ? all(text) : text
      return own ? own(masked) : masked
    }
  }

  projects(): ReaderProject[] {
    const { level, projects } = this.who()
    if (level === 'off') return []
    const mask = this.masker()
    const seen = this.services.projects.listProjects().filter(({ id }) => projects === null || projects.includes(id))
    return seen.map(({ id, name }, order) => ({ id, name: mask(name), order }))
  }

  /**
   * The threads a reader's list has, or those of `ids` alone: started ones that aren't archived, without those below
   * another, which `ReaderThread` couldn't mark as such. The rest is found by search, by id and through `subagents`.
   */
  threads(ids?: ReadonlySet<string>): ReaderThread[] {
    const listed = (row: Thread): boolean =>
      (!ids || ids.has(row.id)) && !row.archivedAt && !!row.startedAt && !isSubagentThread(row) && !isSideChatThread(row)
    return this.written(this.services.threads.listAllThreads().filter(listed))
  }

  thread(threadId: string): ReaderThread {
    this.check(threadId)
    return this.written([this.services.threads.getThread(threadId)!])[0]!
  }

  /** Reads ahead what `threadState` needs, off the event loop. */
  async warm(threadId: string): Promise<void> {
    this.check(threadId)
    await this.backend.warm(threadId, { newestOnly: true })
  }

  /** The thread and its newest messages. */
  threadState(threadId: string): ReaderThreadState {
    const thread = this.thread(threadId)
    return { kind: 'reader', thread, ...this.page(threadId, this.backend.snapshot(threadId, { newestOnly: true })) }
  }

  /** The messages before `before`. A page may be empty and still have `earlier`: what it held isn't a reader's. */
  async messages(threadId: string, before: string, limit?: number): Promise<ReaderMessages> {
    this.check(threadId)
    const page = await this.backend.messagesBefore(threadId, before, atMost(limit))
    this.check(threadId)
    return this.page(threadId, page)
  }

  /** All that is said in the thread, oldest first. A message's place counts only what a reader gets, so none tells of another. */
  async transcript(threadId: string): Promise<readonly ReaderMessage[]> {
    this.check(threadId)
    const { orchestrator, threads } = this.services
    if (!orchestrator.hasSession(threadId)) await threads.warmThread(threadId)
    this.check(threadId)
    return this.page(threadId, { messages: orchestrator.visibleMessagesWithoutLoading(threadId) }).messages
  }

  /** Where one attachment of a message is read. Only what the message was shown with. */
  async attachment(threadId: string, messageId: string, attachmentId: string): Promise<ReaderAttachmentSource> {
    this.check(threadId)
    const message = await this.message(threadId, messageId)
    this.check(threadId)
    const found = message && isReadersMessage(message) && attachmentsOf(threadId, message).find(({ id }) => id === attachmentId)
    if (!found) throw new NetError('stream_unknown', 'That attachment is not in this thread.')
    if (!('appletId' in found.source)) return found.source
    const { title, description, html, css, js, data } = this.services.applets.load(threadId, found.source.appletId, found.source.revisionId).source
    return { applet: maskedCopy({ title, description, html, css, js, ...(data !== undefined ? { data } : {}) }, this.masker(threadId)) }
  }

  async search(query: string, limit?: number): Promise<ReaderSearchResult[]> {
    const { threads } = this.services
    const { sees } = personSees(threads)
    const hits = await threads.searchThreadsAsync(query, atMost(limit), {
      hideSubagents: true,
      includeArchived: true,
      allow: (thread) => sees(this.who(), thread.id, thread),
      maxMessageThreads: SEARCH_MESSAGE_THREADS
    })
    const found: Array<{ hit: (typeof hits)[number]; message?: ChatMessage }> = []
    for (const hit of hits) found.push({ hit, message: hit.messageId === undefined ? undefined : await this.message(hit.threadId, hit.messageId) })
    const words = wordsOf(query)
    const names = new Map(this.projects().map(({ id, name }) => [id, name]))
    const rows = new Map(this.written(found.flatMap(({ hit }) => threads.getThread(hit.threadId) ?? [])).map((row) => [row.id, row]))
    return found.flatMap(({ hit, message }): ReaderSearchResult[] => {
      const thread = rows.get(hit.threadId)
      const shown = thread && message && readerMessage(thread.id, message, this.masker(thread.id))
      if (!thread || (hit.messageId !== undefined && !shown)) return []
      // The search reads more than a reader gets: the bot that started a thread, paths, another thread's title in a
      // message, a secret. A hit counts only if what the reader gets says it.
      const said = [thread.name, thread.projectId ? names.get(thread.projectId) : undefined, shown?.content].join('\n').toLowerCase()
      const snippet = shown && snippetOf(shown.content, words)
      if (!words.every((word) => said.includes(word)) || (shown && !snippet)) return []
      return [{
        threadId: thread.id,
        threadName: thread.name,
        ...(thread.projectId !== undefined ? { projectId: thread.projectId } : {}),
        matchType: hit.matchType,
        ...(shown && snippet ? { messageId: shown.id, snippet } : {})
      }]
    })
  }

  /** The thread's runs that have started, newest first. */
  runs(threadId: string, limit?: number): ReaderRun[] {
    this.check(threadId)
    return this.services.runEngine
      .listRuns(threadId)
      .flatMap(({ runId: id, status, requestedAt, startedAt, completedAt }) => (startedAt ? [{ id, status, requestedAt, startedAt, completedAt }] : []))
      .slice(0, atMost(limit))
  }

  /** The threads right below this one. Each opens like any other. */
  subagents(threadId: string): ReaderThread[] {
    this.check(threadId)
    return this.written(this.services.threads.listAllThreads().filter((row) => isSubagentThread(row) && row.lineage!.parentThreadId === threadId))
  }

  tasks(threadId: string): ReaderTask[] {
    this.check(threadId)
    const mask = this.masker(threadId)
    return this.services.threadRuntimes
      .listTasks(threadId)
      .map(({ id, description, status, createdAt }) => ({ id, description: mask(description), status, createdAt }))
  }

  /** Those of `rows` who reads may see, as they get them. */
  private written(rows: readonly Thread[]): ReaderThread[] {
    const { sees, projectOf } = personSees(this.services.threads)
    const person = this.who()
    const mask = this.masker()
    return rows.filter((row) => sees(person, row.id, row)).map((row) => {
      const projectId = projectOf(row.id, row)
      return {
        id: row.id,
        name: mask(row.name),
        ...(projectId ? { projectId } : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        // A turn runs. `waiting` goes on after one: for a moment, or as long as a background job takes.
        working: this.services.threadRuntimes.knownActivity(row.id) === 'processing'
      }
    })
  }

  private page(threadId: string, page: unknown): ReaderMessages {
    const { messages, earlier } = page as { messages: ChatMessage[]; earlier?: { before: string } }
    const mask = this.masker(threadId)
    return {
      messages: messages.flatMap((message) => readerMessage(threadId, message, mask) ?? []),
      ...(earlier ? { earlier: { before: earlier.before } } : {})
    }
  }

  /** One message, without loading the thread. */
  private async message(threadId: string, messageId: string): Promise<ChatMessage | undefined> {
    const { orchestrator, threads } = this.services
    if (orchestrator.hasSession(threadId)) return orchestrator.getMessages(threadId).find(({ id }) => id === messageId)
    return threads.readMessage(threadId, messageId).catch(() => undefined)
  }
}
