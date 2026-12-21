import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { assertLifecyclePathAsync } from './ResourceLifecycleStore'

/**
 * What a deleted thread kept outside its own folder in the profile, found from the records that name it and removed
 * with it (`ThreadDeleter`): its scheduled jobs, and its workflow and Try Agent records with the scratch folders, run
 * folders and change journals they own. Reads only the profile's workflow folders, which hold few records; never
 * another thread's folder. A record that names another thread, or that cannot be read, is left as it is. Worktrees are
 * not here: the worktree list keeps them (`WorktreeList.handToDeletedThread`). Nor are the copies of browser
 * captures, which a fork of the thread may still show.
 */

/** Profile folders whose records name the thread they belong to. */
const RECORD_ROOTS = ['workflow-agent-bindings', 'workflow-admissions', join('platform', 'workflows'), 'workflow-runs', 'agent-runs']
/** Folders inside a run that hold its material, never records of their own. */
const MATERIAL = new Set(['snapshots', 'staging', 'scripts', 'results', 'bundle', 'workspace', 'artifacts', 'cache'])
const MAX_DEPTH = 8
const MAX_RECORD_BYTES = 32 * 1024 * 1024

type JsonObject = Record<string, unknown>
const object = (value: unknown): JsonObject | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined
const text = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined

/** The thread a workflow record belongs to, as today's records name it. */
function ownerOf(data: JsonObject): string | undefined {
  const context = object(data.context) ?? object(data.manifest) ?? object(data.request) ?? object(data.scope)
  return text(data.parentThreadId) ?? text(data.threadId) ?? text(context?.threadId)
}

/** The paths to remove for one record of the thread's, found under `root`: the record itself, and the folders it owns. */
function ownedBy(profileHome: string, root: string, path: string, data: JsonObject): string[] {
  const paths = [path]
  const workspaces = join(profileHome, 'workflow-agent-bindings', 'workspaces')
  if (dirname(path) === workspaces && text(data.worktreePath)) {
    // A scratch folder without Git is the record's own; a Git worktree is on the worktree list, and only its change
    // journal goes.
    if (data.kind === 'scratch' && data.worktreePath === join(workspaces, basename(path, '.json'))) paths.push(data.worktreePath as string)
    else paths.push(`${path}.changes`)
  }
  // A run's manifest and an agent run's record own the folder they are in (never the root they were found under).
  if ((basename(path) === 'manifest.json' || basename(path) === 'run.json') && text(data.runId) && dirname(path) !== root) paths.push(dirname(path))
  return paths
}

async function* records(root: string, path: string, depth = 0): AsyncGenerator<{ path: string; data: JsonObject }> {
  let entry
  try { entry = await lstat(path) } catch { return }
  if (entry.isSymbolicLink()) return
  if (entry.isDirectory()) {
    if (depth > MAX_DEPTH) return
    let names: string[] = []
    try { names = (await readdir(path)).sort() } catch { return }
    for (const name of names) if (!MATERIAL.has(name)) yield* records(root, join(path, name), depth + 1)
    return
  }
  if (!path.endsWith('.json') || !entry.isFile() || entry.size > MAX_RECORD_BYTES) return
  try {
    const data = object(JSON.parse(await readFile(path, 'utf8')))
    if (data) yield { path, data }
  } catch { /* Not a record this delete can read: left as it is. */ }
}

export interface ThreadOwnDataDeps {
  profileId: string
  profileHome: string
  /**
   * The profile's lifecycle folder, where older versions kept a retired worktree's rebuild records
   * (`workspaces/<thread>/`) and cleanup's note that it retired one (`storage-cleanup/<thread>.json`).
   */
  lifecycleRoot: string
  /** The scheduled jobs bound to a thread, and how one is deleted (`ScheduledJobService`). */
  jobs?: { listJobs(): Array<{ id: string; threadId?: string }>; deleteJob(id: string): boolean }
}

/** Removes what `threadId` keeps outside its folder (see the top of this file). Safe to run again. */
export async function removeThreadOwnData(deps: ThreadOwnDataDeps, threadId: string): Promise<void> {
  for (const job of deps.jobs?.listJobs() ?? []) if (job.threadId === threadId) deps.jobs!.deleteJob(job.id)
  const remove = new Set<string>()
  for (const name of RECORD_ROOTS) {
    const root = join(deps.profileHome, name)
    for await (const { path, data } of records(root, root)) {
      if (ownerOf(data) !== threadId) continue
      if (data.profileId !== undefined && data.profileId !== deps.profileId) continue
      for (const owned of ownedBy(deps.profileHome, root, path, data)) remove.add(owned)
    }
  }
  remove.add(join(deps.lifecycleRoot, 'workspaces', threadId))
  remove.add(join(deps.lifecycleRoot, 'storage-cleanup', `${threadId}.json`))
  for (const path of remove) {
    // Only inside the profile, reached through no link.
    await assertLifecyclePathAsync(deps.profileHome, path)
    await rm(path, { recursive: true, force: true, maxRetries: 3 })
  }
}
