/**
 * New project's Clone with another computer picked, over two real daemons linked by Bridge: a window of the caller
 * browses the owner's folders, clones a repository there into a folder there, and the owner adds it as its project.
 * GitHub is never reached: the owner's `gh repo clone` is replaced by a local folder, and its GitHub sign-in by a stub.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { GitHubService } from '../../../../src/mms/git/GitHubService'
import { GitHubAccount } from '../../../../src/mms/git/GitHubAccount'
import type { GitOperationEvent } from '../../../../src/shared/types'
import { cleanupAll, homeOf, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
let folder: string
beforeAll(async () => {
  t = await linked()
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'remote-clone-')))
}, 120_000)
afterAll(async () => {
  rmSync(folder, { recursive: true, force: true })
  await cleanupAll()
})
afterEach(() => {
  vi.restoreAllMocks()
})

/** The owner's clone, with an optional real Git remote for tests of the resulting checkout. */
const cloneMakesFolder = (origin?: string) =>
  vi.spyOn(GitHubService.prototype, 'cloneRepository').mockImplementation(async (input) => {
    mkdirSync(input.destination, { recursive: true })
    writeFileSync(join(input.destination, 'README.md'), 'cloned')
    if (origin) {
      execFileSync('git', ['init', '-q'], { cwd: input.destination })
      execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: input.destination })
    }
    return input.destination
  })

describe('Clone on another computer', () => {
  it('clones into a folder there and adds it as a project there, never here', async () => {
    const cloned = cloneMakesFolder()
    const destination = join(folder, 'web-app')
    const result = await t.dispatch('sourceControl.clone', { node: t.node, provider: 'github', repository: 'acme/web-app', path: destination })
    expect(cloned).toHaveBeenCalledWith({ repository: 'acme/web-app', destination: expect.any(String) }, expect.objectContaining({ via: 'device' }), expect.anything())
    expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('cloned')
    expect(result.project.id).toBe(t.qualified(result.project.id.split(':').pop()))
    expect(t.owner.projects.listProjects().map((project) => project.path)).toContain(destination)
    expect(t.caller.projects.listProjects().map((project) => project.path)).not.toContain(destination)
  }, 60_000)

  it('returns the useful Git failure to the caller with credentials removed', async () => {
    const credential = 'fixture-private-token'
    const cloned = vi.spyOn(GitHubService.prototype, 'cloneRepository').mockRejectedValueOnce(new Error(
      `fatal: unable to access 'https://${credential}@github.com/acme/web-app': The requested URL returned error: 403`
    ))
    const path = join(folder, 'clone-failed')
    const refused = await t.refused(t.dispatch('sourceControl.clone', { node: t.node, provider: 'github', repository: 'acme/web-app', path }))
    expect(refused).toMatchObject({ code: 'clone_failed', details: { reason: 'no_access', gitOutput: [expect.stringContaining('The requested URL returned error: 403')] } })
    expect(JSON.stringify([refused.message, refused.details])).not.toContain(credential)
    expect(existsSync(path)).toBe(false)
    expect(cloned).toHaveBeenCalledOnce()
  }, 60_000)

  /** A clone on the owner that has downloaded 40% and goes on until it is stopped. */
  const cloneHangs = () =>
    vi.spyOn(GitHubService.prototype, 'cloneRepository').mockImplementation(async (input, _user, follow) => {
      mkdirSync(input.destination, { recursive: true })
      follow?.onLine?.({ text: 'Receiving objects:  40% (4/10), 2.00 MiB | 1.00 MiB/s', transient: true })
      await new Promise((_resolve, reject) => follow!.signal!.addEventListener('abort', () => reject(new Error('stopped')), { once: true }))
      return input.destination
    })
  const windowThatListens = (id: string) => {
    const heard: GitOperationEvent[] = []
    const connection = { ...t.connection(id), emitConnectionEvent: async (type: string, data: unknown) => { if (type === 'git.operation') heard.push((data as { event: GitOperationEvent }).event) } }
    return { heard, connection }
  }

  it('reports where it is to the window that started it alone, which alone can cancel it, and leaves no folder', async () => {
    cloneHangs()
    const mine = windowThatListens('window-clone')
    const other = windowThatListens('window-other')
    const parent = join(folder, 'followed')
    mkdirSync(parent)
    const params = { node: t.node, provider: 'github', repository: 'acme/web-app', path: join(parent, 'web-app'), operationId: 'clone-1' }
    const ended = t.refused(t.dispatch('sourceControl.clone', params, mine.connection))
    await vi.waitFor(() => expect(mine.heard.at(-1)?.progress).toEqual({ stage: 'downloading', percent: 40, receivedBytes: 2 * 1024 ** 2, bytesPerSecond: 1024 ** 2 }), { timeout: 15_000 })
    const cancel = { node: t.node, operationId: 'clone-1' }
    expect(await t.dispatch('sourceControl.cancelClone', cancel, other.connection)).toEqual({ cancelled: false })
    expect(await t.dispatch('sourceControl.cancelClone', cancel, mine.connection)).toEqual({ cancelled: true })
    expect((await ended).code).toBe('git_cancelled')
    expect(readdirSync(parent)).toEqual([])
    expect(other.heard).toEqual([])
  }, 60_000)

  it('refuses a followed clone before it starts when that computer is too old, and still runs it unfollowed', async () => {
    const cloned = cloneMakesFolder()
    const client = t.client()
    const versions = client.versions.bind(client)
    vi.spyOn(client, 'versions').mockImplementation(async (node, session) => ({ ...await versions(node, session), 'sourceControl.clone': 2 }))
    const params = { node: t.node, provider: 'github', repository: 'acme/web-app', path: join(folder, 'older', 'web-app') }
    expect((await t.refused(t.dispatch('sourceControl.clone', { ...params, operationId: 'clone-2' }))).code).toBe('computer_outdated')
    expect(cloned).not.toHaveBeenCalled()
    await t.dispatch('sourceControl.clone', params)
    expect(existsSync(join(folder, 'older', 'web-app', 'README.md'))).toBe(true)
  }, 60_000)

  it("refuses a folder that is not empty, and makes nothing", async () => {
    const cloned = cloneMakesFolder()
    const full = join(folder, 'full')
    mkdirSync(full, { recursive: true })
    writeFileSync(join(full, 'notes.txt'), 'mine')
    const refusals = [
      full,
      // A folder that is not there yet is made by the clone; a file in the way is not replaced.
      join(full, 'notes.txt', 'web-app'),
      'relative/web-app'
    ]
    for (const path of refusals) {
      const refused = await t.refused(t.dispatch('sourceControl.clone', { node: t.node, provider: 'github', repository: 'acme/web-app', path }))
      expect(refused.message, path).toBeTruthy()
    }
    expect(cloned).not.toHaveBeenCalled()
    expect(readdirSync(full)).toEqual(['notes.txt'])
  }, 60_000)

  it("reads a project's GitHub repository and branch on the computer that has it, for Add to machine on the other", async () => {
    const repo = join(folder, 'web-app-source')
    mkdirSync(repo, { recursive: true })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
    git('init', '-q', '-b', 'feature/login')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first')
    git('remote', 'add', 'origin', 'https://github.com/acme/web-app.git')
    const project = t.owner.projects.openProject(repo)
    const source = await t.dispatch('sourceControl.projectSource', { projectId: t.qualified(project.id) })
    expect(source).toEqual({ repository: 'acme/web-app', branch: 'feature/login', repositoryOrigin: expect.stringMatching(/^origin_[a-f0-9]{64}$/) })
    // The caller has no such project: a read of it here is not found, so the answer above came from the owner.
    expect((await t.refused(t.dispatch('sourceControl.projectSource', { projectId: project.id }))).code).toBe('not_found')
  }, 60_000)

  it("lists the owner's folders by name to browse, without files", async () => {
    mkdirSync(join(folder, 'dev'), { recursive: true })
    writeFileSync(join(folder, 'file.txt'), 'x')
    const listed = await t.dispatch('folders.browse', { node: t.node, path: folder })
    const names = listed.folders.map((entry: { name: string }) => entry.name)
    expect(names).toContain('dev')
    expect(names).not.toContain('file.txt')
  }, 60_000)

  it('somebody with Full browses and clones into hidden folders and the data folder and opens a project there', async () => {
    const hidden = join(folder, '.full-control')
    mkdirSync(join(hidden, 'inner'), { recursive: true })
    const ownerHome = homeOf.get(t.owner)!
    const inData = join(ownerHome, 'full-control-project')
    mkdirSync(inData, { recursive: true })
    const names = (listed: { folders: Array<{ name: string }> }) => listed.folders.map((entry) => entry.name)
    expect(names(await t.dispatch('folders.browse', { node: t.node, path: folder }))).toContain('.full-control')
    expect(names(await t.dispatch('folders.browse', { node: t.node, path: hidden }))).toEqual(['inner'])
    expect((await t.dispatch('folders.browse', { node: t.node, path: ownerHome })).path).toBe(realpathSync(ownerHome))
    cloneMakesFolder()
    const destination = join(hidden, 'web-app')
    await t.dispatch('sourceControl.clone', { node: t.node, provider: 'github', repository: 'acme/web-app', path: destination })
    await t.dispatch('projects.open', { node: t.node, path: inData })
    expect(t.owner.projects.listProjects().map((project) => project.path)).toEqual(expect.arrayContaining([destination, realpathSync(inData)]))
  }, 60_000)

  it('gives the one-time code only to the computer that started Connect', async () => {
    const operation = { id: 'op1', phase: 'code' as const, code: 'AB12-CD34', url: 'https://github.com/login/device' }
    const signingIn = { id: 'github' as const, name: 'GitHub', state: 'signed-out' as const, operation }
    vi.spyOn(GitHubAccount.prototype, 'status').mockResolvedValue(signingIn)
    vi.spyOn(GitHubAccount.prototype, 'connect').mockResolvedValue(signingIn)
    // Started elsewhere: this computer sees that a sign-in waits, not its code.
    const viewed = await t.dispatch('sourceControl.status', { node: t.node })
    expect(viewed.providers[0].operation).toEqual({ id: 'op1', phase: 'code' })
    // Started from here: the code comes back, and with every status read after it.
    expect((await t.dispatch('sourceControl.connect', { node: t.node, provider: 'github' })).operation).toEqual(operation)
    expect((await t.dispatch('sourceControl.status', { node: t.node })).providers[0].operation).toEqual(operation)
  }, 60_000)

  it('connects GitHub there, with a one-time code', async () => {
    const connected = vi.spyOn(GitHubAccount.prototype, 'connect').mockResolvedValue({ id: 'github', name: 'GitHub', state: 'connected', account: 'me' })
    expect(await t.dispatch('sourceControl.connect', { node: t.node, provider: 'github' })).toMatchObject({ state: 'connected', account: 'me' })
    expect(connected).toHaveBeenCalledWith(expect.objectContaining({ via: 'device' }))
  }, 60_000)
})
