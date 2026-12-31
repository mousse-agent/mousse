import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createInflate } from 'node:zlib'
import { plainFsPromises } from '../data/plainFs'

const { lstat, open, readdir } = plainFsPromises

/**
 * Makes sure a save is on the disk, for the delete that follows it. Git does not: by default it syncs neither the loose
 * objects nor the refs it writes (only Git for Windows syncs objects), no setting syncs the folders that name them, and
 * an object already there is taken as it is, even when a power loss left it empty. So each object a save needs is read
 * back and synced here, whoever wrote it, then the ref, then the folders that hold them.
 */

const windows = process.platform === 'win32'
/** How old a commit is when its objects count as on the disk: every system writes its files out within minutes. */
const SETTLED_SECONDS = 60 * 60
/** Files synced at the same time, so the disk takes many in one go. */
const AT_ONCE = 32

/**
 * From this many loose objects on, they go into one pack: a disk syncs one file in the time it takes for each object. As
 * many as Git itself keeps loose (`transfer.unpackLimit`), so a small save adds no pack.
 */
const PACK_FROM = 100

type Git = (args: string[], options?: { input?: string }) => Promise<string>

/** Runs `work` for every item, {@link AT_ONCE} at a time; the first failure stops what has not started. */
async function each<T>(items: Iterable<T>, work: (item: T) => Promise<void>): Promise<void> {
  // One generator for all: a throw in any of the loops ends it for the others too.
  const left = (function* () { yield* items })()
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (const item of left) await work(item) }))
}

/** Syncs a folder's entries. Windows has no such call, and neither have some network drives. */
export async function syncFolderAsync(path: string): Promise<void> {
  if (windows) return
  const folder = await open(path, 'r')
  try { await folder.sync() }
  catch (error) { if (!['EINVAL', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error }
  finally { await folder.close() }
}

/** Syncs `files` and the folders that hold them, up to `top`. Of a link or a file that is not there, only the folders. */
export async function syncFilesAsync(top: string, files: readonly string[]): Promise<void> {
  const folders = new Set([resolve(top)])
  for (const file of files) for (let folder = dirname(resolve(file)); !folders.has(folder); folder = dirname(folder)) folders.add(folder)
  await each(files, async (path) => {
    if (!(await lstat(path).catch(() => undefined))?.isFile()) return
    // Windows syncs a file only for a program that may write it.
    const file = await open(path, windows ? 'r+' : 'r')
    try { await file.sync() } finally { await file.close() }
  })
  // A folder that is gone, or whose place a link to nothing took, has nothing to sync.
  await each(folders, (folder) => syncFolderAsync(folder).catch((error: NodeJS.ErrnoException) => { if (!['ENOENT', 'ELOOP'].includes(error.code ?? '')) throw error }))
}

/** The newest commit in the history of `commit` whose objects count as on the disk; undefined when all are too new. */
export async function settledCommitAsync(git: Git, commit: string): Promise<string | undefined> {
  return await git(['rev-list', '-1', `--min-age=${Math.floor(Date.now() / 1000) - SETTLED_SECONDS}`, commit]) || undefined
}

/**
 * Reads back every loose object of the files `commit` holds, and puts those `settled` does not have on the disk. One that is
 * not loose is in a pack, which Git syncs, or in another repository's store. Throws when one is missing, damaged or cannot
 * be synced.
 */
export async function syncObjectsAsync(git: Git, commonDir: string, objectFormat: 'sha1' | 'sha256', commit: string, settled: string | undefined): Promise<void> {
  const objects = join(commonDir, 'objects')
  const loosePath = (id: string): string => join(objects, id.slice(0, 2), id.slice(2))
  const looseOf = async (wanted: string[], known: ReadonlySet<string>): Promise<string[]> => {
    // What a partial clone never fetched is not needed: nothing of it was in the worktree.
    const listed = (await git(['rev-list', '--objects', '--missing=allow-promisor', ...wanted])).split(/\r?\n/).map((line) => line.split(' ')[0]!)
    const found: string[] = []
    await each(listed.filter((id) => id && !known.has(id)), async (id) => { if (await lstat(loosePath(id)).catch(() => undefined)) found.push(id) })
    return found
  }
  const loose = await looseOf([commit, ...(settled ? ['--not', settled] : [])], new Set())
  // An older object is on the disk, but a power loss back then may have left it empty, and Git took it as it is: the file in
  // the worktree is then the only good copy.
  if (settled) await each(await looseOf([`${commit}^{tree}`], new Set(loose)), (id) => readObject(loosePath(id), id, objectFormat))
  // Git takes one that holds another's content as it is, also into a pack.
  const pack = loose.length >= PACK_FROM
  await each(loose, (id) => readObject(loosePath(id), id, objectFormat, !pack))
  if (!pack) {
    await each(new Set([...loose.map((id) => dirname(loosePath(id))), objects]), syncFolderAsync)
    return
  }
  const packs = (await git(['pack-objects', '-q', '--window=0', '--compression=1', join(objects, 'pack', 'pack')], { input: `${loose.join('\n')}\n` })).split(/\r?\n/)
  // Git synced them, unless the person's settings say not to, and on macOS only as far as the drive's own memory.
  if (!windows) await syncFilesAsync(objects, packs.flatMap((name) => ['pack', 'idx', 'rev'].map((kind) => join(objects, 'pack', `pack-${name}.${kind}`))))
}

/** Reads a loose object back, whole, and with `sync` puts it on the disk. */
async function readObject(path: string, id: string, objectFormat: 'sha1' | 'sha256', sync = false): Promise<void> {
  const file = await open(path, 'r')
  try {
    const digest = createHash(objectFormat)
    let found = ''
    try {
      await pipeline(file.createReadStream({ autoClose: false }), createInflate(), async (bytes: AsyncIterable<Buffer>) => { for await (const chunk of bytes) digest.update(chunk) })
      found = digest.digest('hex')
    } catch (error) { if (!(error as NodeJS.ErrnoException).code?.startsWith('Z_')) throw error }
    if (found !== id) throw new Error(`Git's copy of a file in it is damaged (object ${id})`)
    // A loose object is read only, which Windows does not sync from outside; Git for Windows did when it wrote it.
    if (sync && !windows) await file.sync()
  } finally { await file.close() }
}

/** Syncs the ref `ref`: its own file, or where Git keeps it instead (`packed-refs`, or the tables of a reftable repository). */
export async function syncRefAsync(commonDir: string, ref: string): Promise<void> {
  const tables = join(commonDir, 'reftable')
  const names = await readdir(tables).catch(() => [])
  await syncFilesAsync(commonDir, [join(commonDir, ref), join(commonDir, 'packed-refs'), ...names.map((name) => join(tables, name))])
}
