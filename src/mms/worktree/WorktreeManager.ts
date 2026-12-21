import { access, readdir, stat } from 'fs/promises'
import { GIT_NULL_DEVICE } from '../git/gitNullDevice'
import { basename, join, resolve, sep } from 'path'
import { guardedGit, HOOK_EVENTS, type RepositoryGit } from '../git/repoPrograms'
import { RepositoryContext } from './RepositoryContext'
import { WorktreeIdentity } from './WorktreeIdentity'
import { resolveRepositoryIdentityAsync } from '../git/RepositoryIdentity'
import { getMousseHomeDir } from '../data/paths'
import { placeAgentWorktreeBase } from './worktreeLayout'
import { addWorktree, worktreeCheckoutPlan } from './worktreeCheckout'
import { recordWorktreeMade, type WorktreeOwner } from './WorktreeList'


/** `existsSync` without blocking the daemon. */
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)

export interface WorktreeInfo {
  path: string
  branch: string
  repositoryRoot?: string
  baseSha?: string
}

export interface GhostWorktreeEntry {
  path: string
  name: string
  reason: string
}

export interface OrphanWorktreeReport {
  /** Absolute base directory scanned (`.mousse-worktrees`). */
  basePath: string
  /** Directories that look like Mousse agent worktrees and match known agent records. */
  knownAgentDirs: string[]
  /**
   * Directories under the base path that are not registered git worktrees and are not
   * known agent paths — e.g. typo / progress-only folders. Reported only; never auto-deleted.
   */
  ghostDirectories: GhostWorktreeEntry[]
  /** Git worktree paths under the base that do not match any known agent record. */
  staleGitWorktrees: Array<{ path: string; branch?: string }>
  /** Known agent paths that still exist on disk (recoverable). */
  recoverableKnown: WorktreeInfo[]
}

/**
 * Matches directories created by createWorktree: `agent-` + first 8 chars of agentId.
 * Agent ids are normally UUIDs (hex), but tests and tooling may use other prefixes.
 */
const AGENT_DIR_PATTERN = /^agent-[0-9a-z][0-9a-z_-]{2,63}$/i

export class WorktreeManager {
  private repoRoot: string
  private worktreesBase: string
  private repository?: RepositoryContext

  constructor(repoRoot: string, private readonly installationHome = getMousseHomeDir()) {
    if (!repoRoot?.trim()) throw new Error('WorktreeManager requires an explicit repository path.')
    this.repoRoot = resolve(repoRoot)
    this.worktreesBase = join(this.repoRoot, '.mousse-worktrees')
  }

  /** Git for the repository; no program the repository configures runs. */
  private get git(): RepositoryGit {
    return this.repository?.git ?? guardedGit(this.repoRoot)
  }

  async init(): Promise<void> {
    // Keep the caller's path spelling for filesystem-facing results. On macOS,
    // Git often canonicalizes /var to /private/var; replacing repoRoot with
    // RepositoryContext.root would make scans miss directories created through
    // the user's original path and would return paths that cannot be matched by
    // callers. RepositoryContext still owns the canonical Git command context.
    this.repository = await RepositoryContext.open(this.repoRoot)
    // `.mousse-worktrees` is only read: older versions made agent worktrees there, and the orphan scan
    // still reports what it finds. Nothing is created in the person's repository, and a folder that is
    // already there is left as it is.
    this.worktreesBase = join(this.repoRoot, '.mousse-worktrees')
  }

  private async getRepository(): Promise<RepositoryContext> {
    if (!this.repository) await this.init()
    return this.repository!
  }

  private async repositoryFor(worktreeInfo: WorktreeInfo): Promise<RepositoryContext> {
    return worktreeInfo.repositoryRoot
      ? RepositoryContext.open(worktreeInfo.repositoryRoot)
      : this.getRepository()
  }

  getRepoRoot(): string {
    return this.repoRoot
  }

  getWorktreesBase(): string {
    return this.worktreesBase
  }

  setRepoRoot(repoRoot: string): void {
    if (!repoRoot?.trim()) throw new Error('WorktreeManager requires an explicit repository path.')
    this.repoRoot = resolve(repoRoot)
    this.worktreesBase = join(this.repoRoot, '.mousse-worktrees')
    this.repository = undefined
  }

  async createWorktree(
    agentId: string,
    repositoryPath = this.repoRoot,
    baseSha?: string,
    beforeCreate?: (info: WorktreeInfo) => void,
    /**
     * `worktreeFolder`: the worktree folder the person chose (Settings → Storage); unset for Mousse's own. `owner`: who the
     * worktree is recorded for in the worktree list (`WorktreeList`), a dispatch job.
     */
    options?: { safeCheckout?: boolean; worktreeFolder?: string; owner?: WorktreeOwner }
  ): Promise<WorktreeInfo> {
    const repository = await RepositoryContext.open(repositoryPath)
    const repositoryId = (await resolveRepositoryIdentityAsync(repository.root, { requireMutationCapability: true })).key
    const worktreesBase = await placeAgentWorktreeBase({ home: this.installationHome, folder: options?.worktreeFolder, repositoryId, projectName: basename(repository.root) })
    const identity = WorktreeIdentity.forAgent(worktreesBase, agentId)
    if (await exists(identity.path)) {
      throw new Error(`Refusing to reuse existing agent worktree path: ${identity.path}`)
    }
    const branchExists = await repository.git.raw(['show-ref', '--verify', `refs/heads/${identity.branch}`])
      .then(() => true).catch(() => false)
    if (branchExists) throw new Error(`Refusing to reuse existing agent branch: ${identity.branch}`)

    try {
      const { git: checkoutGit, safety } = options?.safeCheckout
        ? await safeWorktreeGit(repository.root)
        : { git: repository.git, safety: [] }
      baseSha ??= (await repository.git.raw(['rev-parse', 'HEAD'])).trim()
      // The plan's pattern file is read before anything is made (`worktreeCheckout.ts`); a missing one refuses the worktree.
      const plan = await worktreeCheckoutPlan(repository.root)
      beforeCreate?.({ path: identity.path, branch: identity.branch, repositoryRoot: repository.root, baseSha })
      const owner = options?.owner
      // In the worktree list as soon as Git has added it.
      const afterAdd = owner ? () => recordWorktreeMade(this.installationHome, { path: identity.path, repositoryId, branch: identity.branch, owner }) : undefined
      await addWorktree({ cwd: repository.root, worktreePath: identity.path, add: ['-b', identity.branch, identity.path, baseSha], plan, prefix: safety, afterAdd })
      await checkoutGit.raw([...safety, 'update-ref', '--no-deref', `refs/mousse/agents/${agentId}/base`, baseSha])
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(`Failed to create isolated Git worktree ${identity.branch}: ${message}`)
    }
    return { path: identity.path, branch: identity.branch, repositoryRoot: repository.root, baseSha }
  }

  /**
   * Whether an agent still has an isolated branch/directory that can be finalized.
   * This deliberately does not trust the persisted agent status: older sessions could
   * mark a worker "completed" when it was merely ready to merge.
   */
  async hasMergeCandidate(worktreeInfo: WorktreeInfo): Promise<boolean> {
    const repository = await this.repositoryFor(worktreeInfo)
    return repository.git.raw(['show-ref', '--verify', `refs/heads/${worktreeInfo.branch}`])
      .then(() => exists(worktreeInfo.path))
      .catch(() => false)
  }

  /**
   * Read-only scan for orphan / ghost entries under `.mousse-worktrees`.
   * Never deletes.
   */
  async scanOrphanWorktrees(known: WorktreeInfo[] = []): Promise<OrphanWorktreeReport> {
    const basePath = this.worktreesBase
    const knownNormalized = known.map((entry) => ({
      path: resolve(entry.path),
      branch: entry.branch
    }))
    const knownPathSet = new Set(knownNormalized.map((entry) => entry.path))

    const ghostDirectories: GhostWorktreeEntry[] = []
    const knownAgentDirs: string[] = []
    const recoverableKnown: WorktreeInfo[] = []

    if (await exists(basePath)) {
      for (const name of await readdir(basePath)) {
        const full = resolve(basePath, name)
        let isDir = false
        try {
          isDir = (await stat(full)).isDirectory()
        } catch {
          continue
        }
        if (!isDir) continue

        if (knownPathSet.has(full)) {
          knownAgentDirs.push(full)
          const match = knownNormalized.find((entry) => entry.path === full)
          if (match) recoverableKnown.push(match)
          continue
        }

        const isAgentNamed = AGENT_DIR_PATTERN.test(name)
        const looksLikeGitWorktree = await exists(join(full, '.git'))
        if (!looksLikeGitWorktree) {
          ghostDirectories.push({
            path: full,
            name,
            reason: isAgentNamed
              ? 'Agent-named directory without a Git worktree metadata file (possible typo or progress-only folder)'
              : 'Non-Git directory under .mousse-worktrees (not an agent worktree)'
          })
        } else if (!isAgentNamed) {
          ghostDirectories.push({
            path: full,
            name,
            reason: 'Git checkout under .mousse-worktrees with a non-agent directory name'
          })
        }
      }
    }

    const staleGitWorktrees: Array<{ path: string; branch?: string }> = []
    await this.getRepository()
    const listed = await this.listGitWorktreesUnderBase()
    for (const entry of listed) {
      const resolved = resolve(entry.path)
      if (knownPathSet.has(resolved)) continue
      // Primary worktree (repo root) is never an orphan agent tree.
      if (resolve(entry.path) === resolve(this.repoRoot)) continue
      if (!resolved.startsWith(resolve(this.worktreesBase) + sep) && resolved !== resolve(this.worktreesBase)) continue
      staleGitWorktrees.push(entry)
    }

    return {
      basePath,
      knownAgentDirs,
      ghostDirectories,
      staleGitWorktrees,
      recoverableKnown
    }
  }

  private async listGitWorktreesUnderBase(): Promise<Array<{ path: string; branch?: string }>> {
    try {
      const raw = await this.git.raw(['worktree', 'list', '--porcelain'])
      const entries: Array<{ path: string; branch?: string }> = []
      let current: { path?: string; branch?: string } = {}
      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith('worktree ')) {
          if (current.path) entries.push({ path: current.path, branch: current.branch })
          current = { path: line.slice('worktree '.length).trim() }
        } else if (line.startsWith('branch ')) {
          const ref = line.slice('branch '.length).trim()
          current.branch = ref.replace(/^refs\/heads\//, '')
        } else if (line === '') {
          if (current.path) entries.push({ path: current.path, branch: current.branch })
          current = {}
        }
      }
      if (current.path) entries.push({ path: current.path, branch: current.branch })
      return entries
    } catch {
      return []
    }
  }
}


/**
 * The ignored files in a worktree, as removing it would delete them, or the paths with uncommitted changes (`dirty`):
 * every path `git status --porcelain --ignore-submodules=none` lists, untracked ones included, which is what Git's own
 * removal checks. A repository of its own inside an ignored folder is listed apart: a copy cannot hold it.
 */
export async function ignoredFilesOf(git: (args: string[]) => Promise<string>): Promise<{ dirty: string[] } | { files: string[]; repositories: string[] }> {
  const status = (await git(['status', '--porcelain', '-z', '--ignore-submodules=none'])).split('\0')
  const dirty: string[] = []
  for (let index = 0; index < status.length; index += 1) {
    const entry = status[index]!
    if (entry.length < 4) continue
    dirty.push(entry.slice(3))
    // A rename or copy, staged or not, is followed by the path it came from.
    if (/[RC]/.test(entry.slice(0, 2))) index += 1
  }
  if (dirty.length) return { dirty }
  const listed = (await git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard'])).split('\0').filter(Boolean)
  return { files: listed.filter((path) => !path.endsWith('/')), repositories: listed.filter((path) => path.endsWith('/')) }
}

/**
 * Disable external content drivers only for explicitly isolated worktree operations. `safety` holds the `-c`
 * overrides that switch off hooks, the file system monitor and every configured clean, smudge and process
 * filter; a thread worktree that holds a pull request's commits keeps the same values in its own configuration.
 */
export async function safeWorktreeGit(repositoryRoot: string, options: { allowPinnedFilters?: boolean } = {}): Promise<{ git: RepositoryGit; safety: string[] }> {
  const git = guardedGit(repositoryRoot, { isolatedCheckout: true })
  const safety = ['-c', `core.hooksPath=${GIT_NULL_DEVICE}`, '-c', 'core.fsmonitor=false', ...HOOK_EVENTS.flatMap((event) => ['-c', `hook.${event}.enabled=false`])]
  // Git LFS and other inherited drivers must never execute on dispatched content,
  // including Git's dirty-file check before worktree removal.
  const configuration = await git.raw([...safety, 'config', '--null', '--show-scope', '--list'])
  const drivers = new Set<string>()
  const entries = configuration.split('\0')
  // With --null --show-scope, Git emits scope NUL key LF value NUL pairs.
  for (let index = 0; index < entries.length - 1; index += 2) {
    const scope = entries[index]
    const match = /^filter\.(.+)\.(smudge|process|clean|required)\n/i.exec(entries[index + 1])
    const pinned = options.allowPinnedFilters && scope === 'worktree' && match?.[0] === entries[index + 1]
    if (match && !pinned && ['local', 'worktree'].includes(scope) && match[2].toLowerCase() !== 'required') {
      throw new Error('Safe checkout refuses configured external clean, smudge or process filters.')
    }
    if (match) drivers.add(match[1])
  }
  for (const driver of drivers) {
    if (/[=\n\r]/.test(driver)) {
      throw new Error('Safe checkout refuses a filter driver name it cannot override.')
    }
    for (const command of ['smudge', 'clean', 'process']) {
      safety.push('-c', `filter.${driver}.${command}=`)
    }
    safety.push('-c', `filter.${driver}.required=false`)
  }
  return { git, safety }
}
