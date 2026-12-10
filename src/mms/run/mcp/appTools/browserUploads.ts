import type { BotAuthority } from '../../../../shared/bots/personal/authority'
import type { BotFileScope } from '../../../../shared/bots/personal/fileAccess'
import type { BrowserUploadFile, BrowserUploadSource } from '../../../../shared/browser/automation'
import { UPLOAD_FILES_HINT } from '../../../../shared/browser/validation'
import { NO_FILE_SCOPE, openReadChecked, withOwnFolders, type BotFileRefusal, type BotFileUnusable } from '../../../bots/files/BotFileAccess'
import { pathOf, refusalText, scopeOf } from './botFiles'
import { BrowserAutomationError } from '../../../browser/automation/BrowserSessionManager'

/**
 * The files a browser upload may take (`BrowserToolContext.uploads`): each named by its full path and opened only through
 * the caller's file check (`openReadChecked`), on the real path of what is opened, never following a link put at the name.
 * A bot reads its files folder, its scratch folder and the folders its owner allowed (`scopeOf`); a thread reads its
 * project folder. Anything else is refused with what to do instead.
 */

const TOOL = 'browser_act'

function denied(message: string): BrowserAutomationError {
  return new BrowserAutomationError({ code: 'artifact_denied', message })
}

function unusableText(path: string, unusable: BotFileUnusable['unusable']): string {
  switch (unusable) {
    case 'missing': return `There is no file at ${path}. ${UPLOAD_FILES_HINT}`
    case 'folder': return `${path} is a folder: name the files in it instead.`
    case 'linked': return `${path} has other names on this computer (a hard link), so it can't be uploaded.`
    default: return `${path} is not a plain file, so it can't be uploaded.`
  }
}

/** Opens files under `scope`; `refused` words a refusal of a path outside it. */
export function browserUploadSource(scope: BotFileScope, refused: (path: string, refusal: BotFileRefusal) => string): BrowserUploadSource {
  return {
    async open(raw: string): Promise<BrowserUploadFile> {
      const given = pathOf(TOOL, raw)
      if ('refused' in given) throw denied(`${given.refused.text} ${UPLOAD_FILES_HINT}`)
      const opened = await openReadChecked(scope, given.path)
      if ('unusable' in opened) throw denied(unusableText(given.path, opened.unusable))
      if ('ok' in opened) throw denied(refused(given.path, opened))
      const { handle, size, real } = opened
      return {
        real,
        size,
        read: async (buffer, length, position) => (await handle.read(buffer, 0, length, position)).bytesRead,
        close: () => handle.close()
      }
    }
  }
}

/** A bot turn's uploads: what its file tools may read. None without a workspace (no folder at all). */
export function botUploadSource(bot: BotAuthority): BrowserUploadSource | undefined {
  const scope = scopeOf(bot)
  return scope ? browserUploadSource(scope, (path, refusal) => refusalText(TOOL, path, 'read', refusal)) : undefined
}

/** A thread turn's uploads: files in its project folder. None for a thread without one. */
export function projectUploadSource(projectPath: string | undefined): BrowserUploadSource | undefined {
  if (!projectPath) return undefined
  return browserUploadSource(withOwnFolders([projectPath], NO_FILE_SCOPE), (path) =>
    `${path} is outside this thread's project folder (${projectPath}); only files in it can be uploaded. Copy the file into the project folder first, or ask the person to attach it.`)
}
