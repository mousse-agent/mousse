import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clampBashTimeoutSeconds,
  DEFAULT_BASH_TIMEOUT_SECONDS,
  isFilesystemWideBashCommand,
  isPathInsideCwd,
  MAX_BASH_TIMEOUT_SECONDS,
  normalizeOsPath,
  resolveToolPath,
  sanitizeToolArgs
} from '../src/mms/orchestrator/toolPathSafety'
import { ProjectFileTools } from '../src/mms/workflows/tools/ProjectFileTools'

describe('toolPathSafety', () => {
  it.skipIf(process.platform !== 'win32')('normalizes Git Bash and WSL drive paths on Windows', () => {
    expect(normalizeOsPath('/c/Users/bubbl/project/file.ts')).toBe(
      'C:\\Users\\bubbl\\project\\file.ts'
    )
    expect(normalizeOsPath('/mnt/d/work/a.txt')).toBe('D:\\work\\a.txt')
    expect(normalizeOsPath('subagent-lab/package.json')).toBe('subagent-lab/package.json')
  })

  it.skipIf(process.platform !== 'win32')('resolves Git Bash absolute paths into the real worktree instead of C:\\c\\...', () => {
    const cwd = 'C:\\Users\\bubbl\\.mousse\\repositories\\demo\\worktrees\\agents\\abc'
    const gitBashPath =
      '/c/Users/bubbl/.mousse/repositories/demo/worktrees/agents/abc/subagent-lab/package.json'

    expect(resolveToolPath(gitBashPath, cwd)).toBe(
      'C:\\Users\\bubbl\\.mousse\\repositories\\demo\\worktrees\\agents\\abc\\subagent-lab\\package.json'
    )
    expect(isPathInsideCwd(gitBashPath, cwd)).toBe(true)
    // Un-normalized Node resolve would land under C:\c\...
    expect(resolveToolPath(gitBashPath, cwd).toLowerCase().startsWith('c:\\c\\')).toBe(false)
  })

  // A search from a filesystem or drive root is refused (it can take hours). `wasRefused` marks the rows this
  // check used to refuse: a folder under a root, given by its full path. Every other row keeps its old result.
  const rows: Array<{ command: string; refused: boolean; wasRefused?: true }> = [
    // A folder under a root, by its full path
    { command: "find /home/me/project -name '*.ts'", refused: false, wasRefused: true },
    { command: 'find "/home/me/project" -name x', refused: false, wasRefused: true },
    { command: 'find /proc -name x', refused: false, wasRefused: true },
    { command: 'find /c/Users/me/project -name x', refused: false, wasRefused: true },
    { command: 'find /mnt/c/Users/me -name x', refused: false, wasRefused: true },
    { command: 'find /mnt/wsl -name x', refused: false, wasRefused: true },
    { command: 'find C:\\Users\\me\\project -name x', refused: false, wasRefused: true },
    { command: 'find C:/Users/me -name x', refused: false, wasRefused: true },
    { command: 'grep -R foo /c/Users/me/src', refused: false, wasRefused: true },
    { command: 'grep -R foo /home/me/project/src', refused: false },
    { command: 'rg foo /var/tmp/x', refused: false },
    // Searches inside the project
    { command: 'find . -name package.json', refused: false },
    { command: 'grep -R pattern ./src', refused: false },
    { command: 'ls -la', refused: false },
    { command: 'find . -name x -exec rm {} \\;', refused: false },
    { command: 'find . \\( -name a -o -name b \\) -print', refused: false },
    { command: 'find . -name \\*.ts', refused: false },
    { command: 'find . -name x \\\n  -print', refused: false },
    // Patterns that look like roots
    { command: "rg -c '//' src", refused: false },
    { command: "grep -rn '/*' src", refused: false },
    { command: "grep -rn '/' .", refused: false },
    { command: 'rg -n "C:" logs', refused: false },
    { command: "rg '\\\\' src", refused: false },
    // A filesystem root
    { command: 'find /', refused: true },
    { command: 'find / -name x', refused: true },
    { command: "find '/' -name x", refused: true },
    { command: 'find "/" -name x', refused: true },
    { command: 'find /* -name x', refused: true },
    { command: 'find //', refused: true },
    { command: 'find /|head', refused: true },
    { command: 'grep -R foo /', refused: true },
    { command: 'grep -rl "Subagent Lab" /', refused: true },
    { command: 'rg foo /', refused: true },
    { command: 'grep -rl "Subagent Lab issue-tracker CLI" / 2>/dev/null | head; find / -type d -name cli', refused: true },
    { command: 'find / -path /proc -prune -o -type d -name cli -print', refused: true },
    { command: "sh -c 'find /'", refused: true },
    { command: 'Get-ChildItem / -Recurse', refused: true },
    // A drive root: Git Bash, WSL and Windows forms
    { command: 'find /c', refused: true },
    { command: 'find /c/', refused: true },
    { command: 'find /c/ -name x', refused: true },
    { command: 'find /mnt', refused: true },
    { command: 'find /mnt/', refused: true },
    { command: 'find /mnt/c', refused: true },
    { command: 'find /mnt/c/ -name x', refused: true },
    { command: 'grep -R foo /c/', refused: true },
    { command: 'find C:\\', refused: true },
    { command: 'find C:\\ -name x', refused: true },
    { command: 'find C:/ -name x', refused: true },
    { command: 'find "C:\\" -name x', refused: true },
    { command: 'find.exe C:\\ -name x', refused: true },
    { command: 'find C:\\*.log', refused: true },
    { command: 'grep -R foo C:\\', refused: true },
    { command: 'Get-ChildItem C:\\ -Recurse', refused: true },
    { command: 'powershell -c "Get-ChildItem C:\\ -Recurse"', refused: true }
  ]

  it.each(rows)('$command refused: $refused (was refused: $wasRefused)', ({ command, refused }) => {
    expect(isFilesystemWideBashCommand(command)).toBe(refused)
  })

  it('clamps bash timeouts and defaults when missing', () => {
    expect(clampBashTimeoutSeconds(undefined)).toBe(DEFAULT_BASH_TIMEOUT_SECONDS)
    expect(clampBashTimeoutSeconds(30)).toBe(30)
    expect(clampBashTimeoutSeconds(99999)).toBe(MAX_BASH_TIMEOUT_SECONDS)
  })

  it.skipIf(process.platform !== 'win32')('sanitizes write args and refuses escapes outside cwd', () => {
    const cwd = 'C:\\Users\\bubbl\\project'
    const ok = sanitizeToolArgs(
      'write',
      {
        path: '/c/Users/bubbl/project/subagent-lab/package.json',
        content: '{}'
      },
      cwd
    )
    expect(ok.error).toBeUndefined()
    expect(ok.args.path).toBe(join('subagent-lab', 'package.json'))

    const blocked = sanitizeToolArgs(
      'write',
      { path: '/c/Windows/System32/drivers/etc/hosts', content: 'x' },
      cwd
    )
    expect(blocked.error).toMatch(/Refusing write outside/i)

    const bash = sanitizeToolArgs('bash', { command: 'grep -rl foo /' }, cwd)
    expect(bash.error).toMatch(/filesystem-wide/i)

    const timed = sanitizeToolArgs('bash', { command: 'npm test' }, cwd)
    expect(timed.error).toBeUndefined()
    expect(timed.args.timeout).toBe(DEFAULT_BASH_TIMEOUT_SECONDS)
  })
})

describe('ProjectFileTools path safety integration', () => {
  const roots: string[] = []

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  it.skipIf(process.platform !== 'win32')('writes Git Bash absolute paths into the worktree cwd, not C:\\c\\...', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-path-safety-'))
    roots.push(root)
    const tools = new ProjectFileTools()

    const gitBashPath = root
      .replace(/^([A-Za-z]):\\/, '/$1/')
      .replace(/\\/g, '/')
      .toLowerCase()
      // drive letter in git-bash paths is usually lowercase; normalizeOsPath uppercases
      .replace(/^\/([a-z])\//, (_, d: string) => `/${d}/`)
    // Rebuild with original drive casing from root
    const drive = root.match(/^([A-Za-z]):/)?.[1]?.toLowerCase() ?? 'c'
    const rest = root.replace(/^[A-Za-z]:\\/, '').replace(/\\/g, '/')
    const absoluteGitBash = `/${drive}/${rest}/nested/out.txt`

    const result = await tools.execute(
      'write',
      { path: absoluteGitBash, content: 'from-git-bash-path\n' },
      root
    )

    expect(result.isError).toBe(false)
    const written = await readFile(join(root, 'nested', 'out.txt'), 'utf8')
    expect(written).toBe('from-git-bash-path\n')
  })

  it('rejects filesystem-wide bash before spawning', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-bash-block-'))
    roots.push(root)
    const tools = new ProjectFileTools()

    const result = await tools.execute(
      'bash',
      { command: 'grep -rl "Subagent Lab issue-tracker CLI" /' },
      root
    )
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/filesystem-wide/i)
  })

  it('runs a search under an absolute folder path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-bash-folder-'))
    roots.push(root)
    await writeFile(join(root, 'marker.ts'), 'x\n')
    const tools = new ProjectFileTools()

    const result = await tools.execute('bash', { command: `find ${root} -name '*.ts'` }, root)
    expect(result.isError).toBe(false)
    expect(result.text).toContain('marker.ts')
  })
})
