import { execRunner, type ExecutableRunner } from '../git/ghRunner'
import { DomainRpcError } from '../protocol/domainRegistry'

/** Where a project of this computer came from: its GitHub repository (`owner/name`) and the branch it is on. */
export interface ProjectSource {
  repository?: string
  branch?: string
}

export type GitRemotes = ReadonlyMap<string, string>

const SEGMENT = '[A-Za-z0-9][A-Za-z0-9_.-]{0,99}'
const GITHUB_REMOTE = new RegExp(`^(?:https?://(?:[^@/]+@)?(?:www\\.)?github\\.com/|ssh://git@github\\.com/|git@github\\.com:)(${SEGMENT})/(${SEGMENT})/?$`, 'i')

/** `owner/name` of a GitHub remote URL (https, ssh or scp form), or undefined for another host. */
export function githubRemote(url: string): string | undefined {
  const match = GITHUB_REMOTE.exec(url.trim())
  if (!match) return undefined
  return `${match[1]}/${match[2]!.replace(/\.git$/i, '')}`
}

/**
 * The GitHub repository and branch of a project folder, so another computer can clone the same one: `origin` when it is
 * on GitHub, else `upstream`, else the first remote that is. The branch is left out when the checkout is detached. A
 * folder without Git, or without a GitHub remote, answers what it has. Git failing otherwise (too slow, a folder Git
 * will not trust) throws, so the window says the read failed instead of "No GitHub remote".
 */
export async function projectSource(
  path: string,
  run: ExecutableRunner = execRunner,
  remotes = readProjectRemotes(path, run)
): Promise<ProjectSource> {
  const [urls, head] = await Promise.all([
    remotes,
    run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: path }).then((result) => result.stdout.trim(), () => '')
  ])
  const byName = new Map<string, string>()
  for (const [name, url] of urls) {
    const repository = githubRemote(url)
    if (repository) byName.set(name, repository)
  }
  const repository = byName.get('origin') ?? byName.get('upstream') ?? byName.values().next().value
  const branch = head && head !== 'HEAD' ? head : undefined
  return { ...(repository ? { repository } : {}), ...(branch ? { branch } : {}) }
}

/** The first fetch URL for each remote, as Git resolves it with the owner's configuration. */
export async function readProjectRemotes(path: string, run: ExecutableRunner = execRunner): Promise<GitRemotes> {
  const remotes = await run('git', ['remote', '-v'], { cwd: path, timeoutMs: 5_000 }).then((result) => result.stdout, (error: unknown) => {
    if (notARepository(error)) return ''
    throw new DomainRpcError('git_failed', `Could not read the project's Git remotes: ${gitReason(error)}`)
  })
  const byName = new Map<string, string>()
  for (const line of remotes.split(/\r?\n/)) {
    const match = /^(\S+)\s+(.+)\s+\(fetch\)$/.exec(line)
    if (match && !byName.has(match[1]!)) byName.set(match[1]!, match[2]!)
  }
  return byName
}

/** Git said the folder is no repository: it has no remote to clone, which is an answer, not a failure. */
function notARepository(error: unknown): boolean {
  const { stderr, message } = (error ?? {}) as { stderr?: unknown; message?: unknown }
  return /not a git repository/i.test(`${typeof stderr === 'string' ? stderr : ''} ${typeof message === 'string' ? message : ''}`)
}

/** Git's own first line of complaint, or the error's message. */
function gitReason(error: unknown): string {
  const { stderr, message } = (error ?? {}) as { stderr?: unknown; message?: unknown }
  const line = (typeof stderr === 'string' ? stderr : '').split(/\r?\n/).map((entry) => entry.trim()).find(Boolean)
  return line ?? (typeof message === 'string' && message ? message : 'Git failed')
}
