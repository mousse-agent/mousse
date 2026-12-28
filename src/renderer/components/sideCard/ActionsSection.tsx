import { useCallback, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useComputersStore } from '../../lib/computers'
import { quickActionRefused } from '../../lib/executeQuickAction'
import { groupProjects } from '../../lib/projectGroups'
import { useAppStore } from '../../stores/appStore'
import { Check, Loader2, MessageSquare, MessageSquarePlus, Pencil, Plus, Terminal } from '../../lib/icons'
import { quickActionKindLabel, type QuickAction, type QuickActionKind } from '../../lib/quickActions'
import { quickActionsForProject } from '../../../shared/quickActions'
import {
  useQuickActions,
  useQuickActionsStore,
  useRunFeedback,
  type QuickActionEditorTarget
} from '../../stores/quickActionsStore'
import { ACTIONS_FOCUS_ANCHOR } from './actionsRunLogic'
import { SideCardSection, type SideCardSectionContext } from './SideCardSection'
import '../../styles/scroll-fade.css'
import './actionsSection.css'

export function QuickActionKindIcon({ kind }: { kind: QuickActionKind }) {
  if (kind === 'bash') return <Terminal size={13} strokeWidth={2} aria-hidden="true" />
  if (kind === 'send-new-chat') return <MessageSquarePlus size={13} strokeWidth={2} aria-hidden="true" />
  return <MessageSquare size={13} strokeWidth={2} aria-hidden="true" />
}

/**
 * One click runs an action. Edit and add open the shared editor, which the app renders
 * once (`QuickActionEditorHost`). Run feedback and the open editor live in the quick
 * actions store, so they survive this card unmounting and never carry into another profile.
 */
export function ActionsSection({ threadId }: SideCardSectionContext) {
  const { profileId, actions } = useQuickActions()
  const projects = useAppStore((state) => state.projects)
  const projectId = useAppStore((state) =>
    state.composerWorkspaceDrafts[threadId ?? '__blank__']?.projectId ?? state.threads.find((thread) => thread.id === threadId)?.projectId
  )
  const { groupOf } = useMemo(() => groupProjects(projects), [projects])
  // The same merge as the read other devices make (`ProjectManager.sideCardQuickActions`).
  const visible = quickActionsForProject(actions, projectId ?? undefined, groupOf)
  return <ActionsList key={profileId} threadId={threadId} profileId={profileId} actions={visible} />
}

interface ActionsListProps {
  threadId: string | null
  profileId: string
  actions: QuickAction[]
}

function ActionsList({ threadId, profileId, actions }: ActionsListProps) {
  const feedback = useRunFeedback(profileId)
  const running = feedback?.phase === 'running'
  const chatShown = useAppStore((state) => state.workspaceReady)
  const devices = useComputersStore((state) => state.devices)
  /** Per action, why the computer it would work on does not let it. */
  const refused = useAppStore(useShallow((state) => actions.map((action) => quickActionRefused(action, threadId, state, devices)?.reason)))

  const handleRun = useCallback(
    (action: QuickAction) => {
      if (!running) void useQuickActionsStore.getState().runAction(action, profileId)
    },
    [profileId, running]
  )

  const openEditor = useCallback(
    (target: QuickActionEditorTarget) => {
      useQuickActionsStore.getState().openEditor(target, profileId)
    },
    [profileId]
  )

  return (
    <SideCardSection title="Actions" threadId={threadId}>
      <div className="side-card-actions">
        {actions.length > 0 && (
          // The chat on screen sends an action's message, so none runs before it is there.
          <div className="side-card-action-list scroll-fade" role="list" inert={!chatShown}>
            {actions.map((action, index) => {
              const own = feedback?.id === action.id ? feedback : null
              const reason = refused[index]
              // A row blocked by another run, or by its computer, stays focusable: aria-disabled, with clicks ignored.
              const blocked = (running && own?.phase !== 'running') || Boolean(reason)
              return (
                <div key={JSON.stringify([action.projectId, action.id])} role="listitem">
                  <div className="side-card-action-row">
                    <button
                      type="button"
                      className="side-card-action-run"
                      title={reason ?? (blocked ? 'An action is running' : `${action.label} — ${quickActionKindLabel(action.kind)}`)}
                      aria-disabled={running || blocked || undefined}
                      data-blocked={blocked || undefined}
                      onClick={() => { if (!reason) handleRun(action) }}
                    >
                      <span className="side-card-action-kind">
                        <QuickActionKindIcon kind={action.kind} />
                      </span>
                      <span className="side-card-action-label">{action.label}</span>
                      {own?.phase === 'running' && (
                        <Loader2 size={13} strokeWidth={2} className="side-card-action-spin" aria-label="Running" />
                      )}
                      {own?.phase === 'done' && (
                        <Check size={13} strokeWidth={2} className="side-card-action-done" aria-label="Done" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="side-card-action-edit"
                      title={running ? 'An action is running' : `Edit ${action.label}`}
                      aria-label={`Edit ${action.label}`}
                      aria-disabled={running || undefined}
                      onClick={() => {
                        if (!running) openEditor({ mode: 'edit', action })
                      }}
                    >
                      <Pencil size={12} strokeWidth={2} />
                    </button>
                  </div>
                  {own?.phase === 'error' && (
                    <p className="side-card-action-error" role="alert">
                      {own.message}
                    </p>
                  )}
                </div>
              )
            })}
          </div>
        )}
        <button
          type="button"
          className="side-card-action-add"
          {...{ [ACTIONS_FOCUS_ANCHOR]: '' }}
          onClick={() => openEditor({ mode: 'add' })}
        >
          <Plus size={13} strokeWidth={2} aria-hidden="true" />
          <span>Add action</span>
        </button>
      </div>
    </SideCardSection>
  )
}
