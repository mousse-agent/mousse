import { modalBackdrop } from '../lib/modalBackdrop'
import { coverMotion } from '../lib/offscreenMotion'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import { AlertTriangle, ArrowUp, Check, Folder, FolderOpen, FolderPlus, GitFork, GitHub, Laptop, Lock, Monitor, X } from '../lib/icons'
import { useCommandOverlay } from '../commands/commandRegistry'
import { useAppStore } from '../stores/appStore'
import { useComputers, UNKNOWN_COMPUTER_NAME } from '../lib/computers'
import { openRemoteProject, remoteErrorMessage, remoteReason } from '../lib/remoteComputers'
import { withProjectReplyOrigin } from '../lib/projectGroups'
import { noteGitHub, refreshGitHubRepositories, sourceControlClient, useComputerSourceControl, type BrowsedFolders } from '../lib/sourceControl'
import { fullPathOn, useTypedFolders } from '../lib/typedFolders'
import { CloneFailure, cloneKey, cloneOn, useRunningClone } from '../lib/clone'
import { cancelGitOperation } from '../stores/gitOperationStore'
import { openSettingsSection } from '../lib/settingsNavigation'
import { listProjectAndStartThread } from '../lib/threadActions'
import { runWithToast } from '../lib/actionToast'
import { readableError } from '../lib/errorText'
import { ensureQualified, qualifyId } from '../../shared/threadRef'
import type { Project } from '../../shared/types'
import type { SourceControlProviderStatus } from '../../shared/sourceControl'
import { showToast } from './ui/Toast'
import { Select, type SelectOption } from './ui/Select'
import { Spinner } from './ui/Spinner'
import { browseRows, joinFolder, newProjectRows, projectFolders, sameFolder, usualParent, withExisting, withFolders, withRepositories, type NewProjectRow } from './newProjectLogic'
import { GitHubCode } from './GitHubCode'
import { CloneError, CloneProgress } from './CloneProgress'
import { shortPath } from './newThreadPickerLogic'
import './newProjectDialog.css'

const THIS_COMPUTER = 'self'

/**
 * What New project is doing, kept outside the dialog: a clone goes on after Esc hides the dialog, and opening it again
 * shows it still running. `error` is the last failure while the dialog was open, and `output` what Git printed for it.
 * `clone` is the computer a clone runs on (`''` for this one) and its name, when it is another.
 */
const useProjectTask = create<{ label: string | null; error: string; output: readonly string[]; clone: { on: string; name?: string } | null }>(() => ({ label: null, error: '', output: [], clone: null }))

/** Where clones on another computer go, by computer: the folder last picked there by browsing. */
const useRemoteParents = create<Record<string, string>>(() => ({}))

type CloneRow = Extract<NewProjectRow, { kind: 'clone' }>

/**
 * The folder browser of another computer: what it shows, and what waits for a folder: a clone (where it goes), a folder
 * to add as a project there ('add'), or nothing (where clones go from now on).
 */
interface Browser {
  view: BrowsedFolders | null
  loading: boolean
  error: string
  pending: CloneRow | 'add' | null
  /** What the field held before browsing, back when it ends. */
  savedQuery: string
}

const PHASE_TEXT = { installing: 'Installing GitHub CLI…', starting: 'Starting sign-in…', code: 'Enter this code on GitHub', finishing: 'Finishing…' } as const

/** A project New project added: a thread opens in it while the dialog is open; once hidden, a toast offers one. */
async function finish(project: Project): Promise<void> {
  const app = useAppStore.getState()
  const listed = app.projects.find((entry) => entry.id === project.id)
  const enriched = listed && withProjectReplyOrigin(listed, project)
  if (enriched && enriched !== listed) app.setProjects(app.projects.map((entry) => entry === listed ? enriched : entry))
  if (app.newProjectOpen) {
    app.setNewProjectOpen(false)
    await runWithToast('start a thread', () => listProjectAndStartThread(project), { retry: true })
    return
  }
  if (!listed) app.setProjects([...app.projects, project])
  showToast({
    title: project.name,
    message: 'Project ready',
    tone: 'success',
    action: { label: 'New thread', run: () => void runWithToast('start a thread', () => listProjectAndStartThread(project)) }
  })
}

function fail(error: unknown): void {
  if (error instanceof CloneFailure && error.cancelled) return
  const message = readableError(error, 'Something went wrong')
  if (useAppStore.getState().newProjectOpen) useProjectTask.setState({ error: message, output: error instanceof CloneFailure ? error.output : [] })
  else showToast({ title: 'Could not add the project', message, tone: 'error' })
}

/** Runs one add at a time; `label` shows in the dialog while it runs, or none for the system's folder picker. */
async function runTask(label: string | null, work: () => Promise<Project | null>, clone: { on: string; name?: string } | null = null): Promise<void> {
  if (useProjectTask.getState().label) return
  useProjectTask.setState({ label, clone, error: '', output: [] })
  let project: Project | null
  try {
    project = await work()
  } catch (error) {
    useProjectTask.setState({ label: null, clone: null })
    fail(error)
    return
  }
  useProjectTask.setState({ label: null, clone: null })
  if (project) await finish(project)
}

/** The full row of a project the service just listed; the summary a clone answers with until the list arrives. */
function listedProject(summary: Pick<Project, 'id' | 'name' | 'path' | 'repositoryOrigin'>): Project {
  const listed = useAppStore.getState().projects.find((project) => project.id === summary.id)
  return listed ? withProjectReplyOrigin(listed, summary) : { ...summary, createdAt: new Date().toISOString(), order: 0 }
}

/**
 * New project, from New project… under the title bar's pencil: one field takes a GitHub repository to clone, a folder to add, or a
 * name for a new empty project, with the system's folder picker one row away. On another computer it clones there, or
 * adds a folder that is already there, picked by browsing that computer's folders or by its path. A path typed lists the
 * folders it can go on to. The new project opens with a new thread.
 */
export function NewProjectDialog() {
  const open = useAppStore((state) => state.newProjectOpen)
  useCommandOverlay('palette', open)
  // First-run setup's Clone opens it too, over the workspace that is hidden then.
  return open ? createPortal(<NewProjectPanel />, document.body) : null
}

function NewProjectPanel() {
  const projects = useAppStore((state) => state.projects)
  const chosenParent = useAppStore((state) => state.newProjectParent)
  const initialHint = useAppStore((state) => state.newProjectHint)
  const close = () => useAppStore.getState().setNewProjectOpen(false)
  const { byNode } = useComputers()
  const task = useProjectTask()
  const clone = useRunningClone(task.clone?.on ?? null)
  const [query, setQuery] = useState('')
  const [filled, setFilled] = useState(false)
  const [computer, setComputer] = useState(THIS_COMPUTER)
  const [hint, setHint] = useState<'clone' | 'new' | null>(initialHint)
  const [highlight, setHighlight] = useState<{ index: number; folder?: string }>({ index: 0 })
  const inputRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const [browser, setBrowser] = useState<Browser | null>(null)
  const browseAsk = useRef(0)

  const remote = computer !== THIS_COMPUTER
  // The computer whose GitHub account the dialog uses: this one (`''`) or the one picked.
  const account = remote ? computer : ''
  const { github, repositories } = useComputerSourceControl(account)
  const remoteParent = useRemoteParents((state) => state[computer])
  const computerName = remote ? byNode[computer]?.name ?? UNKNOWN_COMPUTER_NAME : 'This computer'
  const theirs = useMemo(() => projects.filter((project) => (remote ? project.node === computer : !project.node)), [projects, remote, computer])
  const parent = remote ? remoteParent ?? usualParent(theirs.map((project) => project.path)) : chosenParent ?? usualParent(theirs.map((project) => project.path))
  // The folders of the path typed; browsing shows its own.
  const folders = useTypedFolders(account, remote ? computerName : 'this computer', browser ? '' : query, filled)
  const groups = useMemo(() => {
    if (browser) return browser.view ? browseRows(browser.view, query, computerName, { adding: browser.pending === 'add' }) : []
    const base = remote
      ? newProjectRows(query, { remote: true, computer: computerName, folders: projectFolders(theirs.map((project) => project.path)), parent })
      : newProjectRows(query, { remote: false, parent })
    const connected = github ? github.state === 'connected' : null
    const rows = withRepositories(base, query, { repositories, parent, cloning: hint === 'clone', connected })
    return withExisting(withFolders(rows, folders.listed, folders.missing), (path) => theirs.find((project) => sameFolder(project.path, path)))
  }, [browser, query, remote, computerName, theirs, parent, github, repositories, hint, folders.listed, folders.missing])
  const rows = useMemo(() => groups.flatMap((group) => group.rows), [groups])
  // The highlight stays on its folder when a list that arrives puts others above it.
  const held = highlight.folder === undefined ? -1 : rows.findIndex((row) => row.kind === 'suggest' && row.path === highlight.folder)
  const active = held >= 0 ? held : Math.min(highlight.index, Math.max(rows.length - 1, 0))
  const setActiveIndex = (index: number) => {
    const row = rows[index]
    setHighlight({ index, ...(index > 0 && row?.kind === 'suggest' ? { folder: row.path } : {}) })
  }

  // The computer menu: this computer and the others this one knows.
  const computerOptions = useMemo((): SelectOption[] => {
    const others = Object.values(byNode)
    if (others.length === 0) return []
    return [{ value: THIS_COMPUTER, label: 'This computer' }, ...others.map((entry) => ({ value: entry.node, label: entry.name }))]
  }, [byNode])

  useEffect(() => {
    inputRef.current?.focus()
    useProjectTask.setState({ error: '' })
  }, [])

  // The account's repositories, of this computer or the one picked: shown from memory at once, read again behind them when old.
  useEffect(() => { void refreshGitHubRepositories({ computer: account }) }, [account])

  // While GitHub connects on the computer picked, follow it there; its one-time code shows here.
  const operationId = remote ? github?.operation?.id : undefined
  useEffect(() => {
    if (!operationId) return
    const timer = setInterval(() => {
      void sourceControlClient.status(false, account).then(
        (status) => noteGitHub(status.providers.find((provider) => provider.id === 'github'), account),
        () => undefined
      )
    }, 1_000)
    return () => {
      clearInterval(timer)
      void refreshGitHubRepositories({ computer: account, force: true })
    }
  }, [operationId, account])

  useEffect(() => {
    document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [active, listId])

  // The field keeps the keyboard through a clone and after a failure, so Esc hides and typing goes on.
  useEffect(() => {
    if (!task.label) inputRef.current?.focus()
  }, [task.label])

  const edit = (text: string, fill = false) => {
    setQuery(text)
    setFilled(fill)
    setActiveIndex(0)
    if (task.error) useProjectTask.setState({ error: '' })
  }

  const chooseParent = async (): Promise<string | null> => {
    const picked = await window.mousse.projects.chooseFolder()
    if (picked) useAppStore.getState().setNewProjectParent(picked)
    return picked
  }

  /** Where a clone or a new project goes: the known folder, or one chosen now. */
  const destinationFor = async (row: { name: string; destination: string | null }): Promise<string | null> => {
    if (row.destination) return row.destination
    const picked = await chooseParent()
    return picked ? newProjectRows(row.name, { remote: false, parent: picked }).flatMap((group) => group.rows).find((entry) => entry.kind === 'create')?.destination ?? null : null
  }

  /** Connects GitHub on the computer picked: it installs GitHub CLI there when it can, and relays the sign-in's code here. */
  const connectThere = async () => {
    useProjectTask.setState({ error: '' })
    try {
      noteGitHub(await sourceControlClient.connect('github', computer), computer)
    } catch (error) {
      useProjectTask.setState({ error: remoteReason(error, computerName) })
    }
  }

  const cancelConnect = async () => {
    try {
      noteGitHub(await sourceControlClient.cancel('github', computer), computer)
    } catch (error) {
      useProjectTask.setState({ error: remoteReason(error, computerName) })
    }
  }

  const loadFolder = async (path?: string) => {
    // Only the latest folder asked for is shown: a slower answer for one clicked before never replaces it.
    const ask = ++browseAsk.current
    setBrowser((current) => current && { ...current, loading: true, error: '' })
    try {
      const view = await sourceControlClient.browse(computer, path)
      if (ask !== browseAsk.current) return
      setBrowser((current) => current && { ...current, view, loading: false })
      setQuery('')
      setActiveIndex(0)
    } catch (error) {
      if (ask !== browseAsk.current) return
      // A folder picked before that is gone: start from the places there.
      if (path) return loadFolder()
      setBrowser((current) => current && { ...current, loading: false, error: remoteReason(error, computerName) })
    }
  }

  /** Browses the folders of the computer picked: for where clones go (a pending clone runs once one is picked), or a folder to add. */
  const openBrowser = (pending: Browser['pending']) => {
    setBrowser({ view: null, loading: true, error: '', pending, savedQuery: query })
    useProjectTask.setState({ error: '' })
    void loadFolder(parent ?? undefined)
    inputRef.current?.focus()
  }

  const closeBrowser = (): Browser | null => {
    const was = browser
    setBrowser(null)
    setQuery(was?.savedQuery ?? '')
    setActiveIndex(0)
    return was
  }

  /** A clone on the computer picked, this one or another, into a folder there, that becomes a project there. */
  const cloneInto = (repository: string, path: string) =>
    runTask(remote ? `Cloning ${repository} on ${computerName}…` : `Cloning ${repository}…`, async () => {
      const { project } = await cloneOn(account, computerName, { repository, path })
      return remote ? { ...project, id: ensureQualified(computer, project.id), node: computer } : listedProject(project)
    }, { on: account, ...(remote ? { name: computerName } : {}) })

  const cloneThere = async (row: CloneRow) => {
    if (github && github.state !== 'connected') return connectThere()
    if (!row.destination) return openBrowser(row)
    return cloneInto(row.repository, row.destination)
  }

  /** Adds a folder of the computer picked as a project there. */
  const addThere = (path: string) =>
    runTask(`Adding ${path} on ${computerName}…`, async () => {
      const node = byNode[computer]?.node
      if (!node) throw new Error(`${computerName} is not connected`)
      let opened: Awaited<ReturnType<typeof openRemoteProject>>
      try {
        opened = await openRemoteProject(node, await fullPathOn(computer, path))
      } catch (error) {
        throw new Error(remoteErrorMessage(error, computerName))
      }
      if (!opened.ok) throw new Error(opened.error)
      return { ...opened.project, id: qualifyId(computer, opened.project.id), node: computer }
    })

  const choose = async (row: NewProjectRow) => {
    switch (row.kind) {
      case 'browse-open':
        return loadFolder(row.path)
      case 'browse-use': {
        const pending = closeBrowser()?.pending
        if (pending === 'add') return addThere(row.path)
        useRemoteParents.setState({ [computer]: row.path })
        if (pending) return cloneThere({ ...pending, destination: joinFolder(row.path, pending.name) })
        return
      }
      case 'open-folder':
        // On another computer, its own folders are browsed here: the system's picker shows only this one's.
        if (remote) return openBrowser('add')
        return runTask(null, () => window.mousse.projects.open())
      case 'clone-hint':
      case 'new-hint':
        setHint(row.kind === 'clone-hint' ? 'clone' : 'new')
        inputRef.current?.focus()
        return
      case 'suggest':
        edit(row.path, true)
        inputRef.current?.focus()
        return
      case 'not-github':
        return
      case 'connect-github':
        if (remote) return connectThere()
        close()
        openSettingsSection('source-control')
        return
      case 'existing': {
        const project = projects.find((entry) => entry.id === row.projectId)
        if (project) await finish(project)
        return
      }
      case 'clone': {
        if (remote) return cloneThere(row)
        const destination = await destinationFor(row)
        if (!destination) return
        return cloneInto(row.repository, destination)
      }
      case 'create': {
        const destination = await destinationFor(row)
        if (!destination) return
        return runTask(`Making ${row.name}…`, () => window.mousse.projects.open({ path: destination, create: true }))
      }
      case 'add-path':
        if (row.missing) return
        if (!remote) return runTask(`Adding ${row.path}…`, () => window.mousse.projects.open({ path: row.path }))
        return addThere(row.path)
    }
  }

  const onKeyDown = (event: ReactKeyboardEvent) => {
    // The computer menu takes its own Escape first. While something runs, Esc only hides the dialog; the work goes on.
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      // Browsing folders, Esc goes back to the list.
      if (browser && !task.label) closeBrowser()
      else close()
      return
    }
    if (event.target !== inputRef.current || task.label) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (rows.length > 0) setActiveIndex((active + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length)
    } else if (event.key === 'Enter' && rows[active]) {
      event.preventDefault()
      void choose(rows[active]!)
    } else if (event.key === 'Tab' && !event.shiftKey) {
      // On the path typed itself, Tab completes it to the first folder that starts with it.
      const typed = query.trim().toLowerCase()
      const row = rows[active]?.kind === 'add-path'
        ? rows.find((other) => other.kind === 'suggest' && other.path.toLowerCase().startsWith(typed) && other.path.length > typed.length)
        : rows[active]
      if (row?.kind !== 'suggest') return
      event.preventDefault()
      void choose(row)
    }
  }

  const placeholder = browser
    ? `Filter folders on ${computerName}…`
    : remote
    ? `Paste a GitHub URL, or a folder path on ${computerName}…`
    : hint === 'clone' ? 'Paste a GitHub URL or owner/name…'
      : hint === 'new' ? 'Name the new project…'
        : 'Paste a GitHub URL or folder path, or name a new project…'

  let position = 0
  return (
    <div ref={coverMotion} className="ui-modal-overlay thread-search-overlay new-project-overlay" {...modalBackdrop} role="presentation">
      <div
        className="ui-modal-surface thread-search-dialog new-project-dialog"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        role="dialog"
        aria-modal="true"
        aria-label="New project"
      >
        <div className="thread-search-input-row">
          <FolderPlus size={16} strokeWidth={2} className="thread-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            className="thread-search-input"
            value={query}
            placeholder={placeholder}
            readOnly={task.label !== null}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={rows.length > 0 && !task.label ? `${listId}-${active}` : undefined}
            onChange={(event) => edit(event.target.value)}
          />
          {computerOptions.length > 0 && (
            <Select
              value={computer}
              onChange={(next) => {
                // The folders shown are the previous computer's: browsing ends, and an answer still on its way is dropped.
                browseAsk.current++
                setBrowser(null)
                setComputer(next)
                edit('')
                setHint(null)
                inputRef.current?.focus()
              }}
              options={computerOptions}
              size="small"
              variant="menu"
              ariaLabel="Computer"
              disabled={task.label !== null}
              className="new-project-computers"
            />
          )}
          <button type="button" className="thread-search-close" onClick={close} aria-label="Close">
            <X size={16} strokeWidth={2} />
          </button>
        </div>

        {(task.error || browser?.error) && <div className="new-project-error"><CloneError failure={task.error ? { message: task.error, output: task.output } : { message: browser!.error, output: [] }} /></div>}

        <div className="thread-search-results new-project-results" id={listId} role="listbox" aria-label="New project">
          {task.label ? (
            <>
              <div className="new-project-busy" role="status">
                <span className="new-project-row-icon">{clone ? <GitFork size={15} strokeWidth={2} /> : <Spinner size={15} />}</span>
                <span className="palette-result-text">
                  <span className="thread-search-result-title">{task.label}</span>
                  <span className="thread-search-result-meta">Esc keeps it going in the background</span>
                </span>
                {clone && (
                  <button type="button" className="new-project-cancel" disabled={!clone.cancellable || clone.cancelling} onClick={() => void cancelGitOperation(cloneKey(clone.computer ?? ''))}>
                    Cancel
                  </button>
                )}
              </div>
              {clone && <div className="new-project-clone"><CloneProgress clone={clone} computer={task.clone?.name} /></div>}
            </>
          ) : remote && github?.operation ? (
            <ConnectingThere operation={github.operation} computer={computerName} onCancel={() => void cancelConnect()} />
          ) : browser && !browser.view ? (
            <div className="new-project-busy" role="status">
              <span className="new-project-row-icon">{browser.loading ? <Spinner size={15} /> : <Folder size={15} strokeWidth={2} />}</span>
              <span className="palette-result-text"><span className="thread-search-result-title">{`Folders on ${computerName}`}</span></span>
            </div>
          ) : rows.length === 0 ? (
            <div className="thread-search-empty">
              {browser ? 'No folders here' : remote ? `Paste a GitHub URL, or a folder’s full path on ${computerName}` : 'Not a GitHub repository, a folder path or a project name'}
            </div>
          ) : groups.map((group, groupIndex) => (
            <div key={group.label} className="thread-search-group" role="group" aria-label={group.label}>
              <div className="thread-search-group-label" aria-hidden="true">{group.label}</div>
              {group.rows.map((row) => {
                const index = position++
                const view = rowView(row, remote, computerName, github)
                const isActive = index === active
                const isMuted = row.kind === 'not-github' || (row.kind === 'add-path' && row.missing === true)
                return (
                  <div key={`${row.kind}-${index}`} className="new-project-row">
                    <button
                      type="button"
                      id={`${listId}-${index}`}
                      role="option"
                      tabIndex={-1}
                      aria-selected={isActive}
                      aria-disabled={isMuted || undefined}
                      className={`thread-search-result palette-result${isActive ? ' active' : ''}${isMuted ? ' new-project-row-muted' : ''}`}
                      onMouseMove={() => { if (!isActive) setActiveIndex(index) }}
                      onClick={() => void choose(row)}
                    >
                      <span className="new-project-row-icon" aria-hidden="true">{view.icon}</span>
                      <span className="palette-result-text">
                        <span className="thread-search-result-title">{view.title}</span>
                        {view.meta && <span className="thread-search-result-meta">{view.meta}</span>}
                      </span>
                      {view.end && <span className="palette-result-end"><span className="palette-result-category">{view.end}</span></span>}
                      {row.kind === 'add-path' && folders.loading && <span className="palette-result-end new-project-reading"><Spinner size={13} /></span>}
                    </button>
                    {((row.kind === 'clone' && (!row.owned || isActive)) || row.kind === 'create') && (
                      <button type="button" className="new-project-change" tabIndex={-1} onClick={() => (remote ? openBrowser(null) : void chooseParent())}>
                        {row.destination ? 'Change' : 'Choose folder'}
                      </button>
                    )}
                  </div>
                )
              })}
              {groupIndex === 0 && folders.note && <div className="new-project-note" role="status">{folders.note}</div>}
            </div>
          ))}
        </div>

        <div className="thread-search-footer">
          <span className="thread-search-hint"><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
          <span className="thread-search-hint"><kbd>↵</kbd> choose</span>
          {!task.label && rows.some((row) => row.kind === 'suggest') && <span className="thread-search-hint"><kbd>⇥</kbd> fill</span>}
          <span className="thread-search-hint"><kbd>esc</kbd> {task.label ? 'hide' : browser ? 'back' : 'close'}</span>
        </div>
      </div>
    </div>
  )
}

/** GitHub connecting on another computer: where it is, the one-time code once that computer has it, and Cancel. */
function ConnectingThere({ operation, computer, onCancel }: { operation: NonNullable<SourceControlProviderStatus['operation']>; computer: string; onCancel: () => void }) {
  // The code shows only where the Connect started; elsewhere it is a sign-in that is waiting.
  const title = operation.stopping ? 'Finishing the install, then stopping…' : operation.phase === 'code' && !operation.code ? 'Waiting for the sign-in there…' : PHASE_TEXT[operation.phase]
  return (
    <div className="new-project-connect" role="status">
      <div className="new-project-busy">
        <span className="new-project-row-icon">{operation.phase === 'code' ? <GitHub size={15} strokeWidth={2} /> : <Spinner size={15} />}</span>
        <span className="palette-result-text">
          <span className="thread-search-result-title">{title}</span>
          <span className="thread-search-result-meta">{`GitHub on ${computer}`}</span>
        </span>
        {!operation.stopping && <button type="button" className="new-project-change" onClick={onCancel}>Cancel</button>}
      </div>
      {operation.phase === 'code' && operation.code && <GitHubCode code={operation.code} url={operation.url} className="new-project-code" />}
    </div>
  )
}

function rowView(row: NewProjectRow, remote: boolean, computer: string, github: SourceControlProviderStatus | null): { icon: ReactNode; title: string; meta?: string; end?: ReactNode } {
  // A home folder reads as ~, as on the New thread picker's cards.
  const into = (destination: string | null) => (destination ? `into ${shortPath(destination)}` : 'Choose where it goes first')
  switch (row.kind) {
    case 'open-folder':
      return { icon: <FolderOpen size={15} strokeWidth={2} />, title: remote ? `Add a folder on ${computer}…` : 'Open a folder…', end: 'Browse' }
    case 'clone-hint':
      return { icon: <GitFork size={15} strokeWidth={2} />, title: 'Clone a repository…', end: 'GitHub' }
    case 'new-hint':
      return { icon: <FolderPlus size={15} strokeWidth={2} />, title: 'New empty project…', end: 'Folder + Git' }
    case 'clone':
      if (row.owned) return { icon: <GitHub size={15} strokeWidth={2} />, title: row.repository, meta: into(row.destination), ...(row.owned.private ? { end: <Lock size={13} strokeWidth={2} aria-label="Private" /> } : {}) }
      return { icon: <GitFork size={15} strokeWidth={2} />, title: `Clone ${row.repository}`, meta: into(row.destination) }
    case 'connect-github': {
      if (!remote) return { icon: <GitHub size={15} strokeWidth={2} />, title: 'Connect GitHub…', meta: 'To list your repositories', end: 'Settings' }
      const install = github?.state === 'missing' ? github.install : undefined
      const meta = !install ? 'Its one-time code shows here' : install.automatic ? `Installs GitHub CLI there: ${install.command ?? ''}` : 'Install GitHub CLI there first'
      return { icon: <GitHub size={15} strokeWidth={2} />, title: `Connect GitHub on ${computer}…`, meta }
    }
    case 'browse-use':
      return { icon: <Check size={15} strokeWidth={2} />, title: row.adding ? 'Add this folder' : 'Use this folder', meta: row.adding ? `As a project on ${computer} · ${row.path}` : row.path }
    case 'browse-open':
      return row.up ? { icon: <ArrowUp size={15} strokeWidth={2} />, title: '..', meta: row.path } : { icon: <Folder size={15} strokeWidth={2} />, title: row.name }
    case 'create':
      return { icon: <FolderPlus size={15} strokeWidth={2} />, title: `New empty project “${row.name}”`, meta: into(row.destination) }
    case 'add-path':
      return { icon: remote ? <Monitor size={15} strokeWidth={2} /> : <Laptop size={15} strokeWidth={2} />, title: `${row.missing ? 'No folder' : 'Add'} ${row.path}`, meta: remote ? `On ${computer}` : undefined }
    case 'suggest':
      return { icon: <Folder size={15} strokeWidth={2} />, title: row.name ?? row.path }
    case 'not-github':
      return { icon: <AlertTriangle size={15} strokeWidth={2} />, title: 'Only GitHub repositories can be cloned' }
    case 'existing':
      return { icon: <Folder size={15} strokeWidth={2} />, title: `Open “${row.name}”`, meta: `Already a project · ${shortPath(row.path)}` }
  }
}
