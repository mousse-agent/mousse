import { createInterface } from 'node:readline'
import { gitDirectoryEnvAsync } from '../git/gitEnv'
import { READ_ONLY_GIT_ENV } from '../git/readOnlyGit'
import { activeHiddenStore, checkStoreCommandAsync, hiddenStoreEnv } from '../git/hiddenStore'
import { repoProgramEnv, withoutRepoProgramsAsync } from '../git/repoPrograms'
import { gitRunError, runGitProcess } from '../git/runGitProcess'
import { gitEnvFor, gitFile } from '../git/gitExecutable'
import { spawnGit } from '../git/gitSpawn'
import { timeGitChild } from '../diagnostics/turnBoundary'

/**
 * Git for lifecycle work, without blocking the daemon: it waits until the folder's volume answers, runs the central
 * check, and the command with a 30-second limit. A failure carries Git's `status`, `stdout` and `stderr`.
 * `beforeStart` runs after Git preparation and again immediately before the command starts. It can instead return a
 * promise for a final synchronous check, which then runs immediately before the command starts.
 */
export async function lifecycleGitAsync(cwd: string, args: string[], input?: string, maxBuffer = 32 * 1024 * 1024, env?: NodeJS.ProcessEnv, beforeStart?: () => void | Promise<() => void>): Promise<string> {
  const argv = await withoutRepoProgramsAsync(cwd, args, { stdin: input, env })
  const runEnv = repoProgramEnv({ ...process.env, ...await gitDirectoryEnvAsync(cwd), ...env })
  // A check that reads first returns a promise for its final synchronous check: the reads run now, and that check right
  // before Git starts (after any wait for its disk), with nothing awaited in between. A synchronous check runs now and then.
  const admission = beforeStart?.()
  const final: (() => void) | undefined = admission
    ? await admission
    : beforeStart
      ? () => { void beforeStart() }
      : undefined
  const ran = await runGitProcess(argv, { cwd, input, env: runEnv, timeout: 30_000, maxBuffer, beforeStart: final })
  if (ran.error || ran.status !== 0) throw gitRunError(argv, ran)
  return ran.stdout.trimEnd()
}
/** Creates a fresh branch with a marker its caller can prove belongs to this Git command. */
export async function createLoggedBranchAsync(cwd: string, ref: string, sha: string, message: string): Promise<void> {
  await lifecycleGitAsync(cwd, ['update-ref', '--no-deref', '--create-reflog', '-m', message, ref, sha, '0'.repeat(sha.length)])
}

/** Let Git lock and verify the named refs before the caller checks their provenance. */
export async function verifiedRefTransactionAsync(cwd: string, commands: string, verify: () => boolean | Promise<boolean>, message?: string): Promise<boolean> {
  const prepare = `start\n${commands}prepare\n`
  const command = ['update-ref', '--no-deref', '--stdin', ...(message ? ['--create-reflog', '-m', message] : [])]
  const args = await withoutRepoProgramsAsync(cwd, command, { stdin: prepare + 'commit\n' })
  const env = gitEnvFor(repoProgramEnv({ ...process.env, ...await gitDirectoryEnvAsync(cwd) }))
  return new Promise((resolve, reject) => {
    const child = timeGitChild(() => spawnGit(gitFile(), args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }))
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let verified: boolean | undefined
    let failure: unknown
    let stderr = ''
    const timer = setTimeout(() => {
      failure = new Error('Git timed out updating branch references')
      child.stdin.end()
    }, 30_000)
    child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr = (stderr + data).slice(-4096) })
    child.stdin.on('error', (error) => { failure ??= error })
    child.on('error', (error) => { failure ??= error })
    child.on('close', (code) => {
      clearTimeout(timer)
      lines.close()
      if (failure) reject(failure)
      else if (code !== 0 || verified === undefined) reject(new Error(stderr.trim() || 'Git could not update branch references'))
      else resolve(verified)
    })
    lines.on('line', (line) => {
      if (line !== 'prepare: ok' || failure) return
      // Do not release Git's locks while the caller is verifying or updating another ref under them.
      clearTimeout(timer)
      void Promise.resolve().then(verify).then((result) => {
        if (failure) return
        verified = result
        child.stdin.end(verified ? 'commit\n' : 'abort\n')
      }, (error) => {
        if (failure) return
        failure = error
        child.stdin.end('abort\n')
      })
    })
    child.stdin.write(prepare)
  })
}

export async function branchCheckedOutAsync(cwd: string, ref: string): Promise<boolean> {
  const listing = await lifecycleReadAsync(cwd, ['worktree', 'list', '--porcelain', '-z'])
  return listing.split('\0').includes(`branch ${ref}`)
}

/** A ref lock blocks branch writers, but Git can still switch a worktree onto the branch while it is held. */
export async function deleteVerifiedBranchAsync(cwd: string, ref: string, sha: string, verify: () => boolean | Promise<boolean>): Promise<boolean> {
  const deleted = await verifiedRefTransactionAsync(cwd, `delete ${ref} ${sha}\n`, async () => {
    if (await isSymbolicRefAsync(cwd, ref)) return false
    return verify()
  })
  if (!deleted) return false
  try {
    if (!await branchCheckedOutAsync(cwd, ref)) return true
  } catch {
    // When the worktree inventory cannot be verified, keep the branch.
  }
  try {
    await createLoggedBranchAsync(cwd, ref, sha, 'mousse: preserve checked out branch')
  } catch (error) {
    // A replacement can take the name after the delete. Leave it alone if it now resolves.
    if (!await readDirectLifecycleRefAsync(cwd, ref)) throw error
  }
  return false
}

/** A lifecycle read (a preview, the checks before a delete): it never refreshes the index and never fetches a missing object. */
export function lifecycleReadAsync(cwd: string, args: string[], input?: string, maxBuffer?: number): Promise<string> {
  return lifecycleGitAsync(cwd, args, input, maxBuffer, READ_ONLY_GIT_ENV)
}
async function isSymbolicRefAsync(cwd: string, ref: string): Promise<boolean> {
  try {
    await lifecycleReadAsync(cwd, ['symbolic-ref', '-q', ref])
    return true
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error
    return false
  }
}

/** Never treat an unreadable reference as absent, and never dereference an owned symbolic ref. */
export async function readDirectLifecycleRefAsync(cwd: string, ref: string): Promise<string | undefined> {
  const store = activeHiddenStore(cwd)
  const run = async (args: string[]) => {
    const argv = store ? ['--no-optional-locks', ...args] : await withoutRepoProgramsAsync(cwd, args)
    if (store) await checkStoreCommandAsync(store, cwd, argv)
    const env = repoProgramEnv({ ...process.env, ...(store ? {} : await gitDirectoryEnvAsync(cwd)), ...READ_ONLY_GIT_ENV })
    const result = await runGitProcess(argv, { cwd, env: store ? hiddenStoreEnv(store, env) : env, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 })
    return { argv, result }
  }
  const { argv, result: symbolic } = await run(['symbolic-ref', '-q', ref])
  if (symbolic.status === 0 && !symbolic.error) throw new Error('Symbolic resource reference is not cleanup authority: ' + ref)
  if (symbolic.status !== 1 || symbolic.error) throw gitRunError(argv, symbolic)
  const { result: listing } = await run(['for-each-ref', '--format=%(refname)%00%(objectname)', ref])
  // Git may warn about a corrupt loose ref while exiting successfully and omitting it.
  if (listing.error || listing.status !== 0 || listing.stderr.trim()) throw new Error(`Resource reference inventory is unreadable: ${ref}`)
  const row = listing.stdout.split(/\r?\n/).find((entry) => entry.split('\0')[0] === ref)
  if (!row) return undefined
  const sha = row.split('\0')[1]
  if (!sha || !/^[a-f0-9]{40,64}$/.test(sha) || /^0+$/.test(sha)) throw new Error(`Existing resource reference is malformed or unreadable: ${ref}`)
  return sha
}
/** Whether Git exits 0 for a question it answers by its status alone (`merge-base --is-ancestor`, `cat-file -e`). */
export async function gitSucceeds(cwd: string, args: string[]): Promise<boolean> {
  const argv = await withoutRepoProgramsAsync(cwd, args)
  return (await runGitProcess(argv, { cwd, env: repoProgramEnv() })).status === 0
}

/** What reading one ref found: its commit, absent (`sha` unset), or why it can't be read. */
export type DirectRef = { sha?: string; error?: undefined } | { error: string; sha?: undefined }

/**
 * Bytes of ref names per Git process. Windows limits a whole command line to 32,767 characters, and the central check
 * adds its own options (`withoutRepoProgramsAsync`), so a long list is read in parts well below that.
 */
const REF_ARGUMENT_BYTES = 12_000

/**
 * The commits `refs` point at in the repository at `cwd`, for comparing with values Mousse recorded, one Git process
 * per part of the list instead of two per ref (`readDirectLifecycleRefAsync`). Names are matched exactly (Git's patterns
 * match whole folders too). A symbolic ref reads as an error, never as its target. A ref Git leaves out of the listing
 * reads as absent; that includes a symbolic ref whose target is missing, which Git skips without a word, so the answer
 * is only for comparing with an expected commit, where absent and unreadable both differ.
 *
 * When Git warns or fails (a corrupt loose ref makes it warn and leave that ref out), that part is read again ref by
 * ref, so one broken ref is an error for that ref alone and not for every pin in the repository.
 */
export async function readDirectRefsAsync(cwd: string, refs: readonly string[]): Promise<Map<string, DirectRef>> {
  const result = new Map<string, DirectRef>()
  const wanted = [...new Set(refs)]
  const parts: string[][] = []
  for (let part: string[] = [], bytes = 0, index = 0; index < wanted.length; index++) {
    const ref = wanted[index]!
    if (part.length && bytes + ref.length + 1 > REF_ARGUMENT_BYTES) { parts.push(part); part = []; bytes = 0 }
    part.push(ref); bytes += ref.length + 1
    if (index === wanted.length - 1) parts.push(part)
  }
  for (const part of parts) {
    const args = ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ...part]
    const listing = await runGitProcess(await withoutRepoProgramsAsync(cwd, args), { cwd, env: repoProgramEnv({ ...process.env, ...await gitDirectoryEnvAsync(cwd), ...READ_ONLY_GIT_ENV }), timeout: 30_000, maxBuffer: 32 * 1024 * 1024 })
    if (listing.error || listing.status !== 0 || listing.stderr.trim()) {
      for (const ref of part) {
        try { result.set(ref, { sha: await readDirectLifecycleRefAsync(cwd, ref) }) }
        catch (error) { result.set(ref, { error: (error as Error).message }) }
      }
      continue
    }
    const inPart = new Set(part)
    for (const row of listing.stdout.split(/\r?\n/)) {
      const [name, sha, symref] = row.split('\0')
      if (!name || !inPart.has(name)) continue
      if (symref) result.set(name, { error: `Symbolic resource reference is not cleanup authority: ${name}` })
      else if (!sha || !/^[a-f0-9]{40,64}$/.test(sha) || /^0+$/.test(sha)) result.set(name, { error: `Existing resource reference is malformed or unreadable: ${name}` })
      else result.set(name, { sha })
    }
    for (const ref of part) if (!result.has(ref)) result.set(ref, {})
  }
  return result
}
