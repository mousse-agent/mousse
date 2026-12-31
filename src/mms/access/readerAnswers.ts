import { NetError } from '../../shared/net'
import { FILE_ASSET_PIECE_BYTES } from '../../shared/fileAssets'
import type { HandedFilePiece } from '../handedFiles/read'
import { agentMessagesPage } from '../protocol/agentMessagesPage'
import { DomainRpcError } from '../protocol/domainRegistry'
import type { ReadCall } from './reachable'
import type { ReaderAttachmentSource, ReaderView } from './readerView'

/** Runs one of this computer's own reads, as `ReaderAttachmentSource` names it. */
export type OwnRead = (method: string, params: Record<string, unknown>) => Promise<unknown>

const number = (value: unknown): number | undefined => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined)

/**
 * What a device that may only read is answered, for each call of `READS`: the same outer shape as the owner's answer, and
 * inside it only what `ReaderView` writes out.
 */
export async function readerAnswer(view: ReaderView, method: ReadCall, params: Record<string, unknown>, own?: OwnRead): Promise<unknown> {
  const text = (key: string): string => {
    const value = params[key]
    if (typeof value !== 'string' || !value || value.length > 512) throw new DomainRpcError('invalid_params', `${key} is a text of at most 512 characters.`)
    return value
  }
  const limit = number(params.limit)
  switch (method) {
    case 'projects.list':
      return { projects: view.projects() }
    case 'threads.list': {
      const threads = view.threads()
      return { threads: params.projectId === undefined ? threads : threads.filter(({ projectId }) => projectId === params.projectId) }
    }
    case 'threads.get':
      return { thread: view.thread(text('threadId')) }
    case 'threads.search':
      return { results: await view.search(text('query'), limit) }
    case 'thread.snapshot':
      // Asked beside the thread's live view, which carries the messages.
      if (params.transcript === false) return { kind: 'reader', thread: view.thread(text('threadId')), messages: [] }
      await view.warm(text('threadId'))
      return view.threadState(text('threadId'))
    case 'thread.messages':
      // An agent's `thread_read` pages by place instead.
      if (params.index !== undefined) return agentMessagesPage(await view.transcript(text('threadId')), params)
      return view.messages(text('threadId'), text('before'), limit)
    case 'thread.handedFile': {
      const threadId = text('threadId')
      const source = await view.attachment(threadId, text('messageId'), text('fileId'))
      if ('applet' in source) return source
      if (!own) throw new NetError('forbidden')
      const piece = await attachmentPiece(source, number(params.offset) ?? 0, Math.min(number(params.length) || FILE_ASSET_PIECE_BYTES, FILE_ASSET_PIECE_BYTES), own)
      // Reading takes time: the thread may not be shared any more.
      view.check(threadId)
      return piece
    }
    case 'runs.list':
      return { runs: view.runs(text('threadId'), limit) }
    case 'subagents.list':
      return { subagents: view.subagents(text('threadId')) }
    case 'tasks.list':
      return { tasks: view.tasks(text('threadId')), threadId: text('threadId') }
  }
}

/** One piece of an attachment, in the one form `thread.handedFile` answers in, whatever holds the file. */
async function attachmentPiece(source: Exclude<ReaderAttachmentSource, { applet: unknown }>, offset: number, length: number, own: OwnRead): Promise<Omit<HandedFilePiece, 'mtimeMs'> & { mtimeMs?: number }> {
  if (source.method === 'thread.handedFile') return (await own(source.method, { ...source.params, offset, length })) as HandedFilePiece
  if (source.method === 'thread.messageImage') {
    const image = (await own(source.method, source.params)) as { mimeType: string; data: string }
    const bytes = Buffer.from(image.data, 'base64')
    return { mimeType: image.mimeType, size: bytes.length, offset, data: bytes.subarray(offset, offset + length).toString('base64') }
  }
  const page = (await own(source.method, { ...source.params, offset })) as { mime: string; size: number; dataB64: string; mtimeMs?: number }
  return {
    mimeType: page.mime,
    size: page.size,
    ...(page.mtimeMs === undefined ? {} : { mtimeMs: page.mtimeMs }),
    offset,
    data: Buffer.from(page.dataB64, 'base64').subarray(0, length).toString('base64')
  }
}
