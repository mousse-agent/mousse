import { existsSync, statfsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { acquireMmsOwnerLease } from '../ownership/MmsOwnerLease'
import { ProfileDatabase, refuseOldProfile, type ProfileDatabaseFault } from './db/ProfileDatabase'
import { fail } from './db/RunStoreError'
import { createInstallationPaths } from '../profiles/paths'
import { ProfileManager } from '../profiles/ProfileManager'
import { packedTextBytes, RESTORABLE_SCHEMA, restoreTextPayloads, TEXT_SCHEMA } from './eventPayload'

export interface PrepareDowngradeResult {
  /** The schema the run database has now; null when the profile has none. */
  schema: number | null
  /** Compressed events put back as text. */
  restored: number
}

/**
 * The free space it asks for, for a database of `size` bytes whose compressed events take `text` bytes as text. The
 * write-ahead log holds the events put back and then the whole table again, and the file grows by the text at the end.
 */
export function spaceNeeded(size: number, text: number): number {
  return 3 * (size + text)
}

/**
 * Takes a profile's run database back to the schema from before compressed events (`restoreTextPayloads`), so the version
 * of Mousse from before them opens it. It holds the home folder as the service does, for as long as it takes: it throws
 * `MmsOwnerBusyError`, with nothing touched, while a service runs, and none that takes the lock can start meanwhile (one
 * from before the lock does not; it does not open this database either). All of it is one transaction: a failure or a
 * kill leaves the database as it was, and running it again starts over. A database at that schema already is left alone.
 */
export async function prepareDowngrade(options: {
  homeDir: string
  /** The profile's id or slug; the default one when not given. */
  profile?: string
  /** How long a service that is shutting down is waited for. */
  waitMs?: number
  fault?: ProfileDatabaseFault
  /** Free bytes on the database's disk; tests pass their own. */
  freeBytes?: (directory: string) => number
}): Promise<PrepareDowngradeResult> {
  const installation = createInstallationPaths(options.homeDir)
  // The service makes an installation of every home it opens, so compressed events are only in one. Asked before the
  // profile manager opens it, which creates the folder.
  if (!existsSync(installation.installationManifest)) fail('bad_request', `${installation.homeDir} is not a Mousse home folder: it has no profiles.`)
  const profiles = ProfileManager.open(installation)
  const lease = await acquireMmsOwnerLease(installation.homeDir, { kind: 'cli', waitMs: options.waitMs })
  try {
    // Found through the home that is locked, never given by its own path: that is what makes the lock the right one.
    const profileHome = profiles.getPaths(options.profile ?? profiles.getDefaultProfileId()).root
    const path = join(profileHome, 'run', 'run.db')
    // Only a file that is not there: one that cannot be looked at throws.
    if (!statSync(path, { throwIfNoEntry: false })) return { schema: null, restored: 0 }
    // Opening run.db writes beside it: a profile this build does not open is left alone.
    refuseOldProfile(profileHome)
    // As the owner: a kill leaves no clean-shutdown marker, so the next start checks the database.
    const db = new ProfileDatabase({ profileHome, forceQuickCheck: true, checkpointIntervalMs: 0, fault: options.fault })
    try {
      const schema = db.userVersion()
      if (schema <= TEXT_SCHEMA) return { schema, restored: 0 }
      if (schema > RESTORABLE_SCHEMA) fail('downgrade_unsupported', `Run database schema ${schema} is newer than this build (${RESTORABLE_SCHEMA}).`)
      const needed = spaceNeeded(statSync(path).size, packedTextBytes(db))
      if ((options.freeBytes ?? freeBytesOf)(db.directory) < needed)
        fail('storage_full', `This needs ${Math.ceil(needed / 1024 ** 2)} MB of free disk space for a while. Nothing was changed. Free some space and run it again.`)
      return { schema: TEXT_SCHEMA, restored: restoreTextPayloads(db) }
    } finally {
      db.close()
    }
  } finally {
    lease.release()
  }
}

function freeBytesOf(directory: string): number {
  const disk = statfsSync(directory)
  return Number(disk.bavail) * Number(disk.bsize)
}
