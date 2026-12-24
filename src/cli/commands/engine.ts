import { existsSync, lstatSync, readdirSync, type Dirent } from 'fs'
import { join } from 'path'
import type { CliGlobals, ParsedArgs } from '../parseArgs'
import { exitWithError, formatTable, writeOutput } from '../output'
import { resolveMousseHome } from '../paths'
import { ENGINE_HELP } from '../help'
import { createInstallationPaths } from '../../mms/profiles/paths'
import { ProfileManager } from '../../mms/profiles/ProfileManager'
import { RunFsck, type FsckFinding } from '../../mms/run/fsck/RunFsck'
import { prepareDowngrade } from '../../mms/run/prepareDowngrade'
import { MOUSSE_MCP_TOKEN_ENV } from '../../mms/run/mcp/attachment'
import { runStdioBridge } from '../../mms/run/mcp/stdioBridge'
import { acquireMmsOwnerLease } from '../../mms/ownership/MmsOwnerLease'
import { THREAD_DB_FILE, ThreadDbEngine } from '../../mms/data/threadDb/threadDbEngine'

/**
 * Local Run Engine maintenance commands. These read the profile's run state directly from disk
 * and do not need a daemon connection. `prepare-downgrade`, `compress-threads` and
 * `restore-threads` write, and only while no service runs.
 */
export async function runEngine(args: ParsedArgs): Promise<void> {
  const { globals, subcommand } = args

  if (!subcommand || subcommand === 'help' || globals.help) {
    process.stdout.write(ENGINE_HELP)
    return
  }

  switch (subcommand) {
    case 'fsck': {
      const findings = new RunFsck({ profileHome: resolveLocalProfileHome(globals) }).check()
      writeOutput(globals.mode, findings, (data) => {
        const rows = data as FsckFinding[]
        if (rows.length === 0) return 'No findings.'
        return formatTable([
          ['SEVERITY', 'CODE', 'MESSAGE'],
          ...rows.map((finding) => [finding.severity, finding.code, finding.message])
        ])
      })
      if (findings.some((finding) => finding.severity === 'error')) process.exitCode = 1
      break
    }
    case 'prepare-downgrade': {
      const result = await prepareDowngrade({ homeDir: resolveMousseHome(globals.homeDir || undefined), profile: globals.profile })
      writeOutput(globals.mode, result, () =>
        result.schema === null
          ? 'This profile has no run database. Nothing to do.'
          : result.restored === 0
            ? `The run database is ready for the earlier version (schema ${result.schema}).`
            : `The run database is ready for the earlier version (schema ${result.schema}). Compressed events put back as text: ${result.restored}.`
      )
      break
    }
    case 'compress-threads':
    case 'restore-threads': {
      const result = await convertThreads(globals, subcommand === 'compress-threads' ? 'compress' : 'restore')
      writeOutput(globals.mode, result, () => [
        `${result.converted} of ${result.threads} threads converted, ${result.failed.length} failed.`,
        `Thread databases: ${megabytes(result.bytesBefore)} before, ${megabytes(result.bytesAfter)} now.`,
        ...(result.notRebuilt ? [`${result.notRebuilt} could not give their free space back (is the disk full?). They reuse it as they grow.`] : []),
        ...result.failed.map(({ folder, error }) => `Not converted, left as it was: ${folder}: ${error}`),
        ...(subcommand === 'compress-threads'
          ? [`Older versions of Mousse cannot open compressed threads. Before going back to one, run: ${restoreCommand(globals)}`]
          : result.failed.length
            ? ['Do not go back to an older version yet: it may not be able to open what is named above.']
            : ['This was one profile. Before going back to an older version, restore every profile you compressed (--profile).'])
      ].join('\n'))
      if (result.failed.length) process.exitCode = 1
      break
    }
    case 'mcp-stdio': {
      // Relays a stdio MCP client to the daemon's Mousse MCP server (SPEC §15.1). stdout carries
      // JSON-RPC only; the token comes from the environment (or --token) and is never printed.
      const url = args.flags.get('url')
      const tokenFlag = args.flags.get('token')
      const token = typeof tokenFlag === 'string' ? tokenFlag : process.env[MOUSSE_MCP_TOKEN_ENV]
      if (typeof url !== 'string' || !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(url))
        throw new Error('engine mcp-stdio requires --url http://127.0.0.1:<port>/mcp')
      if (!token) throw new Error(`engine mcp-stdio requires --token or ${MOUSSE_MCP_TOKEN_ENV}`)
      await runStdioBridge({ url, token, input: process.stdin, output: process.stdout })
      break
    }
    default:
      exitWithError(`Unknown engine subcommand: ${subcommand}`, globals.mode)
  }
}

interface ThreadConversion { threads: number; converted: number; notRebuilt: number; bytesBefore: number; bytesAfter: number; failed: Array<{ folder: string; error: string }> }

/**
 * The command that undoes `compress-threads` for the same profile. A home is named in words, not in the command: each
 * shell quotes a path its own way, and a wrong one would restore another home. A profile's id or slug needs no quotes.
 */
const restoreCommand = ({ homeDir, profile }: CliGlobals): string =>
  `mousse-cli ${profile ? `--profile ${profile} ` : ''}engine restore-threads${homeDir ? ' (with the same --home as now)' : ''}`

const megabytes = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`

/**
 * Converts every thread database of the profile, in the trash too (a thread restored later must open as well). It holds
 * the home as the service does, so no service runs or starts meanwhile: converting a large thread takes longer than a
 * save waits for its database. Each thread is converted on its own; one that fails is left as it was.
 */
async function convertThreads(globals: CliGlobals, to: 'compress' | 'restore'): Promise<ThreadConversion> {
  const profileHome = resolveLocalProfileHome(globals)
  // A mistyped home would otherwise answer "0 threads, nothing failed", which reads as ready for an older version.
  if (!existsSync(join(profileHome, 'thread-data'))) throw new Error(`${profileHome} holds no Mousse threads. Check --home and --profile.`)
  const lease = await acquireMmsOwnerLease(resolveMousseHome(globals.homeDir || undefined), { kind: 'cli', waitMs: 0 })
  try {
    const engine = new ThreadDbEngine({ idleCloseMs: 0 })
    const result: ThreadConversion = { threads: 0, converted: 0, notRebuilt: 0, bytesBefore: 0, bytesAfter: 0, failed: [] }
    const failed = (folder: string, error: unknown): void => {
      result.failed.push({ folder, error: error instanceof Error ? error.message : String(error) })
    }
    for (const root of ['thread-data', join('trash', 'threads')]) for (const folder of threadFolders(join(profileHome, root), failed)) {
      result.threads += 1
      try {
        const done = engine.convertPayloads(folder, to)
        result.bytesBefore += done.bytesBefore
        result.bytesAfter += done.bytesAfter
        if (done.changed) result.converted += 1
        if (done.changed && !done.rebuilt) result.notRebuilt += 1
      } catch (error) {
        failed(folder, error)
      }
    }
    return result
  } finally {
    lease.release()
  }
}

/**
 * The folders under `root` that hold a thread database, found as the engine finds it (any letter case where the drive
 * ignores it). What is passed over is reported, never silent: "nothing failed" is what allows going back to an older
 * version. `root` itself may be a link, as the service follows it; a link below it is reported.
 */
function* threadFolders(root: string, failed: (folder: string, error: unknown) => void): Generator<string> {
  if (!existsSync(root)) return
  const database = join(root, THREAD_DB_FILE)
  if (existsSync(database)) {
    if (lstatSync(database).isSymbolicLink()) failed(database, 'it is a link, which is not followed')
    else yield root
    return
  }
  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    failed(root, error)
    return
  }
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isSymbolicLink()) failed(path, 'it is a link, which is not followed')
    else if (entry.isDirectory()) yield* threadFolders(path, failed)
  }
}

/** Resolve the selected (or default) profile root from the installation manifest on disk. */
function resolveLocalProfileHome(globals: CliGlobals): string {
  const installation = createInstallationPaths(resolveMousseHome(globals.homeDir || undefined))
  if (!existsSync(installation.installationManifest)) {
    if (globals.profile) {
      throw new Error(`No profiles are initialized in ${installation.homeDir}; cannot select --profile ${globals.profile}.`)
    }
    // Pre-profile installations keep their state directly in MOUSSE_HOME.
    return installation.homeDir
  }
  const manager = ProfileManager.open(installation)
  return manager.getPaths(globals.profile ?? manager.getDefaultProfileId()).root
}
