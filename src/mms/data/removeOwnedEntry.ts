import * as fsPromises from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** What `removeOwnedEntry` did. `refused`: a link or a step out of `owner` on the way; nothing was touched. */
export type RemoveOwnedResult = { result: 'removed' | 'absent' } | { result: 'refused'; reason: string }

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'

/** The file system calls `removeOwnedEntry` makes; a test passes its own to make an entry go in the middle. */
export type OwnedEntryFs = Pick<typeof fsPromises, 'lstat' | 'realpath' | 'rm' | 'rmdir' | 'unlink'>

/** Runs `step`; an entry that is gone already (`ENOENT`) answers `gone` instead of failing. */
async function unlessGone<T, G>(step: () => Promise<T>, gone: G): Promise<T | G> {
  try {
    return await step()
  } catch (error) {
    if (missing(error)) return gone
    throw error
  }
}

/**
 * Removes `target`, a file or folder Mousse keeps at a fixed place inside `owner` (a profile home, Mousse's home, the
 * temporary folder), so that nothing outside `owner` can go with it, whatever links are on the way:
 * - both are read in one spelling, the one `join` and `resolve` give and the writer used (`..` taken away by name, not
 *   by following links), and `target` is plain segments below `owner` (no `.`, `..` or empty one);
 * - every folder from `owner` down to `target`'s parent, in that spelling, is a real folder, never a link (`lstat`);
 * - the real path of that parent is exactly the real path of `owner` with those segments: anything else is refused;
 * - only the direct child of that real parent goes, by its name; a link there is unlinked, never followed.
 * `owner` itself may be a link (a home moved to another drive). A refusal touches nothing and is returned, not thrown:
 * it does not clear by trying again. An entry that goes while this runs (`ENOENT` at any step) is gone, as asked. A file
 * that cannot be removed now (one another program holds) throws.
 */
export async function removeOwnedEntry(owner: string, target: string, fs: OwnedEntryFs = fsPromises): Promise<RemoveOwnedResult> {
  const base = resolve(owner)
  const rel = relative(base, resolve(target))
  const segments = rel.split(sep)
  if (!rel || isAbsolute(rel) || segments.some((segment) => !segment || segment === '.' || segment === '..'))
    return { result: 'refused', reason: `${target} is not inside ${owner}` }
  const realOwner = await unlessGone(() => fs.realpath(base), undefined)
  if (realOwner === undefined) return { result: 'absent' }
  const parents = segments.slice(0, -1)
  let folder = base
  for (const segment of parents) {
    folder = join(folder, segment)
    const info = await unlessGone(() => fs.lstat(folder), undefined)
    if (!info) return { result: 'absent' }
    if (info.isSymbolicLink()) return { result: 'refused', reason: `${folder} is a link` }
    if (!info.isDirectory()) return { result: 'absent' }
  }
  const realFolder = await unlessGone(() => fs.realpath(folder), undefined)
  if (realFolder === undefined) return { result: 'absent' }
  if (realFolder !== join(realOwner, ...parents)) return { result: 'refused', reason: `${folder} is not where ${owner} puts it` }
  const leaf = join(realFolder, segments.at(-1)!)
  const info = await unlessGone(() => fs.lstat(leaf), undefined)
  if (!info) return { result: 'absent' }
  // A link, or a file, is removed itself; a folder with what it holds, whose links `rm` removes without following.
  if (info.isSymbolicLink()) await unlessGone(() => unlinkLink(fs, leaf), undefined)
  else if (!info.isDirectory()) await unlessGone(() => fs.unlink(leaf), undefined)
  else await fs.rm(leaf, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  return { result: 'removed' }
}

/** Removes the link itself: a Windows folder link or junction is removed as a folder, which leaves its target as it is. */
async function unlinkLink(fs: OwnedEntryFs, path: string): Promise<void> {
  try {
    await fs.unlink(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EISDIR')) throw error
    await fs.rmdir(path)
  }
}
