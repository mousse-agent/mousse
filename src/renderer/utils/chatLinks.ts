import { parseChatReference, parseMousseFileLink, type ChatReference } from '../../shared/chatReferences'
import { parseRepositoryPage, type ViewedPullRequest } from '../../shared/pullRequests'
import { useAppStore } from '../stores/appStore'
import { openViewedPullRequest } from '../stores/pullRequestStore'
import { setPullRequestPlace } from '../stores/pullRequestFilesStore'
import { pullRequestPlace } from '../components/pullRequestFiles/pullRequestPlace'
import { requestPanelRemark } from '../components/pullRequestPanelRequests'
import { visibleThreads } from '../../shared/threadLineage'
import { parseThreadLink } from '../../shared/threadLink'
import { parseBotLink } from '../../shared/botLink'
import { parseBotMessageLink } from '../../shared/ownerRelay'
import { openBotMessage } from '../lib/botMessageLink'
import { useChatsStore } from '../stores/chatsStore'
import { UNPLACED_THREAD_TEXT, linkedThreadIdHere, refreshComputers, threadIdOfHere, unplacedNode, useComputersStore } from '../lib/computers'
import { isQualifiedId, parseQualifiedId } from '../../shared/threadRef'
import { parseRef } from '../../shared/ref'
import { readUnlistedThread } from '../lib/unlistedThreads'
import { selectOrSettle, selectThread } from '../lib/threadActions'
import { openBrowserTab } from '../lib/surfaces'
import { threadHasBrowser } from '../stores/nativeBrowserStore'
import { showToast } from '../components/ui/Toast'
import type { HandedFileTarget } from '../stores/filesStore'

const UNSAFE_SCHEME = /^(?:javascript|data|vbscript|blob):/i

export type RoutedLink =
  | { kind: 'file'; path: string; line?: number; column?: number }
  | { kind: 'web'; url: string }
  | { kind: 'thread'; threadId: string }
  /** One of the owner's bots, tagged in a message (`shared/botLink.ts`): it opens that bot's chat. */
  | { kind: 'bot'; botId: string; messageId?: string }
  | { kind: 'relative-file'; path: string; line?: number; column?: number }
  | { kind: 'reject' }

/** Parse links without treating Windows drive letters as URL schemes. */
export function classifyLink(href: string): RoutedLink {
  const value = href.trim()
  if (!value || UNSAFE_SCHEME.test(value)) return { kind: 'reject' }
  const mousseFile = parseMousseFileLink(value)
  if (mousseFile) return { kind: 'file', ...mousseFile }
  const threadId = parseThreadLink(value)
  if (threadId) return { kind: 'thread', threadId }
  const botId = parseBotLink(value)
  if (botId) return { kind: 'bot', botId }
  // One message of a bot's chat: where an owner's relayed answer came from (docs/plans/owner-answer-relay.md).
  const botMessage = parseBotMessageLink(value)
  if (botMessage) return { kind: 'bot', ...botMessage }
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return { kind: 'reject' }
      return { kind: 'web', url: url.toString() }
    } catch { return { kind: 'reject' } }
  }
  if (/^(?:mailto|tel):/i.test(value)) return { kind: 'reject' }
  // A file URL names a path like any other, but only one on this computer: another host would be reached when opened.
  const target = /^file:/i.test(value) ? fileUrlPath(value) : withoutSlashBeforeDrive(value)
  if (target === null) return { kind: 'reject' }
  return classifyPath(target.replace(/%5c/gi, '\\'))
}

/** `/C:/a` is `C:/a`: agents often write a Windows path with the slash a URL path puts before its drive. */
function withoutSlashBeforeDrive(value: string): string {
  return /^[/\\][a-zA-Z]:[/\\]/.test(value) ? value.slice(1) : value
}

/** The path of a `file:` URL with no host or `localhost` (`file:///C:/a` is `C:/a`); null for any other host. */
function fileUrlPath(value: string): string | null {
  const match = value.match(/^file:\/\/([^/\\]*)([/\\].*)$/i)
  if (!match || (match[1] && match[1].toLowerCase() !== 'localhost')) return null
  return /^[/\\][a-zA-Z]:[/\\]/.test(match[2]) ? match[2].slice(1) : match[2]
}

/** A path with an optional line, column, or line range (`:12`, `:12:3`, `:12-20`, `#L12`, `#L12C3`, `#L12-L20`). Markdown hands a backslash over as `%5C`, which the caller turns back. */
function classifyPath(value: string): RoutedLink {
  // Agent markdown commonly emits path/to/file.ts#L12-L20, path/to/file.ts:12-20, or C:\repo\file.ts:12:3.
  const windows = value.match(/^([a-zA-Z]:[\\/].*?)(?::(\d+)(?::(\d+))?(?:-\d+(?::\d+)?)?|#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?)?$/i)
  const ordinary = value.match(/^(.+?)(?::(\d+)(?::(\d+))?(?:-\d+(?::\d+)?)?|#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?)?$/i)
  const match = windows ?? ordinary
  if (!match) return { kind: 'reject' }
  const path = match[1]
  if (!path || path.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-zA-Z]:[\\/]/.test(path)) return { kind: 'reject' }
  const line = Number(match[4] ?? match[2]) || undefined
  const column = Number(match[5] ?? match[3]) || undefined
  try {
    return { kind: 'relative-file', path: decodeURIComponent(path), line, column }
  } catch {
    return { kind: 'reject' }
  }
}

/** Top-level MIME types so two-segment dotted types (`application/vnd.ms-excel`) stay plain code. */
const MIME_PREFIX = /^(?:application|audio|font|image|message|model|multipart|text|video)\//i
/** Bare hostnames (`example.com/index.html`) that look like relative paths without a scheme. */
const HOST_PREFIX = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|ai|gov|edu|co|me|gg|xyz)$/i

/**
 * Returns the file target when an inline code span is a single file path (with optional line, column, or range),
 * such as Claude or Codex emits (`src/app.ts:42`, `.github/workflows/ci.yml`, `C:\repo\a.ts:10-20`). Returns null for
 * commands, URLs, globs, MIME types, bare filenames without a directory, and prose slashes (`and/or`).
 */
export function inlineCodeFileHref(raw: string): string | null {
  const value = raw.trim()
  if (!value || value.length > 512 || /[\s<>"|*?{}[\]()$`'`;]/.test(value)) return null
  if (/^(?:https?|ftp|mailto|tel|file|data|javascript|vbscript|blob|mousse|mousse-file):/i.test(value)) return null
  if (value.startsWith('//') || (value.startsWith('~') && !/^~[\\/]/.test(value)) || value.startsWith('@') || value.startsWith('-')) return null
  const route = classifyLink(value)
  if (route.kind !== 'relative-file') return null
  const filePath = route.path
  if (!/[\\/]/.test(filePath) || /[\\/]$/.test(filePath)) return null
  if (!/^[a-zA-Z]:[\\/]/.test(filePath) && !filePath.startsWith('/') && !filePath.startsWith('./') && !filePath.startsWith('../') && !/^~[\\/]/.test(filePath)) {
    const segments = filePath.split('/')
    if (segments.length === 2 && MIME_PREFIX.test(filePath)) return null
    if (HOST_PREFIX.test(segments[0]!)) return null
  }
  const base = filePath.split(/[\\/]/).pop() ?? ''
  if (!/^(?:[^./\\][^/\\]*|\.[^./\\][^/\\]*)\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(base)) return null
  return value
}

/**
 * Whether a web address names the computer that opens it (`localhost`, `*.localhost`, `127.x.x.x`, `[::1]`, and
 * `0.0.0.0` or `[::]`, which browsers send there too): a server of that computer, not a site.
 */
export function isLoopbackUrl(url: string): boolean {
  let host: string
  try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, '') } catch { return false }
  return host === 'localhost' || host.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(host)
    || host === '0.0.0.0' || host === '[::1]' || host === '[::]'
}

/** The pull request or issue a github.com address names (`/<owner>/<repo>/pull/<number>` or `/issues/<number>`, with anything after it); null for other addresses. */
export function parseGitHubPage(href: string): ViewedPullRequest | null {
  const page = parseRepositoryPage(href)
  if (page?.host !== 'github.com') return null
  const { kind, ...identity } = page
  return kind === 'issue' ? { ...identity, kind } : identity
}

/** The click on a link: with Ctrl or Cmd it goes to the person's own browser. (The window sends a middle click there itself.) */
export type LinkClick = { ctrlKey: boolean; metaKey: boolean }

/**
 * Follows a link. `threadId` is the thread whose words hold it; `openBeside` opens a web page beside the text where that
 * is not a thread (a bot's chat).
 *
 * A click on a web link opens it in the browser beside the text: a new tab of the thread on screen, or of the bot. A
 * GitHub pull request or issue link opens the pull request panel. Ctrl/Cmd+click goes to the person's own browser, and so does
 * any click where no browser is beside the text: a thread of another computer, a page such as Settings, and words that
 * are in the side panel themselves (a side chat, a subagent, a file), which a tab would cover.
 */
export function routeLink(href: string, context: { threadId?: string; projectId?: string; click?: LinkClick; openBeside?: (url: string) => void } = {}): boolean {
  const route = classifyLink(href)
  if (route.kind === 'reject') return false
  if (route.kind === 'thread') {
    openLinkedThread(route.threadId)
    return true
  }
  if (route.kind === 'bot') {
    if (route.messageId) void openBotMessage(route.botId, route.messageId)
    else void useChatsStore.getState().openBot(route.botId)
    return true
  }
  if (route.kind === 'web') {
    const store = useAppStore.getState()
    const ownBrowser = Boolean(context.click?.ctrlKey || context.click?.metaKey)
    const inThreads = store.sidebarMode !== 'chats' && !store.settingsOpen
    if (inThreads && !ownBrowser) {
      const linkThreadId = context.threadId ?? store.activeThreadId
      const node = store.threads.find((thread) => thread.id === linkThreadId)?.node
      const page = parseGitHubPage(route.url)
      if (page && typeof window !== 'undefined' && typeof window.mousse?.pullRequests?.view === 'function') {
        // A link in a thread of another computer is read there first, with that computer's GitHub login.
        const place = page.kind ? null : pullRequestPlace(route.url)
        openViewedPullRequest(node && linkThreadId ? { ...page, threadId: linkThreadId } : page)
        if (place) setPullRequestPlace(page, place)
        else requestPanelRemark(page, route.url)
        return true
      }
    }
    const openBeside = context.openBeside ?? (inThreads && isBesideBrowser(context.threadId) ? openBrowserTab : undefined)
    if (openBeside && !ownBrowser) void openBeside(route.url)
    else window.open(route.url, '_blank', 'noopener,noreferrer')
    return true
  }
  openFileInPanel({
    path: route.path,
    line: route.line,
    column: route.column,
    threadId: context.threadId,
    projectId: context.projectId
  })
  return true
}

/** Whether the thread is the one on screen, whose browser this computer can show in the side panel. */
function isBesideBrowser(threadId: string | undefined): boolean {
  const { activeThreadId, threads } = useAppStore.getState()
  return threadId !== undefined && threadId === activeThreadId && Boolean(window.mousse?.nativeBrowser)
    && threadHasBrowser(threads.find((thread) => thread.id === threadId))
}

/**
 * Opens the thread a `mousse://thread/<id>` link names, in the app (out of Chats or a bot's chat). A link another
 * computer wrote may name a thread of this one by this computer's node: it is that thread here. An older link that names
 * its computer by an id this computer doesn't know is read by its thread's id, or says so (`linkedThreadIdHere`). A thread this window
 * does not list is read from its service first (`readUnlistedThread`): one it still has opens, one it no longer has
 * (deleted) gets a short toast, and so does one it could not read (its computer out of reach or not sharing). That read
 * opens nothing once the person moved on: another profile, another thread or chat, or a newer link clicked meanwhile.
 * A thread that fails to open is called gone only when its service says so.
 */
export function openLinkedThread(linked: string): void {
  const click = ++linkClicks
  const profileId = useAppStore.getState().profileId
  const shown = navigationMark()
  const sameProfile = (): boolean => useAppStore.getState().profileId === profileId
  // Both say which computer the thread was looked for on: a link names a thread there or here.
  // A reference's computer answered `not_found`: said as `resolve` words it (absent, private and no access alike).
  let notFound: string | undefined
  const missing = (threadId: string): void => {
    if (sameProfile()) showToast({ key: 'thread-link-missing', message: notFound ?? threadMissingText(threadId) })
  }
  const unreachable = (threadId: string): void => {
    if (sameProfile()) showToast({ key: 'thread-link-missing', message: `${threadUnreachableText(threadId)} Try again in a moment.` })
  }
  const failed = (threadId: string): void => {
    // Opening failed: gone only when its service says it no longer has it; any other failure is said as one.
    if (!sameProfile()) return
    void readUnlistedThread(threadId).then((thread) => (thread === null ? missing(threadId) : unreachable(threadId)), () => unreachable(threadId))
  }
  const open = (threadId: string): void => {
    // The sidebar keeps the list the person picked (out of Chats: the one used last) and shows the thread's row there.
    // selectThread leaves Chats only after the navigation guards agree and together with the thread it opens, so a
    // cancelled link changes nothing and the history records that thread, not the one shown before (trackThreadHistory).
    void selectThread(threadId).catch(() => failed(threadId))
  }
  // Still the click that counts: the same profile, nothing else shown since, and no newer link clicked.
  const current = (): boolean => click === linkClicks && sameProfile() && navigationMark() === shown
  const resolve = (threadId: string): void => {
    const listed = (): boolean => useAppStore.getState().threads.some((thread) => thread.id === threadId)
    if (listed()) return open(threadId)
    void readUnlistedThread(threadId).then(
      (thread) => {
        if (!current()) return
        if (!thread) return missing(threadId)
        if (!listed()) useAppStore.getState().upsertThread(thread)
        open(threadId)
      },
      () => { if (current()) unreachable(threadId) }
    )
  }
  // A reference (`cmp_<computer>:<id>`) opens through `resolve`: here, through this computer's pairing with the one that
  // has it, or not, with its sentence. "Not connected" comes only from the pairing join, never from the link's form.
  if (parseRef(linked)) {
    void openThreadRefLink(linked).then(
      (opening) => {
        if (!current()) return
        if ('failed' in opening) {
          if (sameProfile()) showToast({ key: 'thread-link-missing', message: opening.failed.sentence })
          return
        }
        notFound = opening.notFound
        resolve(opening.threadId)
      },
      () => { if (current()) showToast({ key: 'thread-link-missing', message: 'Couldn’t open that link. Try again in a moment.' }) }
    )
    return
  }
  // An older link may name its computer by an id this computer doesn't know: it is read by its thread's id, or says it
  // can't tell which computer that is (`linkedThreadIdHere`).
  const placed = (): string | null => {
    const computers = useComputersStore.getState()
    const threads = useAppStore.getState().threads
    const threadId = linkedThreadIdHere(linked, computers, threads)
    if (!unplacedNode(threadId, computers, threads)) return threadId
    if (sameProfile()) showToast({ key: 'thread-link-missing', message: UNPLACED_THREAD_TEXT })
    return null
  }
  if (isQualifiedId(threadIdOfHere(linked)) && !useComputersStore.getState().loaded) {
    void refreshComputers().then(() => {
      if (!current()) return
      const threadId = placed()
      if (threadId !== null) resolve(threadId)
    })
    return
  }
  const threadId = placed()
  if (threadId !== null) resolve(threadId)
}

/** Where a reference opens, as the service resolves it (`refs.openThread`). */
type ThreadRefOpening = { threadId: string; notFound?: string } | { failed: { reason: string; sentence: string } }

function openThreadRefLink(ref: string): Promise<ThreadRefOpening> {
  return window.mousse.platformRequest.request<ThreadRefOpening>('refs.openThread', { ref })
}

/** What a link to a thread its service no longer has says, naming the computer it was looked for on. */
export function threadMissingText(threadId: string): string {
  return `Couldn’t find that thread on ${lookedOn(threadId)}. It may have been deleted.`
}

/** What a link to a thread its service could not be asked about says, naming the computer it was looked for on. */
export function threadUnreachableText(threadId: string): string {
  return `Couldn’t reach that thread on ${lookedOn(threadId)}.`
}

/** The computer a linked thread is looked for on, in words: the one its id names (by its name), or this one. */
function lookedOn(threadId: string): string {
  const qualified = parseQualifiedId(threadId)
  if (!qualified) return 'this computer'
  return useComputersStore.getState().byNode[qualified.node]?.name ?? 'another computer'
}

/** Link clicks so far: a read for an older click opens nothing. */
let linkClicks = 0

/** What the window shows now: its profile, thread, sidebar mode and chat. */
function navigationMark(): string {
  const app = useAppStore.getState()
  const chats = useChatsStore.getState()
  return JSON.stringify([app.profileId, app.activeThreadId, app.sidebarMode, chats.activeBotId])
}

/**
 * Opens a file in the Files panel; a relative path is read from the thread's folder. With `handed`, a file a reply of
 * another computer's thread handed the person opens read-only, read there by the reply and the file's id.
 */
export function openFileInPanel(detail: { path: string; line?: number; column?: number; threadId?: string; projectId?: string; handed?: HandedFileTarget }): void {
  window.dispatchEvent(new CustomEvent('mousse:open-file', { detail }))
}

/** React-markdown URL transform which allows only links handled by routeLink. */
export function safeMarkdownUrl(href: string): string {
  return classifyLink(href).kind === 'reject' ? '' : href
}

/** Resolve daemon-owned resource metadata before it enters a composer or send payload. */
export async function resolveChatReference(reference: ChatReference): Promise<ChatReference> {
  const parsed = parseChatReference(reference)
  if (!parsed) throw new Error('This reference is incomplete or invalid.')
  if (parsed.kind !== 'project' && parsed.kind !== 'thread') return parsed
  // A thread of another computer: this daemon does not hold it, and the agent reads it there, as that computer allows.
  if (parsed.kind === 'thread' && isQualifiedId(parsed.threadId)) return parsed
  const resolved = await window.mousse.chatReferences.resolve(parsed)
  if (!resolved) throw new Error(`The ${parsed.kind} “${parsed.title}” no longer exists in this profile.`)
  const validated = parseChatReference(resolved)
  if (!validated) throw new Error('Mousse returned invalid reference metadata.')
  return validated
}

export async function resolveChatReferences(references: ChatReference[]): Promise<ChatReference[]> {
  const resolved = await Promise.all(references.map(resolveChatReference))
  const seen = new Set<string>()
  return resolved.filter((reference) => {
    if (seen.has(reference.id)) return false
    seen.add(reference.id)
    return true
  })
}

/** Resolve a referenced project's own draft before opening its workspace. */
export async function ensureProjectReferenceThread(projectId: string, stillCurrent: () => boolean) {
  const store = useAppStore.getState()
  // A subagent is not a thread to land on; open the project's own threads.
  let thread = visibleThreads(store.threads).find((item) => item.projectId === projectId)
  if (!thread) {
    const listed = await window.mousse.projects.listThreads(projectId)
    thread = visibleThreads(listed, [...store.threads, ...listed]).find((item) => item.projectId === projectId)
    if (!stillCurrent()) return null
  }
  if (!thread) {
    thread = await window.mousse.threads.create(undefined, projectId)
    if (!stillCurrent()) return null
  }
  if (!stillCurrent()) return null
  useAppStore.getState().upsertThread(thread)
  return thread
}

export async function openProjectReference(projectId: string): Promise<void> {
  const initial = useAppStore.getState()
  const profileId = initial.profileId
  let expectedThreadId = initial.activeThreadId
  const stillCurrent = () => {
    const current = useAppStore.getState()
    return current.profileId === profileId && current.activeThreadId === expectedThreadId
  }
  const thread = await ensureProjectReferenceThread(projectId, stillCurrent)
  if (!thread || !stillCurrent()) return
  if (thread.id !== expectedThreadId) {
    expectedThreadId = thread.id
    useAppStore.getState().switchToThread(thread.id)
    await selectOrSettle(thread.id)
    if (!stillCurrent()) return
  }
  const current = useAppStore.getState()
  current.openSurfaceKind('files')
}
