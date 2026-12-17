import { describe, expect, it } from 'vitest'
import { AppError, errorCauseText, errorDiagnostic, normalizeAppError } from '../src/shared/errors'
import { HOOK_EVENTS } from '../src/mms/git/repoPrograms'
import { normalizeProviderError } from '../src/mms/orchestrator/providerErrors'

describe('errorCauseText', () => {
  const key = `xai-${'Ab3'.repeat(20)}`

  it('keeps what the provider said behind a provider_unknown failure, which errorDiagnostic drops', () => {
    // As the Pi engine raises a failed request (`requestError`): the provider's text is the cause.
    const failure = normalizeProviderError(new Error('stream ended unexpectedly: upstream said no'), 'xai')
    expect(failure.code).toBe('provider_unknown')
    expect(JSON.stringify(errorDiagnostic(failure, 'orchestrator.chat'))).not.toContain('upstream said no')
    expect(errorCauseText(failure)).toBe('Error: stream ended unexpectedly: upstream said no')
  })

  // As execFile rejects: "Command failed: <the whole command line>\n<stderr>", with the options Mousse gives every Git
  // it runs: one `-c` per hook it turns off, which alone took the 400 characters a cause keeps (reference 33ffb1e9-…).
  const gitFailure = (hooksPath: string, args: string, stderr: string) => {
    const options = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never', '-c', 'submodule.recurse=false',
      '-c', 'diff.ignoreSubmodules=dirty', '-c', 'status.submoduleSummary=false', '-c', 'diff.submodule=short', '-c', 'diff.autoRefreshIndex=false',
      '-c', `core.hooksPath=${hooksPath}`, ...HOOK_EVENTS.flatMap((event) => ['-c', `hook.${event}.enabled=false`])]
    return normalizeAppError(new Error(`Command failed: C:\\Program Files\\Git\\cmd\\git.exe ${options.join(' ')} ${args}\n${stderr}`), 'handler_error', 'orchestrator.send')
  }

  it('keeps a failed git command\'s subcommand and what git said, past Mousse\'s own -c options', () => {
    const text = errorCauseText(gitFailure('C:/Users/me/AppData/Local/Programs/Mousse/Mousse.exe/no-hooks', 'worktree add -b mousse/new-chat C:/wt/abc HEAD',
      "fatal: detected dubious ownership in repository at 'C:/Users/me/repo'"))!
    expect(text).toContain('git.exe --no-optional-locks [')
    expect(text).toContain('-c options] worktree add -b mousse/new-chat')
    expect(text).toContain("fatal: detected dubious ownership in repository at 'C:/Users/me/repo'")
    expect(text).not.toContain('hook.')
  })

  it('counts a hooks path with spaces as one option, and always leaves room for what git said', () => {
    const spaced = errorCauseText(gitFailure('C:/Program Files/Mousse/Mousse.exe/no-hooks', 'status', 'fatal: not a git repository'))!
    expect(spaced).toMatch(/git\.exe --no-optional-locks \[\d+ -c options\] status fatal: not a git repository$/)
    // However long the command line still is, it is cut so git's own line fits.
    const longPath = `C:/wt/${'nested-folder/'.repeat(30)}abc`
    const long = errorCauseText(gitFailure('C:/Program Files/Mousse/Mousse.exe/no-hooks', `worktree add -b mousse/new-chat ${longPath} HEAD`,
      "fatal: detected dubious ownership in repository at 'C:/Users/me/repo'"))!
    expect(long).toContain('-c options] worktree add')
    expect(long).toContain("fatal: detected dubious ownership in repository at 'C:/Users/me/repo'")
  })

  it('never lets another hooks path take the subcommand with it', () => {
    // `/dev/null` last among the options, then arguments that end in `no-hooks`.
    const cause = new Error('Command failed: git -c core.fsmonitor=false -c core.hooksPath=/dev/null show refs/heads/no-hooks --\nfatal: bad revision')
    expect(errorCauseText(new Error('top', { cause }))).toBe('Error: Command failed: git [2 -c options] show refs/heads/no-hooks -- fatal: bad revision')
  })

  it('redacts a token before the command line is cut, never leaving part of it', () => {
    // The token starts at character 230 of the line, across the 240 the line keeps.
    const token = `Ab3${'x9'.repeat(14)}Q`
    const cause = new Error(`Command failed: git ${'x'.repeat(209)} ${token}\nfatal: boom`)
    const text = errorCauseText(new Error('top', { cause }))!
    expect(text).not.toContain(token.slice(0, 8))
    expect(text).toContain('fatal: boom')
  })

  it('never rewrites what the command printed, nor text that is not a failed command', () => {
    const stderr = "error: pathspec 'dir -c a=b -c c=d' did not match any file(s) known to git"
    expect(errorCauseText(new Error('top', { cause: new Error(`Command failed: git ls-files --error-unmatch dir -c a=b -c c=d\n${stderr}`) })))
      .toBe(`Error: Command failed: git ls-files --error-unmatch dir [2 -c options] ${stderr}`)
    expect(errorCauseText(new Error('top', { cause: new Error('run it with -c a=b -c c=d') }))).toBe('Error: run it with -c a=b -c c=d')
  })

  it('redacts keys and tokens', () => {
    const outer = new AppError({ code: 'provider_unknown', message: 'failed', errorInfo: { category: 'internal', retryable: false } },
      new Error(`Request failed for key ${key} with Authorization: Bearer abc.def and sk-live_123`))
    const text = errorCauseText(outer)!
    for (const secret of [key, 'abc.def', 'sk-live_123']) expect(text).not.toContain(secret)
    expect(text).toContain('Request failed for key')
  })
})
