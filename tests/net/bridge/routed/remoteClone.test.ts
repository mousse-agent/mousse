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
import { projectGroupIds } from '../../../../src/shared/projectGroups'
import { GitHubService } from '../../../../src/mms/git/GitHubService'
import { GitHubAccount } from '../../../../src/mms/git/GitHubAccount'
import type { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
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
    expect(cloned).toHaveBeenCalledWith({ repository: 'acme/web-app', destination: expect.any(String) }, expect.objectContaining({ via: 'device' }))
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
    expect(refused).toMatchObject({ code: 'clone_failed', message: expect.stringContaining('The requested URL returned error: 403') })
    expect(refused.message).not.toContain(credential)
    expect(existsSync(path)).toBe(false)
    expect(cloned).toHaveBeenCalledOnce()
  }, 60_000)

  it("refuses a folder in the owner's data folder or one that is not empty, and makes nothing", async () => {
    const cloned = cloneMakesFolder()
    const full = join(folder, 'full')
    mkdirSync(full, { recursive: true })
    writeFileSync(join(full, 'notes.txt'), 'mine')
    const refusals = [
      join(homeOf.get(t.owner)!, 'web-app'),
      full,
      // A folder that is not there yet is made by the clone; a file in the way is not replaced.
      join(full, 'notes.txt', 'web-app'),
      'relative/web-app',
      // Hidden folders: the clone itself, or the folder it goes in.
      join(folder, '.web-app'),
      join(folder, '.private')
    ]
    mkdirSync(join(folder, '.private'), { recursive: true })
    refusals.push(join(folder, '.private', 'web-app'))
    for (const path of refusals) {
      const refused = await t.refused(t.dispatch('sourceControl.clone', { node: t.node, provider: 'github', repository: 'acme/web-app', path }))
      expect(refused.message, path).toBeTruthy()
    }
    expect(cloned).not.toHaveBeenCalled()
    expect(existsSync(join(homeOf.get(t.owner)!, 'web-app'))).toBe(false)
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

  it('registers a linked checkout with its project name in the reply and in the list, without a Git match', async () => {
    const sourcePath = join(folder, 'linked-project-source')
    const path = join(folder, 'linked-project-checkout')
    mkdirSync(sourcePath)
    mkdirSync(path)
    const source = t.caller.projects.openProject(sourcePath)
    const checkoutLink = { id: source.id, name: 'Customer portal', iconOff: true, worktreeEnabled: false }
    const { project } = await t.dispatch('projects.open', { node: t.node, path, checkoutLink })
    expect(project).toMatchObject({ checkoutOf: source.id, name: checkoutLink.name, path })
    expect(projectGroupIds([source, project]).get(project.id)).toBe(source.id)
    await vi.waitFor(async () => {
      const { projects } = await t.dispatch('projects.list', {})
      const listed = projects.find((entry: { id: string }) => entry.id === project.id)
      expect(listed).toMatchObject({
        checkoutOf: source.id, name: checkoutLink.name, path, iconOff: true, threadDefaults: { worktreeEnabled: false }
      })
      expect(projectGroupIds(projects).get(project.id)).toBe(source.id)
    }, { timeout: 15_000 })
  }, 60_000)

  it('caps a project permission default on the computer that runs the new thread', async () => {
    const path = join(folder, 'limited-project')
    mkdirSync(path)
    const owned = t.owner.projects.openProject(path)
    t.owner.projects.setSettings(owned.id, { permissionMode: 'full' })
    const projectId = t.qualified(owned.id)
    const policy = (t.insideOwner.routes as unknown as { options: { policy: SqliteNodePolicy } }).options.policy
    const before = policy.get(t.callerNode)
    try {
      policy.set(t.callerNode, { maxPermissionMode: 'accept_edits' })
      const { thread } = await t.dispatch('threads.create', { name: 'Capped new thread', projectId })
      expect(thread.permissionMode).toBe('accept_edits')
      expect(t.owner.projects.getProject(owned.id)?.threadDefaults?.permissionMode).toBe('full')
      expect((await t.refused(t.dispatch('projects.setSettings', { projectId, permissionMode: 'full' }))).code)
        .toBe('permission_mode_above_ceiling')

      await t.dispatch('projects.setSettings', { projectId, permissionMode: null })
      expect((await t.dispatch('threads.create', { name: 'Inherits profile default', projectId })).thread.permissionMode).toBeUndefined()
    } finally {
      policy.set(t.callerNode, { maxPermissionMode: before.maxPermissionMode })
    }
  }, 60_000)

  it('shares project action changes with a linked computer and keeps a deleted legacy action deleted', async () => {
    const sourcePath = join(folder, 'action-project-source')
    const path = join(folder, 'action-project-checkout')
    mkdirSync(sourcePath)
    mkdirSync(path)
    execFileSync('git', ['init', '-q'], { cwd: path })
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/actions.git'], { cwd: path })
    const source = t.caller.projects.openProject(sourcePath)
    const { project } = await t.dispatch('projects.open', { node: t.node, path, checkoutLink: { id: source.id, name: source.name } })
    const projectId = project.id
    const ownerId = t.owner.projects.listProjects().find((entry) => entry.path === path)!.id
    const projectRow = async () => (await t.dispatch('projects.list', {})).projects.find((entry: { id: string }) => entry.id === projectId)
    await vi.waitFor(async () => expect((await projectRow())?.repositoryOrigin).toMatch(/^origin_/), { timeout: 15_000 })
    const origin = (await projectRow()).repositoryOrigin
    const action = { id: 'legacy-action', label: 'Review changes', kind: 'send-current', payload: 'Review this diff', createdAt: '2026-12-04', updatedAt: '2026-12-04' }

    await t.dispatch('projects.setSettings', { projectId, quickAction: { op: 'import', action } })
    const snapshot = () => t.dispatch('projects.quickActions', { projectId })
    expect((await snapshot()).actions).toEqual([action])
    const edited = t.owner.projects.changeQuickAction(ownerId, { op: 'edit', action: { ...action, kind: 'send-current', label: 'Review current changes' } })
    t.owner.events.broadcast('projects:updated', { projects: t.owner.projects.listProjects() })
    await vi.waitFor(async () => {
      const { projects } = await t.dispatch('projects.list', {})
      expect(projectGroupIds(projects).get(projectId)).toBe(source.id)
      expect(projects.find((entry: { id: string }) => entry.id === projectId)).toMatchObject({ quickActionsVersion: edited.version, repositoryOrigin: origin })
    }, { timeout: 15_000 })
    expect((await snapshot()).actions[0]?.label).toBe('Review current changes')

    await t.dispatch('projects.setSettings', { projectId, quickAction: { op: 'remove', id: action.id } })
    await t.dispatch('projects.setSettings', { projectId, quickAction: { op: 'import', action } })
    expect((await snapshot()).actions).toEqual([])
    expect((await t.refused(t.dispatch('projects.setSettings', { projectId, quickAction: { op: 'edit', action } }))).code)
      .toBe('not_found')
  }, 60_000)

  it('identifies the actual checkout in the first clone reply and their private lists', async () => {
    const sourcePath = join(folder, 'actual-origin-source')
    mkdirSync(sourcePath)
    execFileSync('git', ['init', '-q'], { cwd: sourcePath })
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:Acme/Actual.git'], { cwd: sourcePath })
    const sourceProject = t.caller.projects.openProject(sourcePath)
    const source = await t.dispatch('sourceControl.projectSource', { projectId: sourceProject.id })
    cloneMakesFolder('https://user:fake-token@github.com/acme/actual.git')
    const path = join(folder, 'actual-origin-clone')
    const result = await t.dispatch('sourceControl.clone', { node: t.node, provider: 'github', repository: 'acme/requested', path })
    expect(source.repositoryOrigin).toMatch(/^origin_[a-f0-9]{64}$/)
    expect(result.project).toMatchObject({ path, repositoryOrigin: source.repositoryOrigin })
    expect(JSON.stringify(result)).not.toContain('fake-token')
    expect(result.project.id).toBe(t.qualified(result.project.id.split(':').pop()))
    await vi.waitFor(async () => {
      const { projects } = await t.dispatch('projects.list', {})
      expect(projects.find((entry: { id: string }) => entry.id === result.project.id)).toMatchObject({
        sameAs: sourceProject.id,
        repositoryOrigin: source.repositoryOrigin
      })
    }, { timeout: 15_000 })
  }, 60_000)

  it("lists the owner's folders by name to browse, without hidden ones or its data folder", async () => {
    mkdirSync(join(folder, 'dev'), { recursive: true })
    mkdirSync(join(folder, '.secret'), { recursive: true })
    writeFileSync(join(folder, 'file.txt'), 'x')
    const listed = await t.dispatch('folders.browse', { node: t.node, path: folder })
    const names = listed.folders.map((entry: { name: string }) => entry.name)
    expect(names).toContain('dev')
    expect(names).not.toContain('.secret')
    expect(names).not.toContain('file.txt')
    const refused = await t.refused(t.dispatch('folders.browse', { node: t.node, path: homeOf.get(t.owner)! }))
    expect(refused.code).toBe('forbidden')
    // A hidden folder named outright, or a folder inside one, is refused like it is left out of the list.
    mkdirSync(join(folder, '.secret', 'inner'), { recursive: true })
    for (const path of [join(folder, '.secret'), join(folder, '.secret', 'inner')]) {
      expect((await t.refused(t.dispatch('folders.browse', { node: t.node, path }))).code, path).toBe('forbidden')
    }
  }, 60_000)

  it('a device with Full control there browses and clones into hidden folders and the data folder and opens a project there; one that works on threads does not', async () => {
    const policy = (t.insideOwner.routes as unknown as { options: { policy: SqliteNodePolicy } }).options.policy
    const before = policy.get(t.callerNode)
    const hidden = join(folder, '.full-control')
    mkdirSync(join(hidden, 'inner'), { recursive: true })
    const ownerHome = homeOf.get(t.owner)!
    // A folder in the owner's data folder: opened as a project only by a device with Full control.
    const inData = join(ownerHome, 'full-control-project')
    mkdirSync(inData, { recursive: true })
    const names = (listed: { folders: Array<{ name: string }> }) => listed.folders.map((entry) => entry.name)
    try {
      policy.set(t.callerNode, { work: true, terminal: false, editor: false, maxPermissionMode: 'accept_edits', agentReach: 'launched' })
      expect(names(await t.dispatch('folders.browse', { node: t.node, path: folder }))).not.toContain('.full-control')
      expect((await t.refused(t.dispatch('folders.browse', { node: t.node, path: hidden }))).code).toBe('forbidden')
      expect((await t.refused(t.dispatch('folders.browse', { node: t.node, path: ownerHome }))).code).toBe('forbidden')
      await t.refused(t.dispatch('projects.open', { node: t.node, path: inData }))

      policy.set(t.callerNode, { work: true, terminal: true, editor: true, maxPermissionMode: 'full', agentReach: 'all' })
      expect(names(await t.dispatch('folders.browse', { node: t.node, path: folder }))).toContain('.full-control')
      expect(names(await t.dispatch('folders.browse', { node: t.node, path: hidden }))).toEqual(['inner'])
      expect((await t.dispatch('folders.browse', { node: t.node, path: ownerHome })).path).toBe(realpathSync(ownerHome))
      cloneMakesFolder()
      const destination = join(hidden, 'web-app')
      await t.dispatch('sourceControl.clone', { node: t.node, provider: 'github', repository: 'acme/web-app', path: destination })
      await t.dispatch('projects.open', { node: t.node, path: inData })
      expect(t.owner.projects.listProjects().map((project) => project.path)).toEqual(expect.arrayContaining([destination, realpathSync(inData)]))
    } finally {
      policy.set(t.callerNode, { work: before.work, terminal: before.terminal, editor: before.editor, maxPermissionMode: before.maxPermissionMode, agentReach: before.agentReach })
    }
  }, 60_000)
  it('gives the one-time code only to the computer that started Connect, not to one that only views', async () => {
    const operation = { id: 'op1', phase: 'code' as const, code: 'AB12-CD34', url: 'https://github.com/login/device' }
    const signingIn = { id: 'github' as const, name: 'GitHub', state: 'signed-out' as const, operation }
    vi.spyOn(GitHubAccount.prototype, 'status').mockResolvedValue(signingIn)
    vi.spyOn(GitHubAccount.prototype, 'connect').mockResolvedValue(signingIn)
    // Started elsewhere: this computer, with view access only, sees that a sign-in waits, not its code.
    const viewed = await t.dispatch('sourceControl.status', { node: t.node })
    expect(viewed.providers[0].operation).toEqual({ id: 'op1', phase: 'code' })
    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: true })
    try {
      // Started from here: the code comes back, and with every status read after it.
      expect((await t.dispatch('sourceControl.connect', { node: t.node, provider: 'github' })).operation).toEqual(operation)
      expect((await t.dispatch('sourceControl.status', { node: t.node })).providers[0].operation).toEqual(operation)
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: false })
    }
  }, 60_000)

  it('connects GitHub there only while that computer lets this one use its terminal', async () => {
    const connected = vi.spyOn(GitHubAccount.prototype, 'connect').mockResolvedValue({ id: 'github', name: 'GitHub', state: 'connected', account: 'me' })
    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: false })
    const refused = await t.refused(t.dispatch('sourceControl.connect', { node: t.node, provider: 'github' }))
    expect(refused.message).toMatch(/terminal/)
    expect(connected).not.toHaveBeenCalled()
    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: true })
    try {
      const status = await t.dispatch('sourceControl.connect', { node: t.node, provider: 'github' })
      expect(status).toMatchObject({ state: 'connected', account: 'me' })
      expect(connected).toHaveBeenCalledWith(expect.objectContaining({ via: 'device' }))
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: false })
    }
  }, 60_000)
})
