import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileService } from '../src/mms/files/FileService'
import { GitService } from '../src/mms/git/GitService'
import { isBlockedCommand, ProjectGitTools } from '../src/mms/workflows/tools/ProjectGitTools'

// `run_command` refuses disk formatting and the rest of its list, but not commands that merely contain the word "format".
const harmless = [
  'git log --format=%H -1',
  'git log --format="%h %s"',
  'git show --pretty=format:%s',
  'git format-patch -1',
  'npm run format',
  'npm run format:check',
  'prettier --format x',
  'echo C: is formatted'
]
const disallowed = [
  'format C:',
  'format D: /q',
  'format "D:" /fs:ntfs',
  'cmd /c format D: /q',
  'format.com D: /q',
  'C:\\Windows\\System32\\format.com D:',
  'Format-Volume -DriveLetter D',
  'mkfs.ext4 /dev/sdb1',
  'rm -rf /',
  'del /s C:\\x',
  'dd if=/dev/zero of=/dev/sda',
  'shutdown -h now',
  'reboot'
]

describe('ProjectGitTools run_command blocks', () => {
  let root = ''
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'mousse-run-command-'))
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it.each(harmless)('allows %s', (command) => {
    expect(isBlockedCommand(command)).toBe(false)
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

  it.each(disallowed)('refuses %s', (command) => {
    expect(isBlockedCommand(command)).toBe(true)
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
