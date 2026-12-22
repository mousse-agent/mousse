import { logError } from '../log/diag'
import { withThreadLifecyclePath } from '../queue/ThreadLifecycleAdmission'
import {
  closeSync,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

export interface AtomicWriteOptions {
  maxAttempts?: number
  initialDelayMs?: number
  /** Permission bits applied to the temp file so secrets are never world-readable mid-write. */
  mode?: number
}

export interface AtomicWriteAsyncOptions extends AtomicWriteOptions {
  /** Who owns the replaced file. The new one is given the same owner and group where this process may. */
  owner?: { uid: number; gid: number }
  /**
   * Optional synchronous guard checked immediately before replacing `filePath`, at every attempt. It may throw.
   * When provided, the check and rename execute in the same event-loop turn via `renameSync`
   * so a synchronous write on the main thread can never be overwritten by a stale async flush.
   */
  shouldCommit?: () => boolean
}

function sleepSync(ms: number): void {
  const signal = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(signal, 0, 0, ms)
}

function retryable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

export function fsyncDirectorySync(directory: string): void {
  let fd: number | undefined
  try {
    fd = openSync(directory, 'r')
    fsyncSync(fd)
  } catch {
    // Directory fsync is unsupported on some Windows/filesystem combinations.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function renameWithRetrySync(source: string, target: string, options: AtomicWriteOptions): void {
  if (process.platform !== 'win32') { renameSync(source, target); return }
  const attempts = Math.max(1, options.maxAttempts ?? 6)
  const initialDelay = Math.max(1, options.initialDelayMs ?? 8)
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(source, target)
      return
    } catch (error) {
      if (!retryable(error) || attempt + 1 >= attempts) throw error
      sleepSync(initialDelay * 2 ** attempt)
    }
  }
}

/** Same-directory durable replacement: write, file fsync, rename, parent fsync. */
export function atomicWriteFileSync(filePath: string, value: string | Uint8Array, options: AtomicWriteOptions = {}): void {
  withThreadLifecyclePath(filePath, 'write', () => atomicWriteFileUnlocked(filePath, value, options))
}

function atomicWriteFileUnlocked(
  filePath: string,
  value: string | Uint8Array,
  options: AtomicWriteOptions = {}
): void {
  const directory = dirname(filePath)
  mkdirSync(directory, { recursive: true })
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(temporary, 'wx', options.mode)
    writeFileSync(fd, value)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameWithRetrySync(temporary, filePath, options)
    fsyncDirectorySync(directory)
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    try { unlinkSync(temporary) } catch { /* preserve original failure */ }
    throw error
  }
}

export function atomicWriteJsonSync(filePath: string, value: unknown, options?: AtomicWriteOptions): void {
  atomicWriteFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, options)
}

/**
 * Same-directory atomic replacement without `fsyncSync` on the file or parent directory.
 * Only for derived routing indexes and telemetry whose authoritative state is persisted separately.
 */
export function atomicWriteFileNoFsyncSync(filePath: string, value: string | Uint8Array, options: AtomicWriteOptions = {}): void {
  withThreadLifecyclePath(filePath, 'write', () => {
    const directory = dirname(filePath)
    mkdirSync(directory, { recursive: true })
    const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`
    let fd: number | undefined
    try {
      fd = openSync(temporary, 'wx', options.mode)
      writeFileSync(fd, value)
      closeSync(fd)
      fd = undefined
      renameWithRetrySync(temporary, filePath, options)
    } catch (error) {
      if (fd !== undefined) closeSync(fd)
      try { unlinkSync(temporary) } catch { /* preserve original failure */ }
      throw error
    }
  })
}

export function atomicWriteJsonNoFsyncSync(filePath: string, value: unknown, options?: AtomicWriteOptions): void {
  atomicWriteFileNoFsyncSync(filePath, `${JSON.stringify(value, null, 2)}\n`, options)
}

/**
 * {@link atomicWriteJsonSync} without blocking: the same write, file fsync, rename and parent fsync, each step off the
 * event loop. Only for files outside thread folders: a thread's lifecycle gate is held for synchronous work only, so it
 * is not taken here.
 */
export async function atomicWriteJsonAsync(
  filePath: string,
  value: unknown,
  options: AtomicWriteAsyncOptions = {}
): Promise<void> {
  await atomicWriteFileAsync(filePath, `${JSON.stringify(value, null, 2)}\n`, options)
}

/** {@link atomicWriteJsonAsync} for text or bytes. With a `mode`, the file gets exactly that one. */
export async function atomicWriteFileAsync(
  filePath: string,
  value: string | Uint8Array,
  options: AtomicWriteAsyncOptions = {}
): Promise<void> {
  const { owner, mode } = options
  const directory = dirname(filePath)
  await mkdir(directory, { recursive: true })
  // Cut short, so a file whose own name is as long as names may be can still be replaced.
  const temporary = join(directory, `${basename(filePath).slice(0, 40)}.${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', mode)
    try {
      await handle.writeFile(value)
      if (owner) await handle.chown(owner.uid, owner.gid).catch(() => handle.chown(-1, owner.gid)).catch(() => undefined)
      if (mode !== undefined) await handle.chmod(mode)
      await handle.sync()
    } finally {
      await handle.close()
    }
    const attempts = process.platform === 'win32' ? Math.max(1, options.maxAttempts ?? 6) : 1
    for (let attempt = 0; ; attempt += 1) {
      try {
        if (!options.shouldCommit) await rename(temporary, filePath)
        else if (options.shouldCommit()) renameSync(temporary, filePath)
        else {
          await unlink(temporary).catch(() => undefined)
          return
        }
        break
      } catch (error) {
        if (!retryable(error) || attempt + 1 >= attempts) throw error
        await new Promise((settle) => setTimeout(settle, Math.max(1, options.initialDelayMs ?? 8) * 2 ** attempt))
      }
    }
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
  const handle = await open(directory, 'r').catch(() => undefined)
  // Directory fsync is unsupported on some Windows/filesystem combinations.
  if (handle) await handle.sync().catch(() => undefined).finally(() => handle.close())
}

/** Create an immutable file and fsync both it and its parent directory. */
export function durableExclusiveWriteSync(filePath: string, value: string | Uint8Array): void {
  withThreadLifecyclePath(filePath, 'write', () => durableExclusiveWriteUnlocked(filePath, value))
}

function durableExclusiveWriteUnlocked(filePath: string, value: string | Uint8Array): void {
  const directory = dirname(filePath)
  mkdirSync(directory, { recursive: true })
  const fd = openSync(filePath, 'wx')
  try {
    writeFileSync(fd, value)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  fsyncDirectorySync(directory)
}

/**
 * Preserve an unreadable (corrupt) state file by renaming it to a sibling
 * `<name>.corrupt-<ISO timestamp>` before defaults overwrite it. Returns the
 * quarantine path, or undefined when the rename failed.
 */
export function quarantineUnreadableFileSync(
  path: string,
  error?: unknown,
  fsOps: { rename: (from: string, to: string) => void; copy: (from: string, to: string) => void } = { rename: renameSync, copy: copyFileSync }
): string | undefined {
  const target = `${path}.corrupt-${new Date().toISOString().replace(/:/g, '-')}`
  try {
    fsOps.rename(path, target)
    logError('AtomicFs', `Unreadable state file preserved as ${target}; continuing with defaults`, error)
    return target
  } catch (renameError) {
    // Windows sharing violations can block the rename; a copy still preserves the bytes
    // before the caller replaces the original.
    try {
      fsOps.copy(path, target)
      logError('AtomicFs', `Unreadable state file copied to ${target}; continuing with defaults`, error)
      return target
    } catch (copyError) {
      logError('AtomicFs', `Unreadable state file ${path} could not be preserved; leaving it in place`, copyError ?? renameError)
      return undefined
    }
  }
}
