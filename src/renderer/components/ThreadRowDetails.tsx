import { useRef, type ReactNode, type RefObject } from 'react'
import { Folder, GitBranch, Monitor, Server } from '../lib/icons'
import { answeredAsLine, answeredAsTag } from '../lib/answeredAs'
import { ProviderIcon } from '../lib/providerIcons'
import { computerKey, projectScope, scopeKey, snapshotInstanceInfo, useProviderSnapshotsStore } from '../lib/providerSnapshots'
import { FloatingPortal, useFloatingPosition } from '../lib/floatingLayer'
import { UNKNOWN_COMPUTER_NAME, offlineLabel, threadComputerState, useComputer } from '../lib/computers'
import { ThreadComputerBadge } from './ComputerBadge'
import { useThreadBranch } from '../hooks/useThreadBranch'
import { useAppStore } from '../stores/appStore'
import { ProjectIcon } from './ProjectIcon'
import { ThreadPullRequestCount } from './ThreadRowExtras'
import { ThreadBotFacesView, useThreadBots } from './ThreadBotFaces'
import { canonicalModelName, shortModelName } from '../../shared/modelNames'
import type { InstanceSnapshot } from '../../shared/harness/status'
import type { ThreadPullRequestSummary } from '../../shared/pullRequests'
import type { Project, Thread } from '../../shared/types'

type ModelThread = Pick<Thread, 'modelOverride'> & Partial<Pick<Thread, 'node' | 'projectId'>>

/**
 * The model a thread runs on, as a row shows it: the one picked for it, else the profile's default agent (whose model
 * the list does not know, so it has no name). When two instances share a logo, carries the badge and instance name.
 */
export function threadModelOf(
  thread: ModelThread,
  defaultProvider: string | null | undefined,
  snapshots?: readonly InstanceSnapshot[]
): { providerId: string; name?: string; badge?: string; instanceLabel?: string } | null {
  const picked = thread.modelOverride
  const providerId = picked ? (picked.instanceId || picked.llmProvider) : (defaultProvider || '')
  if (!providerId) return null
  const info = snapshots ? snapshotInstanceInfo(snapshots).get(providerId) : undefined
  return {
    providerId,
    ...(picked ? { name: shortModelName(canonicalModelName(picked.name, picked.model)) } : {}),
    ...(info?.badge ? { badge: info.badge } : {}),
    ...(info?.label ? { instanceLabel: info.label } : {})
  }
}

function useThreadModel(thread: ModelThread) {
  const defaultProvider = useAppStore((s) => s.appInfo?.llmProvider)
  const profileId = useAppStore((s) => s.profileId)
  const snapshots = useProviderSnapshotsStore((store) => {
    if (store.profileId !== profileId) return undefined
    if (thread.node) return store.scopes[computerKey(thread.node)]?.snapshots
    return store.scopes.device?.snapshots ?? (thread.projectId ? store.scopes[scopeKey(projectScope(thread.projectId))]?.snapshots : undefined)
  })
  return threadModelOf(thread, defaultProvider, snapshots)
}

/** The logo of the agent a thread runs on, named in its tooltip. */
export function ThreadModelIcon({ thread, fallback = null }: { thread: ModelThread; fallback?: ReactNode }) {
  const model = useThreadModel(thread)
  if (!model) return fallback
  const base = model.name ?? 'Default model'
  const label = model.badge && model.instanceLabel ? `${base} · ${model.instanceLabel}` : base
  return (
    <span className="threads-sidebar-model-icon" role="img" aria-label={label} title={label}>
      <ProviderIcon providerId={model.providerId} size={12} badge={model.badge} />
    </span>
  )
}

type LineThread = Pick<Thread, 'projectId' | 'node' | 'offline' | 'notShared' | 'worktreeEnabled' | 'modelOverride'> & Partial<Pick<Thread, 'startedByBot' | 'answeredAs'>>

/** The " · " between the computer and the bots' faces after it. */
function FacesSep() {
  return <span className="thread-bot-faces-sep" aria-hidden="true">·</span>
}

/** What a thread's lower line names first: its branch, the computer it runs on, or both (the computer on a line of its own). */
export type ThreadLineShows = 'branch' | 'device' | 'both'

/** The computer a thread runs on, by name: another computer's badge, or this computer's name. */
function ThreadDevice({ thread }: { thread: Pick<Thread, 'node' | 'offline' | 'notShared'> }) {
  const deviceName = useAppStore((s) => s.appInfo?.deviceName)
  if (thread.node) return <ThreadComputerBadge thread={thread} withName tooltip={false} className="threads-sidebar-card-device" />
  return (
    <span className="computer-badge threads-sidebar-card-device" data-state="online">
      <span className="computer-badge-icon">
        <Monitor size={11} strokeWidth={2} aria-hidden="true" />
      </span>
      <span className="computer-badge-name">{deviceName || 'This computer'}</span>
    </span>
  )
}

/**
 * A thread's lower line, on a Projects tree row and a Threads tab card alike: its pull requests, then `end` (a tree
 * row's time) and its model's logo, after what `shows` names:
 * - `branch`: the computer it runs on (when another) and its branch, with the branch icon when the thread has a
 *   worktree of its own;
 * - `device`: the computer it runs on, this one by name too (a project on several computers); the branch is in the
 *   row's hover card;
 * - `both`: the computer on a line of its own, then the branch line.
 *
 * A branch line with nothing of its own (no Git, no other computer, no pull request) is marked `data-single`, so a
 * tree row puts what is left on its title's line, and with `hideEmpty` (a card, whose logo sits on its top line) it
 * shows nothing.
 */
export function ThreadBranchLine({ thread, threadId, pullRequests, end, wordy = false, model = true, hideEmpty = false, showBranchIcon = false, shows = 'branch', className }: {
  thread: LineThread
  threadId: string
  pullRequests: readonly ThreadPullRequestSummary[]
  /** After the pull requests, before the logo. */
  end?: ReactNode
  /** `end` has words (Approval, until 3:40 PM): the line stays, so they don't take the title's room. */
  wordy?: boolean
  /** The model's logo at the end. */
  model?: boolean
  hideEmpty?: boolean
  showBranchIcon?: boolean
  shows?: ThreadLineShows
  className: string
}) {
  // None in a project without Git (or another computer's).
  const branch = useThreadBranch(thread, threadId)
  // The bots engaging with it, right after the computer (at the line's start when no computer is shown).
  const bots = useThreadBots(thread, threadId)
  const faces = bots.length > 0 ? <ThreadBotFacesView bots={bots} /> : null
  const afterComputer = faces && <><FacesSep />{faces}</>
  const tail = (
    <>
      <ThreadPullRequestCount pullRequests={pullRequests} />
      {end}
      {model && <ThreadModelIcon thread={thread} />}
    </>
  )
  if (shows === 'device') {
    return (
      <span className={className}>
        <span className="threads-sidebar-branch"><ThreadDevice thread={thread} />{afterComputer}</span>
        {tail}
      </span>
    )
  }
  const withComputer = shows === 'branch' && !!thread.node
  const single = !wordy && !withComputer && !(shows === 'branch' && faces) && !branch?.branch && pullRequests.length === 0
  const branchLine = single && hideEmpty ? null : (
    <span className={className} data-single={single || undefined}>
      {!single && (
        <span className="threads-sidebar-branch">
          {withComputer && <ThreadComputerBadge thread={thread} withName tooltip={false} className="threads-sidebar-card-device" />}
          {shows === 'branch' && (withComputer ? afterComputer : faces)}
          {(branch?.worktree || (showBranchIcon && branch?.branch)) && <GitBranch size={11} strokeWidth={2} className="threads-sidebar-branch-icon" aria-label={branch?.worktree ? 'Own worktree' : undefined} aria-hidden={!branch?.worktree} />}
          {branch?.branch && <span className="threads-sidebar-branch-name">{branch.branch}</span>}
        </span>
      )}
      {tail}
    </span>
  )
  if (shows === 'branch') return branchLine
  return (
    <>
      <span className={className}>
        <span className="threads-sidebar-branch"><ThreadDevice thread={thread} />{afterComputer}</span>
      </span>
      {branchLine}
    </>
  )
}

/**
 * The card a Projects tree row or a Threads tab card opens when the pointer rests on it (not on its buttons): the whole
 * title, its project, the computer it runs on, its branch and its model. It only shows; the pointer passes through it.
 */
export function ThreadHoverCard({ thread, project, anchorRef }: {
  thread: Pick<Thread, 'id' | 'name' | 'projectId' | 'node' | 'offline' | 'notShared' | 'worktreeEnabled' | 'modelOverride'>
  project?: Project
  anchorRef: RefObject<HTMLElement | null>
}) {
  const content = useRef<HTMLDivElement>(null)
  const style = useFloatingPosition({ open: true, anchorRef, contentRef: content, placement: 'right-start', gap: 10 })
  const computer = useComputer(thread.node)
  const deviceName = useAppStore((s) => s.appInfo?.deviceName)
  const branch = useThreadBranch(thread, thread.id)
  const model = useThreadModel(thread)
  const computerName = thread.node ? computer?.name ?? UNKNOWN_COMPUTER_NAME : deviceName || 'This computer'
  // The row's computer badge has no tooltip of its own: a computer it cannot reach says why here.
  const computerState = thread.node ? threadComputerState(thread, computer) : 'online'
  const computerNote = computerState === 'not-shared' ? 'not sharing' : computerState === 'offline' ? offlineLabel(computer, Date.now()) : null
  return (
    <FloatingPortal>
      <div ref={content} role="tooltip" className="threads-sidebar-hover-card" style={style}>
        <span className="threads-sidebar-hover-card-title">{thread.name}</span>
        <span className="threads-sidebar-hover-card-item">
          {project ? <ProjectIcon project={project} size={14} fallback={<Folder size={14} strokeWidth={1.8} />} /> : <Folder size={14} strokeWidth={1.8} />}
          {project?.name ?? 'No project'}
        </span>
        <span className="threads-sidebar-hover-card-item">
          {thread.node ? <Server size={14} strokeWidth={1.8} /> : <Monitor size={14} strokeWidth={1.8} />}
          {computerName}
          {computerNote && <span className="threads-sidebar-hover-card-note">{computerNote}</span>}
        </span>
        {branch?.branch && (
          <span className="threads-sidebar-hover-card-item">
            <GitBranch size={14} strokeWidth={1.8} />
            {branch.branch}
            {branch.worktree && <span className="threads-sidebar-hover-card-note">own worktree</span>}
          </span>
        )}
        {model && (
          <span className="threads-sidebar-hover-card-item">
            <ProviderIcon providerId={model.providerId} size={14} badge={model.badge} />
            {model.name ?? 'Default model'}
            {model.badge && model.instanceLabel && <span className="threads-sidebar-hover-card-note">{model.instanceLabel}</span>}
          </span>
        )}
      </div>
    </FloatingPortal>
  )
}

/**
 * A thread answered as a bot (`Thread.answeredAs`): a small "Quick chat" or "Meeting notes" tag on its row, with the bot
 * named in the tooltip. A screen reader hears the whole line ("Quick chat with Mousse") as part of the row's name. Nothing for an ordinary thread, or one whose label a device outside the bot's Reach never got.
 */
export function ThreadAnsweredAsTag({ answeredAs }: { answeredAs?: Thread['answeredAs'] }) {
  const tag = answeredAs ? answeredAsTag(answeredAs.kind) : undefined
  if (!answeredAs || !tag) return null
  const line = answeredAsLine(answeredAs)
  return (
    <span className="threads-sidebar-answered-tag" title={line}>
      <span aria-hidden="true">{tag}</span>
      <span className="sr-only">{line}</span>
    </span>
  )
}
