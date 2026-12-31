/**
 * Which thread pushed what, as Git itself tells it: real Git, real worktrees and a bare repository reached over a stand-in
 * for SSH, so the addresses are GitHub's.
 */
import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { gitCommandOf, ThreadPushes, type ThreadPush } from '../src/mms/git/threadPushes'

const run = promisify(execFile)

describe.skipIf(process.platform === 'win32')('the pushes of threads', () => {
  let root: string
  let app: string
  let pushes: ThreadPushes
  let told: ThreadPush[]
  let stop: () => void
  let base: NodeJS.ProcessEnv

  /** Runs `command` in a shell, as a process started for the thread. */
  const inThread = async (threadId: string | null, folder: string, command: string): Promise<string> =>
    (await run('/bin/sh', ['-c', command], { cwd: folder, env: { ...base, ...pushes.env(threadId, {}) } })).stdout.trim()
  const worktree = async (name: string, from = 'main'): Promise<string> => {
    const folder = join(root, name)
    await inThread(null, app, `git worktree add -q -b ${name} '${folder}' ${from}`)
    return folder
  }
  const commit = (threadId: string | null, folder: string, text: string) =>
    inThread(threadId, folder, `echo '${text}' >> '${text}.txt' && git add . && git commit -qm '${text}' && git rev-parse HEAD`)
  /** Git's log has whole seconds, and this waits less than the 3 seconds between a push and what is told of it. */
  const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000)))
  const seen = async () => {
    await pushes.collect()
    return told.map(({ threadId, nameWithOwner, host, branch, commit: at }) => ({ threadId, to: `${host}/${nameWithOwner}`, branch, commit: at }))
      .sort((a, b) => a.branch.localeCompare(b.branch))
  }

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-pushes-test-')))
    mkdirSync(join(root, 'host/acme'), { recursive: true })
    mkdirSync(join(root, 'temp'))
    const ssh = join(root, 'ssh')
    writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\ncd '${root}/host' && eval "$last"\n`)
    chmodSync(ssh, 0o755)
    base = {
      PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: 'simple',
      GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com'
    }
    pushes = new ThreadPushes(undefined, join(root, 'temp'), 20)
    app = join(root, 'app')
    await run('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'host/acme/app.git')], { env: base })
    await run('git', ['init', '-q', '-b', 'main', app], { env: base })
    await inThread(null, app, 'git remote add origin git@github.com:acme/app.git')
    await commit(null, app, 'first')
    // Long before the test's own, as the repository's log has it.
    await inThread(null, app, 'GIT_COMMITTER_DATE=2026-01-01T00:00:00Z git push -q origin main')
    told = []
    stop = pushes.onPush((push) => { told.push(push) })
  })
  afterEach(() => {
    stop()
    rmSync(root, { recursive: true, force: true })
  })

  it('tells each push to its own thread: from its worktree, a helper’s worktree inside it, and another script it started', async () => {
    const [one, two] = [await worktree('one'), await worktree('two')]
    const first = await commit('t1', one, 'one')
    const second = await commit('t2', two, 'two')
    await inThread('t1', one, 'git push -q -u origin one')
    await inThread('t2', two, 'sh -c "cd . && git push -q origin HEAD"')
    await inThread('t1', one, 'git worktree add -q -b helper .helpers/a')
    const helped = await commit('t1', join(one, '.helpers/a'), 'helped')
    await inThread('t1', one, 'git -C .helpers/a push -q origin helper')
    expect(await seen()).toEqual([
      { threadId: 't1', to: 'github.com/acme/app', branch: 'helper', commit: helped },
      { threadId: 't1', to: 'github.com/acme/app', branch: 'one', commit: first },
      { threadId: 't2', to: 'github.com/acme/app', branch: 'two', commit: second }
    ])
  })

  it('names the branch on the host and the pushed commit, whatever is checked out or committed since', async () => {
    const folder = await worktree('here')
    await inThread('t1', folder, 'git branch elsewhere')
    const pushed = await commit('t1', folder, 'pushed')
    await inThread('t1', folder, 'git push -q origin HEAD:refs/heads/après elsewhere:renamed')
    await commit('t1', folder, 'later')
    const main = await inThread(null, app, 'git rev-parse main')
    expect(await seen()).toEqual([
      { threadId: 't1', to: 'github.com/acme/app', branch: 'après', commit: pushed },
      { threadId: 't1', to: 'github.com/acme/app', branch: 'renamed', commit: main }
    ])
  })

  it('tells only what the server took: nothing of a dry run, a fetch, a delete or a refused push, the rest of a partly refused one', async () => {
    const hook = join(root, 'host/acme/app.git/hooks/update')
    writeFileSync(hook, '#!/bin/sh\n[ "$1" != refs/heads/no ]\n')
    chmodSync(hook, 0o755)
    const folder = await worktree('work')
    const head = await commit('t1', folder, 'work')
    await inThread('t1', folder, 'git push -q --dry-run origin HEAD:dry; git push -q --atomic origin HEAD:both HEAD:no; git push -q origin HEAD:yes HEAD:no; git fetch -q origin; git push -q origin HEAD:gone; git push -q origin :gone; true')
    expect((await seen()).map(({ branch, commit: at }) => [branch, at])).toEqual([['yes', head]])
  })

  it('gives nothing to a thread whose push was up to date, also when its log says the branch moved', async () => {
    const folder = await worktree('fix')
    const head = await commit('t1', folder, 'fix')
    await inThread('t1', folder, 'git push -q origin fix')
    expect(await seen()).toHaveLength(1)
    await inThread('t2', folder, 'git update-ref refs/remotes/origin/fix HEAD~1 && git push -q origin fix')
    expect(await inThread(null, folder, 'git reflog show -n 1 --format="%H %gs" origin/fix')).toBe(`${head} update by push`)
    expect(await seen()).toHaveLength(1)
  })

  it('reads the files of ended commands only, keeps no content of a file, and deletes what it read', async () => {
    const folder = await worktree('slow')
    const events = pushes.env('t1', {}).GIT_TRACE2_EVENT!
    const files = () => readdirSync(events)
    await inThread('t1', folder, `git config filter.f.clean cat && echo 'secret* filter=f' > .gitattributes && echo HIDDEN-CONTENT > secret.txt && git add .`)
    expect(files().map((name) => readFileSync(join(events, name), 'utf8')).join('')).not.toContain('HIDDEN-CONTENT')
    const head = await commit('t1', folder, 'slow')
    // The push waits in the repository's own hook, longer than a read of what ended takes.
    const hook = join(app, '.git/hooks/pre-push')
    writeFileSync(hook, `#!/bin/sh\ntouch '${root}/waiting'\nwhile [ ! -e '${root}/go' ]; do sleep 0.02; done\n`)
    chmodSync(hook, 0o755)
    const pushing = inThread('t1', folder, 'git push -q origin slow')
    while (!existsSync(join(root, 'waiting'))) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(await seen()).toEqual([])
    writeFileSync(join(root, 'go'), '')
    await pushing
    expect((await seen()).map(({ branch, commit: at }) => [branch, at])).toEqual([['slow', head]])
    expect(files()).toEqual([])
  })

  it('tells apart two threads that push from one repository at once: by the name in the command, then by the branch checked out, else not at all', async () => {
    const [one, two] = [await worktree('one'), await worktree('two')]
    const [first, second] = [await commit('t1', one, 'one'), await commit('t2', two, 'two')]
    const together = async (a: string, b: string) => {
      told.length = 0
      await nextSecond()
      await Promise.all([inThread('t1', one, a), inThread('t2', two, b)])
      return (await seen()).map(({ threadId, branch, commit: at }) => [threadId, branch, at])
    }
    expect(await together('git push -q origin HEAD', 'git -c push.default=current push -q origin')).toEqual([['t1', 'one', first], ['t2', 'two', second]])
    // Each pushes the other's branch, under a new name.
    expect(await together('git push -q origin two:from-one', 'git push -q origin +one:refs/heads/from-two')).toEqual([['t1', 'from-one', second], ['t2', 'from-two', first]])
    await inThread(null, one, "git config remote.origin.push 'refs/heads/one:refs/heads/quiet'")
    await commit('t1', one, 'more')
    await commit('t2', two, 'more')
    expect((await together('git push -q', 'git push -q origin HEAD')).map(([threadId, branch]) => [threadId, branch])).toEqual([['t2', 'two']])
  })

  it('goes on in a new folder when something cleaned the temporary one up', async () => {
    const events = pushes.env('t1', {}).GIT_TRACE2_EVENT!
    rmSync(events, { recursive: true })
    await pushes.collect()
    expect(pushes.env('t1', {}).GIT_TRACE2_EVENT).not.toBe(events)
    const folder = await worktree('after')
    await commit('t1', folder, 'after')
    await inThread('t1', folder, 'git push -q origin after')
    expect((await seen()).map(({ branch }) => branch)).toEqual(['after'])
    expect(readdirSync(join(root, 'temp'))).toHaveLength(1)
  })

  it('says where a push came from when its process serves several threads, and hears of Mousse’s own', async () => {
    const folder = await worktree('shared')
    await commit(null, folder, 'shared')
    await inThread(null, folder, 'git push -q origin shared')
    await pushes.collect()
    expect(told).toMatchObject([{ threadId: null, folder, branch: 'shared' }])
    // Two threads that push from one checkout within a second cannot be told apart.
    await nextSecond()
    const startedAt = Date.now()
    await run('/bin/sh', ['-c', 'git push -q origin HEAD:button'], { cwd: folder, env: base })
    await pushes.made('t9', folder, startedAt)
    expect(told.at(-1)).toMatchObject({ threadId: 't9', branch: 'button' })
  })

  it('leaves Git alone while nobody listens, once it stopped, and where the person traces Git themselves', async () => {
    const env = pushes.env('t1', {})
    expect(pushes.env('t1', { GIT_TRACE2_EVENT: '/home/me/trace' })).toEqual({})
    expect(pushes.env('t2', env)).toMatchObject({ GIT_TRACE2_PARENT_SID: 'mousse:t2' })
    stop()
    expect(pushes.env('t1', {})).toEqual({})
    expect(readdirSync(join(root, 'temp'))).toEqual([])
    // A process that outlives the service still has the address.
    const { stdout, stderr } = await run('git', ['status', '--short'], { cwd: app, env: { ...base, ...env } })
    expect([stdout, stderr]).toEqual(['', ''])
    expect(readdirSync(join(root, 'temp'))).toEqual([])
  })

  it('removes the folder of a service that ended without doing it, never one still running', async () => {
    const gone = spawn('true')
    await new Promise((resolve) => gone.once('exit', resolve))
    stop()
    for (const pid of [gone.pid, process.ppid]) mkdirSync(join(root, 'temp', `mousse-git-${pid}-x`))
    stop = pushes.onPush(() => {})
    expect(readdirSync(join(root, 'temp')).filter((name) => name.endsWith('-x'))).toEqual([`mousse-git-${process.ppid}-x`])
  })
})

it('reads nothing into another command’s events', () => {
  expect(gitCommandOf('{"event":"start","time":"2026-12-31T00:00:00Z","argv":["git","commit","-m","\\"name\\":\\"push\\""]}\n{"event":"cmd_name","name":"commit"}\n{"event":"atexit","time":"2026-12-31T00:00:01Z"}\n')).toBeUndefined()
  expect(gitCommandOf('')).toBeUndefined()
})
