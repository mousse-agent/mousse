import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import type { BotWaitingFile } from '../../../shared/bots/personal/authority'
import { localFilePath } from '../../../shared/replyImages'
import { withFileId } from './toolImages'

/**
 * The files a bot hands its owner by linking them in its message: `[plan.md](plan.md)`, by a path in its files folder,
 * relative or full. The message carries each as an attachment and keeps the link's words, so handing a file over takes no
 * call of its own on any provider. A link to anywhere else, one in code and a picture (`![…](…)`) stay as written.
 */

const CODE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]*`/g
/** A Markdown link's words and target; bots write a name with spaces plainly, so the target may hold them. */
const LINK = /(?<!!)\[([^\]\n]+)\]\(\s*(?:<([^>\n]+)>|((?:[^()\n]|\([^()\n]*\))+?))\s*\)/g
const SCHEME = /^(?![a-z]:[\\/])[a-z][a-z0-9+.-]*:/i

export function linkedFiles(text: string, filesFolder: string, room: number): { text: string; files: BotWaitingFile[] } {
  if (!text.includes('](')) return { text, files: [] }
  let folder: string
  try { folder = realpathSync.native(filesFolder) } catch { return { text, files: [] } }
  const files = new Map<string, BotWaitingFile>()
  const link = (whole: string, words: string, bracketed?: string, bare?: string): string => {
    const path = placeOf((bracketed ?? bare ?? '').trim(), filesFolder, folder)
    if (!path) return whole
    if (!files.has(path)) {
      if (files.size >= room) return whole
      files.set(path, withFileId({ name: basename(path), path }))
    }
    return words
  }
  let at = 0
  let out = ''
  for (const code of text.matchAll(CODE)) {
    out += text.slice(at, code.index).replace(LINK, link) + code[0]
    at = code.index + code[0].length
  }
  return { text: out + text.slice(at).replace(LINK, link), files: [...files.values()] }
}

/**
 * The full path in `folder` a link's target names: a file there, or one that should be there (the link gives its full
 * path, or its own folder is there), which the message then reports as missing. Undefined for a web address, another
 * folder's file and a relative path of some other place, such as code a thread's report links.
 */
function placeOf(target: string, named: string, folder: string): string | undefined {
  if (!target || target.startsWith('#') || (SCHEME.test(target) && !/^file:/i.test(target))) return undefined
  let path = target
  const whole = /^file:/i.test(target) || isAbsolute(target)
  if (whole) {
    const full = localFilePath(target)
    if (!full) return undefined
    path = relative(named, full)
  } else {
    try { path = decodeURIComponent(target) } catch { /* a plain % in a name */ }
  }
  const full = resolve(folder, path)
  const inside = relative(folder, full)
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) return undefined
  try {
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (stat) return stat.isDirectory() ? undefined : full
    return whole || realpathSync.native(dirname(full)) === dirname(full) ? full : undefined
  } catch {
    return undefined
  }
}
