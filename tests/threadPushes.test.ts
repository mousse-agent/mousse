/**
 * Which thread pushed what, as Git itself tells it: real Git, real worktrees and a bare repository reached over a stand-in
 * for SSH, so the addresses are GitHub's.
 */
import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { gitHubRunner } from '../src/mms/git/ghRunner'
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
    return all()
  }
  const all = () => told.map(({ threadId, nameWithOwner, host, branch, commit: at }) => ({ threadId, to: `${host}/${nameWithOwner}`, branch, commit: at }))
    .sort((a, b) => a.branch.localeCompare(b.branch))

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
    stop = pushes.onPush((news) => { told.push(...news) })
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

  it('gives a thread no branch that moved for another reason while it pushed: a push from outside, or one it had pushed already', async () => {
    const folder = await worktree('inside')
    await commit('t1', folder, 'inside')
    const outside = await worktree('outside')
    await commit(null, outside, 'outside')
    await inThread('t2', folder, 'git push -q origin HEAD:old')
    expect((await seen()).map(({ threadId, branch }) => [threadId, branch])).toEqual([['t2', 'old']])
    told.length = 0
    await nextSecond()
    await run('git', ['push', '-q', 'origin', 'outside'], { cwd: outside, env: base })
    await inThread('t1', folder, 'git push -q origin inside')
    expect((await seen()).map(({ threadId, branch }) => [threadId, branch])).toEqual([['t1', 'inside']])
    // The same commit, under a name the thread's command does not say.
    told.length = 0
    await nextSecond()
    await run('git', ['push', '-q', 'origin', 'HEAD:theirs'], { cwd: folder, env: base })
    await inThread('t1', folder, 'git push -q origin HEAD:mine')
    expect((await seen()).map(({ threadId, branch }) => [threadId, branch])).toEqual([['t1', 'mine']])
  })

  it('knows which branch a command that names none sent, and to which remote, beside pushes of the same commits from outside', async () => {
    await run('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'host/acme/fork.git')], { env: base })
    await inThread(null, app, 'git remote add fork git@github.com:acme/fork.git')
    const outside = (...args: string[]) => run('git', ['push', '-q', ...args], { cwd: folder, env: base })
    const folder = await worktree('mine')
    const pushed = async (command: string) => {
      told.length = 0
      await commit('t1', folder, command.replace(/\W+/g, '-'))
      await nextSecond()
      await outside('fork', 'HEAD:fork-only')
      await outside('fork', 'HEAD:mine')
      const head = await commit('t1', folder, 'more')
      await outside('-f', 'origin', 'HEAD:origin-only')
      await inThread('t1', folder, command)
      return (await seen()).map(({ to, branch, commit: at }) => [to, branch, at === head])
    }
    const mine = [['github.com/acme/app', 'mine', true]]
    expect(await pushed('git push -q -u origin HEAD')).toEqual(mine)
    // Its upstream says where from here on, also when another branch is checked out right after.
    expect(await pushed('git push -q && git checkout -q -b next && git commit -q --allow-empty -m next')).toEqual(mine)
    await inThread('t1', folder, 'git checkout -q mine')
    expect(await pushed('git push -q origin')).toEqual(mine)
    expect(await pushed('git push -q --all origin 2>/dev/null; true')).toEqual(mine)
    // The person's own settings send it elsewhere.
    await outside('origin', 'mine:renamed')
    await inThread(null, folder, 'git config push.default upstream && git branch -q -u origin/renamed')
    expect(await pushed('git push -q origin mine')).toEqual([['github.com/acme/app', 'renamed', true]])
    expect(await pushed('git push -q')).toEqual([['github.com/acme/app', 'renamed', true]])
    expect(await pushed('git push -q origin HEAD')).toEqual(mine)
  }, 60_000)

  const branches = async () => (await seen()).map(({ threadId, branch }) => [threadId, branch])

  it('knows what was checked out when that changed right after the push', async () => {
    const folder = await worktree('previous')
    await commit('t1', folder, 'one')
    await nextSecond()
    // One after the other, each with a push of its own.
    await inThread('t1', folder, ['git push -q origin HEAD', 'git checkout -q -b second', 'git commit -q --allow-empty -m two', 'git push -q -u origin HEAD', 'git branch -m renamed', 'git commit -q --allow-empty -m three', 'git push -q origin HEAD', 'git branch -m later'].join(' && '))
    expect(await branches()).toEqual([['t1', 'previous'], ['t1', 'renamed'], ['t1', 'second']])
    told.length = 0
    await nextSecond()
    await inThread('t1', folder, 'git commit -q --allow-empty -m four && git push -q origin HEAD:fourth && git checkout -q -b fifth && git commit -q --allow-empty -m five && git push -q origin HEAD')
    // A rebase that stopped has no branch checked out.
    await inThread('t1', folder, "GIT_SEQUENCE_EDITOR='echo break >' git rebase -q -i HEAD~1")
    expect(await branches()).toEqual([['t1', 'fifth'], ['t1', 'fourth']])
  })

  it('tells every branch of a stack, and none where Git’s whole seconds leave open whether someone else pushed one', async () => {
    const folder = await worktree('tip')
    // In one command, or in two.
    let stacks = 0
    for (const command of ['git push -q -u origin BASE HEAD', 'git push -q -u origin HEAD BASE', 'git push -q --all origin', 'git push -q origin BASE && git checkout -q -b BASE-top && git commit -q --allow-empty -m top && git push -q origin HEAD']) {
      const stack = `stack${++stacks}`
      told.length = 0
      await nextSecond()
      await inThread('t1', folder, `git checkout -q -b ${stack} && git commit -q --allow-empty -m base && git checkout -q -b ${stack}-tip && git commit -q --allow-empty -m tip && ${command.replaceAll('BASE', stack)}`)
      expect(await branches(), command).toEqual([['t1', stack], ['t1', command.includes('top') ? `${stack}-top` : `${stack}-tip`]])
    }
    const again = (settleMs = 20) => {
      stop()
      pushes = new ThreadPushes(undefined, join(root, 'temp'), settleMs)
      stop = pushes.onPush((news) => { told.push(...news) })
      told.length = 0
      return nextSecond()
    }
    // Pushes that take about as long as they do to a real host, looked into once the next ones ended too.
    const slowly = (seconds: number, branch = 'HEAD') => `git push -q --receive-pack='sleep ${seconds}; git-receive-pack' origin ${branch}`
    await again(1_500)
    await inThread('t1', folder, `for branch in a b c d e; do git checkout -q -b $branch && git commit -q --allow-empty -m $branch && ${slowly(0.9)}; done`)
    expect(await branches()).toEqual(['a', 'b', 'c', 'd', 'e'].map((branch) => ['t1', branch]))
    // Someone else pushes the branch that was checked out until then, in the second it changed: also when the thread goes on to another.
    const outside = 'env -u GIT_TRACE2_EVENT -u GIT_TRACE2_PARENT_SID git push -q origin HEAD'
    for (const [branch, next, settleMs] of [['alternate', 'true', 20], ['other', `git checkout -q -b another && git commit -q --allow-empty -m next && unset GIT_COMMITTER_DATE && ${slowly(1.1)}`, 1_500]] as const) {
      await again(settleMs)
      await inThread('t1', folder, `export GIT_COMMITTER_DATE="$(date +%s) +0000"; git commit -q --allow-empty -m last && ${outside} && git checkout -q -b ${branch} && git commit -q --allow-empty -m six && git push -q -u origin HEAD && ${next}`)
      expect(await branches(), branch).toEqual([])
    }
    // A branch that is sent twice accounts for one push of it.
    await again()
    await inThread('t1', folder, `export GIT_COMMITTER_DATE="$(date +%s) +0000"; git commit -q --allow-empty -m last && ${outside} && git checkout -q -b base && git commit -q --allow-empty -m base && git push -q origin base && git checkout -q -b tip-two && git commit -q --allow-empty -m tip && git push -q -u origin base HEAD`)
    expect(await branches()).toEqual([['t1', 'base']])
    // A branch the command names is the thread's, whoever pushed before it.
    await again()
    await inThread('t1', folder, `export GIT_COMMITTER_DATE="$(date +%s) +0000"; git commit -q --allow-empty -m last && ${outside} && git checkout -q -b mine && git commit -q --allow-empty -m one && git push -q origin HEAD && git commit -q --allow-empty -m two && ${slowly(0.9, 'mine')}`)
    expect(await branches()).toEqual([['t1', 'mine'], ['t1', 'mine']])
    // Neither tags nor the branches of a pattern are the branch that is checked out.
    for (const [command, sent] of [['git tag -a -m tag v1 && git push -q --tags origin', []], ["git push -q origin 'refs/heads/bas*:refs/heads/to/*'", []], ["git checkout -q -b me/one && git push -q origin 'refs/heads/me/*:refs/heads/to/*'", [['t1', 'to/one']]]] as const) {
      await again()
      await inThread('t1', folder, `export GIT_COMMITTER_DATE="$(date +%s) +0000"; git commit -q --allow-empty -m last && ${outside} && ${command}`)
      expect(await branches(), command).toEqual(sent)
    }
  }, 60_000)

  it('tells apart two threads that push from one repository at once: by the branch and remote each sends to, else not at all', async () => {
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
    // One name ends as the other does.
    expect(await together('git push -q origin one:fix', 'git push -q origin one:topic/fix')).toEqual([['t1', 'fix', first], ['t2', 'topic/fix', first]])
    await inThread(null, one, "git config remote.origin.push 'refs/heads/one:refs/heads/quiet'")
    await commit('t1', one, 'more')
    await commit('t2', two, 'more')
    expect((await together('git push -q', 'git push -q origin HEAD')).map(([threadId, branch]) => [threadId, branch])).toEqual([['t1', 'quiet'], ['t2', 'two']])
    // The same commit checked out in both.
    const same = await commit('t2', two, 'same')
    await inThread('t1', one, 'git reset -q --hard two')
    expect(await together('git push -q -f', 'git push -q origin HEAD HEAD:refs/heads/named')).toEqual([['t2', 'named', same], ['t1', 'quiet', same], ['t2', 'two', same]])
    // Both to one branch.
    told.length = 0
    await nextSecond()
    await inThread('t1', one, 'git push -q origin HEAD~1:refs/heads/both')
    await inThread('t2', two, 'git push -q origin HEAD:refs/heads/both')
    expect(await seen()).toEqual([])
  })

  it('goes on in the same place, which running processes have the address of, when something cleaned it up', async () => {
    const events = pushes.env('t1', {}).GIT_TRACE2_EVENT!
    rmSync(join(events, '..'), { recursive: true })
    await pushes.collect()
    expect(pushes.env('t1', {}).GIT_TRACE2_EVENT).toBe(events)
    expect(statSync(join(events, '..')).mode & 0o777).toBe(0o700)
    const folder = await worktree('after')
    await commit('t1', folder, 'after')
    await inThread('t1', folder, 'git push -q origin after')
    expect((await seen()).map(({ branch }) => branch)).toEqual(['after'])
    expect(readdirSync(join(root, 'temp'))).toHaveLength(1)
  })

  it('waits for nothing at a stop, and goes on waiting for others after it', async () => {
    stop()
    pushes = new ThreadPushes(undefined, join(root, 'temp'), 60_000)
    stop = pushes.onPush((news) => { told.push(...news) })
    const folder = await worktree('last')
    await commit('t1', folder, 'last')
    await inThread('t1', folder, 'git push -q origin last')
    const collected = pushes.collect()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(told).toEqual([])
    await pushes.flush()
    await collected
    expect(told.map(({ branch }) => branch)).toEqual(['last'])
  })

  it('is not held up by what else is put in its folder, and keeps nothing of a command that never ended', async () => {
    const events = pushes.env('t1', {}).GIT_TRACE2_EVENT!
    const old = new Date(Date.now() - 2 * 60 * 60_000)
    const kept = join(root, 'mine')
    writeFileSync(kept, 'mine')
    writeFileSync(join(events, 'large'), Buffer.alloc(2 * 1024 * 1024, 'x'))
    symlinkSync(kept, join(events, 'link'))
    mkdirSync(join(events, 'folder'))
    for (const name of ['killed', 'running']) writeFileSync(join(events, name), '{"event":"start"}\n')
    utimesSync(join(events, 'killed'), old, old)
    await pushes.collect()
    expect(readdirSync(events)).toEqual(['running'])
    expect(readFileSync(kept, 'utf8')).toBe('mine')
  })

  it('says which host a name of the person’s SSH settings is', async () => {
    stop()
    pushes = new ThreadPushes(async (executable, args, options) => executable === 'ssh'
      ? { stdout: `user git\nhostname ${{ work: 'GitHub.com', '443': 'ssh.github.com' }[args.at(-1)!] ?? args.at(-1)}\n`, stderr: '' }
      : gitHubRunner(executable, args, options), join(root, 'temp'), 20)
    stop = pushes.onPush((news) => { told.push(...news) })
    const folder = await worktree('named')
    for (const host of ['work', '443', 'git.acme.com']) {
      await inThread(null, folder, `git remote add ${host} git@${host}:acme/app.git`)
      await pushes.made('t1', folder, { remote: host, branch: 'named', commit: 'c1' })
    }
    await inThread(null, folder, 'git remote add web https://work/acme/app')
    await pushes.made('t1', folder, { remote: 'web', branch: 'named', commit: 'c1' })
    expect(told.map(({ host }) => host)).toEqual(['github.com', 'github.com', 'git.acme.com', 'work'])
  })

  it('says where a push came from when its process serves several threads, and hears of Mousse’s own', async () => {
    const folder = await worktree('shared')
    await commit(null, folder, 'shared')
    await inThread(null, folder, 'git push -q origin shared')
    await pushes.collect()
    expect(told).toMatchObject([{ threadId: null, folder, branch: 'shared' }])
    await pushes.made('t9', folder, { remote: 'origin', branch: 'button', commit: 'c1' })
    expect(told.at(-1)).toMatchObject({ threadId: 't9', folder, host: 'github.com', nameWithOwner: 'acme/app', branch: 'button', commit: 'c1' })
  })

  it('gives what Push sent to its own thread only, beside a push of the same commit in a terminal', async () => {
    const folder = await worktree('terminal')
    const head = await commit('t1', folder, 'both')
    await nextSecond()
    await inThread('t1', folder, 'git push -q origin HEAD')
    const looking = pushes.collect()
    await run('git', ['push', '-q', 'origin', 'HEAD:button'], { cwd: folder, env: base })
    await pushes.made('t9', folder, { remote: 'origin', branch: 'button', commit: head })
    await looking
    expect((await seen()).map(({ threadId, branch }) => [threadId, branch])).toEqual([['t9', 'button'], ['t1', 'terminal']])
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

it('keeps of a command line only the branches it names', () => {
  const events = (...argv: string[]) => ['{"event":"def_repo","worktree":"/app"}', { event: 'start', time: '2026-12-31T00:00:00Z', argv: ['git', ...argv] }, { event: 'cmd_name', name: 'push' }, { event: 'atexit', sid: 'mousse:t1/a', time: '2026-12-31T00:00:01Z' }]
    .map((line) => typeof line === 'string' ? line : JSON.stringify(line)).join('\n')
  const command = gitCommandOf(events('-c', 'http.extraHeader=Authorization: Bearer hunter2', 'push', '--push-option=hunter2', '-o', 'hunter2', 'origin', '+HEAD:refs/heads/one', 'two'))
  expect(command).toMatchObject({ push: { threadId: 't1', sends: { remote: 'origin', to: ['one'], from: ['two'] } } })
  expect(JSON.stringify(command)).not.toContain('hunter2')
  // The branch that is checked out, under its own name or where its settings say.
  for (const refspec of ['HEAD', '@', '+HEAD']) expect(gitCommandOf(events('push', '-u', 'origin', refspec))).toMatchObject({ push: { sends: { to: [null], from: [] } } })
  const sends = (...args: string[]) => (gitCommandOf(events('push', ...args)) as { push: { sends: unknown } }).push.sends
  for (const args of [[], ['--follow-tags']]) expect(sends(...args), args.join(' ')).toEqual({ to: [], from: [null], every: [] })
  for (const args of [['--tags'], ['--tag']]) expect(sends(...args, 'origin')).toEqual({ remote: 'origin', to: [], from: [], every: [] })
  const every = ['refs/heads/*', 'refs/heads/*']
  for (const args of [['origin', ':'], ['origin', '+:'], ['origin', '--all'], ['--mirror', 'origin'], ['origin', '+refs/heads/*:refs/heads/*'], ['origin', 'refs/heads/*']]) {
    expect(sends(...args), args.join(' ')).toEqual({ remote: 'origin', to: [], from: [], every: [every] })
  }
  expect(sends('origin', 'refs/heads/me/*:refs/heads/x/*', 'main', ':gone')).toEqual({ remote: 'origin', to: ['gone'], from: ['main'], every: [['refs/heads/me/*', 'refs/heads/x/*']] })
})

it('reads nothing into another command’s events', () => {
  expect(gitCommandOf('{"event":"start","time":"2026-12-31T00:00:00Z","argv":["git","commit","-m","\\"name\\":\\"push\\""]}\n{"event":"cmd_name","name":"commit"}\n{"event":"atexit","time":"2026-12-31T00:00:01Z"}\n')).toBeUndefined()
  expect(gitCommandOf('')).toBeUndefined()
})
