import { projectThreadChoices } from '../../shared/projectThreadDefaults'
import type { ModelOverride } from '../../shared/providerInstances'
import type { NewThreadChoice, Project, Thread } from '../../shared/types'

type Caller = { readonly clientType?: string; readonly bridgeCaller?: unknown } | undefined

/**
 * The project whose new threads should remember a change to `thread`: a person changed it from a window on this
 * computer (not the CLI, an agent or another computer), in a thread of a project here that no agent started.
 */
export function projectRememberingPick(
  connection: Caller,
  thread: Pick<Thread, 'projectId' | 'lineage'> | undefined,
  getProject: (id: string) => Project | undefined
): string | undefined {
  if (connection?.clientType !== 'gui' || connection.bridgeCaller) return undefined
  if (!thread?.projectId || thread.lineage || !getProject(thread.projectId)) return undefined
  return thread.projectId
}

/**
 * What a new thread made in `project` starts with: the project's remembered choice, only for a new chat a window on
 * this computer asks for (`requested`, the `rememberedChoices` option). The CLI, scripts, agents and other computers
 * get nothing from it, so a thread they create never inherits a mode such as Full access without anyone seeing it; they
 * keep the values they pass, or the profile defaults. A remembered model it can no longer use (`usable` throws: its instance was removed,
 * turned off or retired, or the model is hidden) is left out and `unusableModel` is set, so the thread takes the
 * profile's default instead (when that one can be used).
 */
export function rememberedChoiceFor(
  connection: Caller,
  project: Project | undefined,
  requested: boolean,
  usable: (model: ModelOverride) => ModelOverride
): NewThreadChoice & { unusableModel?: true } {
  const fromWindow = connection?.clientType === 'gui' && !connection.bridgeCaller
  const explicit = project?.threadDefaults
  const choice = requested
    ? fromWindow
      ? projectThreadChoices(project)
      : explicit
        ? { model: explicit.model ?? undefined, worktreeEnabled: explicit.worktreeEnabled ?? undefined }
        : undefined
    : undefined
  if (!choice) return {}
  let model: ModelOverride | undefined
  if (choice.model) {
    try {
      model = usable(choice.model)
    } catch {
      model = undefined
    }
  }
  return {
    ...(model ? { model } : choice.model ? { unusableModel: true as const } : {}),
    ...(choice.permissionMode ? { permissionMode: choice.permissionMode } : {}),
    ...(typeof choice.worktreeEnabled === 'boolean' ? { worktreeEnabled: choice.worktreeEnabled } : {})
  }
}
