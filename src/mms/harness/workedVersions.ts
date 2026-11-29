import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { installableVersion } from './driver'

interface WorkedFile {
  version: 1
  /** Executable path (lower case on Windows) -> the last version a turn finished on there. */
  executables: Record<string, string>
}

/** An executable's path as a key: Windows paths compare without case. */
function keyOf(path: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? path.toLowerCase() : path
}

/**
 * The last version of each executable that a turn finished on normally, kept in
 * `<profileHome>/harness/worked-versions.json`, so an entry whose CLI changed since can offer to go back to it.
 * `record` is called as a turn ends: it compares with memory and writes only when the version changed.
 */
export class WorkedVersions {
  private readonly path: string
  private file?: WorkedFile

  constructor(profileHome: string, private readonly platform: NodeJS.Platform = process.platform) {
    this.path = join(profileHome, 'harness', 'worked-versions.json')
  }

  /** The last version a turn finished on with the executable at `path`; undefined when none did. */
  get(path: string): string | undefined {
    return this.read().executables[keyOf(path, this.platform)]
  }

  /** A turn finished normally on `version` of the executable at `path`. */
  record(path: string, version: string): void {
    const key = keyOf(path, this.platform)
    const file = this.read()
    if (file.executables[key] === version || !installableVersion(version)) return
    this.file = { version: 1, executables: { ...file.executables, [key]: version } }
    try {
      atomicWriteJsonSync(this.path, this.file)
    } catch (error) {
      console.warn('[harness] could not save the versions that worked', error instanceof Error ? error.message : String(error))
    }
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
