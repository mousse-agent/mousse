import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Project } from '../../shared/types'
import { checkoutGroupId, checkoutLinkOf } from '../../shared/projectCheckoutLink'
import { registerProjectCheckout } from '../lib/attachCheckout'
import { projectOriginOf } from '../../shared/projectGroups'
import { Folder, GitBranch, GitHub, RefreshCw } from '../lib/icons'
import { addPlan, addTargets, cloneDestination, HERE, type AddPlan, type AddTarget, type DraftProjectPlaces } from '../lib/addToMachine'
import { computerProjectsOf, retryComputerProjects, type ComputerListsView, type ComputerProjects } from '../lib/computerProjects'
import { projectsUnread, readingProjects } from './sideCard/deviceMenu'
import type { Device } from '../lib/netDevices'
import { remoteReason } from '../lib/remoteComputers'
import { sourceControlClient, useComputerGitHub } from '../lib/sourceControl'
import { CloneFailure, cloneKey, cloneOn, useRunningClone } from '../lib/clone'
import { cancelGitOperation } from '../stores/gitOperationStore'
import { CloneError, CloneProgress } from './CloneProgress'
import { ensureQualified } from '../../shared/threadRef'
import { CloneFolderField } from './CloneFolderField'
import { GitHubCode } from './GitHubCode'
import { shortPath } from './newThreadPickerLogic'
import { Segmented } from './settings/SettingsRow'
import { Modal } from './ui/Modal'
import { Select } from './ui/Select'
import { Spinner } from './ui/Spinner'
import { showToast } from './ui/Toast'
import '../styles/settings.css'
import './addToMachine.css'

const PHASE_TEXT = { installing: 'Installing GitHub CLI…', starting: 'Starting sign-in…', code: 'Enter this code on GitHub', finishing: 'Finishing…' } as const

/**
 * Adds a project to another of the user's computers, or to this one, from the composer's computer menu: a project
 * there that is already a checkout of it, or a clone of its GitHub repository (on the branch checked out where the
 * project is, when GitHub has it) into a folder there, picked by browsing or typed, with new folders made by the clone,
 * and that computer's GitHub connected from here when it is not. The project may be this computer's or another's: its
 * repository is read on the computer that has it. `onAdded` gets the project on the computer it went to (`HERE` for
 * this one); closing changes nothing, and a clone goes on: a toast says how it ended.
 */
export function AddToMachineDialog({ project, projects, devices, places, lists, here, initialNode, notSharing, onAdded, onClose }: {
  /** The project to add, of this computer or (with `node`) of another. */
  project: Pick<Project, 'id' | 'name' | 'node' | 'path' | 'sameAs' | 'similarTo'>
  projects: readonly Project[]
  devices: readonly Device[]
  /** Which other computers already have the project (`draftProjectPlaces`). */
  places: DraftProjectPlaces
  /** The other computers' project lists (`useComputerProjects`): what is on the computer picked. */
  lists: ComputerListsView
  /** This computer's name, when it does not have the project: it is offered first. */
  here?: string
  /** The computer picked at first, while the project can be added to it (`HERE` for this one). */
  initialNode?: string
  notSharing?: ReadonlySet<string>
  onAdded: (node: string, project: Project, source?: Pick<Project, 'id' | 'path' | 'repositoryOrigin'>) => void
  onClose: () => void
}) {
  const targets = useMemo(() => addTargets(devices, places, notSharing, here), [devices, places, notSharing, here])
  // The computer picked; until one is, the first that can be picked, so one that comes online while the dialog is
  // open is picked without a click.
  const [picked, setPicked] = useState<string | null>(initialNode ?? null)
  // A clone's computer and what was chosen for it: both stay when that computer goes offline, during it or after.
  const [started, setStarted] = useState<{ node: string; plan: AddPlan } | null>(null)
  const kept = started && targets.find((entry) => entry.node === started.node)
  const node = (kept || targets.find((entry) => entry.node === picked && !entry.reason) || targets.find((target) => !target.reason))?.node ?? null
  const target = targets.find((entry) => entry.node === node)
  const name = target?.name ?? 'that computer'
  const [source, setSource] = useState<{ value?: Awaited<ReturnType<typeof sourceControlClient.projectSource>>; error?: string } | null>(null)
  const [reading, setReading] = useState(0)
  const owner = project.node ? devices.find((device) => device.node === project.node)?.name ?? 'that computer' : 'this computer'
  useEffect(() => {
    let live = true
    setSource(null)
    // Read where the project is: another computer's project (a qualified id) is read there.
    void sourceControlClient.projectSource(project.id).then(
      (value) => { if (live) setSource({ value }) },
      (failure: unknown) => { if (live) setSource({ error: remoteReason(failure, owner) }) }
    )
    return () => { live = false }
  }, [project.id, owner, reading])
  const from = projects.find((entry) => entry.id === project.id)
  const link = from ? checkoutLinkOf(from) : undefined
  const checkoutLink = checkoutGroupId(link?.id) ? link : undefined
  const [pickedRepository, setPickedRepository] = useState<string>()
  const repositories = from?.repositories
  const selectedRepository = pickedRepository && repositories?.includes(pickedRepository) ? pickedRepository : repositories?.[0]
  const repository = source?.value && selectedRepository && selectedRepository !== source.value.repository
    ? { ...source.value, repository: selectedRepository, branch: undefined }
    : source?.value
  // The projects of the computer picked: this computer's, or that computer's list once it is ready.
  const there: ComputerProjects | null = node === null ? null
    : node === HERE ? { kind: 'ready', revision: 0, live: true, projects: projects.filter((entry) => !entry.node) }
    : computerProjectsOf(lists, node)
  const plan = node !== null && repository && there?.kind === 'ready' ? addPlan({ there: there.projects, node, from: project, source: repository })
    : started && started.node === node ? started.plan : null
  const [useExisting, setUseExisting] = useState(true)
  // The clone's own folder on each computer: picked or typed there, else its projects folder and the repository's name.
  const [destinations, setDestinations] = useState<Record<string, string>>({})
  const destination = node !== null ? destinations[node] ?? (plan?.folder && plan.clone ? cloneDestination(plan.folder, plan.clone.name) : '') : ''
  const [folderProblem, setFolderProblem] = useState<string | undefined>()
  const cloning = Boolean(plan?.clone && !(plan.existing && useExisting))
  const { github, error: githubError, connect, cancel } = useComputerGitHub(cloning ? node : null, name)
  const [busy, setBusy] = useState<string | null>(null)
  const [failure, setFailure] = useState<Pick<CloneFailure, 'message' | 'output'> | null>(null)
  const setError = (message: string) => setFailure(message ? { message, output: [] } : null)
  const clone = useRunningClone(node)
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    return () => { open.current = false }
  }, [])
  const browse = useCallback((path?: string) => sourceControlClient.browse(node ?? HERE, path), [node])

  const add = async () => {
    if (node === null || !plan || busy || clone) return
    setError('')
    if (plan.existing && useExisting) {
      const existing = projects.find((entry) => entry.id === plan.existing!.id)
      if (!existing) return
      if (!from || !checkoutLink) {
        onAdded(node, existing)
        return
      }
      setBusy(`Adding checkout on ${name}…`)
      try {
        onAdded(node, await registerProjectCheckout(from, node, existing.path))
      } catch (failure) {
        if ((failure as { code?: unknown } | null)?.code === 'computer_outdated') {
          onAdded(node, existing)
          return
        }
        setError(remoteReason(failure, name))
        setBusy(null)
      }
      return
    }
    if (!plan.clone || !destination || folderProblem) return
    setBusy(`Cloning on ${name}…`)
    setStarted({ node, plan })
    try {
      const cloned = await cloneOn(node, name, {
        repository: plan.clone.repository,
        path: destination,
        ...(plan.clone.branch ? { branch: plan.clone.branch } : {}),
        ...(checkoutLink ? { checkoutLink } : {})
      })
      const checkout = node === HERE ? cloned.project : { ...cloned.project, id: ensureQualified(node, cloned.project.id), node }
      if (!open.current) {
        showToast({ title: cloned.project.name, message: node === HERE ? 'Project ready' : `Project ready on ${name}`, tone: 'success' })
        return
      }
      const repositoryOrigin = projectOriginOf(source?.value?.repositoryOrigin)
      if (repositoryOrigin) onAdded(node, checkout, { id: project.id, path: project.path, repositoryOrigin })
      else onAdded(node, checkout)
    } catch (error) {
      const failed = error instanceof CloneFailure ? error : new CloneFailure(remoteReason(error, name))
      if (!open.current) {
        if (!failed.cancelled) showToast({ title: `Could not clone ${plan.clone.repository}`, message: failed.message, tone: 'error' })
        return
      }
      setFailure(failed.cancelled ? null : failed)
      setBusy(null)
    }
  }

  const connected = github?.state === 'connected'
  const ready = Boolean(node !== null && !target?.reason && plan && !busy && !clone && ((plan.existing && useExisting) || (plan.clone && destination && !folderProblem && connected)))
  const why = node === null ? 'Pick a computer' : target?.reason ? target.reason : source?.error ? source.error
    : there?.kind === 'failed' ? projectsUnread(name, there.failure) : there && there.kind !== 'ready' ? readingProjects(name)
    : !plan ? 'Reading the project…' : plan.existing && useExisting ? undefined
    : !plan.clone ? 'It has no GitHub remote to clone' : folderProblem ?? (!connected ? `Connect GitHub on ${name} first` : undefined)

  return (
    <Modal
      open
      title={here === undefined ? `Add ${project.name} to another computer` : `Add ${project.name} to a computer`}
      // Settings' tokens and controls (spacing, rows, buttons), here and in the footer.
      className="settings-scope"
      onClose={onClose}
      closeDisabled={busy !== null && !clone}
      footer={
        clone ? (
          <button type="button" className="settings-btn" disabled={!clone.cancellable || clone.cancelling} onClick={() => void cancelGitOperation(cloneKey(clone.computer ?? HERE))}>
            Cancel clone
          </button>
        ) : (
          <button type="button" className="settings-btn primary" disabled={!ready} title={why} onClick={() => void add()}>
            {busy ? <Spinner size={13} /> : null}
            {cloning ? 'Clone' : 'Add'}
          </button>
        )
      }
    >
      <div className="add-machine">
        <div className="add-machine-project">
          {repository?.repository ? <GitHub size={15} strokeWidth={2} aria-hidden="true" /> : <Folder size={15} strokeWidth={2} aria-hidden="true" />}
          <span className="add-machine-project-name">{repository?.repository ?? project.name}</span>
          {repository?.branch && (
            <span className="add-machine-branch" title={`The branch checked out ${project.node ? `on ${owner}` : 'here'}; the clone checks it out too`}>
              <GitBranch size={13} aria-hidden="true" />
              {repository.branch}
            </span>
          )}
        </div>

        <div className="settings-group-rows add-machine-rows">
          <Row title="Computer">
            {targets.length === 0 ? <span className="add-machine-muted">Every computer has it</span> : (
              <Select
                size="small"
                ariaLabel="Computer"
                value={node === null ? undefined : pickValue(node)}
                disabled={busy !== null}
                onChange={(next) => { setStarted(null); setPicked(next === THIS_PICK ? HERE : next); setError('') }}
                options={targets.map((entry) => ({ value: pickValue(entry.node), textValue: entry.name, label: <TargetLabel target={entry} />, disabled: Boolean(entry.reason) }))}
                renderValue={(option) => (option ? <TargetLabel target={targets.find((entry) => pickValue(entry.node) === option.value)!} /> : 'Pick a computer')}
              />
            )}
          </Row>

          {node !== null && !plan && there && there.kind !== 'ready' && there.kind !== 'failed' && (
            <Row title="Projects" description={<span className="add-machine-muted"><Spinner size={12} /> {readingProjects(name)}</span>} />
          )}
          {node !== null && !plan && there?.kind === 'failed' && (
            <Row title="Projects" description={<span className="settings-status-warn" title={there.code}>{projectsUnread(name, there.failure)}</span>}>
              {there.failure === 'error' && (
                <button type="button" className="settings-icon-btn" title="Read again" aria-label="Retry" onClick={() => void retryComputerProjects(node)}>
                  <RefreshCw size={14} aria-hidden="true" />
                </button>
              )}
            </Row>
          )}

          {plan?.existing && plan.clone && (
            <Row title="From">
              <Segmented
                ariaLabel="From"
                value={useExisting ? 'existing' : 'clone'}
                onChange={(value) => setUseExisting(value === 'existing')}
                options={[
                  { value: 'existing', label: 'Its checkout there', title: plan.existing.path },
                  { value: 'clone', label: 'New clone', title: `Clone ${plan.clone.repository}` }
                ]}
              />
            </Row>
          )}
          {plan?.existing && (useExisting || !plan.clone) && (
            <Row title="Checkout" description={shortPath(plan.existing.path)} />
          )}

          {cloning && plan?.clone && (
            <>
              {repositories && repositories.length > 1 && (
                <Row title="Repository">
                  <Select size="small" ariaLabel="Repository" value={repository?.repository} disabled={busy !== null}
                    options={repositories.map((entry) => ({ value: entry, label: entry }))}
                    onChange={(value) => { setPickedRepository(value); setDestinations({}); setError('') }} />
                </Row>
              )}
              {node !== null && (
                <div className="settings-item add-machine-folder">
                  <span className="settings-item-title">Clone into</span>
                  <CloneFolderField
                    key={node}
                    computer={name}
                    destination={destination}
                    cloneName={plan.clone.name}
                    disabled={busy !== null}
                    browse={browse}
                    onChange={(next) => { setDestinations((current) => ({ ...current, [node]: next })); setError('') }}
                    onProblem={setFolderProblem}
                  />
                </div>
              )}
              <Row title="GitHub">
                <GitHubState github={github} computer={name} failed={Boolean(githubError)} />
                {github?.operation
                  ? !github.operation.stopping && <button type="button" className="settings-btn" onClick={() => void cancel()}>Cancel</button>
                  : github && !connected && (github.state !== 'missing' || github.install?.automatic) && (
                    <button type="button" className="settings-btn" title={`Connect GitHub on ${name}`} onClick={() => void connect()}>Connect</button>
                  )}
              </Row>
              {github?.operation?.phase === 'code' && github.operation.code && (
                <GitHubCode code={github.operation.code} url={github.operation.url} className="add-machine-code" />
              )}
            </>
          )}
          {node !== null && !source && (
            <Row title="Clone" description={<span className="add-machine-muted"><Spinner size={12} /> Reading the project on {owner}…</span>} />
          )}
          {source?.error && (
            <Row title="Clone" description={<span className="settings-status-warn">{source.error}</span>}>
              <button type="button" className="settings-btn" onClick={() => setReading((count) => count + 1)}>Retry</button>
            </Row>
          )}
          {plan && !plan.clone && !plan.existing && (
            <Row title="Clone" description={<span title="Clones need a GitHub remote">No GitHub remote</span>} />
          )}
        </div>

        {clone ? <CloneProgress clone={clone} computer={node === HERE ? undefined : name} />
          : busy && <p className="add-machine-status" role="status"><Spinner size={13} />{busy}</p>}
        {!clone && (failure || githubError) && <CloneError failure={failure ?? { message: githubError!, output: [] }} />}
      </div>
    </Modal>
  )
}

/** The Computer menu's value for a target: this computer has no node id, and the menu takes no empty value. */
const THIS_PICK = 'this-computer'
const pickValue = (node: string): string => (node === HERE ? THIS_PICK : node)

function Row({ title, description, children }: { title: string; description?: ReactNode; children?: ReactNode }) {
  return (
    <div className="settings-item">
      <div className="settings-item-text">
        <span className="settings-item-title">{title}</span>
        {description && <div className="settings-item-desc">{description}</div>}
      </div>
      {children && <div className="settings-item-control">{children}</div>}
    </div>
  )
}

function TargetLabel({ target }: { target: AddTarget }) {
  return (
    <span className="add-machine-target" title={target.reason}>
      <span className={`add-machine-dot${target.online ? ' online' : ''}`} aria-hidden="true" />
      {target.name}
      <span className="sr-only">{target.online ? ', online' : ', offline'}</span>
    </span>
  )
}

function GitHubState({ github, computer, failed }: { github: ReturnType<typeof useComputerGitHub>['github']; computer: string; failed: boolean }) {
  // Not read, and the read failed: why is in the error line below.
  if (!github) return failed ? <span className="settings-status-warn">Could not check</span> : <span className="add-machine-muted">Checking…</span>
  const operation = github.operation
  if (operation) {
    if (operation.stopping) return <span>Finishing the install, then stopping…</span>
    if (operation.phase === 'code' && !operation.code) return <span>Waiting for the sign-in there…</span>
    return <span>{PHASE_TEXT[operation.phase]}</span>
  }
  if (github.state === 'connected') return <span><span className="settings-status-ok">Connected</span>{github.account ? ` · ${github.account}` : ''}</span>
  if (github.state === 'missing') {
    return github.install?.automatic
      ? <span title={github.install.command}>GitHub CLI not installed; Connect installs it</span>
      : <span className="settings-status-warn" title={`Install GitHub CLI on ${computer}`}>Install GitHub CLI there first</span>
  }
  return <span className="settings-status-warn">Not connected</span>
}
