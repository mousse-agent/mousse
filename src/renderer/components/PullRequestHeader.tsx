import { useContext, type ReactNode } from 'react'
import type { HostReference, IssueDetail } from '../../shared/issues'
import type { PullRequestDetail } from '../../shared/pullRequests'
import {
  ArrowLeft, ArrowRight, ChevronDown, CircleAlert, CircleCheck, CircleDot, CircleX, Clock, Copy, ExternalLink, GitBranch, GitMerge, GitPullRequest,
  GitPullRequestClosed, GitPullRequestDraft, Milestone, Pencil, RefreshCw, type IconComponent
} from '../lib/icons'
import { RowMenu, type RowMenuItem } from './integrations/RowMenu'
import { AskContext, AskMenu, StartThreadMenu, type AskTools } from './PullRequestAsk'
import { openItems } from './pullRequestAskLogic'
import { openExternalUrl } from './PullRequestMarkdown'
import { LabelPicker, PeoplePicker, PersonMark, labelStyle, type PageActions } from './PullRequestPickers'
import { countText, mergeStrip, reviewersOf, type MergeStrip } from './pullRequestHeaderLogic'
import { issueBadge, pullRequestBadge, relativeTime, type RemarkLink } from './pullRequestPanelLogic'
import { showToast } from './ui/Toast'
import './pullRequestHeader.css'

/** What the page shows: a pull request, or an issue. */
export type HostPage = { kind: 'pull'; page: PullRequestDetail } | { kind: 'issue'; page: IssueDetail }

/** What the head of the page can do besides `PageActions`. */
export interface HeaderTools {
  /** "checked 4m ago": how old what is shown is. */
  checked: string | null
  refreshing: boolean
  onRefresh: () => void
  /** Back to the thread's own pull request, for one opened from a link. */
  onBack: (() => void) | null
  /** The repository, for a page that is not the thread's own pull request. */
  repo: string | null
  /** Merge…, for the thread's own open pull request. */
  merge?: ReactNode
  /** The bell, for a pull request the thread can watch. */
  watch?: ReactNode
  /** Links the pull request to the thread, or takes the link away. */
  link?: RowMenuItem | null
  actions: PageActions | null
  /** Opens the title and description for editing. */
  onEdit: () => void
  /** Asks before the pull request is closed. */
  onClose: () => void
  onOpenLink: (link: RemarkLink) => void
  /** Overview, Files and Commits of a pull request. */
  segments?: ReactNode
}

/** Labels and people drawn before "+3". */
const LABELS_SHOWN = 8
const PEOPLE_SHOWN = 5

const STATE_ICONS: Record<string, IconComponent> = { Open: GitPullRequest, Draft: GitPullRequestDraft, Merged: GitMerge, Closed: GitPullRequestClosed }

function stateOf({ kind, page }: HostPage): { label: string; tone: string; Icon: IconComponent } {
  if (kind === 'pull') {
    const badge = pullRequestBadge(page)
    return { ...badge, Icon: STATE_ICONS[badge.label] }
  }
  const badge = issueBadge(page)
  return { ...badge, Icon: page.state === 'open' ? CircleDot : badge.tone === 'done' ? CircleCheck : CircleX }
}

function StateWord({ of, className = '' }: { of: HostPage; className?: string }) {
  const { label, tone, Icon } = stateOf(of)
  return <span className={`pr-head-state ${className}`} data-tone={tone}><Icon size={14} strokeWidth={1.8} aria-hidden="true" />{label}</span>
}

function copy(text: string, what: string): void {
  const key = 'pull-request-copied'
  void Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(
    () => showToast({ key, message: `${what} copied` }),
    () => showToast({ key, tone: 'error', message: `Couldn’t copy the ${what.toLowerCase()}` })
  )
}

function menuItems(of: HostPage, { actions, onEdit, onClose, link }: HeaderTools, ask: AskTools | null): RowMenuItem[] {
  const { kind, page } = of
  const state = (open: boolean, reason?: 'completed' | 'not_planned') => () => void actions?.change({ type: 'state', open, ...(reason ? { reason } : {}) })
  const items: RowMenuItem[] = []
  if (actions) {
    items.push({ label: 'Edit title and description', icon: Pencil, action: 'edit', onSelect: onEdit })
    if (kind === 'pull' && page.state === 'open') {
      items.push(page.isDraft
        ? { label: 'Ready for review', icon: GitPullRequest, action: 'ready', onSelect: () => void actions.change({ type: 'draft', draft: false }) }
        : { label: 'Convert to draft', icon: GitPullRequestDraft, action: 'draft', onSelect: () => void actions.change({ type: 'draft', draft: true }) })
    }
  }
  // An open issue has these under Start a thread.
  const asks = ask?.items({ type: 'page' }) ?? []
  const agent = [...(ask?.starts ?? []), ...(link ? [link] : []), ...(asks.some(({ action }) => action?.startsWith('fix')) ? [] : asks)]
  items.push(...agent.map((item, index) => ({ ...item, separated: index === 0 && items.length > 0 })))
  items.push({ label: 'Copy link', icon: Copy, separated: items.length > 0, action: 'copy-link', onSelect: () => copy(page.url, 'Link') })
  if (kind === 'pull') items.push({ label: 'Copy checkout command', icon: Copy, action: 'copy-checkout', onSelect: () => copy(`gh pr checkout ${page.number}`, 'Command') })
  items.push({ label: 'Copy number', icon: Copy, action: 'copy-number', onSelect: () => copy(`#${page.number}`, 'Number') })
  if (!actions) return items
  if (kind === 'pull') {
    if (page.state === 'open') items.push({ label: 'Close pull request…', icon: GitPullRequestClosed, separated: true, danger: true, action: 'close', onSelect: onClose })
    else if (page.state === 'closed') items.push({ label: 'Reopen pull request', icon: GitPullRequest, separated: true, action: 'reopen', onSelect: state(true) })
  } else if (page.state === 'open') {
    items.push({ label: 'Close as completed', icon: CircleCheck, separated: true, action: 'close', onSelect: state(false, 'completed') })
    items.push({ label: 'Close as not planned', icon: CircleX, action: 'close-not-planned', onSelect: state(false, 'not_planned') })
  } else {
    items.push({ label: 'Reopen issue', icon: CircleDot, separated: true, action: 'reopen', onSelect: state(true) })
  }
  return items
}

function MoreMenu({ of, tools }: { of: HostPage; tools: HeaderTools }) {
  const ask = useContext(AskContext)
  return <RowMenu label={`More actions for #${of.page.number}`} buttonClassName="pr-panel-icon-btn pr-panel-menu" iconSize={15} items={menuItems(of, tools, ask)} />
}

/** An issue or pull request this page belongs with, by its number; Ctrl or ⌘ opens it in the browser. */
function ReferenceLink({ to, repository, icon: Glyph, onOpenLink }: { to: HostReference; repository: string; icon: IconComponent; onOpenLink: (link: RemarkLink) => void }) {
  const name = `${to.repository === repository ? '' : to.repository}#${to.number}`
  return (
    <button type="button" className="pr-panel-fact" title={`Open ${name}`} aria-label={`Open ${name}`} onClick={(event) => (event.ctrlKey || event.metaKey ? openExternalUrl(to.url) : onOpenLink({ url: to.url }))}>
      <Glyph size={12} strokeWidth={2} aria-hidden="true" />{name}
    </button>
  )
}

function Branches({ detail }: { detail: PullRequestDetail }) {
  const head = detail.isCrossRepository && detail.headRepository ? `${detail.headRepository.split('/')[0]}:${detail.headRefName}` : detail.headRefName
  return (
    <span className="pr-head-branches">
      <code title={head}>{head}</code>
      <span className="pr-head-wide pr-head-into">
        <ArrowRight size={12} strokeWidth={2} role="img" aria-label="into" />
        <code title={detail.baseRefName}>{detail.baseRefName}</code>
        <button type="button" className="pr-head-add" title="Copy branch name" aria-label="Copy branch name" onClick={() => copy(detail.headRefName, 'Branch name')}>
          <Copy size={13} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </span>
    </span>
  )
}

function Size({ detail }: { detail: PullRequestDetail }) {
  const files = `${countText(detail.changedFiles)} ${detail.changedFiles === 1 ? 'file' : 'files'}`
  const commits = detail.commitCount === null ? null : `${countText(detail.commitCount)} ${detail.commitCount === 1 ? 'commit' : 'commits'}`
  const what = [files, commits].filter(Boolean).join(', ')
  return (
    <>
      <span className="pr-head-size" title={what}>
        <span data-tone="passing">+{countText(detail.additions)}</span> <span data-tone="failing">−{countText(detail.deletions)}</span>
      </span>
      <span className="pr-head-counts pr-panel-time">{what}</span>
    </>
  )
}

/** Labels, people and what the page closes, each with its picker. */
function Facts({ of, tools }: { of: HostPage; tools: HeaderTools }) {
  const { kind, page } = of
  const { actions, onOpenLink } = tools
  const labels = page.labels.slice(0, LABELS_SHOWN)
  const reviewers = kind === 'pull' ? reviewersOf(page) : []
  const repository = page.identity.nameWithOwner
  return (
    <div className="pr-head-facts">
      {(actions || page.labels.length > 0) && (
        <span className="pr-head-labels">
          {page.labels.length === 0 && <span className="pr-head-caption">Labels</span>}
          {labels.map((label) => (
            <span key={label.name} className="pr-panel-label" title={label.description || undefined} style={labelStyle(label)}>
              <span className="pr-label-name">{label.name}</span>
            </span>
          ))}
          <Rest names={page.labels.slice(LABELS_SHOWN).map(({ name }) => name)} />
          {actions && <LabelPicker page={page} actions={actions} />}
        </span>
      )}
      {kind === 'pull' && (actions || reviewers.length > 0) && (
        <span className="pr-head-people" data-empty={reviewers.length === 0 || undefined}>
          <span className="pr-head-caption">Reviewers</span>
          {reviewers.slice(0, PEOPLE_SHOWN).map(({ name, mark, outdated, words }) => (
            <span key={name} role="img" aria-label={`${name} ${words}`} title={`${name} ${words}`}><PersonMark name={name} mark={mark} outdated={outdated} /></span>
          ))}
          <Rest names={reviewers.slice(PEOPLE_SHOWN).map(({ name, words }) => `${name} ${words}`)} />
          {actions && page.state === 'open' && <PeoplePicker page={page} role="reviewers" actions={actions} />}
        </span>
      )}
      {(actions || page.assignees.length > 0) && (
        <span className="pr-head-people" data-empty={page.assignees.length === 0 || undefined}>
          <span className="pr-head-caption">Assigned</span>
          {page.assignees.slice(0, PEOPLE_SHOWN).map((name) => <span key={name} role="img" aria-label={name} title={name}><PersonMark name={name} /></span>)}
          <Rest names={page.assignees.slice(PEOPLE_SHOWN)} />
          {actions && <PeoplePicker page={page} role="assignees" actions={actions} />}
        </span>
      )}
      {kind === 'pull' && page.closingIssues.length > 0 && (
        <span className="pr-head-links">
          <span className="pr-head-caption">{page.state === 'merged' ? 'Closed' : 'Closes'}</span>
          {page.closingIssues.map((issue) => <ReferenceLink key={issue.url} to={issue} repository={repository} icon={CircleDot} onOpenLink={onOpenLink} />)}
        </span>
      )}
      {kind === 'issue' && page.pullRequests.length > 0 && (
        <span className="pr-head-links">
          <span className="pr-head-caption">{page.state === 'open' ? 'Closed by' : 'by'}</span>
          {page.pullRequests.map((pullRequest) => <ReferenceLink key={pullRequest.url} to={pullRequest} repository={repository} icon={GitPullRequest} onOpenLink={onOpenLink} />)}
        </span>
      )}
      {kind === 'issue' && page.milestone && (
        <span className="pr-panel-fact" title={`Milestone ${page.milestone}`}><Milestone size={12} strokeWidth={2} aria-hidden="true" />{page.milestone}</span>
      )}
    </div>
  )
}

function Rest({ names }: { names: readonly string[] }) {
  return names.length > 0 ? <span className="pr-head-caption" title={names.join('\n')}>+{names.length}</span> : null
}

function RefreshButton({ tools: { checked, refreshing, onRefresh } }: { tools: HeaderTools }) {
  return (
    <button
      type="button"
      className="pr-panel-icon-btn"
      onClick={onRefresh}
      disabled={refreshing}
      aria-busy={refreshing}
      title={refreshing ? 'Refreshing…' : checked ? `Refresh (${checked})` : 'Refresh'}
      aria-label={refreshing ? 'Refreshing' : 'Refresh'}
    >
      <RefreshCw size={15} strokeWidth={1.8} aria-hidden="true" {...(refreshing ? { className: 'pr-panel-spin' } : {})} />
    </button>
  )
}

/** The page's heading: title, state, branches, size and author, then labels and people. `title` replaces it while it is edited. */
export function PageHeader({ of, tools, now, title }: { of: HostPage; tools: HeaderTools; now: number; title?: ReactNode }) {
  const { page } = of
  const { checked, onBack, repo } = tools
  const age = relativeTime(page.createdAt, now)
  return (
    <header className="pr-panel-header">
      <div className="pr-head-top">
        {onBack && (
          <button type="button" className="pr-panel-icon-btn" onClick={onBack} title="Back to this thread’s pull request" aria-label="Back to this thread’s pull request">
            <ArrowLeft size={15} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        <StateWord of={of} className="pr-head-narrow" />
        {title ?? <h2 className="pr-panel-title">{page.title} <span className="pr-panel-number">#{page.number}</span></h2>}
        <span className="pr-head-tools">
          <RefreshButton tools={tools} />
            {tools.watch}
          <button type="button" className="pr-panel-icon-btn" onClick={() => openExternalUrl(page.url)} title="Open on GitHub" aria-label="Open on GitHub">
            <ExternalLink size={15} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <MoreMenu of={of} tools={tools} />
          {of.kind === 'issue' ? <StartThreadMenu /> : tools.merge}
        </span>
      </div>
      <div className="pr-head-meta">
        <StateWord of={of} className="pr-head-wide" />
        {repo && <span className="pr-panel-repo" title={repo}>{repo}</span>}
        {of.kind === 'pull' && <Branches detail={of.page} />}
        {of.kind === 'pull' && <Size detail={of.page} />}
        {page.author && <span className={of.kind === 'pull' ? 'pr-head-wide' : undefined} title={page.createdAt || undefined}>{page.author}{age && `, ${age === 'now' ? 'just now' : `${age} ago`}`}</span>}
        {checked && <span className="pr-panel-time pr-head-wide pr-head-checked">{checked}</span>}
      </div>
      <Facts of={of} tools={tools} />
      {tools.segments}
    </header>
  )
}

/**
 * The heading in one row, over the page once its title scrolled away; `below` is the question Merge… or Close asked. With
 * `fixed` it is the page's only heading, and takes its own room.
 */
export function PageBar({ of, tools, below, fixed = false }: { of: HostPage; tools: HeaderTools; below?: ReactNode; fixed?: boolean }) {
  const { label, tone, Icon } = stateOf(of)
  return (
    <div className="pr-head-bar" data-fixed={fixed || undefined}>
      <div className="pr-head-bar-row">
        <span className="pr-head-state" data-tone={tone} role="img" aria-label={label} title={label}><Icon size={15} strokeWidth={1.8} aria-hidden="true" /></span>
        <span className="pr-head-bar-title" title={of.page.title}>{of.page.title}</span>
        <span className="pr-panel-number">#{of.page.number}</span>
        {tools.segments}
        <span className="pr-head-tools">
          {fixed && <RefreshButton tools={tools} />}
          <MoreMenu of={of} tools={tools} />
          {of.kind === 'issue' ? <StartThreadMenu /> : tools.merge}
        </span>
      </div>
      {below}
    </div>
  )
}

const STRIP_ICONS: Record<MergeStrip['tone'], IconComponent> = { ready: CircleCheck, blocked: CircleAlert, conflict: CircleAlert, waiting: Clock, draft: GitPullRequestDraft, behind: GitBranch }

/** Whether it can merge, why not, and the one step that helps, where there is one. */
export function MergeStateStrip({ detail, actions }: { detail: PullRequestDetail; actions: PageActions | null }) {
  const strip = mergeStrip(detail)
  if (!strip) return null
  const Icon = STRIP_ICONS[strip.tone]
  const open = openItems(detail)
  const update = (method: 'merge' | 'rebase') => () => void actions?.change({ type: 'update-branch', method })
  return (
    <div className="pr-head-strip" data-tone={strip.tone} role="status">
      <Icon size={15} strokeWidth={1.8} aria-hidden="true" />
      <span className="pr-head-strip-text">{strip.lead && <span className="pr-head-wide">{strip.lead} </span>}<span className="pr-head-strip-why">{strip.text}</span></span>
      {actions && strip.action === 'ready' && (
        <button type="button" className="pr-panel-action" onClick={() => void actions.change({ type: 'draft', draft: false })}>Ready for review</button>
      )}
      {actions && strip.action === 'update-branch' && (
        <RowMenu
          label="Update branch"
          buttonClassName="pr-panel-action"
          trigger={<>Update branch<ChevronDown size={12} strokeWidth={2} aria-hidden="true" /></>}
          items={[
            { label: 'Merge the base branch in', detail: 'Adds a merge commit', onSelect: update('merge') },
            { label: 'Rebase', detail: `Moves the commits onto ${detail.baseRefName}`, onSelect: update('rebase') }
          ]}
        />
      )}
      {detail.mergeState === 'conflicting' && <AskMenu subject={{ type: 'conflicts' }} label="Resolve" />}
      {open.checks.length + open.reviews.length + open.threads.length > 0 && <AskMenu subject={{ type: 'open' }} label="Fix all" />}
    </div>
  )
}

