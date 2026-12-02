import type { ModelOverride } from './providerInstances'
import type { NewThreadChoice, Project } from './types'

/** A choice made in Project Settings. Null explicitly follows the profile setting. */
export interface ProjectThreadDefaults {
  model?: ModelOverride | null
  worktreeEnabled?: boolean | null
}

export interface ProjectSettingsChange extends ProjectThreadDefaults {
  repositories?: string[]
}

export function projectThreadChoices(project: Pick<Project, 'newThread' | 'threadDefaults'> | undefined): NewThreadChoice | undefined {
  if (!project?.threadDefaults) return project?.newThread
  const defaults = project.threadDefaults
  const choice = { ...project.newThread }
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
