import { existsSync, readFileSync, realpathSync, statSync } from 'fs'
import { stat } from 'fs/promises'
import { basename, join, resolve } from 'path'
import { v4 as uuidv4 } from 'uuid'
import { projectGroupIds } from '../../shared/projectGroups'
import { withProjectOrigin } from '../sourceControl/projectOrigin'
import type { ProjectCheckoutLink } from '../../shared/projectCheckoutLink'
import { readProjectThreadDefaults, type ProjectSettingsChange } from '../../shared/projectThreadDefaults'
import { combineQuickActions, quickActionsForProject, readWindowQuickAction, type ProjectQuickAction, type ProjectQuickActionChange, type ProjectQuickActions, type QuickAction, type SideCardQuickActions } from '../../shared/quickActions'
import type { NewThreadChoice, Project, Thread } from '../../shared/types'
import type { ThreadDataStore } from './ThreadDataStore'
import { atomicWriteJsonSync, quarantineUnreadableFileSync } from './AtomicFs'
import { getMousseHomeDir } from './paths'
import { trustRepositoryPrograms } from '../git/repoPrograms'
import { retireProjectSnapshots } from '../workspace/SnapshotWorkspace'
import type { ProjectIconChoice } from '../../shared/projectIcon'
import { PROJECT_ICON_DETECTOR_VERSION, toStoredIconPath } from './projectIcon'
import { DomainRpcError } from '../protocol/domainRegistry'

/** The same folder: Windows paths compare without case. */
function samePath(a: string, b: string): boolean {
  const left = resolve(a)
  const right = resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** How often each project's folder is looked at, and how long one look may take before it counts as unknown. */
export const PROJECT_FOLDER_CHECK_MS = 30_000
const PROJECT_FOLDER_STAT_TIMEOUT_MS = 5_000

/**
 * Whether `folder` is gone: true when it does not exist or is not a folder, false when it is there, undefined when it
 * could not be read (no permission, say): the last answer then stands.
 */
function folderGone(folder: string): Promise<boolean | undefined> {
  return stat(folder).then((entry) => !entry.isDirectory(), (error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' || error.code === 'ENOTDIR' ? true : undefined)
}

/** The look's answer, or undefined when it takes longer than `ms` (a volume that does not answer). */
async function within<T>(look: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, ms, undefined)
    timer.unref?.()
  })
  try {
    return await Promise.race([look, late])
  } finally {
    clearTimeout(timer)
  }
}

export class ProjectManager {
  private projects: Project[] = []
  private threadStore: ThreadDataStore | null = null
  /** Projects whose folder is being looked at: a look that hangs (an unanswering drive) is not started again. */
  private readonly folderLooks = new Set<string>()

  private readonly projectsPath: string
  private readonly actionsPath: string
  private readonly actions: Record<string, ProjectQuickActions>
  private readonly windowActionsPath: string
  /** A window's own actions, as it last sent them; undefined until one has. */
  private windowActions: QuickAction[] | undefined
  /** The generation of the window's copy kept (0: none yet): only a newer one replaces it. */
  private windowGeneration = 0

  constructor(private readonly homeDir = getMousseHomeDir()) {
    this.projectsPath = join(homeDir, 'projects.json')
    this.projects = this.loadProjects()
    this.actionsPath = join(homeDir, 'project-quick-actions.json')
    this.actions = this.loadActions()
    this.windowActionsPath = join(homeDir, 'window-quick-actions.json')
    const windowCopy = this.loadWindowActions()
    this.windowActions = windowCopy?.actions
    this.windowGeneration = windowCopy?.generation ?? 0
    for (const project of this.projects) {
      const version = this.actions[project.id]?.version
      if (version !== undefined) project.quickActionsVersion = version
    }
  }

  setThreadStore(store: ThreadDataStore): void {
    this.threadStore = store
  }

  listProjects(): Project[] {
    return this.sortProjects([...this.projects])
  }

  getProject(id: string): Project | undefined {
    return this.projects.find((p) => p.id === id)
  }

  /**
   * Looks whether each project's folder is still there and marks the ones that are gone (`Project.folderMissing`).
   * Returns whether any mark changed.
   */
  async checkFolders(timeoutMs = PROJECT_FOLDER_STAT_TIMEOUT_MS): Promise<boolean> {
    const changed = await Promise.all(this.projects.map(async ({ id, path }) => {
      if (this.folderLooks.has(id)) return false
      this.folderLooks.add(id)
      const look = folderGone(path)
      // A look that outlasts the timeout still holds its place until it ends.
      void look.finally(() => this.folderLooks.delete(id))
      const missing = await within(look, timeoutMs)
      // The project may have been removed, moved to another folder, or replaced by a reorder meanwhile.
      const project = this.getProject(id)
      if (missing === undefined || !project || project.path !== path || Boolean(project.folderMissing) === missing) return false
      if (missing) project.folderMissing = true
      else delete project.folderMissing
      return true
    }))
    return changed.includes(true)
  }

  /** Looks at the projects' folders now and every `everyMs`, calling `changed` when one is found gone or back. */
  watchFolders(changed: () => void, everyMs = PROJECT_FOLDER_CHECK_MS): () => void {
    let stopped = false
    let running = false
    const check = (): void => {
      if (stopped || running) return
      running = true
      void this.checkFolders()
        .then((any) => { if (any && !stopped) changed() }, () => { /* the next look tries again */ })
        .finally(() => { running = false })
    }
    const timer = setInterval(check, everyMs)
    timer.unref?.()
    check()
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }

  openProject(folderPath: string, link?: ProjectCheckoutLink): Project {
    if (link) {
      try {
        folderPath = realpathSync.native(folderPath)
        if (!statSync(folderPath).isDirectory()) throw new Error('Not a directory')
      } catch {
        throw new DomainRpcError('project_refused', 'That checkout folder does not exist.')
      }
    }
    const existing = this.projects.find((project) => samePath(project.path, folderPath))
    if (existing) {
      if (link && existing.id !== link.id && existing.checkoutOf !== link.id) {
        if (existing.checkoutOf || this.projects.some((project) => project.checkoutOf === existing.id))
          throw new DomainRpcError('conflict', 'That folder is already linked to another project.')
        this.applyCheckoutLink(existing, link)
        return existing
      }
      // A folder just picked is there.
      delete existing.folderMissing
      // Opening a project again looks for its icon again.
      if (existing.iconDetectedAt) {
        delete existing.iconDetectedAt
        this.persist()
      }
      return existing
    }

    const now = new Date().toISOString()
    const project: Project = {
      id: uuidv4(),
      name: basename(folderPath),
      path: folderPath,
      createdAt: now,
      order: this.projects.length
    }

    if (link) this.inheritCheckout(project, link)
    this.projects.push(project)
    try {
      this.persist()
    } catch (error) {
      this.projects.pop()
      throw error
    }
    // The repository's own filters as the user has them now (git-crypt, a local LFS) are theirs.
    try { trustRepositoryPrograms(folderPath) } catch { /* not a repository yet: nothing to record */ }
    return project
  }

  private inheritCheckout(project: Project, link: ProjectCheckoutLink): void {
    project.checkoutOf = link.id
    project.name = link.name
    delete project.iconOff
    delete project.iconPath
    if (link.iconOff) project.iconOff = true
    if (link.iconPath) project.iconPath = link.iconPath
    if (link.repositories) project.repositories = link.repositories
    const defaults = readProjectThreadDefaults(link)
    if (Object.keys(defaults).length) project.threadDefaults = { ...project.threadDefaults, ...defaults }
  }

  private applyCheckoutLink(project: Project, link: ProjectCheckoutLink): void {
    this.saveProjectChanges([project], (entry) => {
      this.inheritCheckout(entry, link)
      delete entry.iconDetectedAt
    })
  }

  private localCheckouts(project: Project): Project[] {
    const groups = projectGroupIds(this.projects.map(withProjectOrigin))
    const groupId = groups.get(project.id)
    return this.projects.filter((entry) => groups.get(entry.id) === groupId)
  }

  private saveProjectChanges(projects: Project[], update: (project: Project) => void): void {
    const before = projects.map((project) => ({ ...project }))
    try {
      projects.forEach(update)
      this.persist()
    } catch (error) {
      projects.forEach((project, index) => {
        const prior = before[index]!
        for (const key of Object.keys(project) as Array<keyof Project>) {
          if (!(key in prior)) delete project[key]
        }
        Object.assign(project, prior)
      })
      throw error
    }
  }

  /**
   * Records the project's repository's own Git filters as the user's again, after they changed one. Each refusal is a
   * `DomainRpcError`, so a window of another computer gets its words rather than "may have happened".
   */
  trustGitSettings(id: string): { filters: string[] } {
    const project = this.getProject(id)
    if (!project) throw new DomainRpcError('project_not_found', 'Project not found', { projectId: id })
    const record = trustRepositoryPrograms(project.path)
    if (!record) throw new DomainRpcError('not_a_repository', 'This project is not in a Git repository.')
    return { filters: [...new Set(Object.keys(record.filters).map((key) => key.split('.').slice(1, -1).join('.')))] }
  }

  removeProject(id: string): void {
    this.projects = this.projects.filter((p) => p.id !== id)
    this.persist()
    // The snapshots of a project that is not a Git repository live in Mousse's data. They stay while a thread still
    // uses them, and then go to Mousse's trash, never straight to deletion.
    try { retireProjectSnapshots(id, this.homeDir) } catch (error) { console.warn('the project snapshot store could not be retired', { projectId: id, error: error instanceof Error ? error.message : String(error) }) }
  }

  renameProject(id: string, name: string): Project {
    const project = this.getProject(id)
    if (!project) {
      throw new Error(`Project not found: ${id}`)
    }

    const trimmed = name.trim()
    if (!trimmed) {
      throw new Error('Project name cannot be empty')
    }

    this.saveProjectChanges(this.localCheckouts(project), (entry) => { entry.name = trimmed })
    return project
  }

  /**
   * Points the project at another folder: the same project, with its id, threads and settings. A project still named
   * after its old folder takes the new folder's name, and the icon is looked for again there. Refuses a folder that
   * is missing or is already another project's.
   */
  setProjectPath(id: string, folderPath: string): Project {
    const project = this.getProject(id)
    if (!project) throw new Error(`Project not found: ${id}`)
    if (samePath(project.path, folderPath)) return project
    const other = this.projects.find((p) => p.id !== id && samePath(p.path, folderPath))
    if (other) throw new DomainRpcError('conflict', `That folder is already the project ${other.name}.`, { projectId: other.id })
    let folder = false
    try { folder = statSync(folderPath).isDirectory() } catch { /* missing or unreadable: refused below */ }
    if (!folder) throw new DomainRpcError('invalid_params', `There is no folder at ${folderPath}.`)
    if (!project.checkoutOf && !this.projects.some((other) => other.checkoutOf === id) && project.name === basename(project.path))
      project.name = basename(folderPath)
    project.path = folderPath
    delete project.folderMissing
    delete project.detectedIconPath
    delete project.iconDetectedAt
    delete project.iconDetector
    this.persist()
    // As for a project just opened: the repository's own filters as the user has them now are theirs.
    try { trustRepositoryPrograms(folderPath) } catch { /* not a repository: nothing to record */ }
    return project
  }

  setProjectPinned(id: string, pinned: boolean): Project {
    const project = this.getProject(id)
    if (!project) {
      throw new Error(`Project not found: ${id}`)
    }

    if (pinned) {
      project.pinnedAt = new Date().toISOString()
    } else {
      delete project.pinnedAt
    }

    this.persist()
    return project
  }

  /** Sets what the project's icon is: found in the folder, the user's file, or the folder glyph. */
  setProjectIcon(id: string, choice: ProjectIconChoice): Project {
    const project = this.getProject(id)
    if (!project) throw new Error(`Project not found: ${id}`)
    const path = choice.mode === 'custom' ? toStoredIconPath(project.path, choice.path) : undefined
    this.saveProjectChanges(this.localCheckouts(project), (entry) => {
      delete entry.iconPath
      delete entry.iconOff
      if (choice.mode === 'off') entry.iconOff = true
      else if (path) entry.iconPath = path
    })
    return project
  }

  /** Remembers the icon found in the project's folder (or that there was none) and when it was looked for. */
  recordDetectedIcon(id: string, path: string | null): void {
    const project = this.getProject(id)
    if (!project) return
    if (path) project.detectedIconPath = path
    else delete project.detectedIconPath
    project.iconDetectedAt = new Date().toISOString()
    project.iconDetector = PROJECT_ICON_DETECTOR_VERSION
    this.persist()
  }

  /**
   * Remembers what was just picked in one of the project's threads, for the next new thread there
   * (`Project.newThread`). Returns the project when the choice changed, undefined when it did not or there is no such project.
   */
  rememberNewThreadChoice(id: string, choice: NewThreadChoice): Project | undefined {
    const project = this.getProject(id)
    if (!project) return undefined
    const next: NewThreadChoice = { ...project.newThread, ...choice }
    if (JSON.stringify(next) === JSON.stringify(project.newThread ?? {})) return undefined
    project.newThread = next
    this.persist()
    return project
  }

  setSettings(id: string, { repositories, ...defaults }: ProjectSettingsChange): Project {
    const project = this.getProject(id)
    if (!project) throw new DomainRpcError('project_not_found', 'Project not found', { projectId: id })
    this.saveProjectChanges(this.localCheckouts(project), (entry) => {
      if (Object.keys(defaults).length) entry.threadDefaults = { ...entry.threadDefaults, ...defaults }
      if (repositories !== undefined) entry.repositories = repositories
    })
    return project
  }

  getQuickActions(id: string): ProjectQuickActions {
    if (!this.getProject(id)) throw new DomainRpcError('project_not_found', 'Project not found', { projectId: id })
    return this.actions[id] ?? { version: 0, actions: [], imported: [] }
  }

  changeQuickAction(id: string, change: ProjectQuickActionChange): ProjectQuickActions {
    const current = this.getQuickActions(id)
    const actionId = change.op === 'remove' ? change.id : change.action.id
    const existing = current.actions.find((action) => action.id === actionId)
    if (change.op === 'remove' && !existing) return current
    if (change.op === 'edit' && !existing) throw new DomainRpcError('not_found', 'This action was removed')
    if (change.op === 'import' && (existing || current.imported.includes(actionId))) return current
    if (change.op === 'save' && existing) return current
    if (change.op !== 'remove' && !existing && current.actions.length >= 100) {
      throw new DomainRpcError('invalid_params', 'This checkout already has 100 quick actions')
    }
    const actions = change.op === 'remove'
      ? current.actions.filter((action) => action.id !== actionId)
      : existing
        ? current.actions.map((action) => action.id === actionId ? change.action : action)
        : [...current.actions, change.action]
    const next = {
      version: current.version + 1,
      actions,
      imported: change.op === 'import' ? [...current.imported, actionId] : current.imported
    }
    atomicWriteJsonSync(this.actionsPath, { ...this.actions, [id]: next })
    this.actions[id] = next
    // Keep the project object that owns the cached repository origin.
    this.getProject(id)!.quickActionsVersion = next.version
    return next
  }

  /**
   * Keeps a window's own actions (those for every project, the built-in ones among them), which the window holds in its
   * own storage: other devices read them with the projects' actions (`sideCardQuickActions`), even while no window is
   * open. Each window stamps its copies with a generation from its clock that only grows, so the newest copy of any
   * window's replaces the one before, and an older one that arrives later is not kept (false). The generation is kept
   * with the list, across restarts.
   */
  setWindowQuickActions(actions: QuickAction[], generation: number): boolean {
    if (generation <= this.windowGeneration) return false
    atomicWriteJsonSync(this.windowActionsPath, { generation, actions })
    this.windowActions = actions
    this.windowGeneration = generation
    return true
  }

  /**
   * The actions a thread's side card in a window here shows for `projectId` (none: a thread with no project): the
   * window's own and those of the projects in its group on this computer, merged as the side card merges them. A thread
   * whose project was removed keeps the window's actions for every project, as its side card does.
   */
  sideCardQuickActions(projectId?: string): SideCardQuickActions {
    const shared: Record<string, ProjectQuickAction[]> = {}
    for (const project of this.projects) {
      const actions = this.actions[project.id]?.actions
      if (actions?.length) shared[project.id] = actions
    }
    const all = combineQuickActions(this.windowActions ?? [], shared)
    const groups = projectGroupIds(this.projects.map(withProjectOrigin))
    return { actions: quickActionsForProject(all, projectId, groups), windowCopy: this.windowActions !== undefined }
  }

  private loadWindowActions(): { actions: QuickAction[]; generation: number } | undefined {
    try {
      if (!existsSync(this.windowActionsPath)) return undefined
      const saved = JSON.parse(readFileSync(this.windowActionsPath, 'utf-8')) as { actions?: unknown; generation?: unknown }
      if (!Array.isArray(saved?.actions)) return undefined
      const actions = saved.actions.flatMap((raw) => {
        const action = readWindowQuickAction(raw)
        return action ? [action] : []
      })
      return { actions, generation: Number.isSafeInteger(saved.generation) && (saved.generation as number) > 0 ? (saved.generation as number) : 0 }
    } catch (error) {
      quarantineUnreadableFileSync(this.windowActionsPath, error)
      return undefined
    }
  }

  private loadActions(): Record<string, ProjectQuickActions> {
    try {
      if (!existsSync(this.actionsPath)) return {}
      return JSON.parse(readFileSync(this.actionsPath, 'utf-8')) as Record<string, ProjectQuickActions>
    } catch (error) {
      quarantineUnreadableFileSync(this.actionsPath, error)
      return {}
    }
  }

  reorderProjects(projectIds: string[]): Project[] {
    if (projectIds.length !== this.projects.length || new Set(projectIds).size !== projectIds.length) {
      throw new Error('Project reorder must include every project exactly once')
    }
    const byId = new Map(this.projects.map((project) => [project.id, project]))
    if (projectIds.some((id) => !byId.has(id))) {
      throw new Error('Project reorder contains an unknown project')
    }
    this.projects = projectIds.map((id, order) => ({ ...byId.get(id)!, order }))
    this.persist()
    return this.listProjects()
  }

  listProjectThreads(projectId: string): Thread[] {
    if (!this.threadStore) return []
    return this.threadStore.listThreads(projectId)
  }

  private loadProjects(): Project[] {
    try {
      if (!existsSync(this.projectsPath)) return []
      const raw = readFileSync(this.projectsPath, 'utf-8')
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) {
        quarantineUnreadableFileSync(this.projectsPath, new Error('projects.json is not an array'))
        return []
      }
      const projects = parsed as Project[]
      let changed = false
      const ordered = [...projects].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      ordered.forEach((project, order) => {
        if (!Number.isFinite(project.order)) {
          project.order = order
          changed = true
        }
      })
      if (changed) {
        this.projects = projects
        this.persist()
      }
      return projects
    } catch (error) {
      if (existsSync(this.projectsPath)) quarantineUnreadableFileSync(this.projectsPath, error)
      return []
    }
  }

  private persist(): void {
    atomicWriteJsonSync(this.projectsPath, this.projects.map(({ quickActionsVersion: _version, folderMissing: _missing, ...project }) => project))
  }

  private sortProjects(projects: Project[]): Project[] {
    return projects.sort((a, b) => a.order - b.order)
  }
}
