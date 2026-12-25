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
import { agentMessageWords } from '../../shared/agentMessageWords'
import { redactAppletFences, type AppletReference } from '../../shared/applets'
import { attachedFilesIn, replaceAttachedFilesMarkers } from '../../shared/attachedFilesMarker'
import { showChatOnly } from '../../shared/chatOnly'
import { extractChatReferences } from '../../shared/chatReferences'
import { NetError } from '../../shared/net'
import { isSideChatThread, isSubagentThread } from '../../shared/threadLineage'
import { isThreadActivityActive, type ChatMessage, type Project, type Task, type Thread } from '../../shared/types'
import { remoteFileType } from '../bridge/remote/botFiles'
import { MmsRemoteBackend } from '../bridge/remote/MmsBackend'
import { personSees } from '../data/localOnlyThreads'
import type { MmsProfileServices } from '../MmsProfileServices'
import { AGENT_MESSAGE_PREFIX, BOT_MESSAGE_PREFIX } from '../run/mcp/appTools/agentMessage'
import type { RunRecord } from '../run/types'

/**
 * What somebody who may only read gets (`docs/plans/access-by-person.md`, "What a reader gets"). Each answer is written
 * out field by field from the record, never copied and cut down, so a field added to a record later stays here.
 */

export type ReaderServices = Pick<
  MmsProfileServices,
  'projects' | 'threads' | 'orchestrator' | 'threadRuntimes' | 'runEngine' | 'applets'
>

/** Transcripts one search reads when the index can't answer, as for any other computer. */
const SEARCH_MESSAGE_THREADS = 100
const SNIPPET_AROUND = 40
const PAGE_MESSAGES = 50
const PAGE_MESSAGES_MAX = 200

/** Where an attachment is read: the call that reads it here, or an applet, whole. */
export type ReaderAttachmentSource =
  | { method: 'thread.messageImage'; params: { threadId: string; messageId: string; index: number } }
  | { method: 'thread.attachedFile'; params: { threadId: string; path: string } }
  | { method: 'thread.handedFile'; params: { threadId: string; messageId: string; fileId: string } }
  | { applet: ReaderApplet }

export const readerProject = (project: Project, order: number): ReaderProject => ({ id: project.id, name: project.name, order })

/** Whether the row is something a person or the agent said. What Mousse notes on its own names other threads and bots. */
export function isReadersMessage(message: ChatMessage): boolean {
  if (message.role !== 'user' && message.role !== 'assistant') return false
  if (message.kind !== undefined && message.kind !== 'message' && message.kind !== 'plan_card') return false
  return !(
    message.hidden ||
    message.error ||
    message.subagentNotice ||
    message.backgroundNotice ||
    message.settleNotice ||
    message.launchedThread ||
    message.secretShare ||
    message.ownerRelay
  )
}

/** A person's or another agent's words, without what the composer and Mousse wrote around them; undefined when they can't be told apart. */
function promptText(message: ChatMessage): string | undefined {
  const words = agentMessageWords(message.content, message.origin)
  const start = words.trimStart()
  if (start.startsWith(AGENT_MESSAGE_PREFIX) || start.startsWith(BOT_MESSAGE_PREFIX)) return undefined
  const text = extractChatReferences(words).text.replace(
    /\[Selected browser element\][\s\S]*?(\[\/Selected browser element\]|$)/g,
    ''
  )
  return replaceAttachedFilesMarkers(text, () => '').replace(/^\[Image attachment\]/, '').trim()
}

const appletsOf = (message: ChatMessage): AppletReference[] =>
  message.role !== 'assistant' || message.streaming || message.incomplete
    ? []
    : (message.presentationParts ?? []).flatMap((part) => (part.type === 'applet' ? [part.reference] : []))

const fileName = (path: string): string => path.split(/[\\/]/).pop() || 'file'

function attachmentsOf(threadId: string, message: ChatMessage): Array<ReaderAttachment & { source: ReaderAttachmentSource | AppletReference }> {
  const messageId = message.id
  const files = message.role === 'user' ? attachedFilesIn(agentMessageWords(message.content, message.origin)) : []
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

/** The message as a reader gets it; undefined for one that isn't theirs to read, or that says nothing (yet). */
export function readerMessage(threadId: string, message: ChatMessage): ReaderMessage | undefined {
  if (!isReadersMessage(message)) return undefined
  const content =
    message.role === 'user' ? promptText(message) : showChatOnly(redactAppletFences(message.content), { live: message.streaming === true })
  if (content === undefined) return undefined
  const attachments = attachmentsOf(threadId, message).map(({ id, name, mime, size }): ReaderAttachment => ({ id, name, mime, size }))
  if (!content && !attachments.length) return undefined
  return {
    id: message.id,
    role: message.role,
    content,
    timestamp: message.timestamp,
    ...(attachments.length ? { attachments } : {})
  }
}

const readerRun = (run: RunRecord): ReaderRun => ({
  id: run.runId,
  status: run.status,
  requestedAt: run.requestedAt,
  startedAt: run.startedAt,
  completedAt: run.completedAt
})

const readerTask = (task: Task): ReaderTask => ({
  id: task.id,
  description: task.description,
  status: task.status,
  createdAt: task.createdAt
})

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
 * Everything a reader may ask for, one method each. The caller says who reads; a thread that isn't theirs to see is
 * refused as one that isn't there.
 */
export class ReaderView {
  constructor(
    private readonly services: ReaderServices,
    private readonly backend = new MmsRemoteBackend(services as MmsProfileServices)
  ) {}

  sees(person: Person, threadId: string): boolean {
    return personSees(this.services.threads).sees(person, threadId)
  }

  projects(person: Person): ReaderProject[] {
    const seen = person.level === 'off' ? [] : this.services.projects.listProjects()
    return seen.filter(({ id }) => person.projects === null || person.projects.includes(id)).map(readerProject)
  }

  /**
   * The threads a reader's list has: started ones that aren't archived, without those below another, which
   * `ReaderThread` couldn't mark as such. The rest is found by search, by id and through `subagents`.
   */
  threads(person: Person): ReaderThread[] {
    const { read } = this.reading(person)
    return this.services.threads.listAllThreads().flatMap((row) => (this.isListed(row) ? (read(row) ?? []) : []))
  }

  lists(person: Person): ReaderLists {
    return { kind: 'reader', projects: this.projects(person), threads: this.threads(person) }
  }

  /** The thread's row in a reader's list, if it has one. */
  listed(person: Person, row: Thread): ReaderThread | undefined {
    return this.isListed(row) ? this.reading(person).read(row) : undefined
  }

  thread(person: Person, threadId: string): ReaderThread {
    const row = this.services.threads.getThread(threadId)
    const thread = row && this.reading(person).read(row)
    if (!thread) throw new NetError('stream_unknown', 'Thread not found.')
    return thread
  }

  /** Reads ahead what `threadState` needs, off the event loop. */
  async warm(person: Person, threadId: string): Promise<void> {
    this.thread(person, threadId)
    await this.backend.warm(threadId, { newestOnly: true })
  }

  /** The thread and its newest messages. */
  threadState(person: Person, threadId: string): ReaderThreadState {
    const thread = this.thread(person, threadId)
    const newest = this.backend.snapshot(threadId, { newestOnly: true }) as Parameters<ReaderView['page']>[1]
    const { messages, earlier } = this.page(threadId, newest)
    return { kind: 'reader', thread, messages, ...(earlier ? { earlier } : {}) }
  }

  /** The messages before `before`. A page may be empty and still have `earlier`: what it held isn't a reader's. */
  async messages(person: Person, threadId: string, before: string, limit = PAGE_MESSAGES): Promise<ReaderMessages> {
    this.thread(person, threadId)
    const page = await this.backend.messagesBefore(threadId, before, Math.max(1, Math.min(limit, PAGE_MESSAGES_MAX)))
    // Asked again once it is read: what the person may see may have changed meanwhile.
    this.thread(person, threadId)
    return this.page(threadId, page as Parameters<ReaderView['page']>[1])
  }

  /** Where one attachment of a message is read. Only what the message was shown with. */
  async attachment(person: Person, threadId: string, messageId: string, attachmentId: string): Promise<ReaderAttachmentSource> {
    this.thread(person, threadId)
    const message = await this.message(threadId, messageId)
    this.thread(person, threadId)
    const found =
      message && readerMessage(threadId, message) && attachmentsOf(threadId, message).find(({ id }) => id === attachmentId)
    if (!found) throw new NetError('stream_unknown', 'That attachment is not in this thread.')
    if (!('appletId' in found.source)) return found.source
    const { title, description, html, css, js, data } = this.services.applets.load(threadId, found.source.appletId, found.source.revisionId).source
    return { applet: { title, description, html, css, js, ...(data !== undefined ? { data } : {}) } }
  }

  async search(person: Person, query: string, limit = PAGE_MESSAGES): Promise<ReaderSearchResult[]> {
    if (person.level === 'off') return []
    const words = wordsOf(query)
    const { sees } = personSees(this.services.threads)
    const hits = await this.services.threads.searchThreadsAsync(query, Math.max(1, Math.min(limit, PAGE_MESSAGES_MAX)), {
      hideSubagents: true,
      includeArchived: true,
      allow: (thread) => sees(person, thread.id, thread),
      maxMessageThreads: SEARCH_MESSAGE_THREADS
    })
    const names = new Map(this.projects(person).map(({ id, name }) => [id, name]))
    const results: ReaderSearchResult[] = []
    for (const hit of hits) {
      const message = hit.messageId === undefined ? undefined : await this.message(hit.threadId, hit.messageId)
      const shown = message && readerMessage(hit.threadId, message)
      if (hit.messageId !== undefined && !shown) continue
      // The search reads more than a reader gets: the bot that started a thread, paths, another thread's title in a
      // message. A hit counts only if what the reader gets says it.
      const said = [hit.threadName, hit.projectId ? names.get(hit.projectId) : undefined, shown?.content].join('\n').toLowerCase()
      const snippet = shown && snippetOf(shown.content, words)
      if (!words.every((word) => said.includes(word)) || (shown && !snippet)) continue
      // Asked again, once what takes time was read.
      const row = this.services.threads.getThread(hit.threadId)
      const thread = row && this.reading(person).read(row)
      if (!thread) continue
      results.push({
        threadId: thread.id,
        threadName: thread.name,
        ...(thread.projectId !== undefined ? { projectId: thread.projectId } : {}),
        matchType: hit.matchType,
        ...(shown && snippet ? { messageId: shown.id, snippet } : {})
      })
    }
    return results
  }

  /** The thread's runs, newest first. */
  runs(person: Person, threadId: string, limit = PAGE_MESSAGES): ReaderRun[] {
    this.thread(person, threadId)
    return this.services.runEngine.listRuns(threadId, { limit: Math.max(1, Math.min(limit, PAGE_MESSAGES_MAX)) }).map(readerRun)
  }

  /** The threads right below this one. Each opens like any other. */
  subagents(person: Person, threadId: string): ReaderThread[] {
    this.thread(person, threadId)
    const { read } = this.reading(person)
    return this.services.threads
      .listAllThreads()
      .flatMap((row) => (isSubagentThread(row) && row.lineage!.parentThreadId === threadId ? (read(row) ?? []) : []))
  }

  tasks(person: Person, threadId: string): ReaderTask[] {
    this.thread(person, threadId)
    return this.services.threadRuntimes.listTasks(threadId).map(readerTask)
  }

  /** Writes out the rows `person` sees. Made per request, as `personSees` is. */
  private reading(person: Person): { read(row: Thread): ReaderThread | undefined } {
    const { sees, projectOf } = personSees(this.services.threads)
    return {
      read: (row) => {
        if (!sees(person, row.id, row)) return undefined
        const projectId = projectOf(row.id, row)
        return {
          id: row.id,
          name: row.name,
          ...(projectId ? { projectId } : {}),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          working: isThreadActivityActive(this.services.threadRuntimes.knownActivity(row.id))
        }
      }
    }
  }

  private isListed(row: Thread): boolean {
    return !row.archivedAt && !!row.startedAt && !row.automationManager && !isSubagentThread(row) && !isSideChatThread(row)
  }

  private page(threadId: string, page: { messages: ChatMessage[]; earlier?: { before: string } }): ReaderMessages {
    return {
      messages: page.messages.flatMap((message) => readerMessage(threadId, message) ?? []),
      ...(page.earlier ? { earlier: { before: page.earlier.before } } : {})
    }
  }

  /** One message, its secrets masked as a loaded thread's are, without loading the thread. */
  private async message(threadId: string, messageId: string): Promise<ChatMessage | undefined> {
    const { orchestrator, threads } = this.services
    if (orchestrator.hasSession(threadId)) return orchestrator.getMessages(threadId).find(({ id }) => id === messageId)
    const message = await threads.readMessage(threadId, messageId).catch(() => undefined)
    if (message) orchestrator.maskThreadMessages(threadId, [message])
    return message
  }
}
