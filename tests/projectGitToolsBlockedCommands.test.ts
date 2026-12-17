import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileService } from '../src/mms/files/FileService'
import { GitService } from '../src/mms/git/GitService'
import { isBlockedCommand, ProjectGitTools } from '../src/mms/workflows/tools/ProjectGitTools'

// `run_command` refuses disk formatting and the rest of its list. `wasRefused` marks the rows it used to refuse only
// because they contain the word "format"; every other row keeps its old result.
const rows: Array<{ command: string; refused: boolean; wasRefused?: true }> = [
  { command: 'git log --format=%H -1', refused: false, wasRefused: true },
  { command: 'git log --format="%h %s"', refused: false, wasRefused: true },
  { command: 'git show --pretty=format:%s', refused: false, wasRefused: true },
  { command: 'git format-patch -1', refused: false, wasRefused: true },
  { command: 'npm run format', refused: false, wasRefused: true },
  { command: 'npm run format:check', refused: false, wasRefused: true },
  { command: 'prettier --format x', refused: false, wasRefused: true },
  { command: 'echo C: is formatted', refused: false },
  { command: 'format C:', refused: true },
  { command: 'format D: /q', refused: true },
  { command: 'format "D:" /fs:ntfs', refused: true },
  { command: 'format /q c:', refused: true },
  { command: 'FORMAT /fs:ntfs c:', refused: true },
  { command: 'cmd /c format D: /q', refused: true },
  { command: 'cmd /c "format d: /q"', refused: true },
  { command: "cmd /c 'format d:'", refused: true },
  { command: 'format \\\\.\\D:', refused: true },
  { command: 'format.com D: /q', refused: true },
  { command: 'format.exe D:', refused: true },
  { command: 'C:\\Windows\\System32\\format.com D:', refused: true },
  { command: 'Format-Volume -DriveLetter D', refused: true },
  { command: 'Get-Partition -DiskNumber 1 | Format-Volume', refused: true },
  { command: 'mkfs.ext4 /dev/sdb1', refused: true },
  { command: 'rm -rf /', refused: true },
  { command: 'del /s C:\\x', refused: true },
  { command: 'dd if=/dev/zero of=/dev/sda', refused: true },
  { command: 'shutdown -h now', refused: true },
  { command: 'reboot', refused: true }
]

describe('ProjectGitTools run_command blocks', () => {
  let root = ''
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'mousse-run-command-'))
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it.each(rows)('$command refused: $refused (was refused: $wasRefused)', ({ command, refused }) => {
    expect(isBlockedCommand(command)).toBe(refused)
  })

  it('runs a command that names a format', async () => {
    const tools = new ProjectGitTools(new FileService(), new GitService())
    const result = await tools.runCommand(root, 'git', ['log', '--format=%H', '-1'])
    // An empty folder is not a repository, so git fails; the command must still run rather than be refused.
    expect(result.text).not.toContain('Blocked command')
    expect(result.text).toMatch(/not a git repository/i)
  })

  it('runs a search under an absolute folder path', async () => {
    const tools = new ProjectGitTools(new FileService(), new GitService())
    const result = await tools.runCommand(root, 'find', [root, '-name', 'x'])
    expect(result).toEqual({ text: '(exit code 0)', isError: false })
  })

  it('refuses a listed command before running it', async () => {
    const tools = new ProjectGitTools(new FileService(), new GitService())
    const result = await tools.runCommand(root, 'format', ['C:'])
    expect(result).toEqual({ text: 'Blocked command: format C:', isError: true })
  })

  it('refuses a search from a filesystem root before running it', async () => {
    const tools = new ProjectGitTools(new FileService(), new GitService())
    const result = await tools.runCommand(root, 'find', ['/', '-name', 'x'])
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/filesystem-wide/i)
  })
})
