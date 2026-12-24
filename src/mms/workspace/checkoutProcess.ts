import { createHash } from 'node:crypto'
import { lstatSync, type Stats } from 'node:fs'
import { lstat, readFile, readlink, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { gitCancellationScope, type GitProcessObserver } from '../git/runGitProcess'
import { anchoredTree, readProcessEntries } from '../git/stoppedGitTree'
import type { WorktreeGit } from '../worktree/worktreeCheckout'

/** `locks`: the lock files Git held when it was killed ({@link lockIdentity}), so that they can also go after a restart. */
type CheckoutWriter = { kind: 'starting' } | { kind: 'running'; pid: number; at: number; locks?: string[] } | { kind: 'stopped'; at: number }

/** The operation, Git administration directory identity and most recent Git writer survive a daemon exit. */
export interface CheckoutProcessRecord {
  operationId: string
  registration?: { adminDir: string; identity: string }
  writer?: CheckoutWriter
}

function checkoutProcessPath(directory: string): string {
  return join(directory, 'workspace-checkout.json')
}

export async function checkoutProcessRecordAbsent(directory: string): Promise<boolean> {
  return lstat(checkoutProcessPath(directory)).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
}

export function saveCheckoutProcess(directory: string, record: CheckoutProcessRecord): void {
  atomicWriteJsonSync(checkoutProcessPath(directory), record)
}

export async function readCheckoutProcess(directory: string, operationId: string): Promise<CheckoutProcessRecord | undefined> {
  try {
    const record = JSON.parse(await readFile(checkoutProcessPath(directory), 'utf8')) as CheckoutProcessRecord
    if (record.operationId !== operationId) return undefined
    const writer = record.writer
    if (writer && writer.kind !== 'starting' && !(Number.isFinite(writer.at) &&
      (writer.kind === 'stopped' || writer.kind === 'running' && Number.isSafeInteger(writer.pid) && writer.pid > 0))) return undefined
    // A damaged list of locks says nothing about whose the locks there are.
    if (writer?.kind === 'running' && writer.locks !== undefined && !(Array.isArray(writer.locks) && writer.locks.every((lock) => typeof lock === 'string'))) return undefined
    return record
  } catch { return undefined }
}

export async function checkoutRegistrationIdentity(adminDir: string): Promise<string> {
  const entry = await lstat(adminDir, { bigint: true })
  if (!entry.isDirectory()) throw new Error('The worktree registration is no longer a directory.')
  return JSON.stringify([adminDir, String(entry.dev), String(entry.ino), String(entry.birthtimeNs)])
}

/** A gap between spawning and recording the PID, or an unreadable process table, keeps the registration intact. */
export async function checkoutWriterGone(record: CheckoutProcessRecord): Promise<boolean> {
  const writer = record.writer
  if (!writer || writer.kind === 'stopped') return true
  if (writer.kind !== 'running' || !Number.isSafeInteger(writer.pid) || writer.pid <= 0 || !Number.isFinite(writer.at)) return false
  const table = await readProcessEntries()
  if (!table || table.some((entry) => entry.pid === writer.pid && !entry.zombie)) return false
  const tree = anchoredTree(table, writer.pid, writer.at)
  return !table.some((entry) => !entry.zombie && (tree.has(entry.pid) ||
    // Windows preserves the parent PID when the parent exits. A child's start time can rule out an older parent.
    process.platform === 'win32' && entry.ppid === writer.pid && (entry.startedMs === undefined || entry.startedMs >= writer.at - 2000)))
}

export async function recoverCheckoutIndex(adminDir: string, record: CheckoutProcessRecord): Promise<boolean> {
  if (record.registration?.identity !== await checkoutRegistrationIdentity(adminDir) || !await checkoutWriterGone(record)) return false
  if (record.writer?.kind === 'running') await removeKilledWriterLocks(adminDir, record.writer.locks)
  // Git owns this lock namespace. The current lock can belong to a different process, regardless of its age.
  return lstat(join(adminDir, 'index.lock')).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
}

/** The lock files a checkout writer takes in the worktree's own Git directory (`sparse-checkout set`, then `checkout`). */
const WRITER_LOCKS = ['index.lock', join('info', 'sparse-checkout.lock'), 'config.worktree.lock']

/** Tells a lock file from every other file, also a later one of the same name. The time it was made does not change. */
function lockIdentity(adminDir: string, lock: string): string | undefined {
  const file = lstatSync(join(adminDir, lock), { bigint: true, throwIfNoEntry: false })
  return file && JSON.stringify([lock, String(file.dev), String(file.ino), String(file.birthtimeNs)])
}

/**
 * A killed Git cannot remove its lock files. Removes those it held (`locks`), once it and its descendants have exited.
 * Any other lock is another command's, which may be writing now.
 */
async function removeKilledWriterLocks(adminDir: string, locks: readonly string[] | undefined): Promise<void> {
  for (const lock of WRITER_LOCKS) {
    const identity = lockIdentity(adminDir, lock)
    if (!identity || !locks?.includes(identity)) continue
    await unlink(join(adminDir, lock)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') console.warn('[worktree] a killed checkout left a Git lock file', { error: error.message })
    })
  }
}

/** Git's id for a blob holding exactly these bytes, in the form (SHA-1 or SHA-256) of `like`. */
function blobId(bytes: Buffer, like: string): string {
  return createHash(like.length === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

/**
 * A checkout stopped before Git wrote the worktree's index leaves the files and links it already wrote untracked, and
 * Git refuses to write over them. Removes those whose content Git reads as exactly the commit's, so the checkout can
 * start again. Anything with other content stays, and the checkout keeps refusing; so does a file behind a folder that
 * is a link, which Git did not write and which is not in the worktree.
 */
export async function clearUnindexedCheckoutFiles(worktreePath: string, adminDir: string, git: (args: string[], input?: string) => Promise<string>): Promise<void> {
  if (await lstat(join(adminDir, 'index')).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) return
  const folders = new Map<string, Promise<boolean>>([['.', Promise.resolve(true)]])
  const realFolder = (path: string): Promise<boolean> => {
    let real = folders.get(path)
    if (!real) {
      real = realFolder(dirname(path)).then(async (above) => above && (await lstat(join(worktreePath, path)).catch(() => undefined))?.isDirectory() === true)
      folders.set(path, real)
    }
    return real
  }
  const written: Array<{ path: string; oid: string; file: Stats }> = []
  for (const entry of (await git(['ls-tree', '-r', '-z', '--full-tree', 'HEAD'])).split('\0')) {
    const match = /^(\d+) blob (\w+)\t([^\n]+)$/.exec(entry)
    if (!match) continue
    const [, mode, oid, path] = match as unknown as [string, string, string, string]
    if (!await realFolder(dirname(path))) continue
    const full = join(worktreePath, path)
    const file = await lstat(full).catch(() => undefined)
    // A link's blob is its target, which no filter changes. Where links are off, Git writes the target as a plain file.
    if (mode === '120000') {
      const target = file?.isSymbolicLink() ? await readlink(full, 'buffer') : file?.isFile() ? await readFile(full) : undefined
      if (target && blobId(target, oid) === oid) await unlink(full)
    } else if (file?.isFile()) written.push({ path, oid, file })
  }
  if (!written.length) return
  const oids = (await git(['hash-object', '--stdin-paths'], written.map((file) => file.path).join('\n') + '\n')).split(/\r?\n/)
  for (const [i, { path, oid, file }] of written.entries()) {
    // Git creates a file before it writes it: a Stop in between leaves it empty, and it holds nothing to keep.
    if (file.size !== 0 && oids[i] !== oid) continue
    // Reading them all takes a while. A file written meanwhile stays, and the checkout refuses because of it.
    const full = join(worktreePath, path)
    const now = await lstat(full).catch(() => undefined)
    if (now?.isFile() && now.ino === file.ino && now.size === file.size && now.mtimeMs === file.mtimeMs) await unlink(full)
  }
}

/** Record each command before spawn and keep the writer fenced until its process tree has settled. */
export function trackCheckoutGit(directory: string, record: CheckoutProcessRecord, git: WorktreeGit, signal?: AbortSignal): WorktreeGit {
  return async (cwd, args, input) => {
    const setWriter = (writer: CheckoutWriter | undefined): void => {
      const next = { ...record, writer }
      saveCheckoutProcess(directory, next)
      record.writer = writer
    }
    // The checkout slot stopped this writer and saw it and its descendants exit. The slot process itself, the recorded
    // PID, is still alive until the slot is let go.
    let stopped = false
    const adminDir = record.registration?.adminDir
    // A checkout takes the first only.
    const taken = args.includes('sparse-checkout') ? WRITER_LOCKS : WRITER_LOCKS.slice(0, 1)
    const observer: GitProcessObserver = {
      // Without a registration this is `git worktree add`, which removes its worktree when it is asked to end.
      ...(adminDir ? {
        locks: taken.map((lock) => join(adminDir, lock)),
        killing: () => {
          const writer = record.writer
          if (writer?.kind !== 'running') return
          const locks = taken.flatMap((lock) => lockIdentity(adminDir, lock) ?? [])
          // Kept here too when it cannot be saved: the kill goes on.
          try { setWriter({ ...writer, locks }) } catch (error) {
            record.writer = { ...writer, locks }
            console.warn('[worktree] the locks of a stopped checkout could not be recorded', { error: error instanceof Error ? error.message : String(error) })
          }
        }
      } : {}),
      beforeSpawn: () => {
        if (adminDir && WRITER_LOCKS.some((lock) => lstatSync(join(adminDir, lock), { throwIfNoEntry: false }))) {
          throw new Error('The worktree index is already locked.')
        }
        setWriter({ kind: 'starting' })
      },
      spawned: (pid, at) => setWriter({ kind: 'running', pid, at }),
      stopped: () => { stopped = true }
    }
    const scope = signal ? gitCancellationScope(signal) : undefined
    let succeeded = false
    try {
      const work = () => git(cwd, args, input, observer)
      const result = await (scope?.run(work) ?? work())
      succeeded = true
      return result
    } finally {
      await scope?.survivorsGone()
      const writer = record.writer
      if (succeeded && record.writer) setWriter(undefined)
      else if (writer?.kind === 'running' && (stopped || await checkoutWriterGone(record))) {
        // A Git that ended by itself, also when it was asked to, removed its own locks.
        if (adminDir) await removeKilledWriterLocks(adminDir, writer.locks)
        setWriter({ kind: 'stopped', at: writer.at })
      }
    }
  }
}
