import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearGitPolicyLog, gitPolicyLog } from '../src/mms/git/gitPolicy'
import { MousseMainService } from '../src/mms/MousseMainService'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { changeSpareUses, readSpareUses, SPARE_LIMITS, spareDrive } from '../src/mms/worktree/spareLimits'
import { setSpareWorktrees, spareProbe, SPARE_TIMING, tidySpares } from '../src/mms/worktree/spareWorktree'
import type { SpareWorktrees } from '../src/shared/storage'
import { parseSpareWorktrees } from '../src/shared/storageReply'

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 })

/**
 * Settings → Storage → Spare worktrees (#765), through a running service.
 *
 * Inputs: the switch on (nobody chose), off, on again, and off across a restart; a spare that is ready, being written,
 * from before the switch went off; Remove on one of two; a repository too large; who asks (the app, the CLI); a stop.
 */
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const defaults = { limits: { ...SPARE_LIMITS }, drive: { ...spareDrive }, timing: { ...SPARE_TIMING } }
let base: string, home: string, previousHome: string | undefined
let mms: MousseMainService | undefined, server: MmsProtocolServer | undefined
let clients: LocalMmsClient[] = []
let made: ReturnType<typeof vi.spyOn>
let threads = 0

async function start(): Promise<{ gui: LocalMmsClient; cli: LocalMmsClient }> {
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  await mms.start()
  const ownerToken = mms.getOwnerLease()!.owner.token
  server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
  const endpoint = await server.start()
  const connect = async (clientType: 'gui' | 'cli') => { const client = new LocalMmsClient({ homeDir: home, endpoint, ownerToken, clientType }); await client.connect(); clients.push(client); return client }
  return { gui: await connect('gui'), cli: await connect('cli') }
}
async function stop(): Promise<void> {
  for (const client of clients.splice(0)) await client.close()
  await server?.stop(); await mms?.stop()
  await setSpareWorktrees(false)
  mms = server = undefined
}
beforeEach(() => {
  clearGitPolicyLog()
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-spare-settings-')))
  home = join(base, 'home'); mkdirSync(home)
  previousHome = process.env.MOUSSE_HOME; process.env.MOUSSE_HOME = home
  Object.assign(SPARE_TIMING, { afterThreadMs: 0, afterMoveMs: 0 })
  spareDrive.free = async () => 1000 * 1024 ** 3
  made = vi.spyOn(console, 'info').mockImplementation(() => undefined)
})
afterEach(async () => {
  spareProbe.step = undefined
  await stop()
  const undeclared = gitPolicyLog().filter(({ method }) => method)
  Object.assign(SPARE_LIMITS, defaults.limits); Object.assign(spareDrive, defaults.drive); Object.assign(SPARE_TIMING, defaults.timing)
  vi.restoreAllMocks()
  if (previousHome === undefined) delete process.env.MOUSSE_HOME; else process.env.MOUSSE_HOME = previousHome
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  // Each method says what it does with Git, also for what it starts in the background.
  expect(undeclared).toEqual([])
})

async function waitUntil(met: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!await met()) {
    if (Date.now() > deadline) throw new Error(`Waited too long for ${what}`)
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
}
const quiet = () => new Promise((resolve) => { setTimeout(resolve, 600) })

function repository(name: string, kib = 16) {
  const path = join(base, name); mkdirSync(path)
  git(path, 'init', '-q', '-b', 'main'); git(path, 'config', 'user.name', 'Test'); git(path, 'config', 'user.email', 'test@example.test')
  writeFileSync(join(path, 'data.bin'), Buffer.alloc(kib * 1024, 'x')); git(path, 'add', '-A'); git(path, 'commit', '-qm', 'base')
  let place = ''
  const thread = async (): Promise<string> => {
    const thread = `t${++threads}`, directory = join(home, 'thread-data', thread)
    mkdirSync(directory, { recursive: true })
    const { repositoryId } = await new ThreadWorkspaceManager(directory).provision(thread, 'main', path)
    place = join(home, 'repositories', repositoryId, 'worktrees', 'spare')
    return (made.mock.calls.findLast(([line, detail]) => line === '[worktree] made' && (detail as { threadId: string }).threadId === thread)![1] as { files: string }).files
  }
  const left = (): string[] => existsSync(place) ? readdirSync(place) : []
  const withSpare = async (): Promise<void> => { await thread(); await waitUntil(() => existsSync(join(place, 'ready')), `a spare of ${name}`); await tidySpares(home) }
  return { path, thread, withSpare, left, place: () => place }
}
const list = async (client: LocalMmsClient): Promise<SpareWorktrees> => parseSpareWorktrees(await client.request('storage.spareWorktrees', {}))
const turn = async (client: LocalMmsClient, on: boolean): Promise<SpareWorktrees> => parseSpareWorktrees(await client.request('storage.setSpareWorktrees', { on }))

describe('Settings → Storage → Spare worktrees', () => {
  it('is on for everyone, and names each spare after its project, with its size', async () => {
    const { gui } = await start()
    expect(await list(gui)).toEqual({ on: true, spares: [] })
    const [one, two] = [repository('one'), repository('two', 40)]
    const project = mms!.projects.openProject(two.path); mms!.projects.renameProject(project.id, 'A shop')
    await one.withSpare(); await two.withSpare()
    expect((await list(gui)).spares.map(({ label, bytes }) => [label, bytes])).toEqual([['A shop', 40 * 1024], ['one', 16 * 1024]])
  })

  it('off deletes every spare before it answers, and no new one is made; on makes them again', async () => {
    const { gui } = await start()
    const [one, two] = [repository('one'), repository('two')]
    await one.withSpare(); await two.withSpare()
    expect(await turn(gui, false)).toEqual({ on: false, spares: [] })
    expect([one.left(), two.left()]).toEqual([[], []])
    expect(await one.thread()).toBe('checkout')
    await quiet()
    expect(one.left()).toEqual([])
    expect((await turn(gui, true)).on).toBe(true)
    await waitUntil(async () => (await list(gui)).spares.length === 2, 'both again')
    await waitUntil(() => one.left().includes('ready'), 'the spare')
    expect(await one.thread()).toBe('spare')
  })

  it('off stops a spare that is being written, which was in the list with Remove', async () => {
    const { gui } = await start()
    const repo = repository('repo')
    let go = () => {}, reached = false
    spareProbe.step = (step) => { if (step !== 'build-written') return; reached = true; return new Promise<void>((resolve) => { go = resolve }) }
    await repo.thread(); await waitUntil(() => reached, 'the build')
    expect((await list(gui)).spares).toMatchObject([{ label: 'repo', bytes: 16 * 1024 }])
    const off = turn(gui, false)
    await quiet(); go()
    expect((await off).spares).toEqual([])
    expect(repo.left()).toEqual([])
  })

  it('off stays off after a restart, which deletes what is left; a stop alone deletes none', async () => {
    const { gui } = await start()
    const repo = repository('repo')
    await repo.withSpare()
    await stop(); await tidySpares(home)
    expect(repo.left()).toEqual(['ready'])
    // Mousse ended after the choice was saved, before the spare was gone.
    const conf = join(home, 'mousse.conf')
    const saved = JSON.parse(readFileSync(conf, 'utf8')) as { mms: Record<string, unknown> }
    writeFileSync(conf, JSON.stringify({ ...saved, mms: { ...saved.mms, spareWorktrees: false } }))
    const again = await start()
    await waitUntil(() => !repo.left().length, 'the spare to go')
    expect(await list(again.gui)).toEqual({ on: false, spares: [] })
    expect(await repo.thread()).toBe('checkout')
    await turn(again.gui, true); await stop()
    expect((JSON.parse(readFileSync(conf, 'utf8')) as { mms: { spareWorktrees: boolean } }).mms.spareWorktrees).toBe(true)
    expect(gui).toBeDefined()
  })

  it('Remove deletes one, also over a restart, until the next new thread there', async () => {
    const { gui } = await start()
    const [one, two] = [repository('one'), repository('two')]
    await one.withSpare(); await two.withSpare()
    const { id } = (await list(gui)).spares.find(({ label }) => label === 'one')!
    expect(parseSpareWorktrees(await gui.request('storage.removeSpareWorktree', { id })).spares.map(({ label }) => label)).toEqual(['two'])
    expect(one.left()).toEqual([])
    git(one.path, 'commit', '-q', '--allow-empty', '-m', 'moved')
    await quiet()
    await stop(); await start(); await quiet()
    expect([one.left(), two.left()]).toEqual([[], ['ready']])
    await one.withSpare()
  })

  it('shows the size of a project that is too large, with no spare', async () => {
    const { gui } = await start()
    SPARE_LIMITS.spareBytes = 100 * 1024
    const repo = repository('repo', 200)
    await repo.thread()
    await waitUntil(async () => (await list(gui)).spares.length > 0, 'its size')
    expect((await list(gui)).spares).toMatchObject([{ label: 'repo', bytes: 200 * 1024, tooLarge: true }])
    expect((await turn(gui, false)).spares).toEqual([])
  })

  it('is changed by the app only, and with a clear yes or no', async () => {
    const { gui, cli } = await start()
    await expect(cli.request('storage.setSpareWorktrees', { on: false })).rejects.toThrow()
    await expect(cli.request('storage.removeSpareWorktree', { id: 'x' })).rejects.toThrow()
    await expect(gui.request('storage.setSpareWorktrees', { on: 'no' })).rejects.toThrow('on must be true or false')
    expect((await list(cli)).on).toBe(true)
    // An id that is no repository's removes nothing.
    await changeSpareUses(home, (uses) => { uses.kept = { base, commonDir: base, checkout: base, top: base, lastUsedAt: Date.now() } })
    await gui.request('storage.removeSpareWorktree', { id: '../kept' })
    expect(Object.keys(await readSpareUses(home))).toEqual(['kept'])
  })
})
