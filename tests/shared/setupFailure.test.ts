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
      command: 'git config --global --add safe.directory C:/Users/me/Documents/Projects/repo'
    })
  })

  it('quotes a folder with spaces so it stays one argument', () => {
    expect(setupFailureFix("fatal: detected dubious ownership in repository at 'C:/Users/Jo Lee/My Repo'")?.command)
      .toBe('git config --global --add safe.directory "C:/Users/Jo Lee/My Repo"')
  })

  it('gives no fix for any other failure', () => {
    expect(setupFailureFix('fatal: not a git repository (or any of the parent directories): .git')).toBeUndefined()
    expect(setupFailureFix(undefined)).toBeUndefined()
  })
})
