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

  // A search from a filesystem or drive root is refused (it can take hours); a search under any folder runs.
  const searchesUnderAFolder = [
    "find /home/me/project -name '*.ts'",
    'find "/home/me/project" -name x',
    'grep -R foo /home/me/project/src',
    'rg foo /var/tmp/x',
    'rg foo /proc/self',
    'find /c/Users/me/project -name x',
    'find C:\\Users\\me\\project -name x',
    'grep -R foo "C:\\Users\\me\\src"',
    'dir C:\\Users\\me /s',
    'Get-ChildItem C:\\src -Recurse',
    'find . -name package.json',
    'grep -R pattern ./src',
    'grep -E "a|b" src',
    'ls -la',
    'cd / && ls',
    'dir C:\\'
  ]
  const searchesFromARoot = [
    'find /',
    'find / -name x',
    "find '/' -name x",
    'find "/" -name x',
    'find /* -name x',
    'find /. -name x',
    'grep -R foo /',
    'grep -rl "Subagent Lab" /',
    'rg foo /',
    'rg foo "/"',
    'grep -R foo src /',
    'find . / -name x',
    'grep -rl "Subagent Lab issue-tracker CLI" / 2>/dev/null | head; find / -type d -name cli',
    'find / -path /proc -prune -o -type d -name cli -print',
    'cat list | grep -E "a|b" /',
    'echo $(find / -name x)',
    'find /c/',
    'find /c',
    'find /mnt/c/ -name x',
    'find C:\\',
    'find C:/ -name x',
    'find.exe C:\\ -name x',
    'find "C:\\" -name x',
    "rg foo 'D:\\'",
    'grep -R foo C:',
    'dir C:\\ /s',
    'dir "C:\\" /s /b',
    'dir /s C:\\*.log',
    'Get-ChildItem C:\\ -Recurse',
    'Get-ChildItem -Path "C:\\" -Recurse -Filter *.ts',
    'gci / -r'
  ]

  it.each(searchesUnderAFolder)('runs a search under a folder: %s', (command) => {
    expect(isFilesystemWideBashCommand(command)).toBe(false)
  })

  it.each(searchesFromARoot)('refuses a search from a filesystem or drive root: %s', (command) => {
    expect(isFilesystemWideBashCommand(command)).toBe(true)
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
