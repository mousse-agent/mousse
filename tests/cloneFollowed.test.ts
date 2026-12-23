/**
 * A clone that is followed: what Git's lines say about where it is, why one failed, and a real clone (GitHub CLI
 * replaced by a script that runs Git on a local repository) that reports, is cancelled, goes silent or fails.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { GitHubService } from '../src/mms/git/GitHubService'
import { GitService } from '../src/mms/git/GitService'
import { cloneProgressOf } from '../src/mms/git/cloneOutput'
import { execRunner } from '../src/mms/git/ghRunner'
import { cloneHere } from '../src/mms/sourceControl/cloneHere'
import { cloneFailureReason, cloneFailureText, CLONE_FAILURE_REASONS } from '../src/shared/cloneFailure'
import type { GitOperationEvent } from '../src/shared/types'

const MIB = 1024 ** 2
const USER = { via: 'button', label: 'Clone repository' } as const

describe('what a line of git clone says', () => {
  // Lines of Git 2.50 cloning cli/cli, and the forms its source prints besides.
  it.each([
    ["Cloning into '/x/checkout'...", { stage: 'connecting' }],
    ['remote: Enumerating objects: 286, done.', { stage: 'preparing' }],
    ['remote: Counting objects:  57% (164/286)', { stage: 'preparing', percent: 57 }],
    ['remote: Compressing objects: 100% (154/154), done.', { stage: 'preparing', percent: 100 }],
    ['Receiving objects:  27% (27392/101451), 25.50 MiB | 4.50 MiB/s', { stage: 'downloading', percent: 27, receivedBytes: 25.5 * MIB, bytesPerSecond: 4.5 * MIB }],
    ['Receiving objects:   0% (1/101451)', { stage: 'downloading', percent: 0 }],
    ['Receiving objects: 100% (3/3), 512 bytes | 512.00 KiB/s, done.', { stage: 'downloading', percent: 100, receivedBytes: 512, bytesPerSecond: 512 * 1024 }],
    ['Resolving deltas:  35% (24388/69674)', { stage: 'unpacking', percent: 35 }],
    ['Updating files:  80% (800/1000)', { stage: 'files', percent: 80 }],
    ['Filtering content:  50% (1/2), 1.00 GiB | 2.00 MiB/s', { stage: 'large_files', percent: 50, receivedBytes: 1024 * MIB, bytesPerSecond: 2 * MIB }],
    ['remote: Total 101451 (delta 180), reused 132 (delta 132)', undefined],
    ["warning: templates not found in '/x'", undefined],
    ['fatal: early EOF', undefined]
  ])('%s', (line, progress) => {
    expect(cloneProgressOf(line)).toEqual(progress)
  })
})

describe('why a clone failed', () => {
  // Texts of GitHub CLI 2.105 and Git 2.50, and of an older Mousse, which wraps them.
  it.each([
    ["GraphQL: Could not resolve to a Repository with the name 'acme/none'. (repository)", 'no_access'],
    ["remote: Repository not found.\nfatal: repository 'https://github.com/acme/none.git/' not found", 'no_access'],
    ["fatal: unable to access 'https://github.com/acme/web-app/': The requested URL returned error: 403", 'no_access'],
    ['To get started with GitHub CLI, please run:  gh auth login', 'signed_out'],
    ['GitHub CLI is not authenticated. Run “gh auth login” in a terminal. You are not logged into any GitHub hosts.', 'signed_out'],
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'signed_out'],
    ['git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', 'ssh_key'],
    // Offline, GitHub CLI also calls its token invalid and asks to sign in again.
    ['GitHub CLI is not authenticated. Run “gh auth login” in a terminal. The token in keyring is invalid. Get "https://api.github.com/": dial tcp: connect: connection refused', 'network'],
    ["fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com", 'network'],
    // A full disk also ends the download early.
    ['fatal: write error: No space left on device\nfatal: fetch-pack: invalid index-pack output', 'disk_full'],
    ['fatal: cannot create directory: There is not enough space on the disk.', 'disk_full'],
    ['error: RPC failed; curl 18 transfer closed\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output', 'interrupted'],
    ["fatal: could not create work tree dir '/x': Permission denied", 'not_writable'],
    ['error: unable to create file a/b/c: Filename too long\nfatal: unable to checkout working tree', 'path_too_long'],
    ['A GitHub operation is already in progress. Wait for it to finish and try again.', 'busy'],
    ['GitHub CLI (gh) was not found. Install it and try again.', 'gh_missing'],
    ['HTTP 403: API rate limit exceeded', 'rate_limited'],
    // An older Mousse kills Git after a minute, and has nothing else to say.
    ["GitHub clone failed: Cloning into '/x/checkout'...", 'older_limit'],
    ['fatal: something new', 'unknown']
  ])('%s', (text, reason) => {
    expect(cloneFailureReason(text)).toBe(reason)
  })

  it('names the other computer whenever the person has to do something on it', () => {
    for (const reason of CLONE_FAILURE_REASONS) {
      if (reason === 'stalled' || reason === 'time_limit' || reason === 'interrupted') continue
      expect(cloneFailureText(reason, 'Mac mini', 'fatal: x'), reason).toContain('Mac mini')
    }
  })
})

// The script stands in for `gh`: a shell script runs only on macOS and Linux.
describe.skipIf(process.platform === 'win32')('a real clone, followed', { timeout: 30_000 }, () => {
  let root: string
  let source: string
  const path = process.env.PATH
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'clone-followed-')))
    source = join(root, 'source')
    mkdirSync(source)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' })
    git('init', '-q', '-b', 'main')
    for (let file = 0; file < 40; file++) writeFileSync(join(source, `${file}.txt`), `${file}`.repeat(200))
    git('add', '.')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first')
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'gh'), `#!/bin/sh
[ "$1" = repo ] || exit 0
printf "Cloning into '%s'...\\n" "$4" >&2
case "$GH_MODE" in
  hang)
    mkdir -p "$4/.git"
    printf 'Receiving objects:  40%% (4/10), 2.00 MiB | 1.00 MiB/s\\r' >&2
    sleep 300 &
    echo $! > "${root}/child"
    wait ;;
  fail)
    # As much progress as a real clone prints before it stops.
    i=0; while [ $i -lt 300 ]; do printf 'remote: Counting objects:  40%% (4/10)\\r' >&2; i=$((i+1)); done; echo >&2
    printf 'Receiving objects:  40%% (4/10)\\rfatal: write error: No space left on device\\nfatal: https://secret-token@github.com/acme/web-app\\nfailed to run git: exit status 128\\n' >&2
    # What a failed clone leaves behind for a while, holding its output: its connection to GitHub.
    sleep 300 &
    echo $! > "${root}/child"
    exit 1 ;;
  *) exec git clone "$6" "file://${source}" "$4" ;;
esac
`)
    chmodSync(join(bin, 'gh'), 0o755)
    process.env.PATH = `${bin}${delimiter}${path}`
  })
  afterEach(() => { delete process.env.GH_MODE })
  afterAll(() => {
    process.env.PATH = path
    rmSync(root, { recursive: true, force: true })
  })

  /** One clone as the daemon runs it: followed by an operation, whose events are kept. */
  const start = (name: string) => {
    const parent = join(root, name)
    mkdirSync(parent, { recursive: true })
    const git = new GitService()
    const events: GitOperationEvent[] = []
    const operation = git.openOperation(join(parent, 'web-app'), 'clone', { operationId: name, owner: 'window', onEvent: (event) => events.push(event) })
    const done = cloneHere({ repository: 'acme/web-app', path: join(parent, 'web-app') }, {
      clone: (input, action, follow) => git.github.cloneRepository(input, action, follow),
      openProject: (folder) => ({ id: 'p', name: 'web-app', path: folder, createdAt: '', order: 0 }),
      homes: [],
      local: true,
      live: operation.live
    }, USER)
    return { parent, git, events, done, stages: () => events.flatMap((event) => event.progress ?? []) }
  }

  it('reports its stages with Git’s own percentage, and ends with the folder in place', async () => {
    const clone = start('whole')
    await clone.done
    await vi.waitFor(() => expect(clone.stages().at(-1)?.stage).toBe('finishing'), { timeout: 10_000 })
    expect(clone.stages()[0]).toEqual({ stage: 'checking' })
    expect(clone.events.some((event) => event.phase === 'output' && event.lines?.some((line) => line.includes('%')))).toBe(false)
    expect(readdirSync(join(clone.parent, 'web-app'))).toHaveLength(41)
    expect(readdirSync(clone.parent)).toEqual(['web-app'])
  })

  it('stops Git and everything it started on Cancel, and leaves nothing behind', async () => {
    process.env.GH_MODE = 'hang'
    const clone = start('cancelled')
    const ended = clone.done.catch((error: unknown) => error)
    await vi.waitFor(() => expect(clone.stages().at(-1)).toEqual({ stage: 'downloading', percent: 40, receivedBytes: 2 * MIB, bytesPerSecond: MIB }), { timeout: 10_000 })
    const child = Number(readFileSync(join(root, 'child'), 'utf8'))
    expect(clone.git.cancelOperation('cancelled', 'another window')).toBe(false)
    expect(clone.git.cancelOperation('cancelled', 'window')).toBe(true)
    expect(await ended).toMatchObject({ code: 'git_cancelled' })
    expect(() => process.kill(child, 0)).toThrow()
    expect(readdirSync(clone.parent)).toEqual([])
    // Another clone can start at once.
    delete process.env.GH_MODE
    await start('cancelled-again').done
  })

  it('says why it failed, with Git’s last lines and without its progress or secrets', async () => {
    process.env.GH_MODE = 'fail'
    const clone = start('failed')
    const failure = await clone.done.catch((error: unknown) => error) as { code: string; details: { reason: string; gitOutput: string[] } }
    expect(failure).toMatchObject({ code: 'clone_failed', details: { reason: 'disk_full' } })
    const output = failure.details.gitOutput.join('\n')
    expect(output).toContain('No space left on device')
    expect(output).not.toMatch(/secret-token|Receiving objects/)
    // The answer did not wait for what the command left running, and that is gone.
    const child = Number(readFileSync(join(root, 'child'), 'utf8'))
    await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow())
    expect(existsSync(join(clone.parent, 'web-app'))).toBe(false)
    expect(readdirSync(clone.parent)).toEqual([])
  })

  it('is stopped by silence, never by how long it takes while Git prints', async () => {
    const options = { userRequested: USER, silenceMs: 700 }
    const talking = await execRunner('/bin/sh', ['-c', 'for i in 1 2 3 4 5 6 7 8; do echo $i; sleep 0.2; done'], options)
    expect(talking.stdout.trim().split('\n')).toHaveLength(8)
    await expect(execRunner('/bin/sh', ['-c', 'echo one; sleep 60'], options)).rejects.toMatchObject({ stalled: true })

    // The clone itself is started with that rule and with no limit in all.
    const run = vi.fn(async (_file: string, _args: readonly string[], _options?: { silenceMs?: number; timeoutMs?: number }) => ({ stdout: '', stderr: '' }))
    await new GitHubService(run).cloneRepository({ repository: 'acme/web-app', destination: join(root, 'ruled') }, USER)
    const [, , rules] = run.mock.calls.find(([, args]) => args[1] === 'clone')!
    expect(rules?.silenceMs).toBeGreaterThan(60_000)
    expect(rules?.timeoutMs).toBeUndefined()
  })
})
