import { Bot, File, Folder, FolderOpen, GitPullRequest, Globe, MessageSquare, TerminalSquare, X } from '../lib/icons'
import type { ChatReference } from '../../shared/chatReferences'
import { formatMousseFileLink, parseChatReference } from '../../shared/chatReferences'
import { parseRef } from '../../shared/ref'
import { openLinkedThread, openProjectReference, routeLink } from '../utils/chatLinks'
import { useAppStore } from '../stores/appStore'
import { openAndSelect, selectOrSettle } from '../lib/threadActions'
import { useChangesStore } from '../stores/changesStore'
import { openSurface } from '../lib/surfaces'
import { GitHubPill } from './GitHubQuotes'
import { scopeFromKey } from './review/reviewComments'

/** The icon each kind of reference shows with, on its pill and on its chip in the text. */
export const REFERENCE_ICONS = {
  file: File,
  folder: FolderOpen,
  project: Folder,
  thread: MessageSquare,
  terminal: TerminalSquare,
  browser: Globe,
  agent: Bot,
  'review-comment': MessageSquare,
  github: GitPullRequest
}

/** Pill tooltip: a review comment shows its scope and text, other kinds show where they point. */
export function referenceTitle(reference: ChatReference): string {
  if (reference.kind === 'review-comment') {
    return [reference.scopeLabel, reference.comment].filter(Boolean).join(': ') || reference.title
  }
  return reference.path ?? reference.metadataPath ?? reference.url ?? reference.title
}

/** Opens what a reference points at: file, project, thread, terminal, browser tab, or the thread an old agent reference belongs to. */
export function openChatReference(reference: ChatReference): void {
  const store = useAppStore.getState()
  if ((reference.kind === 'browser' || reference.kind === 'github') && reference.url) {
    routeLink(reference.url, reference)
    return
  }
  if (reference.kind === 'project' && reference.projectId) {
    void openProjectReference(reference.projectId).catch((error) => console.error('Failed to open referenced project', error))
    return
  }
  if ((reference.kind === 'thread' || reference.kind === 'agent') && parseRef(reference.threadId)) {
    // Sent from another computer, which named its thread by its computer: found as a link's is.
    openLinkedThread(reference.threadId!)
    return
  }
  if (reference.kind === 'thread' && reference.threadId) {
    // As a click on its row: a thread slow to open says so, and one that cannot be read offers Retry.
    void openAndSelect(reference.threadId).catch(() => undefined)
    return
  }
  if (reference.kind === 'terminal' && reference.tabId) {
    if (reference.threadId && reference.threadId !== store.activeThreadId) {
      store.switchToThread(reference.threadId)
      void selectOrSettle(reference.threadId).catch(() => undefined)
    }
    store.openSurfaceKind('terminal')
    store.setActiveProjectTerminalTab(reference.threadId ?? store.activeThreadId, reference.tabId)
    return
  }
  if (reference.kind === 'agent' && reference.threadId) {
    // There is no Agents tab any more; an old agent reference opens the thread that owns it.
    if (reference.threadId !== store.activeThreadId) {
      store.switchToThread(reference.threadId)
      void selectOrSettle(reference.threadId).catch(() => undefined)
    }
    return
  }
  if (reference.kind === 'folder' && reference.path) {
    if (reference.threadId && reference.threadId !== store.activeThreadId) {
      store.switchToThread(reference.threadId)
      void selectOrSettle(reference.threadId).catch(() => undefined)
    }
    store.openSurfaceKind('files')
    return
  }
  if (reference.kind === 'review-comment' && reference.path && reference.line && reference.reviewScope && store.activeThreadId) {
    // Back to the version of the file the comment was made on, scrolled to its line.
    const scope = scopeFromKey(reference.reviewScope)
    if (scope) {
      useChangesStore.getState().revealComment(store.activeThreadId, { scope, absolutePath: reference.path, line: reference.line })
      openSurface('git')
      return
    }
  }
  // Without a thread, or a scope that cannot be shown, a review comment opens the file at its first line.
  if ((reference.kind === 'file' || reference.kind === 'review-comment') && reference.path) {
    routeLink(formatMousseFileLink(reference.path, reference.line, reference.column), reference)
  }
}

/** `tile`: beside image thumbnails the pill is a tile of their size, the name at its foot and the × in its corner. */
export function ChatReferencePill({ reference: candidate, onRemove, tile = false }: { reference: ChatReference; onRemove?: () => void; tile?: boolean }) {
  const reference = parseChatReference(candidate)
  if (!reference) return null
  if (reference.kind === 'github') return <GitHubPill reference={reference} onRemove={onRemove} />
  const Icon = REFERENCE_ICONS[reference.kind]
  const open = () => openChatReference(reference)
  return (
    <span className={`composer-attachment-pill composer-reference-pill${tile ? ' composer-reference-tile' : ''}`}>
      <button type="button" className="composer-reference-link" onClick={open} title={referenceTitle(reference)}>
        <Icon size={12} strokeWidth={2} />
        <span>{reference.title}</span>
      </button>
      {onRemove && <button type="button" className="composer-attachment-remove" onClick={onRemove} aria-label={`Remove ${reference.title}`}><X size={12} /></button>}
    </span>
  )
}
