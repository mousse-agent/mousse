/**
 * Git refuses a repository whose folder another account owns (`safe.directory`). A worktree setup that fails for it
 * says so in plain words, keeps the folder Git named, and builds the command that trusts that folder.
 */
import { describe, expect, it } from 'vitest'
import { folderNotAnsweringText } from '../../src/mms/files/folderAccess'
import { filesInTheWay, lastMessageFailure, setupFailureDetail, setupFailureFix, setupFailureReason } from '../../src/shared/setupFailure'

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

describe('a folder whose disk does not answer', () => {
  it('names the computer and the folder, and what may hold it there', () => {
    const mac = folderNotAnsweringText('/Volumes/Work disk/app', 'Studio Mac', 'darwin')
    expect(mac).toBe("The folder /Volumes/Work disk/app on Studio Mac isn't answering. macOS may be waiting for someone to answer a permission window on that computer's screen: answer it, then try again.")
    const other = folderNotAnsweringText('/mnt/usb/app', 'Workstation', 'linux')
    expect(other).toBe("The folder /mnt/usb/app on Workstation isn't answering. Check that its disk is connected and awake, then try again.")
    // The thread's notice says it as it is, not as a worktree that could not be made.
    expect([mac, other].map(setupFailureReason)).toEqual([mac, other])
  })
})

describe('a folder Git refuses because another account owns it', () => {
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
})

describe('files in the way of the checkout', () => {
  // As Git prints it: the files on tab-indented lines after the error, then what to do about them.
  const inTheWay = (files: string[], header = 'The following untracked working tree files would be overwritten by checkout:') =>
    ['Command failed: git -C /wt checkout --force HEAD', `error: ${header}`, ...files.map((file) => `\t${file}`), 'Please move or remove them before you switch branches.', 'Aborting', ''].join('\n')

  it.each([
    ['one', ['notes.md'], ['notes.md'], 0],
    ['as many as are named', ['1', '2', '3', '4', '5'], ['1', '2', '3', '4', '5'], 0],
    ['one more than are named', ['1', '2', '3', '4', '5', '6'], ['1', '2', '3', '4', '5'], 1],
    ['thousands', Array.from({ length: 5_000 }, (_, n) => `src/${n}.ts`), ['src/0.ts', 'src/1.ts', 'src/2.ts', 'src/3.ts', 'src/4.ts'], 4_995],
    ['names that read like another failure', ['fatal: permission denied.txt', 'already exists'], ['fatal: permission denied.txt', 'already exists'], 0]
  ])('names %s and counts the rest', (_, files, names, more) => {
    const message = inTheWay(files)
    expect(filesInTheWay(setupFailureDetail(message))).toEqual({ names, more })
    // The reason also goes where the thread's own notice does not, so it names no file.
    expect(setupFailureReason(message)).toBe("Couldn't set up this thread's worktree: files are in the way.")
  })

  it('keeps the count and the end of each name when the paths are very long', () => {
    const detail = setupFailureDetail(inTheWay(Array.from({ length: 17 }, (_, n) => `${'deep/'.repeat(80)}file-${n}.txt`)))
    const listed = filesInTheWay(detail)!
    expect(listed.more).toBe(12)
    expect(listed.names.map((name) => name.split('/').at(-1))).toEqual([0, 1, 2, 3, 4].map((n) => `file-${n}.txt`))
    expect(detail.length).toBeLessThanOrEqual(600)
  })

  it('reads changed files the same way, and takes no other indented line for a file', () => {
    expect(filesInTheWay(setupFailureDetail(inTheWay(['a.txt'], 'Your local changes to the following files would be overwritten by checkout:')))).toEqual({ names: ['a.txt'], more: 0 })
    expect(filesInTheWay(setupFailureDetail(`${inTheWay(['a.txt', 'b.txt'])}fatal: could not finish`))).toEqual({ names: ['a.txt', 'b.txt'], more: 0 })
    expect(filesInTheWay(setupFailureDetail(gitSaid))).toBeUndefined()
    expect(filesInTheWay(undefined)).toBeUndefined()
  })
})

describe('what a thread row and its links say', () => {
  it('names the failure until a later message starts, also when the failed one is still kept for Retry', () => {
    const setupFailure = { reason: 'The folder is gone.', at: '2026-01-01T00:00:00.000Z', retryable: true }
    expect(lastMessageFailure({ setupFailure })).toBe('The folder is gone.')
    expect(lastMessageFailure({ setupFailure: { ...setupFailure, passed: true } })).toBeUndefined()
    expect(lastMessageFailure({})).toBeUndefined()
  })
})
