/**
 * Git refuses a repository whose folder another account owns (`safe.directory`). A worktree setup that fails for it
 * says so in plain words, keeps the folder Git named, and builds the command that trusts that folder.
 */
import { describe, expect, it } from 'vitest'
import { setupFailureDetail, setupFailureFix, setupFailureReason } from '../../src/shared/setupFailure'

// What `git worktree add` prints for such a folder, as the error Mousse records.
const gitSaid = [
  "Command failed: git worktree add -b mousse/x C:/wt/x HEAD",
  "fatal: detected dubious ownership in repository at 'C:/Users/me/Documents/Projects/repo'",
  "'C:/Users/me/Documents/Projects/repo' is owned by:",
  '\tPC/other (S-1-5-21-1-1001)',
  'but the current user is:',
  '\tPC/me (S-1-5-21-1-1002)',
  'To add an exception for this directory, call:',
  '',
  '\tgit config --global --add safe.directory C:/Users/me/Documents/Projects/repo'
].join('\n')

describe('a folder Git refuses because another account owns it', () => {
  it('has its own reason, not the generic line or the permission one', () => {
    expect(setupFailureReason(gitSaid)).toBe("Couldn't create the worktree: Git doesn't trust the project's folder.")
  })

  it('keeps the line that names the folder as the detail', () => {
    expect(setupFailureDetail(gitSaid)).toBe("fatal: detected dubious ownership in repository at 'C:/Users/me/Documents/Projects/repo'")
  })

  it('gives the command that trusts that folder', () => {
    expect(setupFailureFix(setupFailureDetail(gitSaid))).toEqual({
      path: 'C:/Users/me/Documents/Projects/repo',
      shell: 'PowerShell',
      command: 'git config --global --add safe.directory C:/Users/me/Documents/Projects/repo'
    })
  })

  it('writes the command for PowerShell on a Windows folder, and for a POSIX shell otherwise', () => {
    expect(setupFailureFix(setupFailureDetail(gitSaid))?.shell).toBe('PowerShell')
    expect(setupFailureFix("fatal: detected dubious ownership in repository at '/home/me/repo'")).toEqual({
      path: '/home/me/repo', shell: 'Terminal', command: 'git config --global --add safe.directory /home/me/repo'
    })
  })

  // Each shell expands something in a folder name: PowerShell and sh `$` and backticks, cmd `%VAR%`, sh `!` in some
  // setups. Single quotes keep them all literal, so the command trusts the folder Git named and no other.
  it.each([
    ['C:/Projects/My $Team/Repo', "'C:/Projects/My $Team/Repo'"],
    ['C:/Projects/100%USERNAME%/Repo', "'C:/Projects/100%USERNAME%/Repo'"],
    ['C:/Projects/tick`n/Repo', "'C:/Projects/tick`n/Repo'"],
    ["C:/Users/Pat/O'Brien/Repo", "'C:/Users/Pat/O''Brien/Repo'"],
    ['C:/Users/Jo Lee/My Repo', "'C:/Users/Jo Lee/My Repo'"]
  ])('quotes the Windows folder %s for PowerShell', (path, quoted) => {
    expect(setupFailureFix(`fatal: detected dubious ownership in repository at '${path}'`)).toEqual({
      path, shell: 'PowerShell', command: `git config --global --add safe.directory ${quoted}`
    })
  })

  it.each([
    ['/home/me/My $Team/repo', "'/home/me/My $Team/repo'"],
    ['/home/me/tick`whoami`/repo', "'/home/me/tick`whoami`/repo'"],
    ['/home/me/wow!/repo', "'/home/me/wow!/repo'"],
    ["/home/pat/O'Brien/repo", "'/home/pat/O'\\''Brien/repo'"]
  ])('quotes the folder %s for a POSIX shell', (path, quoted) => {
    expect(setupFailureFix(`fatal: detected dubious ownership in repository at '${path}'`)).toEqual({
      path, shell: 'Terminal', command: `git config --global --add safe.directory ${quoted}`
    })
  })

  it('keeps an apostrophe in the folder: the path runs to the last quote of its line', () => {
    const detail = "fatal: detected dubious ownership in repository at 'C:/Users/Pat/O'Brien/Repo'" + "\n" + "fatal: something else 'x'"
    expect(setupFailureFix(detail)?.path).toBe("C:/Users/Pat/O'Brien/Repo")
  })

  it("recognizes Git 2.35.2's wording", () => {
    const old = "fatal: unsafe repository ('C:/Users/Pat/O'Brien/Repo' is owned by someone else)"
    expect(setupFailureReason(old)).toBe("Couldn't create the worktree: Git doesn't trust the project's folder.")
    expect(setupFailureFix(setupFailureDetail(old))?.path).toBe("C:/Users/Pat/O'Brien/Repo")
  })

  it('gives no fix for any other failure', () => {
    expect(setupFailureFix('fatal: not a git repository (or any of the parent directories): .git')).toBeUndefined()
    expect(setupFailureFix(undefined)).toBeUndefined()
  })
})
