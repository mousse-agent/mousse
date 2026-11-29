import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { installableVersion, realPathOf } from './driver'

interface WorkedFile {
  version: 1
  /** Executable path (lower case on Windows) -> the last version a turn finished on there. */
  executables: Record<string, string>
}

export interface WorkedVersionsOptions {
  platform?: NodeJS.Platform
  /** The file a path leads to through links; undefined when it cannot be read. */
  realpath?: (path: string) => string | undefined
}

/**
 * The last version of each executable that a turn finished on normally, kept in
 * `<profileHome>/harness/worked-versions.json`, so an entry whose CLI changed since can offer to go back to it.
 * `record` is called as a turn ends: it compares with memory and writes only when the version changed.
 *
 * One executable can be reached by two paths: the link on PATH (`~/.local/bin/claude`) and the file it leads to
 * (`~/.local/share/claude/versions/2.1.330`). A version is kept under both, and either path finds it.
 */
export class WorkedVersions {
  private readonly path: string
  private readonly platform: NodeJS.Platform
  private readonly realpath: (path: string) => string | undefined
  private file?: WorkedFile

  constructor(profileHome: string, options: WorkedVersionsOptions = {}) {
    this.path = join(profileHome, 'harness', 'worked-versions.json')
    this.platform = options.platform ?? process.platform
    this.realpath = options.realpath ?? realPathOf
  }

  /** The last version a turn finished on with the executable at `path`, or at the file it leads to; undefined when none did. */
  get(path: string): string | undefined {
    const executables = this.read().executables
    const own = executables[this.keyOf(path)]
    if (own !== undefined) return own
    const real = this.realpath(path)
    return real && this.keyOf(real) !== this.keyOf(path) ? executables[this.keyOf(real)] : undefined
  }

  /** A turn finished normally on `version` of the executable at `path`. */
  record(path: string, version: string): void {
    const key = this.keyOf(path)
    const file = this.read()
    if (file.executables[key] === version || !installableVersion(version)) return
    const real = this.realpath(path)
    const realKey = real ? this.keyOf(real) : undefined
    this.file = { version: 1, executables: { ...file.executables, [key]: version, ...(realKey && realKey !== key ? { [realKey]: version } : {}) } }
    try {
      atomicWriteJsonSync(this.path, this.file)
    } catch (error) {
      console.warn('[harness] could not save the versions that worked', error instanceof Error ? error.message : String(error))
    }
  }

  /** An executable's path as a key: Windows paths compare without case. */
  private keyOf(path: string): string {
    return this.platform === 'win32' ? path.toLowerCase() : path
  }

  private read(): WorkedFile {
    if (this.file) return this.file
    const file: WorkedFile = { version: 1, executables: {} }
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as { executables?: Record<string, unknown> }
      for (const [key, value] of Object.entries(raw.executables ?? {}))
        if (key !== '__proto__' && typeof value === 'string' && installableVersion(value)) file.executables[key] = value
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        console.warn('[harness] could not read the versions that worked', error instanceof Error ? error.message : String(error))
    }
    return (this.file = file)
  }
}
