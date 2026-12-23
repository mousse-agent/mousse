import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { GitHubService } from '../src/mms/git/GitHubService'
import type { ExecutableRunner } from '../src/mms/git/ghRunner'
import { userAction } from '../src/mms/git/gitPolicy'

const USER = userAction('button', 'Test action')

function runnerMock(implementation?: ExecutableRunner) {
  return vi.fn<ExecutableRunner>(implementation ?? (async () => ({ stdout: '', stderr: '' })))
}

describe('GitHubService', () => {
  it('creates without an implicit push and passes argv without shell interpolation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-github-create-'))
    const run = runnerMock(async (_command, args) => ({
      stdout: args[0] === 'repo' ? 'https://github.com/acme/sample\n' : '',
      stderr: ''
    }))
    const result = await new GitHubService(run).createRepository(root, {
      name: 'sample',
      visibility: 'private'
    }, USER)

    expect(result.repositoryUrl).toBe('https://github.com/acme/sample')
    expect(run).toHaveBeenCalledWith('git', ['init'], { cwd: root, userRequested: USER })
    const createCall = run.mock.calls.find((call) => call[0] === 'gh' && call[1][0] === 'repo')
    expect(createCall?.[1]).toEqual([
      'repo', 'create', 'sample', '--source=.', '--private', '--remote=origin'
    ])
    expect(createCall?.[1]).not.toContain('--push')
    expect(run.mock.calls.some((call) => call[1].includes('push'))).toBe(false)
  })

  it('refuses relative and nonempty clone destinations before cloning', async () => {
    const run = runnerMock()
    const service = new GitHubService(run)
    await expect(service.cloneRepository({ repository: 'acme/sample', destination: 'relative' }))
      .rejects.toThrow('absolute')

    const root = await mkdtemp(join(tmpdir(), 'mousse-github-nonempty-'))
    await writeFile(join(root, 'keep.txt'), 'do not replace')
    await expect(service.cloneRepository({ repository: 'acme/sample', destination: root }))
      .rejects.toThrow('not empty')
    expect(run.mock.calls.some((call) => call[1][0] === 'repo' && call[1][1] === 'clone')).toBe(false)
  })

  it('rejects values that could be interpreted as options', async () => {
    const run = runnerMock()
    const service = new GitHubService(run)
    await expect(service.cloneRepository({
      repository: '--help',
      destination: join(tmpdir(), 'unused')
    })).rejects.toThrow('owner/name')
    await expect(service.createRepository(tmpdir(), {
      name: '--help',
      visibility: 'private'
    })).rejects.toThrow('start with')
    expect(run).not.toHaveBeenCalled()
  })
})
