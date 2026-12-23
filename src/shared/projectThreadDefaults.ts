import { isPermissionMode, type PermissionMode } from './permissionMode'
import type { ModelOverride } from './providerInstances'
import type { NewThreadChoice, Project } from './types'

/** A choice made in Project Settings. Null explicitly follows the profile setting. */
export interface ProjectThreadDefaults {
  model?: ModelOverride | null
  worktreeEnabled?: boolean | null
  permissionMode?: PermissionMode | null
}

export interface ProjectSettingsChange extends ProjectThreadDefaults {
  repositories?: string[]
  trimFolders?: string[]
}

/** The folder names a project may add to the ones trimmed: exact names, no path, at most 16. Undefined when one is not valid. */
export function trimFolderNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 16) return undefined
  const names: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined
    const name = entry.trim()
    if (!name) continue
    if (name.length > 64 || name === '.' || name === '..' || name === '.git' || /[\\/:*?"<>|\0]/.test(name)) return undefined
    if (!names.includes(name)) names.push(name)
  }
  return names
}

/** Checks defaults arriving in a checkout link or another computer's lists. */
export function readProjectThreadDefaults(value: unknown): ProjectThreadDefaults {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const { model, worktreeEnabled, permissionMode } = value as Record<string, unknown>
  const defaults: ProjectThreadDefaults = {}
  if (worktreeEnabled === null || typeof worktreeEnabled === 'boolean') defaults.worktreeEnabled = worktreeEnabled
  if (permissionMode === null || isPermissionMode(permissionMode)) defaults.permissionMode = permissionMode
  if (model === null) defaults.model = null
  else if (model && typeof model === 'object' && !Array.isArray(model)) {
    const { llmProvider, model: id, instanceId, effort, name } = model as Record<string, unknown>
    if (typeof instanceId === 'string' && instanceId.trim() && instanceId.length <= 256 && typeof llmProvider === 'string' && llmProvider.length <= 256 && typeof id === 'string' && id.length > 0 && id.length <= 512) {
      defaults.model = {
        llmProvider,
        model: id,
        instanceId,
        ...(typeof effort === 'string' && effort.length <= 64 ? { effort } : {}),
        ...(typeof name === 'string' && name.length <= 256 ? { name } : {})
      }
    }
  }
  return defaults
}

export function projectThreadChoices(project: Pick<Project, 'newThread' | 'threadDefaults'> | undefined): NewThreadChoice | undefined {
  if (!project?.threadDefaults) return project?.newThread
  const defaults = project.threadDefaults
  const choice = { ...project.newThread }
  if (defaults.permissionMode !== undefined) {
    if (isPermissionMode(defaults.permissionMode)) choice.permissionMode = defaults.permissionMode
    else delete choice.permissionMode
  }
  if (defaults.model !== undefined) {
    if (defaults.model) choice.model = defaults.model
    else delete choice.model
  }
  if (defaults.worktreeEnabled !== undefined) {
    if (defaults.worktreeEnabled === null) delete choice.worktreeEnabled
    else choice.worktreeEnabled = defaults.worktreeEnabled
  }
  return choice
}
