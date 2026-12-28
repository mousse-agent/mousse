import { markdownFileSpeechKey, publishMarkdownPreviews } from '../readAloud/markdownFileSpeech'
import { registerFileTabCloser, setFileTabDirtyPaths } from '../services/fileTabs'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import Editor, { type BeforeMount, type OnMount } from '@monaco-editor/react'
import type { Monaco } from '@monaco-editor/react'
import type { editor } from 'monaco-editor'
import { AlertTriangle, ChevronRight, Code2, Eye, FolderOpen, Search, WrapText, X } from '../lib/icons'
import { FullScreenButton, useFileViewRegion, ViewerZoomBinding } from './fileViewer/FileViewRegion'
import { ImageViewer } from './fileViewer/ImageViewer'
import { typingTarget } from './fileViewer/viewerKeys'
import { profilePreferenceKey } from '../lib/profilePreferences'
import { useCommand } from '../commands/commandRegistry'
import { linkFilesRoot, remoteFilesRoot, useFilesRoot } from '../hooks/useActiveProjectPath'
import { isQualifiedId } from '../../shared/threadRef'
import { UNKNOWN_COMPUTER_NAME, useComputersStore } from '../lib/computers'
import { ipcErrorLine, errorText } from '../lib/errorText'
import { isUnmadeChat, shownServiceThread } from '../lib/newChats'
import { isNewEmptyThread, localWorkspaceFor } from '../lib/newThread'
import type { FileGrepMatch, FileText, FollowedFolder } from '../../shared/types'
import { useFilesChanged } from '../lib/filesChanged'
import { useAppStore } from '../stores/appStore'
import { selectOrSettle } from '../lib/threadActions'
import { registerAutosaveFlush } from '../services/reloadWindow'
import { registerFileLinkOpener } from '../services/fileLinks'
import { useMonacoCodeFont } from '../lib/monacoCodeFont'
import { fileTabTarget, fileWorkspaceScope, handedFileTabPath, handedFileTarget, isHandedFileTabPath, useFileWorkspaceStore, type FileTabTarget } from '../stores/filesStore'
import { HandedFileTab } from './handedFiles/HandedFileViewer'
import { isShownFilePath } from '../../shared/handedFiles'
import { saveExceedsRequest } from '../../shared/fileAssets'
import { SerializedAutosave, normalizeWorkspacePath, reconcileWithDisk } from '../utils/fileWorkspace'
import { isAssetView, isBinaryContent, isDocumentView, languageForPath, viewKindForPath, type FileViewKind } from '../utils/fileEditor'
import { DocumentViewer } from './documents/DocumentViewer'
import { VideoPlayer } from './media/VideoPlayer'
import { applyEditorTheme, MOUSSE_EDITOR_THEME, prepareFileEditor } from '../utils/monacoTheme'
import { MarkdownDocumentEditor } from './editors/MarkdownDocumentEditor'
import { clampReadingZoom, parseReadingMargin, parseReadingZoom, READING_MARGIN_SIZE, stepReadingZoom } from './editors/markdownReading'
import { MarkdownReadingMenu } from './MarkdownReadingMenu'
import type { MarkdownEditorViewMode } from './editors/markdownEditorState'
import { FileTree, FileTreeToolbar } from './FileTree'
import { FileTreeMemories } from './fileTreeState'
import { FilesPathBar, type FilesPlaceItem } from './FilesPathBar'
import { fileLocation, filesBrowseRoot, isAbsolutePath, joinFolder, normalizeFolderPath, pathInside, resolveTypedPath, samePath } from '../utils/filesBrowse'
import { fileNameOf } from './bots/imageSources'
import { absoluteFilesPath } from '../utils/fileReference'
import { FilesSearchField, FilesSearchResults, useFilesSearch, type FilesSearchOpenRequest } from './FilesSearch'
import { openLineDetail, type FilesSearchMode } from './filesSearchState'
import { ResizablePanelSidebar } from './ResizablePanelSidebar'
import { ensureProjectReferenceThread } from '../utils/chatLinks'
import { DelayedLoader } from './ui/DelayedLoader'
import { showToast } from './ui/Toast'
import './filesPanel.css'

/** How soon a file that was being read or saved when it changed is read again. */
const REREAD_LATER_MS = 200
/** The longer a file, the longer it rests between two reads of its changes: 2 seconds for 10 MB. */
const REREAD_CHARS_PER_MS = 5_000
/** How often the disk is asked about a save that had no answer. */
const SETTLE_SAVE_MS = 2_000

const CONFLICT = 'This file changed on disk. Your edits were kept.'

type SaveState = 'saved' | 'dirty' | 'saving' | 'error' | 'conflict'

interface OpenFileState {
  profileId: string
  path: string
  target: FileTabTarget
  canonicalPath?: string
  threadId: string | null
  kind: FileViewKind
  content: string
  savedContent: string
  /** Where the text was read and what the file held then (`FileText`): each save sends both back. */
  folder: string
  revision: string
  /** Shown read-only: what is not UTF-8 in it would be lost by a save. */
  notUtf8?: true
  /** Shown read-only: larger than a save can carry, and slow to type in. */
  tooLargeToSave?: true
  /** A save that went out and got no answer. Nothing else goes out until the disk has shown what became of it (`takeDisk`). */
  sent?: string
  binary: boolean
  loading: boolean
  saveState: SaveState
  error: string | null
  /** The file as it is on disk, while it is in conflict with the edits here. */
  disk?: FileText
  initialLoadFailed?: boolean
  /** The last background refresh failed: `error` says so until a refresh reads the file again. */
  refreshFailed?: boolean
  assetUrl?: string
  /** Raw bytes for lazy-loaded document viewers (PDF, Word, Excel, PowerPoint). */
  assetData?: Uint8Array
  /** True when `assetUrl` is a streamed `mousse-media://` handle (released via IPC, not `URL.revokeObjectURL`). */
  assetIsMediaUrl?: boolean
  /** Size and write time from `fs:assetStamp` / `fs:openMediaUrl` / `fs:readAsset`, avoiding whole-file re-reads on poll. */
  assetStamp?: string
  assetSignature?: string
}

interface OpenFileDetail {
  path: string
  line?: number
  column?: number
  threadId?: string
  projectId?: string
  /** A file a reply of another computer's thread handed the person: read there by its ids, never by `path`. */
  handed?: unknown
}

/** A linked path that is not inside `root` once made relative to it: absolute elsewhere, home-relative, or climbing out of it. */
function outsideFolder(path: string, root: string): boolean {
  if (path === '~' || /^~[\\/]/.test(path)) return true
  const relative = normalizeWorkspacePath(path, root)
  return isAbsolutePath(relative) || relative === '..' || relative.startsWith('../')
}

function basename(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() || path
}

function comparableFilePath(path: string): string {
  return normalizeFolderPath(path).replace(/\\/g, '/')
}

function logicalFilePath(target: FileTabTarget): string {
  return target.root ? joinFolder(target.root, target.path) : target.path
}

/** A failure's own words, without the IPC prefix ("Mac mini is offline.", the size limit of a save). */
function message(error: unknown): string {
  return ipcErrorLine(error) || errorText(error)
}

const errorCode = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? '')

/** Markdown longer than this shows as source: drawing it as a page holds the window for seconds, twice as much for minutes. */
const MARKDOWN_PAGE_MAX = 512 * 1024

/** Monaco colours the words of no line longer than this; its brackets it does, and every key in such a line then takes seconds. */
const LONG_LINE = 20_000
const plainLongLines = (model: ReturnType<Parameters<OnMount>[0]['getModel']>): void => {
  for (let line = model?.getLineCount() ?? 0; line > 0; line--) {
    if (model!.getLineLength(line) <= LONG_LINE) continue
    return model!.updateOptions({ bracketColorizationOptions: { enabled: false, independentColorPoolPerBracketType: false } })
  }
}

/** Shown, never changed: text that is not UTF-8 or too large to save, and the copy kept of a file an agent handed over. */
const readOnlyFile = (file: OpenFileState): boolean => file.notUtf8 === true || file.tooLargeToSave === true || isShownFilePath(logicalFilePath(file.target))
/** The editor shows the file as it is on disk, with nothing of its own left to save. */
const asOnDisk = (path: string, { content, revision, notUtf8 }: FileText): Partial<OpenFileState> => {
  const kind = viewKindForPath(path)
  return {
    kind: kind === 'markdown' && content.length > MARKDOWN_PAGE_MAX ? 'text' : kind,
    content, savedContent: content, revision, notUtf8, tooLargeToSave: saveExceedsRequest(content) || undefined, disk: undefined, saveState: 'saved', error: null
  }
}

/** A refresh read the file again after one failed: its error goes, unless a failed save shows its own. */
function refreshRecovered(file: OpenFileState): Partial<OpenFileState> {
  return file.saveState === 'error' ? { refreshFailed: false } : { refreshFailed: false, error: null }
}

/** `folder`, for a file that is open: the read is refused once the thread works in another. */
function readText(target: FileTabTarget, threadId: string | null, folder?: string): Promise<FileText> {
  return window.mousse.fs.readFile(target.path, undefined, threadId, target.root, folder)
}
/** An open file read again: its text only comes when the file on disk is no longer what was read of it. */
async function readAgain({ target, threadId, folder, revision, savedContent }: OpenFileState): Promise<FileText> {
  const disk = await window.mousse.fs.readFile(target.path, undefined, threadId, target.root, folder, revision)
  return disk.unchanged ? { ...disk, content: savedContent } : disk
}
function readAssetAt(target: FileTabTarget, threadId: string | null, details?: boolean) {
  return details
    ? window.mousse.fs.readAsset(target.path, undefined, threadId, target.root, true)
    : window.mousse.fs.readAsset(target.path, undefined, threadId, target.root)
}
function assetStampAt(target: FileTabTarget, threadId: string | null) {
  return window.mousse.fs.assetStamp(target.path, undefined, threadId, target.root)
}
function openMediaAt(target: FileTabTarget, threadId: string | null, details?: boolean) {
  return details
    ? window.mousse.fs.openMediaUrl(target.path, undefined, threadId, target.root, true)
    : window.mousse.fs.openMediaUrl(target.path, undefined, threadId, target.root)
}
function releaseAssetUrl(url: string | undefined, isMediaUrl?: boolean): void {
  if (!url) return
  if (isMediaUrl) {
    void window.mousse.fs.releaseMediaUrl?.(url)?.catch(() => undefined)
    return
  }
  URL.revokeObjectURL(url)
}
function assetStampKey(info: { size: number; mtimeMs?: number }): string {
  return typeof info.mtimeMs === 'number' ? `${info.size}:${info.mtimeMs}` : `size:${info.size}`
}
function assetBytes(data: Uint8Array | ArrayLike<number>): Uint8Array {
  return data instanceof Uint8Array
    ? (data.buffer instanceof ArrayBuffer
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data))
    : Uint8Array.from(data)
}
function assetBlobUrl(data: Uint8Array | ArrayLike<number>, mimeType: string): string {
  const bytes = assetBytes(data)
  return URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimeType }))
}

/** An explicit browse can name its own folder even while the checkout lookup fails. */
function pickedFileTarget(path: string, checkout: string | null, fromBrowsedFolder = false): FileTabTarget | undefined {
  if (checkout === null) return fileLocation(path)
  if (!checkout) return fromBrowsedFolder ? fileLocation(path) : undefined
  if (!isAbsolutePath(path)) return { path: joinFolder(checkout, path) }
  return pathInside(path, checkout) === null ? fileLocation(path) : { path }
}

function assetSignature(data: ArrayLike<number>, mimeType: string): string {
  let hash = data.length
  const stride = Math.max(1, Math.floor(data.length / 64))
  for (let index = 0; index < data.length; index += stride) hash = ((hash * 31) ^ data[index]) >>> 0
  return `${mimeType}:${data.length}:${hash}`
}

/** A choice kept in this computer's storage under `key`, or null when none is stored; a new key reads its own. */
function useStoredText(key: string): [string | null, (value: string) => void] {
  const [chosen, setChosen] = useState<Record<string, string>>({})
  const value = chosen[key] ?? window.localStorage.getItem(key)
  const set = useCallback((next: string) => {
    window.localStorage.setItem(key, next)
    setChosen((current) => ({ ...current, [key]: next }))
  }, [key])
  return [value, set]
}

/** An on/off choice kept in this computer's storage under `key`. */
function useStoredFlag(key: string, fallback: boolean): [boolean, (value: boolean) => void] {
  const [stored, setStored] = useStoredText(key)
  const set = useCallback((next: boolean) => setStored(next ? '1' : '0'), [setStored])
  return [stored === null ? fallback : stored === '1', set]
}

/** The folders and name of an open file, from the thread's folder name down; an absolute path is named in full. */
export function fileCrumbs(path: string, filesRoot: string): string[] {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
  if (isAbsolutePath(path)) return parts
  const rootName = filesRoot ? basename(filesRoot.replace(/[\\/]+$/, '')) : ''
  return rootName ? [rootName, ...parts] : parts
}

/** A small icon button of the file bar; `pressed` makes it an on/off toggle. */
function BarButton({ label, shortcut, pressed, onClick, children }: {
  label: string
  shortcut?: string
  pressed?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return <button type="button" className="files-icon-btn" aria-label={label} title={shortcut ? `${label} (${shortcut})` : label}
    aria-pressed={pressed} onClick={onClick}>{children}</button>
}

interface FilesPanelProps {
  /**
   * Whether the panel is on screen. While it is not, the tree and the editor unmount and the panel keeps only what
   * brings them back as they were: open files and their edits, the open folders, the scroll offsets and the selection.
   */
  showing?: boolean
}

export function FilesPanel({ showing = true }: FilesPanelProps) {
  const codeFont = useMonacoCodeFont()
  const profileId = useAppStore((s) => s.profileId)
  // Open files and the folder shown belong to the chat; the service is asked for `activeThreadId`.
  const chatId = useAppStore((s) => s.activeThreadId)
  const activeThreadId = useAppStore(shownServiceThread)
  const thread = useAppStore((s) => s.threads.find((thread) => thread.id === s.activeThreadId))
  const projectId = thread?.projectId ?? null
  const projects = useAppStore((s) => s.projects)
  const draft = useAppStore((s) => s.composerWorkspaceDrafts[s.activeThreadId ?? '__blank__'])
  const isNew = useAppStore((s) => isUnmadeChat(s, s.activeThreadId) || isNewEmptyThread(s.activeThreadId, thread, s.messages.length))
  const draftWorkspace = isNew ? localWorkspaceFor(draft, thread, projects) : undefined
  const draftProjectId = draftWorkspace?.projectId
  const draftWorktree = Boolean(draftProjectId && draftWorkspace?.worktreeEnabled)
  const projectFolder = projects.find((project) => project.id === (draftProjectId ?? projectId))?.path ?? null
  const scope = fileWorkspaceScope(profileId, chatId, projectId)
  const workspace = useFileWorkspaceStore((s) => s.workspaces[scope])
  const openFile = useFileWorkspaceStore((s) => s.openFile)
  const closeFileInStore = useFileWorkspaceStore((s) => s.closeFile)
  const deactivateFile = useFileWorkspaceStore((s) => s.deactivateFile)
  const openPaths = workspace?.openPaths ?? []
  const selectedPath = workspace?.activePath ?? null
  const { root: filesRoot, loading: filesRootLoading, unavailable: filesRootUnavailable } = useFilesRoot(showing)
  // A thread of another computer shows its own folder; so does an app whose main process cannot browse others yet.
  const remote = Boolean(thread?.node) || typeof window.mousse.fs.listDrives !== 'function'
  // Where the person went in this panel, per thread; a thread they never moved in follows its own folder.
  const navKey = `${profileId}:${chatId ?? '__blank__'}`
  const [navigated, setNavigated] = useState<Record<string, string>>({})
  const [home, setHome] = useState<string | null>(null)
  const [pathEditRequest, setPathEditRequest] = useState(0)
  const draftFolder = draftProjectId && !draftWorktree ? projectFolder : null
  const threadFolder = remote ? null : draftFolder ?? (projectId && filesRoot ? filesRoot : null)
  const browseInput = { threadFolder, threadFolderLoading: draftWorktree, filesRoot, remote }
  const defaultFolder = filesBrowseRoot({ ...browseInput, navigated: undefined })
  const browseRoot = filesBrowseRoot({ ...browseInput, navigated: navigated[navKey] })
  // The folder the daemon gives the thread is listed by the thread; any other folder is named to it.
  const listRootFor = useCallback((folder: string) => (!folder || samePath(folder, filesRoot) ? undefined : folder), [filesRoot])
  const listRoot = listRootFor(browseRoot)
  /** A workspace path (relative to the thread's folder, or absolute) as the tree names it, or null outside the tree's folder. */
  const treePathOf = useCallback((path: string | null) => {
    if (!path || !browseRoot) return null
    if (!isAbsolutePath(path) && !filesRoot) return null
    return pathInside(isAbsolutePath(path) ? path : absoluteFilesPath(path, filesRoot), browseRoot)
  }, [browseRoot, filesRoot])
  const [files, setFiles] = useState<Record<string, OpenFileState>>({})
  const [preview, setPreview] = useState<Record<string, boolean>>({})
  const [positions, setPositions] = useState<Record<string, { line: number; column: number }>>({})
  /** Source or preview, per Markdown file; it outlives the editor, which unmounts while the panel is hidden. */
  const [markdownViews, setMarkdownViews] = useState<Record<string, MarkdownEditorViewMode>>({})
  /** The file tree beside an open file. Off by default: the file gets the panel's whole width. */
  const [wordWrap, setWordWrap] = useStoredFlag(profilePreferenceKey(profileId, 'mousse:files-word-wrap'), true)
  const [storedReadingZoom, setStoredReadingZoom] = useStoredText(profilePreferenceKey(profileId, 'mousse:files-markdown-zoom'))
  const [storedReadingMargin, setStoredReadingMargin] = useStoredText(profilePreferenceKey(profileId, 'mousse:files-markdown-margin'))
  const readingZoom = parseReadingZoom(storedReadingZoom)
  const readingMargin = parseReadingMargin(storedReadingMargin)
  const setReadingZoom = (zoom: number) => setStoredReadingZoom(String(clampReadingZoom(zoom)))
  // Ctrl and the wheel step from the zoom of this render; one stable callback keeps the preview's listener in place.
  const stepZoomRef = useRef<(direction: 1 | -1) => void>(() => {})
  stepZoomRef.current = (direction) => setReadingZoom(stepReadingZoom(readingZoom, direction))
  const onReadingZoomStep = useCallback((direction: 1 | -1) => stepZoomRef.current(direction), [])
  useEffect(() => {
    const previews: Record<string, string> = {}
    for (const path of openPaths) {
      const key = `${scope}\0${path}`
      const file = files[key]
      if (file?.kind === 'markdown' && !file.loading && !file.binary && !file.initialLoadFailed && !positions[key] && (markdownViews[key] ?? 'preview') === 'preview') previews[path] = file.content
    }
    publishMarkdownPreviews(scope, previews)
  }, [scope, openPaths, files, markdownViews, positions])
  useEffect(() => () => publishMarkdownPreviews(scope, {}), [scope])

  const [refreshKey, setRefreshKey] = useState(0)
  const [availableLanguageIds, setAvailableLanguageIds] = useState<Set<string>>(() => new Set(['plaintext']))
  const filesRef = useRef(files)
  const queues = useRef(new Map<string, SerializedAutosave>())
  const loadSequences = useRef(new Map<string, number>())
  const revalidating = useRef(new Set<string>())
  /** Files to read again once what they are doing now is over, one timer each. */
  const rereads = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const monacoRef = useRef<Monaco | null>(null)
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null)
  const pendingPosition = useRef<{ path: string; line: number; column: number } | null>(null)
  const previousActiveKey = useRef<string | null>(null)
  const selectedKeyRef = useRef<string | null>(null)
  const openRequestSequence = useRef(0)
  const panelRef = useRef<HTMLDivElement>(null)
  /** A file closed from the tab strip while focus was in it; if it was the last one, the strip goes away too. */
  const closedFromStrip = useRef<string | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchRequest, setSearchRequest] = useState<FilesSearchOpenRequest>({ mode: 'files', nonce: 0 })
  const searchReturnFocus = useRef<HTMLElement | null>(null)
  const treeMemories = useRef(new FileTreeMemories())
  /** Editor models kept while the editor unmounts (with their undo and view state), by file key. */
  const editorModels = useRef(new Set<string>())

  const openSearch = useCallback((mode: FilesSearchMode) => {
    const active = document.activeElement
    if (active instanceof HTMLElement && !active.closest('.files-search-field')) searchReturnFocus.current = active
    setSearchOpen(true)
    setSearchRequest((current) => ({ mode, nonce: current.nonce + 1 }))
  }, [])
  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    const previous = searchReturnFocus.current
    searchReturnFocus.current = null
    if (previous?.isConnected && !previous.closest('[inert]')) previous.focus()
    else panelRef.current?.querySelector<HTMLElement>('.files-header-title .files-icon-btn')?.focus()
  }, [])
  // Ctrl/Cmd+P and Ctrl/Cmd+Shift+F come through the command registry, which only lets a key typed inside this
  // panel through. The panel stays mounted while another surface shows, so it must also be on screen.
  const panelShowing = useCallback(() => {
    const panel = panelRef.current
    return Boolean(panel) && (typeof panel!.checkVisibility === 'function' ? panel!.checkVisibility() : true)
  }, [])
  useCommand('files.quickOpen', () => openSearch('files'), panelShowing)
  useCommand('files.textSearch', () => openSearch('text'), panelShowing)

  const fileKey = useCallback((path: string) => `${scope}\0${path}`, [scope])
  const tabPathFor = useCallback((file: string, root: string, targetScope: string, localProject: boolean) => {
    if (!localProject) return normalizeWorkspacePath(file, root)
    const path = normalizeWorkspacePath(file)
    if (!root && !isAbsolutePath(path)) return path
    const absolute = isAbsolutePath(path) ? path : joinFolder(root, path)
    if (!isAbsolutePath(path) && pathInside(absolute, root) === null) return path
    const comparable = comparableFilePath(absolute)
    // Older workspaces can still have a relative tab. Reuse it only if it points at this checkout.
    const workspace = useFileWorkspaceStore.getState().workspaces[targetScope]
    return workspace?.openPaths.find((openPath) => {
      const target = filesRef.current[`${targetScope}\0${openPath}`]?.target ?? fileTabTarget(workspace, openPath)
      const location = isAbsolutePath(openPath) ? openPath : target ? logicalFilePath(target) : root ? joinFolder(root, openPath) : openPath
      return comparableFilePath(location) === comparable
    }) ?? absolute
  }, [])
  const selectedKey = selectedPath ? fileKey(selectedPath) : null
  const selected = selectedKey ? files[selectedKey] : undefined
  selectedKeyRef.current = selectedKey
  const selectedPreview = selectedKey ? (preview[selectedKey] ?? true) : true

  const replaceFiles = useCallback((update: (current: Record<string, OpenFileState>) => Record<string, OpenFileState>) => {
    const next = update(filesRef.current)
    filesRef.current = next
    setFiles(next)
  }, [])

  const patchFile = useCallback((key: string, patch: Partial<OpenFileState> | ((file: OpenFileState) => Partial<OpenFileState>)) => {
    replaceFiles((current) => {
      const file = current[key]
      if (!file) return current
      const update = typeof patch === 'function' ? patch(file) : patch
      return { ...current, [key]: { ...file, ...update } }
    })
  }, [replaceFiles])

  /** The one place that decides what the file on disk means for an open file, and for a save of it with no answer. */
  const takeDisk = useCallback((key: string, disk: FileText) => {
    const file = filesRef.current[key]
    const found = reconcileWithDisk(file, disk)
    if (found === 'replace' || found === 'conflict') queues.current.get(key)?.cancel()
    if (found === 'conflict') patchFile(key, { disk, sent: undefined, saveState: 'conflict', error: CONFLICT, refreshFailed: false })
    else if (found === 'replace') patchFile(key, asOnDisk(file.path, disk))
    else if (file.sent !== undefined) {
      const savedContent = found === 'arrived' ? disk.content : file.savedContent
      patchFile(key, { savedContent, revision: disk.revision, sent: undefined, ...(file.content === savedContent ? { saveState: 'saved', error: null } : {}) })
    }
    return found
  }, [patchFile])

  const ensureQueue = useCallback((key: string, threadId: string | null, ownerProfileId = profileId) => {
    let queue = queues.current.get(key)
    if (queue) return queue
    // A queue that was thrown away (another profile, a closed tab) has no more say, even once its profile or file is back.
    const current = () => queues.current.get(key) === queue && useAppStore.getState().profileId === ownerProfileId ? filesRef.current[key] : undefined
    const mustBeCurrent = () => { if (!current()) throw new Error('This save was given up') }
    queue = new SerializedAutosave({
      save: async (content) => {
        mustBeCurrent()
        const { target, folder, sent } = filesRef.current[key]
        // A refresh that began before this save says nothing about it.
        loadSequences.current.set(key, (loadSequences.current.get(key) ?? 0) + 1)
        patchFile(key, (file) => file.saveState === 'error' ? { saveState: 'saving' } : {})
        if (sent !== undefined) {
          const disk = await readText(target, threadId, folder)
          mustBeCurrent()
          if (takeDisk(key, disk) === 'conflict') throw new Error(CONFLICT)
        }
        const { revision } = filesRef.current[key]
        patchFile(key, { sent: content })
        return (await window.mousse.fs.saveFile(target.path, content, { folder, revision }, threadId, target.root).catch((error: unknown) => {
          // The service refused it, which is an answer: nothing was written.
          if (current() && /^(file|path)_/.test(errorCode(error))) patchFile(key, { sent: undefined })
          throw error
        })).revision
      },
      onSaved: (savedContent, revision) => {
        if (current()) patchFile(key, (file) => ({ savedContent, revision, sent: undefined, saveState: file.content === savedContent ? 'saved' : 'dirty', error: null }))
      },
      onError: async (error) => {
        const file = current()
        if (!file || file.saveState === 'conflict') return queue!.cancel()
        // The file changed on disk: with its text at hand the person picks one. A file that is gone has none to offer.
        const disk = errorCode(error) === 'file_changed' ? await readText(file.target, threadId, file.folder).catch(() => undefined) : undefined
        if (current() && (!disk || takeDisk(key, disk) === 'unchanged')) patchFile(key, { saveState: 'error', error: `Not saved: ${message(error)}` })
      }
    })
    queues.current.set(key, queue)
    return queue
  }, [patchFile, profileId, takeDisk])

  const loadFile = useCallback(async (
    path: string,
    targetScope = scope,
    threadId = activeThreadId,
    ownerProfileId = profileId,
    retryInitial = false,
    workspaceRoot: string | null = !remote && projectId ? filesRoot : null
  ) => {
    const key = `${targetScope}\0${path}`
    const existing = filesRef.current[key]
    const workspaceStore = useFileWorkspaceStore.getState()
    const savedTarget = fileTabTarget(workspaceStore.workspaces[targetScope], path)
    // A handed file's tab reads it by its ids (HandedFileTab); nothing reads it by path, even with its target lost.
    if (savedTarget?.handed || isHandedFileTabPath(path)) return
    if (existing) {
      if (savedTarget?.root && !existing.target.root) {
        if (!existing.loading && !existing.initialLoadFailed) {
          // Keep the editor and its edits, and invalidate any refresh still using the old scope.
          loadSequences.current.set(key, (loadSequences.current.get(key) ?? 0) + 1)
          patchFile(key, { target: savedTarget })
          return
        }
      } else if (existing.loading || !(retryInitial && existing.initialLoadFailed)) return
    }
    // A checkout tab keeps its absolute path in a thread-scoped request. An older snapshot with
    // only a path cannot prove that it was browsed, so keep its access scoped to the thread too.
    if (workspaceRoot === '' && !savedTarget?.root && !existing) return
    const target = savedTarget ?? existing?.target ?? (workspaceRoot
      ? { path: isAbsolutePath(path) ? path : joinFolder(workspaceRoot, path) }
      : fileLocation(path))
    if (!savedTarget) workspaceStore.rememberTarget(targetScope, path, target)
    const kind = viewKindForPath(path)
    replaceFiles((current) => ({ ...current, [key]: {
      profileId: ownerProfileId, path, target, threadId, kind, content: '', savedContent: '', folder: '', revision: '', binary: false,
      loading: true, saveState: 'saved', error: null, initialLoadFailed: false
    } }))
    const sequence = (loadSequences.current.get(key) ?? 0) + 1
    loadSequences.current.set(key, sequence)
    const finish = (canonicalPath: string | undefined, patch: Partial<OpenFileState>) => {
      if (loadSequences.current.get(key) !== sequence || useAppStore.getState().profileId !== ownerProfileId) return false
      const store = useFileWorkspaceStore.getState()
      const workspace = store.workspaces[targetScope]
      const logicalPath = comparableFilePath(logicalFilePath(target)).toLowerCase()
      const alias = canonicalPath && workspace?.openPaths.find((openPath) => {
        const file = filesRef.current[`${targetScope}\0${openPath}`]
        return openPath !== path && file?.canonicalPath === canonicalPath
          && Boolean(file.target.root) === Boolean(target.root)
          && comparableFilePath(logicalFilePath(file.target)).toLowerCase() === logicalPath
      })
      if (alias) {
        const aliasKey = `${targetScope}\0${alias}`
        if (workspace?.activePath === path && pendingPosition.current?.path === path) {
          const position = { ...pendingPosition.current, path: alias }
          pendingPosition.current = position
          setPositions((current) => ({ ...current, [aliasKey]: position }))
          setPreview((current) => ({ ...current, [aliasKey]: false }))
        }
        store.mergeFileAlias(targetScope, path, alias)
        replaceFiles(({ [key]: _removed, ...rest }) => rest)
        return false
      }
      patchFile(key, { canonicalPath, ...patch })
      return true
    }
    try {
      if (kind === 'video' && typeof window.mousse.fs.openMediaUrl === 'function') {
        const media = await openMediaAt(target, threadId, true)
        if (!finish(media.canonicalPath, {
          loading: false,
          binary: true,
          assetUrl: media.url,
          assetIsMediaUrl: true,
          assetStamp: assetStampKey(media),
          initialLoadFailed: false
        })) {
          releaseAssetUrl(media.url, true)
        }
      } else if (isDocumentView(kind)) {
        const asset = await readAssetAt(target, threadId, true)
        finish(asset.canonicalPath, {
          loading: false,
          binary: true,
          assetData: assetBytes(asset.data),
          assetIsMediaUrl: false,
          assetStamp: typeof asset.size === 'number' ? assetStampKey(asset) : undefined,
          assetSignature: assetSignature(asset.data, asset.mimeType),
          initialLoadFailed: false
        })
      } else if (isAssetView(kind)) {
        const asset = await readAssetAt(target, threadId, true)
        const assetUrl = assetBlobUrl(asset.data, asset.mimeType)
        if (!finish(asset.canonicalPath, {
          loading: false,
          binary: true,
          assetUrl,
          assetIsMediaUrl: false,
          assetStamp: typeof asset.size === 'number' ? assetStampKey(asset) : undefined,
          assetSignature: assetSignature(asset.data, asset.mimeType),
          initialLoadFailed: false
        })) {
          releaseAssetUrl(assetUrl, false)
        }
      } else {
        const disk = await readText(target, threadId)
        const binary = isBinaryContent(disk.content)
        const loaded = finish(disk.canonicalPath, { ...asOnDisk(path, binary ? { ...disk, content: '' } : disk), loading: false, binary, folder: disk.folder, initialLoadFailed: false })
        if (loaded && !binary) ensureQueue(key, threadId, ownerProfileId)
      }
    } catch (error) {
      if (loadSequences.current.get(key) === sequence && useAppStore.getState().profileId === ownerProfileId) {
        patchFile(key, { loading: false, error: message(error), saveState: 'error', initialLoadFailed: true })
      }
    }
  }, [activeThreadId, ensureQueue, filesRoot, patchFile, profileId, projectId, remote, replaceFiles, scope])

  // Only the tab on screen: every tab of the last session at once could be more text than one connection carries.
  useEffect(() => {
    if (selectedPath) void loadFile(selectedPath)
  }, [loadFile, selectedPath])

  const openInPanel = useCallback((file: string, folder: string) => {
    const localProject = !remote && Boolean(projectId)
    const path = tabPathFor(file, filesRoot, scope, localProject)
    const fromBrowsedFolder = !remote && Boolean(listRootFor(folder))
    openFile(scope, path, pickedFileTarget(path, localProject ? filesRoot : null, fromBrowsedFolder), fromBrowsedFolder)
    void loadFile(path)
  }, [filesRoot, listRootFor, loadFile, openFile, projectId, remote, scope, tabPathFor])

  const openSearchedLine = useCallback((match: FileGrepMatch) => {
    // The listener below turns the position into a Monaco reveal; the column is UTF-16, as Monaco counts.
    window.dispatchEvent(new CustomEvent('mousse:open-file', { detail: openLineDetail(match, activeThreadId) }))
  }, [activeThreadId])
  // Search looks in the folder the path bar shows: through the project's index when that folder is in it, else by walking it.
  const search = useFilesSearch({
    showing, open: searchOpen, openRequest: searchRequest, scopeKey: scope, projectId, threadId: activeThreadId,
    browseRoot, listRoot, indexRoot: projectId && filesRoot ? filesRoot : null
  })
  const searchRoot = search.state.meta?.root || filesRoot
  // A picked result opens beside the results, which stay for the next pick. Its path is relative to the folder searched.
  const searchHandlers = useMemo(() => ({
    onAction: search.onAction,
    onOpenFile: (path: string) => openInPanel(joinFolder(searchRoot, path), searchRoot),
    onOpenLine: openSearchedLine,
    onClose: closeSearch
  }), [closeSearch, openInPanel, openSearchedLine, search.onAction, searchRoot])
  const searchShowsResults = searchOpen && search.state.query.trim() !== ''

  const flushPath = useCallback(async (key: string | null) => {
    if (!key) return
    const file = filesRef.current[key]
    if (!file || file.profileId !== useAppStore.getState().profileId || file.saveState === 'conflict' || file.initialLoadFailed || file.binary || file.loading) return
    const queue = queues.current.get(key) ?? ensureQueue(key, file.threadId, file.profileId)
    if (file.content !== file.savedContent) {
      patchFile(key, { saveState: 'saving', error: null })
      queue.schedule(file.content)
    }
    await queue.flush()
  }, [ensureQueue, patchFile])

  useEffect(() => {
    // A file being opened may resolve to the tab that is already active.
    if (selected?.loading) return
    const previous = previousActiveKey.current
    previousActiveKey.current = selectedKey
    if (previous && previous !== selectedKey) void flushPath(previous)
  }, [flushPath, selected?.loading, selectedKey])

  /** Reads open files again. Unsaved edits are kept, and the file then says that it changed on disk. */
  const reread = useCallback((paths: readonly string[]) => {
    if (useAppStore.getState().profileId !== profileId) return
    for (const path of paths) {
      const key = fileKey(path)
      const file = filesRef.current[key]
      if (!file || file.initialLoadFailed || file.saveState === 'conflict') continue
      // Being read or saved right now: that may have been before the change, so it is read once that is over.
      if (revalidating.current.has(key) || file.loading || file.saveState === 'saving' || queues.current.get(key)?.isBusy()) {
        if (!rereads.current.has(key)) rereads.current.set(key, setTimeout(() => {
          rereads.current.delete(key)
          rereadRef.current([path])
        }, REREAD_LATER_MS))
        continue
      }
      const sequence = loadSequences.current.get(key) ?? 0
      const readProfileId = profileId
      const isCurrentRead = () => loadSequences.current.get(key) === sequence && useAppStore.getState().profileId === readProfileId
      if (isAssetView(file.kind)) {
        // Only check the active preview tab for changes; offscreen asset tabs recheck once shown.
        if (key !== selectedKeyRef.current) continue
        revalidating.current.add(key)
        void assetStampAt(file.target, file.threadId).then(async (stamp) => {
          const current = filesRef.current[key]
          if (!current || !isCurrentRead()) return
          const nextStamp = assetStampKey(stamp)
          if (current.assetStamp === nextStamp) {
            if (current.refreshFailed) patchFile(key, refreshRecovered(current))
            return
          }
          if (current.kind === 'video' && typeof window.mousse.fs.openMediaUrl === 'function') {
            const media = await openMediaAt(current.target, current.threadId)
            const latest = filesRef.current[key]
            if (!latest || !isCurrentRead()) {
              releaseAssetUrl(media.url, true)
              return
            }
            releaseAssetUrl(latest.assetUrl, latest.assetIsMediaUrl)
            patchFile(key, { assetUrl: media.url, assetIsMediaUrl: true, assetStamp: assetStampKey(media), error: null, refreshFailed: false })
            return
          }
          const asset = await readAssetAt(current.target, current.threadId)
          const latest = filesRef.current[key]
          if (!latest || !isCurrentRead()) return
          const signature = assetSignature(asset.data, asset.mimeType)
          const updatedStamp = typeof asset.size === 'number' ? assetStampKey(asset) : nextStamp
          if (isDocumentView(latest.kind)) {
            patchFile(key, { assetData: assetBytes(asset.data), assetStamp: updatedStamp, assetSignature: signature, error: null, refreshFailed: false })
            return
          }
          if (latest.assetSignature === signature) {
            patchFile(key, { assetStamp: updatedStamp, ...refreshRecovered(latest) })
            return
          }
          const url = assetBlobUrl(asset.data, asset.mimeType)
          releaseAssetUrl(latest.assetUrl, latest.assetIsMediaUrl)
          patchFile(key, { assetUrl: url, assetIsMediaUrl: false, assetStamp: updatedStamp, assetSignature: signature, error: null, refreshFailed: false })
        }).catch((error) => {
          if (filesRef.current[key] && isCurrentRead()) patchFile(key, { error: `Refresh failed: ${message(error)}`, refreshFailed: true })
        }).finally(() => {
          revalidating.current.delete(key)
        })
        continue
      }
      if (file.binary) continue
      // A file of another computer's thread is read there: only the tab on screen is checked, like a preview.
      if (isQualifiedId(file.threadId) && key !== selectedKeyRef.current) continue
      revalidating.current.add(key)
      void readAgain(file).then((disk) => {
        const current = filesRef.current[key]
        if (!current || !isCurrentRead()) return
        if (current.refreshFailed) patchFile(key, refreshRecovered(current))
        if (takeDisk(key, disk) !== 'arrived') return
        // What was typed or undone after that save goes out now. With nothing new, the save has nothing left to do.
        const { content, savedContent } = filesRef.current[key]
        if (content === savedContent) queues.current.get(key)?.cancel()
        else void flushPath(key)
      }).catch((error) => {
        // A failed save keeps its own words.
        if (filesRef.current[key] && isCurrentRead() && filesRef.current[key].saveState !== 'error') patchFile(key, { error: `Refresh failed: ${message(error)}`, refreshFailed: true })
      }).finally(() => {
        // A large file that keeps growing (a log) is shown again less often: each time holds the window for a moment.
        setTimeout(() => revalidating.current.delete(key), file.content.length / REREAD_CHARS_PER_MS)
      })
    }
  }, [fileKey, flushPath, patchFile, profileId, takeDisk])
  const rereadRef = useRef(reread)
  rereadRef.current = reread
  // A tab that comes on screen: a preview, and a file of another computer, is only read again while it shows.
  useEffect(() => {
    if (!showing) {
      for (const timer of rereads.current.values()) clearTimeout(timer)
      rereads.current.clear()
    }
    if (showing && selectedPath && !filesRef.current[fileKey(selectedPath)]?.loading) rereadRef.current([selectedPath])
  }, [fileKey, selectedPath, showing])
  // A save that had no answer changes nothing more on disk to be told of, so the disk is asked until it settles that save.
  const unanswered = JSON.stringify(showing ? openPaths.filter((path) => files[fileKey(path)]?.sent !== undefined) : [])
  useEffect(() => {
    if (unanswered === '[]') return
    const timer = setInterval(() => { if (!document.hidden) rereadRef.current(JSON.parse(unanswered) as string[]) }, SETTLE_SAVE_MS)
    return () => clearInterval(timer)
  }, [unanswered])

  // While the panel is on screen, the folders its tree shows and its open files are followed, wherever they are and
  // whether or not Git ignores them. Another computer tells of its thread's folder as a whole.
  const treeMemory = treeMemories.current.get(`${navKey}|${browseRoot}`)
  const openFolders = useSyncExternalStore(treeMemory.subscribe, () => JSON.stringify([...treeMemory.expanded]))
  const openFileFolders = openPaths.flatMap((path) => {
    const target = files[fileKey(path)]?.target ?? fileTabTarget(workspace, path)
    if (!target || target.handed) return []
    const { root, path: name } = fileLocation(absoluteFilesPath(logicalFilePath(target), filesRoot))
    return root ? [{ path, folder: { root, paths: [name] } }] : []
  })
  const followed: FollowedFolder[] = !showing ? [] : remote
    ? activeThreadId ? [{ threadId: activeThreadId, files: true }] : []
    : [...(browseRoot ? [{ root: browseRoot, paths: ['.', ...JSON.parse(openFolders) as string[]] }] : []), ...openFileFolders.map(({ folder }) => folder)]
  useFilesChanged(followed, (changed, folder) => {
    if (!changed.has('files')) return
    if (remote || folder.paths?.[0] === '.') setRefreshKey((key) => key + 1)
    if (remote) reread(openPaths)
    else reread(openFileFolders.filter((open) => open.folder.root === folder.root && open.folder.paths[0] === folder.paths?.[0]).map(({ path }) => path))
  })

  useEffect(() => {
    // Resolves when this open has finished, or given way to a later one (services/fileLinks waits for it).
    const openLink = async (link: unknown): Promise<void> => {
      const detail = link as OpenFileDetail | undefined
      if (!detail?.path) return
      const requestSequence = ++openRequestSequence.current
      // A failed open says so, unless a later open has replaced it.
      await openLinkNow(detail, requestSequence).catch((error: unknown) => {
        if (openRequestSequence.current !== requestSequence) return
        showToast({ key: 'file-link-failed', tone: 'error', message: 'Couldn’t open the file.', detail: ipcErrorLine(error) || undefined })
      })
    }
    const openLinkNow = async (detail: OpenFileDetail, requestSequence: number): Promise<void> => {
      const store = useAppStore.getState()
      const ownerProfileId = store.profileId
      let expectedThreadId = store.activeThreadId
      const stillCurrent = () => {
        const current = useAppStore.getState()
        return current.profileId === ownerProfileId && current.activeThreadId === expectedThreadId && openRequestSequence.current === requestSequence
      }
      const currentProjectId = store.threads.find((thread) => thread.id === store.activeThreadId)?.projectId
      let projectThreadId: string | undefined
      if (!detail.threadId && detail.projectId && detail.projectId !== currentProjectId) {
        const thread = await ensureProjectReferenceThread(detail.projectId, stillCurrent)
        if (!thread || !stillCurrent()) return
        projectThreadId = thread.id
      }
      const targetThreadId = detail.threadId ?? projectThreadId ?? store.activeThreadId
      const targetThread = useAppStore.getState().threads.find((thread) => thread.id === targetThreadId)
      const unmade = isUnmadeChat(useAppStore.getState(), targetThreadId)
      const targetProjectId = detail.projectId ?? targetThread?.projectId ?? null
      if (targetThreadId && targetThreadId !== store.activeThreadId) {
        expectedThreadId = targetThreadId
        useAppStore.getState().switchToThread(targetThreadId)
        await selectOrSettle(targetThreadId)
        if (!stillCurrent()) return
      }
      if (detail.handed !== undefined) {
        // Allowed by the reply and the file's id, not by the thread's folder: it may be outside it, or the folder
        // unavailable. It opens read-only in its own tab and is never read by its path.
        const handed = handedFileTarget(detail.handed)
        if (!handed || handed.threadId !== targetThreadId) return
        const targetScope = fileWorkspaceScope(ownerProfileId, targetThreadId, targetProjectId)
        useAppStore.getState().openSurfaceKind('files')
        useFileWorkspaceStore.getState().openFile(targetScope, handedFileTabPath(handed), { path: handed.path, handed })
        return
      }
      let linkedPath = detail.path.trim()
      const remote = Boolean(targetThreadId && isQualifiedId(targetThreadId))
      let targetRoot: string
      if (remote) {
        // A thread of another computer: its folder comes from that computer (`files.root` answers a window there only),
        // which reads and saves files inside that folder only.
        // A retired worktree comes back there only for a file inside it.
        const found = unmade ? { root: '' } : await remoteFilesRoot(ownerProfileId, targetThreadId!, (folder) => !outsideFolder(linkedPath, folder))
        if (!stillCurrent()) return
        const computer = (targetThread?.node && useComputersStore.getState().byNode[targetThread.node]?.name) || UNKNOWN_COMPUTER_NAME
        const refusal = !found.root
          ? { message: `The thread’s folder on ${computer} is unavailable.`, detail: found.unavailable ? ipcErrorLine(found.unavailable) : undefined }
          : outsideFolder(linkedPath, found.root)
            ? { message: `${fileNameOf(linkedPath)} is outside the thread’s folder. Open it on ${computer}.`, detail: linkedPath }
            : null
        if (refusal) {
          showToast({ key: 'remote-file-link', tone: 'error', ...refusal })
          return
        }
        targetRoot = found.root
      } else {
        if (/^~[\\/]/.test(linkedPath) && typeof window.mousse.fs.listDrives === 'function') {
          const homeDir = await window.mousse.fs.listDrives().then((places) => places.home, () => null)
          if (!stillCurrent()) return
          if (homeDir) linkedPath = joinFolder(homeDir, linkedPath.slice(2))
        }
        targetRoot = await linkFilesRoot(targetThreadId)
        if (!stillCurrent()) return
        if (/^[\\/]{2}/.test(linkedPath) && pathInside(linkedPath, targetRoot) === null) {
          showToast({ key: 'unc-file-link', tone: 'error', message: 'Map the share to a drive letter first' })
          return
        }
      }
      const targetScope = fileWorkspaceScope(ownerProfileId, targetThreadId, targetProjectId)
      const localProject = Boolean(targetProjectId && !remote && !targetThread?.node && typeof window.mousse.fs.listDrives === 'function')
      const path = tabPathFor(linkedPath, targetRoot, targetScope, localProject)
      const currentStore = useAppStore.getState()
      currentStore.openSurfaceKind('files')
      useFileWorkspaceStore.getState().openFile(targetScope, path, pickedFileTarget(path, localProject ? targetRoot : null))
      if (detail.line) {
        const position = { path, line: detail.line, column: detail.column ?? 1 }
        pendingPosition.current = position
        const key = `${targetScope}\0${path}`
        setPositions((current) => ({ ...current, [key]: position }))
        setPreview((current) => ({ ...current, [key]: false }))
      }
      await loadFile(path, targetScope, unmade ? null : targetThreadId, ownerProfileId, false, localProject ? targetRoot : null)
    }
    // File links reach this tab through services/fileLinks, including the ones that arrived before it mounted (or
    // while its chunk failed to load).
    return registerFileLinkOpener(openLink)
  }, [loadFile, tabPathFor])

  useEffect(() => {
    const pending = pendingPosition.current
    if (!pending || pending.path !== selectedPath || !editorRef.current) return
    editorRef.current.setPosition({ lineNumber: Math.max(1, pending.line), column: Math.max(1, pending.column) })
    editorRef.current.revealLineInCenter(Math.max(1, pending.line))
    editorRef.current.focus()
    pendingPosition.current = null
  }, [selectedPath, selected?.loading])

  useEffect(() => () => {
    // Profile changes swap the backend behind IPC. Never let a timer created by the
    // previous profile begin a write against the newly active backend.
    const interruptedSaves = new Set(queues.current.keys())
    for (const queue of queues.current.values()) queue.dispose()
    queues.current.clear()
    revalidating.current.clear()
    for (const timer of rereads.current.values()) clearTimeout(timer)
    rereads.current.clear()
    for (const key of loadSequences.current.keys()) {
      loadSequences.current.set(key, (loadSequences.current.get(key) ?? 0) + 1)
    }
    // A file still loading holds nothing yet: drop it, and the open-files effect loads it again for whoever is
    // active next (including React's development remount, which runs this cleanup at startup).
    replaceFiles((current) => Object.fromEntries(Object.entries(current).flatMap<[string, OpenFileState]>(([key, file]) => {
      if (file.loading) return []
      if (interruptedSaves.has(key) && file.content !== file.savedContent && file.saveState !== 'conflict') {
        return [[key, { ...file, saveState: 'error', error: 'Save paused when the active profile changed.' }]]
      }
      return [[key, file]]
    })))
  }, [profileId, replaceFiles])

  useEffect(() => () => {
    for (const file of Object.values(filesRef.current)) releaseAssetUrl(file.assetUrl, file.assetIsMediaUrl)
  }, [])

  // The editor keeps a file's model when it unmounts; a closed file's model goes with it.
  useEffect(() => {
    setMarkdownViews((views) => {
      const closed = Object.keys(views).filter((key) => !files[key])
      if (closed.length === 0) return views
      const next = { ...views }
      for (const key of closed) delete next[key]
      return next
    })
    const monaco = monacoRef.current
    if (!monaco) return
    if (selectedKey && editorRef.current?.getModel()) editorModels.current.add(selectedKey)
    for (const key of editorModels.current) {
      if (files[key]) continue
      editorModels.current.delete(key)
      monaco.editor.getModel(monaco.Uri.parse(key))?.dispose()
    }
  }, [files, selectedKey])

  // A reload the person chooses (lib/lazyComponent) saves what autosave is holding first.
  useEffect(() => registerAutosaveFlush(() => Promise.all(Object.keys(filesRef.current).map((key) => flushPath(key)))), [flushPath])

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!Object.values(filesRef.current).some((file) => file.content !== file.savedContent)) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  useEffect(() => {
    const updateTheme = () => monacoRef.current && applyEditorTheme(monacoRef.current)
    const observer = new MutationObserver(updateTheme)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] })
    const media = window.matchMedia('(prefers-color-scheme: light)')
    media.addEventListener('change', updateTheme)
    return () => { observer.disconnect(); media.removeEventListener('change', updateTheme) }
  }, [])

  const updateContent = useCallback((value: string) => {
    // Going to a file that is only shown, the editor reports that file's text as typed before it hears of the new tab:
    // taken, it would be saved over the file one came from.
    if (!selectedKey || selectedKeyRef.current !== selectedKey) return
    const current = filesRef.current[selectedKey]
    if (!current || current.loading || current.initialLoadFailed || readOnlyFile(current) || current.profileId !== useAppStore.getState().profileId) return
    const conflicted = current.saveState === 'conflict'
    patchFile(selectedKey, conflicted
      ? { content: value }
      : { content: value, saveState: current.saveState === 'error' ? 'error' : 'dirty' })
    if (!conflicted) ensureQueue(selectedKey, current.threadId).schedule(value)
  }, [ensureQueue, patchFile, selectedKey])

  /** Closes a file once its edits are saved. Resolves false, leaving it open, while it has unsaved edits. */
  const closeTab = useCallback(async (path: string): Promise<boolean> => {
    const key = fileKey(path)
    await flushPath(key)
    const current = filesRef.current[key]
    if (current && current.content !== current.savedContent) return false
    loadSequences.current.set(key, (loadSequences.current.get(key) ?? 0) + 1)
    queues.current.get(key)?.dispose()
    queues.current.delete(key)
    revalidating.current.delete(key)
    releaseAssetUrl(current?.assetUrl, current?.assetIsMediaUrl)
    replaceFiles((all) => { const next = { ...all }; delete next[key]; return next })
    if (document.activeElement?.closest('.main-view-tabs')) closedFromStrip.current = path
    closeFileInStore(scope, path)
    return true
  }, [closeFileInStore, fileKey, flushPath, replaceFiles, scope])

  useEffect(() => {
    setFileTabDirtyPaths(scope, openPaths.filter((path) => {
      const file = files[fileKey(path)]
      return file && file.content !== file.savedContent
    }))
    return () => setFileTabDirtyPaths(scope, [])
  }, [scope, openPaths, files, fileKey])

  useEffect(() => registerFileTabCloser(scope, closeTab, filesRoot), [scope, closeTab, filesRoot])

  /**
   * Puts focus on the file's row in the tree, or on the first drawn row when the tree does not show it. The tree draws
   * only the rows on screen, so a row scrolled away is brought back first.
   */
  const focusTreeRow = useCallback((path: string) => {
    const panel = panelRef.current
    const treePath = treePathOf(path)
    const rows = [...(panel?.querySelectorAll<HTMLElement>('.file-tree-row') ?? [])]
    const drawn = rows.find((element) => element.dataset.path === treePath)
    if (drawn) { drawn.focus(); return }
    if (treePath && treeMemories.current.get(`${navKey}|${browseRoot}`).requestFocus(treePath)) return
    rows[0]?.focus()
  }, [browseRoot, navKey, treePathOf])

  // With other files open the strip moves focus to the next tab. Closing the last one removes the strip and
  // the preview, so focus goes to the closed file's row in the tree.
  useLayoutEffect(() => {
    const closed = closedFromStrip.current
    closedFromStrip.current = null
    if (!closed) return
    const target = openPaths.length > 0
      ? document.querySelector<HTMLElement>('.main-view-tab-select[aria-current="page"]')
      : document.querySelector<HTMLElement>('.main-view-tab-select[title="Files"]')
    if (target) target.focus()
    else focusTreeRow(closed)
  }, [focusTreeRow, openPaths.length])

  /** Hides the preview; the tree takes the width back and its row of the file takes focus. */
  const previewClosedFrom = useRef<string | null>(null)
  const closePreview = useCallback(() => {
    previewClosedFrom.current = selectedPath
    deactivateFile(scope)
  }, [deactivateFile, scope, selectedPath])
  useLayoutEffect(() => {
    const closed = previewClosedFrom.current
    if (!closed || selectedPath) return
    previewClosedFrom.current = null
    focusTreeRow(closed)
  }, [focusTreeRow, selectedPath])

  const navigate = useCallback(async (target: string): Promise<string | null> => {
    const folder = normalizeFolderPath(target)
    try {
      await window.mousse.fs.listDir('', undefined, activeThreadId, listRootFor(folder))
    } catch (error) {
      return message(error)
    }
    setNavigated((current) => {
      const next = { ...current }
      if (samePath(folder, defaultFolder)) delete next[navKey]
      else next[navKey] = folder
      return next
    })
    return null
  }, [activeThreadId, defaultFolder, listRootFor, navKey])

  const loadDrives = useCallback(async (): Promise<FilesPlaceItem[]> => {
    const places = await window.mousse.fs.listDrives()
    setHome(places.home)
    // A volume name is shown when the service sends one (`volume`); the letter alone otherwise.
    return places.drives.map((drive) => {
      const { volume } = drive
      return { kind: 'drive', label: drive.label, path: drive.path, ...(typeof volume === 'string' && volume ? { detail: volume } : {}) }
    })
  }, [])

  const navigateTyped = useCallback(async (text: string): Promise<string | null> => {
    let homeFolder = home
    if (!homeFolder && text.trim().startsWith('~')) {
      homeFolder = (await window.mousse.fs.listDrives().catch(() => null))?.home ?? null
      if (homeFolder) setHome(homeFolder)
    }
    const target = resolveTypedPath(text, browseRoot, homeFolder)
    return target ? navigate(target) : 'Type a folder path'
  }, [browseRoot, home, navigate])

  const quickPlaces = useMemo(() => {
    const places: FilesPlaceItem[] = []
    if (threadFolder) places.push({ kind: 'thread', label: 'Thread folder', path: threadFolder })
    if (projectFolder && !samePath(projectFolder, threadFolder)) places.push({ kind: 'project', label: 'Project folder', path: projectFolder })
    // A thread without a folder shows home; the daemon names it.
    const homeFolder = home ?? (!threadFolder && !draftWorktree ? filesRoot : null)
    if (homeFolder && !places.some((place) => samePath(place.path, homeFolder))) places.push({ kind: 'home', label: 'Home', path: homeFolder })
    return places
  }, [draftWorktree, filesRoot, home, projectFolder, threadFolder])

  const beforeMount: BeforeMount = (monaco) => {
    monacoRef.current = monaco
    setAvailableLanguageIds(new Set(monaco.languages.getLanguages().map((language) => language.id)))
    prepareFileEditor(monaco)
  }
  const onMount: OnMount = (instance, monaco) => {
    editorRef.current = instance
    monacoRef.current = monaco
    applyEditorTheme(monaco)
    instance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void flushPath(selectedKeyRef.current))
    // A kept model missed changes read from disk while the editor was away: take them, as one undoable edit.
    const key = selectedKeyRef.current
    const model = instance.getModel()
    plainLongLines(model)
    instance.onDidChangeModel(() => plainLongLines(instance.getModel()))
    const content = key ? filesRef.current[key]?.content : undefined
    if (key) editorModels.current.add(key)
    if (model && content !== undefined && model.getValue() !== content) {
      model.pushEditOperations([], [{ range: model.getFullModelRange(), text: content }], () => null)
    }
    const pending = pendingPosition.current
    if (pending?.path === selectedPath) {
      instance.setPosition({ lineNumber: Math.max(1, pending.line), column: Math.max(1, pending.column) })
      instance.revealLineInCenter(Math.max(1, pending.line)); instance.focus(); pendingPosition.current = null
    }
  }

  const onMarkdownMount: OnMount = (_instance, monaco) => {
    monacoRef.current = monaco
    if (selectedKeyRef.current) editorModels.current.add(selectedKeyRef.current)
  }

  // A saved file says nothing; only a state that needs attention or is in progress shows.
  const saveLabel = useMemo(() => {
    if (!selected || selected.loading) return ''
    if (selected.saveState === 'saving') return 'Saving…'
    if (selected.saveState === 'dirty') return 'Autosave pending'
    if (selected.saveState === 'conflict') return 'Conflict'
    if (selected.saveState === 'error') return 'Save error'
    return ''
  }, [selected])

  const ready = Boolean(selected && selectedKey && !selected.loading && !selected.initialLoadFailed && !selected.binary)
  // Markdown and HTML show rendered or as source; one button switches. A Markdown file opened at a line shows source only.
  const markdownRendered = selected?.kind === 'markdown' && selectedKey && !positions[selectedKey]
    ? (markdownViews[selectedKey] ?? 'preview') === 'preview' : null
  const rendered = !ready ? null : markdownRendered ?? (selected?.kind === 'html' ? selectedPreview : null)
  const setRendered = (next: boolean) => {
    if (!selectedKey) return
    if (selected?.kind === 'markdown') setMarkdownViews((views) => ({ ...views, [selectedKey]: next ? 'preview' : 'source' }))
    else setPreview((state) => ({ ...state, [selectedKey]: next }))
  }
  const showsSource = ready && rendered !== true && !isAssetView(selected!.kind)
  const readsMarkdown = rendered === true && selected?.kind === 'markdown'
  // What the open file shows can go full screen: anything shown, not a file still opening, unreadable or binary.
  const selectedHanded = selectedPath ? fileTabTarget(workspace, selectedPath)?.handed : undefined
  const shown = Boolean(selectedHanded) || Boolean(selected && !selected.loading && !selected.initialLoadFailed && (
    (isDocumentView(selected.kind) && selected.assetData) || ((selected.kind === 'image' || selected.kind === 'video') && selected.assetUrl) || !selected.binary))
  const region = useFileViewRegion(shown)
  const selectedLocation = selected && !selected.target.root && isAbsolutePath(selected.target.path)
    ? selected.target.path : selectedPath
  // A handed file is named by its name, and its path on its computer is its title.
  const crumbPath = selectedHanded ? selectedHanded.name : selectedLocation ? normalizeWorkspacePath(selectedLocation, filesRoot) : null
  const crumbs = selectedHanded ? [selectedHanded.name] : crumbPath ? fileCrumbs(crumbPath, filesRoot) : []
  const fullPath = selectedHanded ? selectedHanded.path
    : selectedLocation && !isAbsolutePath(selectedLocation) && filesRoot ? absoluteFilesPath(selectedLocation, filesRoot) : selectedLocation
  // Only a file of this computer can be shown in its folder.
  const folderPath = !remote && !selectedHanded && fullPath && isAbsolutePath(fullPath) ? normalizeFolderPath(fullPath) : null
  const showInFolder = () => {
    if (!folderPath) return
    void window.mousse.localFiles.showInFolder(folderPath).catch((error: unknown) =>
      showToast({ key: 'files-show-in-folder', tone: 'error', message: ipcErrorLine(error) || 'Couldn’t show the file in its folder.' }))
  }

  if (!showing) return null

  // The folder the tree shows, its search and its tree: the whole panel with no file open, a column beside one.
  const browser = <div className="files-sidebar-body">
    {/* The path and the search field share the row: one fades and slides out as the other comes in. */}
    <div className={`panel-toolbar files-header${searchOpen ? ' searching' : ''}`}>
      <div className="files-header-layer files-header-title" inert={searchOpen}>
        {browseRoot ? <FilesPathBar path={browseRoot} canBrowse={!remote} quickPlaces={quickPlaces} loadDrives={loadDrives}
          onNavigate={navigate} onNavigateTyped={navigateTyped} editRequest={pathEditRequest} />
          : <span className="panel-toolbar-label">Files</span>}
        <div className="files-toolbar-actions">
          <button type="button" className="files-icon-btn" aria-label="Search files" title="Search files (Ctrl+F)"
            onClick={() => openSearch('files')}><Search size={14} strokeWidth={2} /></button>
          <FileTreeToolbar onRefresh={() => setRefreshKey((key) => key + 1)} />
        </div>
      </div>
      <div className="files-header-layer files-header-search" inert={!searchOpen}>
        <FilesSearchField state={search.state} inputRef={search.inputRef} {...searchHandlers} />
        <button type="button" className="files-icon-btn" aria-label="Close search" title="Close search (Esc)"
          onClick={closeSearch}><X size={14} strokeWidth={2} /></button>
      </div>
    </div>
    {searchShowsResults && <FilesSearchResults state={search.state} onAction={searchHandlers.onAction}
      onOpenFile={searchHandlers.onOpenFile} onOpenLine={searchHandlers.onOpenLine} />}
    {/* Hidden, not unmounted, while results show: the tree keeps its open folders. */}
    <div className="files-browse" hidden={searchShowsResults}>
      {/* The lookup finished with no folder (another computer offline, a thread with none): say so, never load forever. */}
      {!browseRoot && filesRootUnavailable && !(draftWorktree && !remote)
        ? <div className="file-tree-empty" role="status" title={filesRootUnavailable}>The thread’s folder is unavailable.</div>
        : <FileTree key={`${navKey}|${browseRoot}`} memory={treeMemory} filesRoot={browseRoot} listRoot={listRoot} threadId={activeThreadId}
        selectedPath={treePathOf(selectedLocation)} refreshKey={refreshKey}
        onSelectFile={(path) => openInPanel(joinFolder(browseRoot, path), browseRoot)} />}
    </div>
  </div>

  return (
    <div className="files-panel" ref={panelRef} onKeyDown={(event) => {
      if (event.altKey || typingTarget(event.target)) return
      const command = event.ctrlKey || event.metaKey
      const key = event.key.toLowerCase()
      // Ctrl+F, or `/` in the tree, searches file names, as in a file manager.
      if ((command && !event.shiftKey && key === 'f') || (!command && event.key === '/' && (event.target as HTMLElement).closest?.('.file-tree'))) {
        event.preventDefault()
        openSearch('files')
        return
      }
      // Ctrl+L edits the folder path as text, as a file manager's address bar does.
      if (remote || event.shiftKey || !command || key !== 'l') return
      event.preventDefault()
      setPathEditRequest((request) => request + 1)
    }}>
      {/* Files is the browser tab; each picked file has its own sibling tab and fills the panel alone. */}
      {!selectedPath && <ResizablePanelSidebar className="files-sidebar" defaultWidth={240} fill>
        {browser}
      </ResizablePanelSidebar>}
      {selectedPath && <div ref={region.ref} tabIndex={-1} className={`files-editor file-view-region${region.fullScreen ? ' is-file-full-screen' : ''}`} role="region" aria-label={crumbPath ?? selectedPath} onKeyDown={(event) => {
        // Full screen first: F turns it on and off, Escape leaves it before it closes anything.
        if (region.onKeyDown(event)) return
        // Escape closes the preview, except where a text field or the code editor uses it.
        if (event.key !== 'Escape' || event.defaultPrevented || typingTarget(event.target)) return
        event.preventDefault()
        closePreview()
      }}>
        <region.Provider>
        {/* One row: where the file is, then its controls as small icon buttons. */}
        <div className="panel-toolbar files-editor-toolbar">
          <div className="files-crumbs" title={fullPath ?? undefined}>
            {crumbs.map((crumb, index) => <Fragment key={index}>
              {index > 0 && <ChevronRight size={12} className="files-crumb-sep" aria-hidden="true" />}
              <span className={`files-crumb${index === crumbs.length - 1 ? ' current' : ''}`}>{crumb}</span>
            </Fragment>)}
          </div>
          <div className="files-toolbar-actions">
            {saveLabel && selected && <span className={`files-save-status ${selected.saveState}`}>{saveLabel}</span>}
            {rendered !== null && <BarButton label={rendered ? 'Show source' : 'Show preview'} onClick={() => setRendered(!rendered)}>
              {rendered ? <Code2 size={14} strokeWidth={2} /> : <Eye size={14} strokeWidth={2} />}
            </BarButton>}
            {readsMarkdown && <MarkdownReadingMenu zoom={readingZoom} margin={readingMargin}
              onZoomChange={setReadingZoom} onMarginChange={setStoredReadingMargin} />}
            {(showsSource || readsMarkdown) && <BarButton label="Wrap lines" pressed={wordWrap} onClick={() => setWordWrap(!wordWrap)}>
              <WrapText size={14} strokeWidth={2} />
            </BarButton>}
            {folderPath && !region.fullScreen && <BarButton label="Show in folder" onClick={showInFolder}><FolderOpen size={14} strokeWidth={2} /></BarButton>}
            {shown && <FullScreenButton region={region} className="files-icon-btn" />}
            {!region.fullScreen && <BarButton label="Close preview" shortcut="Esc" onClick={closePreview}><X size={14} strokeWidth={2} /></BarButton>}
          </div>
        </div>
        {selected?.error && <div className={`panel-error ${selected.saveState === 'conflict' ? 'files-conflict' : ''}`}>
          {selected.saveState === 'conflict' && <AlertTriangle size={15} />}{selected.error}
          {selected.initialLoadFailed && selectedKey && <div className="files-conflict-actions">
            <button className="btn btn-sm" type="button" onClick={() => void loadFile(selected.path, scope, selected.threadId, profileId, true)}>Retry open</button>
          </div>}
          {selected.saveState === 'error' && !selected.initialLoadFailed && selectedKey && <div className="files-conflict-actions">
            <button className="btn btn-sm" type="button" onClick={() => void flushPath(selectedKey)}>Retry save</button>
            <button className="btn btn-sm" type="button" onClick={() => {
              const { savedContent, sent, threadId } = selected
              queues.current.get(selectedKey)?.cancel()
              patchFile(selectedKey, { content: savedContent, saveState: sent === undefined ? 'saved' : 'dirty', error: null })
              // The edit may be on disk all the same: the old text is saved over it.
              if (sent !== undefined) ensureQueue(selectedKey, threadId).schedule(savedContent)
            }}>Discard edit</button>
          </div>}
          {selected.saveState === 'conflict' && <div className="files-conflict-actions">
            <button className="btn btn-sm" type="button" onClick={() => {
              if (!selectedKey || !selected.disk) return
              queues.current.get(selectedKey)?.cancel()
              patchFile(selectedKey, asOnDisk(selected.path, selected.disk))
            }}>Use disk</button>
            <button className="btn btn-sm" type="button" onClick={() => {
              if (!selectedKey || !selected.disk) return
              patchFile(selectedKey, { savedContent: selected.disk.content, revision: selected.disk.revision, disk: undefined, saveState: 'dirty', error: null })
              ensureQueue(selectedKey, selected.threadId).schedule(selected.content)
            }}>Keep mine</button>
          </div>}
        </div>}
        {selected?.notUtf8 && <div className="files-read-only" role="note">This file is not UTF-8 text, so it is read-only here. Some characters may look wrong.</div>}
        {readsMarkdown && <ViewerZoomBinding zoom={{ zoom: (how) => (how === 'reset' ? setReadingZoom(1) : onReadingZoomStep(how === 'in' ? 1 : -1)) }} />}
        {selectedHanded ? <HandedFileTab key={selectedKey ?? undefined} file={selectedHanded} />
          : selectedPath && isHandedFileTabPath(selectedPath) ? <div className="files-editor-empty">This file can’t be opened here any more. Open it again from its reply.</div>
          : selected?.loading ? <DelayedLoader label={`Opening ${basename(selected.path)}`} className="files-editor-loader" />
          : selected?.initialLoadFailed ? <div className="files-editor-empty">Unable to read this file. Use Retry open above.</div>
          : selected && isDocumentView(selected.kind) && selected.assetData ? <DocumentViewer key={selectedKey ?? selected.path} kind={selected.kind} path={selected.path} data={selected.assetData} />
          : selected && selected.kind === 'image' && selected.assetUrl ? <ImageViewer key={selectedKey ?? selected.path} src={selected.assetUrl} alt={selected.path} />
          : selected && selected.kind === 'video' && selected.assetUrl ? <div className="files-asset-preview files-video-preview"><VideoPlayer url={selected.assetUrl} label={basename(selected.path)} /></div>
          : selected?.binary ? <div className="files-editor-empty">Binary files cannot be edited.</div>
          : selected && selected.kind === 'markdown' && !(selectedKey && positions[selectedKey]) ? <MarkdownDocumentEditor key={selectedKey} path={selectedKey ?? selected.path} readAloudKey={selectedPath ? markdownFileSpeechKey(scope, selectedPath) : undefined} keepModel readOnly={readOnlyFile(selected)} value={selected.content} onChange={updateContent} onSave={() => void flushPath(selectedKey)} onEditorMount={onMarkdownMount} showViewTabs={false} wordWrap={wordWrap} previewZoom={readingZoom} onPreviewZoomStep={onReadingZoomStep} previewMargin={READING_MARGIN_SIZE[readingMargin]} minimap={false} viewMode={(selectedKey && markdownViews[selectedKey]) || 'preview'} onViewModeChange={(mode) => selectedKey && setMarkdownViews((views) => ({ ...views, [selectedKey]: mode }))} aria-label={selected.path} />
          : selected && selected.kind === 'html' && selectedPreview ? <iframe className="files-asset-preview files-html-preview" srcDoc={selected.content} sandbox="" title={`HTML preview: ${selected.path}`} />
          : selected ? <div className="files-monaco-editor"><Editor path={selectedKey ?? selected.path} value={selected.content} language={languageForPath(selected.path, availableLanguageIds)} theme={MOUSSE_EDITOR_THEME} keepCurrentModel beforeMount={beforeMount} onMount={onMount} onChange={(value) => updateContent(value ?? '')} options={{ automaticLayout: true, bracketPairColorization: { enabled: true }, matchBrackets: 'always', minimap: { enabled: false }, lineNumbers: 'on', scrollBeyondLastLine: false, fontFamily: codeFont, ariaLabel: selected.path, fontSize: 13, tabSize: 2, detectIndentation: true, wordWrap: wordWrap ? 'on' : 'off', readOnly: readOnlyFile(selected) }} /></div>
          : !filesRoot && !filesRootLoading && (filesRootUnavailable || (!remote && projectId)) ?<div className="files-editor-empty">The thread’s folder is unavailable.</div>
          : <DelayedLoader label={`Opening ${basename(selectedPath)}`} className="files-editor-loader" />}
        </region.Provider>
      </div>}
    </div>
  )
}
