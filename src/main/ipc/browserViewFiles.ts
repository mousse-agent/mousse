import { open } from 'node:fs/promises'
import { basename } from 'node:path'
import { BOT_BROWSER_FILES_METHOD, type BotBrowserFilesApi } from '../../shared/bots/personal/browser'
import { BROWSER_VIEW_FILES_METHOD, type BrowserViewFilesApi } from '../../shared/browser/threadView'
import { MAX_WATCHED_BROWSER_FILES, MAX_WATCHED_BROWSER_FILES_BYTES, WATCHED_BROWSER_FILES_LIMIT_TEXT } from '../../shared/browser/watched'
import { THREAD_FILES_MAX, THREAD_FILES_MAX_BYTES, THREAD_FILE_TYPES, threadFileExtension } from '../../shared/bridge/threadFiles'
import { isQualifiedId } from '../../shared/threadRef'

/**
 * A page in a browser without a window asks for files while the person holds it (a bot's browser,
 * `bots:chooseBrowserFiles`, or a thread's, `browser:chooseViewFiles`): this computer's own open-file
 * dialog, opened here by the app (never by the page), names the site that asks and whether it takes one
 * file or several. Only what the person chooses there goes on: the paths go from here to the service on
 * the window's own connection (`bots.browser.files` or `browser.view.files`, methods the renderer's
 * request bridge does not offer), which checks them again and answers a one-time token. The renderer
 * gets the token alone and sends it as the hold's `files` input; it never names a path. At most
 * `MAX_WATCHED_BROWSER_FILES` files, `MAX_WATCHED_BROWSER_FILES_BYTES` in all; over that, a plain
 * refusal. Nothing chosen is logged.
 *
 * A thread of another computer (a qualified `threadId`) runs its browser there, where this computer's paths mean
 * nothing: the files' names and bytes go instead, as a message's files go there (staged when large), with the same
 * limits (`THREAD_FILES_MAX` files, `THREAD_FILES_MAX_BYTES` in all) and types (no programs, no SVG). That computer
 * keeps them in the thread's attachment folder and answers the token for the hold, bound to it as there. A computer
 * with an older Mousse takes none: the person reads that it needs an update, and the page gets nothing.
 */

/** Which browser asks: a bot's (`botId`) or a thread's (`threadId`). */
export type BrowserViewFilesOwner = { botId: string } | { threadId: string }

export type BrowserViewFilesRequest = BrowserViewFilesOwner & {
  viewId: string
  holdId: string
  multiple: boolean
  site?: string
  /** The picker the person saw (`WatchedBrowserChooser.id`), taken before the dialog opens and sent on unchanged. */
  chooserId?: number
}

export type BrowserViewFilesAnswer = { token: string; count: number } | { cancelled: true } | { refused: string }

export interface BrowserViewFilesDeps {
  showOpenDialog(options: { title: string; message: string; buttonLabel: string; properties: Array<'openFile' | 'multiSelections'> }): Promise<{ canceled: boolean; filePaths: string[] }>
  stat(path: string): Promise<{ isFile(): boolean; size: number }>
  /** A chosen file's bytes, for a thread of another computer: at most `max` + 1 of them (`readFileUpTo`). */
  readFile(path: string, max: number): Promise<Buffer>
  /** A request to the service on the asking window's own connection. */
  request(method: typeof BOT_BROWSER_FILES_METHOD, params: BotBrowserFilesApi['params']): Promise<BotBrowserFilesApi['result']>
  request(method: typeof BROWSER_VIEW_FILES_METHOD, params: BrowserViewFilesApi['params']): Promise<BrowserViewFilesApi['result']>
}

const ID = /^[A-Za-z0-9_-]{1,64}$/
const THREAD_ID = /^[a-zA-Z0-9:_-]{1,160}$/

/** The request as the renderer sent it, checked, for the browser `owner` names; undefined when it is not one. */
export function browserViewFilesRequest(value: unknown, owner: 'botId' | 'threadId'): BrowserViewFilesRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (Object.keys(raw).some((key) => ![owner, 'viewId', 'holdId', 'multiple', 'site', 'chooserId'].includes(key))) return undefined
  if (raw.chooserId !== undefined && !(Number.isSafeInteger(raw.chooserId) && (raw.chooserId as number) >= 1)) return undefined
  const id = raw[owner]
  if (typeof id !== 'string' || !(owner === 'botId' ? ID : THREAD_ID).test(id) || typeof raw.viewId !== 'string' || !ID.test(raw.viewId)) return undefined
  if (typeof raw.holdId !== 'string' || !/^hold_[A-Za-z0-9-]{1,64}$/.test(raw.holdId) || typeof raw.multiple !== 'boolean') return undefined
  // A site's name as a host: anything else is not shown.
  const site = typeof raw.site === 'string' && /^[A-Za-z0-9.:[\]-]{1,253}$/.test(raw.site) ? raw.site : undefined
  return { ...(owner === 'botId' ? { botId: id } : { threadId: id }), viewId: raw.viewId, holdId: raw.holdId, multiple: raw.multiple, ...(site ? { site } : {}),
    ...(typeof raw.chooserId === 'number' ? { chooserId: raw.chooserId } : {}) }
}

/** The limit on files for a page of another computer's thread: a message's there. */
export const REMOTE_FILES_LIMIT_TEXT = `Choose at most ${THREAD_FILES_MAX} files, ${THREAD_FILES_MAX_BYTES / 1024 / 1024} MB in all, for a page on another computer.`

/** One read of a chosen file, and the most bytes read from it before it is known to be over the limit. */
const READ_CHUNK = 1024 * 1024

/**
 * The bytes of the file at `path`, up to `max` + 1 of them: one more than `max` says the file is larger, and nothing
 * past that is read. The file is closed however the read ends.
 */
export async function readFileUpTo(path: string, max: number): Promise<Buffer> {
  const handle = await open(path, 'r')
  try {
    const chunks: Buffer[] = []
    let total = 0
    while (total <= max) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK, max + 1 - total))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (!bytesRead) break
      chunks.push(chunk.subarray(0, bytesRead))
      total += bytesRead
    }
    return Buffer.concat(chunks, total)
  } finally {
    await handle.close()
  }
}

/** What the card and the dialog say: "example.com asks for a file". */
export function filesAsk(request: { multiple: boolean; site?: string }): string {
  return `${request.site ?? 'The page'} asks for ${request.multiple ? 'files' : 'a file'}`
}

export async function chooseBrowserViewFiles(value: unknown, owner: 'botId' | 'threadId', deps: BrowserViewFilesDeps): Promise<BrowserViewFilesAnswer> {
  const request = browserViewFilesRequest(value, owner)
  if (!request) return { refused: 'That file request is not one Mousse can answer.' }
  const asks = filesAsk(request)
  const picked = await deps.showOpenDialog({
    title: asks,
    message: `${asks}. Only what you choose here goes to the page.`,
    buttonLabel: 'Give to the page',
    properties: request.multiple ? ['openFile', 'multiSelections'] : ['openFile']
  })
  if (picked.canceled || !picked.filePaths.length) return { cancelled: true }
  const paths = picked.filePaths
  // A thread of another computer: the limits a message's files have there.
  const remote = 'threadId' in request && isQualifiedId(request.threadId)
  const limit = remote ? { files: THREAD_FILES_MAX, bytes: THREAD_FILES_MAX_BYTES, text: REMOTE_FILES_LIMIT_TEXT } : { files: MAX_WATCHED_BROWSER_FILES, bytes: MAX_WATCHED_BROWSER_FILES_BYTES, text: WATCHED_BROWSER_FILES_LIMIT_TEXT }
  if (paths.length > limit.files || (!request.multiple && paths.length > 1)) return { refused: request.multiple ? limit.text : 'The page takes one file here.' }
  let total = 0
  for (const path of paths) {
    if (remote && !THREAD_FILE_TYPES[threadFileExtension(basename(path))]) return { refused: `${basename(path)} is not a type Mousse gives a page on another computer.` }
    const info = await deps.stat(path).catch(() => undefined)
    if (!info?.isFile()) return { refused: `${basename(path)} is not a file Mousse can give the page.` }
    total += info.size
  }
  if (total > limit.bytes) return { refused: limit.text }
  try {
    // The picker as the person saw it when the dialog opened, never left out: an owner that cannot check it refuses.
    const hold = { viewId: request.viewId, holdId: request.holdId, ...(request.chooserId !== undefined ? { chooserId: request.chooserId } : {}) }
    let answer: { token: string; count: number }
    if ('botId' in request) answer = await deps.request(BOT_BROWSER_FILES_METHOD, { botId: request.botId, ...hold, paths })
    else if (!remote) answer = await deps.request(BROWSER_VIEW_FILES_METHOD, { threadId: request.threadId, ...hold, paths })
    else {
      const files: Array<{ name: string; data: string }> = []
      let read = 0
      for (const path of paths) {
        // A file that grew since it was looked at still keeps to the limit: no more than one byte past it is read.
        const bytes = await deps.readFile(path, limit.bytes - read).catch(() => undefined)
        if (!bytes) return { refused: `${basename(path)} is not a file Mousse can give the page.` }
        read += bytes.length
        if (read > limit.bytes) return { refused: limit.text }
        files.push({ name: basename(path), data: bytes.toString('base64') })
      }
      answer = await deps.request(BROWSER_VIEW_FILES_METHOD, { threadId: request.threadId, ...hold, files })
    }
    return { token: answer.token, count: answer.count }
  } catch (error) {
    const message = (error as { message?: unknown } | null)?.message
    return { refused: typeof message === 'string' && message ? message : 'The page did not take the files.' }
  }
}
