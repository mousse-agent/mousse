import { describe, expect, it } from 'vitest'
import { actionsJob, CHECK_LOG_LINES, ranForCommit, readGitHubCheckLog } from '../src/mms/git/githubChecks'
import type { ExecutableRunner } from '../src/mms/git/ghRunner'

/** A log as GitHub sends it: a time before each line, colours, groups, and the steps after the one that failed. */
const page = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
const at = (second: number) => `2026-12-29T10:00:${String(second).padStart(2, '0')}`
const line = (second: number, text: string) => `${at(second)}.1234567Z ${text}`
const job = {
  status: 'completed',
  steps: [
    { name: 'Set up job', conclusion: 'success', from: `${at(0)}Z`, to: `${at(4)}Z` },
    { name: 'npm run check', conclusion: 'failure', from: `${at(10)}Z`, to: `${at(20)}Z` },
    { name: 'Post checkout', conclusion: 'success', from: `${at(30)}Z`, to: `${at(31)}Z` }
  ]
}
const failure = (stderr: string) => Object.assign(new Error('exit 1'), { stderr })

function read(log: readonly string[] | Error, info: unknown = job, knowsFlag = true) {
  const asked: string[][] = []
  const run: ExecutableRunner = async (_executable, args, options) => {
    asked.push([...args])
    if (!args.some((arg) => arg.endsWith('/logs'))) return { stdout: JSON.stringify(info), stderr: '' }
    if (!knowsFlag && args.includes('--allow-escape-sequences')) throw failure('unknown flag: --allow-escape-sequences')
    if (log instanceof Error) throw log
    for (const text of log) options?.onLine?.({ stream: 'stdout', text } as never)
    return { stdout: '', stderr: '' }
  }
  return { asked, log: readGitHubCheckLog(run, page, '42') }
}

const LOG = [
  line(1, 'Runner version 2'),
  line(10, '##[group]Run npm run check'), line(10, '\u001b[36;1mnpm run check\u001b[0m'), line(10, 'env:'), line(10, '  TOKEN: ***'), line(10, '##[endgroup]'),
  line(12, '> eslint src'), line(13, ''), line(19, '\u001b[31msrc/a.ts:3 is not a number\u001b[0m'), 'the rest of that line',
  line(20, '##[error]Process completed with exit code 2.'), line(20, 'Cleaning up'), line(30, 'Post job')
]

describe('the end of a failed check\'s log', () => {
  it.each([['a newer gh', true], ['an older gh, which has no flag for colours', false]] as const)('is what the failed step printed, up to its error, with %s', async (_name, knowsFlag) => {
    await expect(read(LOG, job, knowsFlag).log).resolves.toEqual({
      step: 'npm run check', truncated: false, none: null,
      lines: ['> eslint src', 'src/a.ts:3 is not a number', 'the rest of that line', 'Process completed with exit code 2.']
    })
  })

  it('stays short however long the log is, and says that there was more', async () => {
    const log = await read([...Array.from({ length: 5_000 }, (_, index) => line(12, `${index} ${'x'.repeat(2_000)}`)), line(20, '##[error]The last line')]).log
    expect(log.truncated).toBe(true)
    expect(log.lines).toHaveLength(CHECK_LOG_LINES)
    expect(log.lines.at(-1)).toBe('The last line')
    expect(log.lines.join('\n').length).toBeLessThan(CHECK_LOG_LINES * 401)
  })

  it.each([
    ['is gone', LOG, failure('gh: Not Found (HTTP 404)'), job],
    ['may not be read by this account', LOG, failure('gh: Must have admin rights to Repository. (HTTP 403)'), job],
    ['is not written yet', LOG, null, { status: 'in_progress', steps: [] }],
    ['is empty', [], null, job]
  ] as const)('says why when it %s', async (_name, lines, refused, info) => {
    const log = await read(refused ?? lines, info).log
    expect(log.lines).toEqual([])
    expect(log.none).toBeTruthy()
  })

  it.each([
    ['https://github.com/acme/app/actions/runs/9/job/42', { run: '9', job: '42' }],
    ['https://github.com/Acme/App/actions/runs/9/job/42?pr=7', { run: '9', job: '42' }],
    ['https://github.com/acme/other/actions/runs/9/job/42', null],
    ['https://ci.example.net/acme/app/runs/42', null],
    ['https://ci.example.net/acme/app/actions/runs/9/job/42', null],
    ['', null]
  ])('is offered only for a job of the pull request\'s own repository: %s', (url, ids) => {
    expect(actionsJob(url, page)).toEqual(ids)
  })

  it.each<[string, Record<string, string | Error>, boolean | string]>([
    ['is this commit\'s when GitHub says so for each', { 41: 'abc', 42: 'abc' }, true],
    ['is not when one ran for another commit', { 41: 'abc', 42: 'def' }, false],
    ['is not when the repository has no such job', { 41: 'abc', 42: failure('gh: Not Found (HTTP 404)') }, false],
    ['is not known when GitHub does not answer', { 41: 'abc', 42: failure('error connecting to api.github.com') }, 'error connecting']
  ])('%s', async (_name, commits, answer) => {
    const run: ExecutableRunner = async (_executable, args) => {
      const commit = commits[/^repos\/acme\/app\/actions\/jobs\/(\d+)$/.exec(args[3])![1]]
      if (commit instanceof Error) throw commit
      return { stdout: `${commit}\n`, stderr: '' }
    }
    const asked = ranForCommit(run, page, 'abc', 'job', ['41', '42'])
    if (typeof answer === 'string') await expect(asked).rejects.toMatchObject({ stderr: expect.stringContaining(answer) as string })
    else await expect(asked).resolves.toBe(answer)
  })
})
