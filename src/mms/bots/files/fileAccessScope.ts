import { BOT_FILE_ACCESS_NONE, type BotFileAccessLevel, type BotFileAccessScope, type BotFileFolder } from '../../../shared/bots/personal/fileAccess'

/**
 * A stored `bot_file_access.scope_json`, read back. Anything this build can't read (a later version's payload, a broken
 * row) is read as the tightest it knows: no folders. A folder entry with a missing field is left out, never widened.
 */
export function fileAccessScopeOf(json: string): BotFileAccessScope {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return BOT_FILE_ACCESS_NONE
  }
  if (!value || typeof value !== 'object') return BOT_FILE_ACCESS_NONE
  const row = value as Record<string, unknown>
  if (row.v !== 1) return BOT_FILE_ACCESS_NONE
  if (row.kind === 'wholeComputer') {
    const access = accessOf(row.access)
    return access ? { kind: 'wholeComputer', access } : BOT_FILE_ACCESS_NONE
  }
  if (row.kind !== 'folders' || !Array.isArray(row.folders)) return BOT_FILE_ACCESS_NONE
  const folders: BotFileFolder[] = []
  for (const entry of row.folders as unknown[]) {
    if (!entry || typeof entry !== 'object') continue
    const folder = entry as Record<string, unknown>
    const access = accessOf(folder.access)
    const text = (key: string) => typeof folder[key] === 'string' && (folder[key] as string).length > 0
    if (!access || !text('displayPath') || !text('canonicalPath') || !text('volumeId') || !text('directoryId')) continue
    folders.push({ displayPath: folder.displayPath as string, canonicalPath: folder.canonicalPath as string, volumeId: folder.volumeId as string, directoryId: folder.directoryId as string, access })
  }
  return { kind: 'folders', folders }
}

function accessOf(value: unknown): BotFileAccessLevel | undefined {
  return value === 'read' || value === 'readWrite' ? value : undefined
}
