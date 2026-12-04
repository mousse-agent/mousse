import { useEffect, useId, useMemo, useState, type FormEvent } from 'react'
import { describePermissionMode, isPermissionMode, isStricter, PERMISSION_MODES, type PermissionMode } from '../../../shared/permissionMode'
import type { NodeId } from '../../../shared/net'
import type { ProjectSettingsChange } from '../../../shared/projectThreadDefaults'
import type { Project } from '../../../shared/types'
import { runWithToast } from '../../lib/actionToast'
import { attachCheckout } from '../../lib/attachCheckout'
import { computerComposerOptions, readComputerModels } from '../../lib/computerModels'
import { isOtherComputer, UNKNOWN_COMPUTER_NAME, useComputers } from '../../lib/computers'
import { errorText, ipcErrorLine } from '../../lib/errorText'
import { FloatingPortal } from '../../lib/floatingLayer'
import { Folder, GitHub, Monitor, Pencil, Plus, Trash2 } from '../../lib/icons'
import { useProjectModelOptions } from '../../lib/projectModelChoices'
import { groupProjects, type ProjectGroup } from '../../lib/projectGroups'
import { takePendingSettingsProject } from '../../lib/settingsNavigation'
import { PermissionModeLabel } from '../../lib/permissionModeIcon'
import { shortenPathMiddle } from '../../lib/projectTooltip'
import { projectIconMenuActions } from '../../lib/projectIconActions'
import type { QuickAction } from '../../lib/quickActions'
import { remoteReason } from '../../lib/remoteComputers'
import { sourceControlClient } from '../../lib/sourceControl'
import { useAppStore } from '../../stores/appStore'
import { useQuickActions, useQuickActionsStore } from '../../stores/quickActionsStore'
import { ProjectIcon } from '../ProjectIcon'
import { QuickActionEditor } from '../QuickActionEditor'
import { RemoteProjectDialog } from '../RemoteProjectDialog'
import { ComputerPicker } from './ComputerPicker'
import { SettingsModelPicker } from './SettingsModelPicker'
import { SettingsGroup, SettingsRow } from './SettingsRow'
import { QuickActionKindIcon } from '../sideCard/ActionsSection'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import '../../styles/settings.css'
import './projectsSettings.css'

const WORKSPACES = [
  { value: 'inherit', label: 'Inherit' },
  { value: 'checkout', label: 'Current checkout' },
  { value: 'worktree', label: 'New worktree' }
] as const

type CheckoutPicker =
  | { kind: 'change'; project: Project }
  | { kind: 'add'; node: string }

const ALL = '*'
const permissionSetting = (project: Project) => {
  const mode = project.threadDefaults?.permissionMode
  if (mode === undefined) return project.newThread?.permissionMode ? 'last-used' : 'unset'
  return mode ?? 'inherit'
}
const workspaceSetting = (project: Project) => {
  const value = project.threadDefaults?.worktreeEnabled
  if (value === undefined) return project.newThread?.worktreeEnabled === undefined ? 'unset' : 'last-used'
  return value === null ? 'inherit' : value ? 'worktree' : 'checkout'
}

function commonValue<T>(values: readonly T[]): T | undefined {
  return values.every((value) => value === values[0]) ? values[0] : undefined
}

export function ProjectsSettings() {
  const projects = useAppStore((state) => state.projects)
  const { devices } = useComputers()
  const { groups, groupOf } = useMemo(() => groupProjects(projects), [projects])
  const [projectId, setProjectId] = useState(() => takePendingSettingsProject() ?? ALL)
  const [computer, setComputer] = useState(ALL)

  useEffect(() => {
    const open = () => {
      const id = takePendingSettingsProject()
      if (id) {
        setProjectId(id)
        setComputer(ALL)
      }
    }
    window.addEventListener('mousse:settings-project', open)
    return () => window.removeEventListener('mousse:settings-project', open)
  }, [])

  const listedGroups = groups.filter((group) =>
    group.members.some((member) => !member.notShared && (computer === ALL || (member.node ?? '') === computer)))
  const selected = groups.find((group) => group.id === (groupOf.get(projectId) ?? projectId))
  const projectOptions = selected && !listedGroups.includes(selected) ? [...listedGroups, selected] : listedGroups
  const scoped = selected ? [selected] : projectId === ALL ? listedGroups : []
  // The project-settings RPC updates every checkout of a group on its own computer.
  const targets = scoped.flatMap((group) => {
    const byComputer = new Map<string, Project>()
    for (const member of group.members) {
      const node = member.node ?? ''
      if ((computer === ALL || computer === node) && !member.notShared && !byComputer.has(node)) byComputer.set(node, member)
    }
    return [...byComputer.values()]
  })
  const editable = targets.filter((target) => !target.offline)
  const selectedComputer = selected && computer !== ALL ? targets[0] : selected?.project
  const otherComputers = devices.filter(isOtherComputer)
  return (
    <section id="projects" className="settings-section project-settings">
      <div className="project-settings-scope">
        <ComputerPicker value={computer} onChange={setComputer} allComputersValue={ALL}
          computers={otherComputers.map((device) => ({
            node: device.node,
            name: device.name,
            ...(device.state === 'open' ? {} : { note: 'offline' })
          }))} />
        <span className="prov-scope project-settings-scope-project">
          <span className="prov-scope-label">{otherComputers.length ? 'in project' : 'Project'}</span>
          <Select size="small" ariaLabel="Project" value={selected?.id ?? (projectId === ALL ? ALL : undefined)} placeholder="Project unavailable" onChange={setProjectId} filterAfter={8}
            options={[{ value: ALL, label: 'All projects' }, ...projectOptions.map((group) => ({ value: group.id, label: group.project.name }))]} />
        </span>
      </div>
      <ProjectSettingsFields key={JSON.stringify([selected?.id, computer, selectedComputer?.id])}
        group={selected} project={selectedComputer} targets={editable} unavailable={targets.length - editable.length} />
    </section>
  )
}

function ProjectSettingsFields({ group, project, targets, unavailable }: {
  group?: ProjectGroup
  project?: Project
  targets: Project[]
  unavailable: number
}) {
  const members = group?.members ?? []
  const { byNode, devices } = useComputers()
  const localName = useAppStore((state) => state.appInfo?.deviceName) ?? 'This computer'
  const computerName = (node?: string) => node ? byNode[node]?.name ?? UNKNOWN_COMPUTER_NAME : localName
  const { profileId, actions } = useQuickActions()
  const [editingAction, setEditingAction] = useState<{ action: QuickAction | null }>()
  const [folder, setFolder] = useState<CheckoutPicker>()
  const [addingCheckout, setAddingCheckout] = useState(false)
  const [editingRepository, setEditingRepository] = useState<{ name?: string }>()
  const [detected, setDetected] = useState<{ id: string; names: string[] }>()
  const [nameDraft, setNameDraft] = useState(project?.name ?? '')
  const [nameChanged, setNameChanged] = useState(false)
  const [failure, setFailure] = useState('')
  const [saving, setSaving] = useState(false)
  const modelValues = targets.map((target) => target.threadDefaults?.model ??
    (target.threadDefaults?.model === undefined && target.newThread?.model ? 'last-used' : null))
  const modelMixed = new Set(modelValues.map((model) =>
    typeof model === 'object' && model ? JSON.stringify([model.llmProvider, model.model, model.effort]) : model)).size > 1
  const defaultModel = !modelMixed && typeof modelValues[0] === 'object' ? modelValues[0] : undefined
  const workspace = commonValue(targets.map(workspaceSetting)) ?? 'mixed'
  const permission = commonValue(targets.map(permissionSetting)) ?? 'mixed'
  const targetNodes = [...new Set(targets.map((target) => target.node))]
  const modelNode = targetNodes.length === 1 ? targetNodes[0] as NodeId | undefined : undefined
  const modelOptions = useProjectModelOptions(targets)
  const nameId = useId()
  const remoteNodes = JSON.stringify(targetNodes.filter(Boolean))
  const [permissionLimits, setPermissionLimits] = useState<{ nodes: string; limits: PermissionMode[] }>()
  useEffect(() => {
    const nodes = JSON.parse(remoteNodes) as NodeId[]
    let current = true
    const refresh = () => {
      void Promise.all(nodes.map(async (node) => {
        const recent = await readComputerModels(node).catch(() => undefined)
        return (recent ?? computerComposerOptions(node))?.permission?.limit ?? 'ask'
      })).then((limits) => {
        if (current) setPermissionLimits({ nodes: remoteNodes, limits })
      })
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      current = false
      window.removeEventListener('focus', refresh)
    }
  }, [remoteNodes])

  useEffect(() => {
    if (!project || project.repositories !== undefined) return
    let live = true
    void sourceControlClient.projectSource(project.id).then((source) => {
      if (live) setDetected({ id: project.id, names: source?.repository ? [source.repository] : [] })
    }, () => undefined)
    return () => { live = false }
  }, [project?.id, project?.path, project?.repositories])

  const repositories = project?.repositories ?? (detected && detected.id === project?.id ? detected.names : [])
  const allProjects = useAppStore((state) => state.projects)
  const projectActions = actions.filter((action) => !group || members.some((member) => member.id === action.projectId))
  const canEditProject = Boolean(project && !project.offline && !project.notShared)

  const save = async (update: () => Promise<unknown>) => {
    setSaving(true)
    setFailure('')
    try {
      await update()
    } catch (error) {
      const message = ipcErrorLine(error) || errorText(error)
      setFailure(message)
      throw new Error(message)
    } finally {
      setSaving(false)
    }
  }
  const updateSettings = (change: ProjectSettingsChange | ((target: Project) => ProjectSettingsChange), projects: readonly Project[] = targets) => save(async () => {
    const results = await Promise.allSettled(projects.map(async (target) =>
      window.mousse.platformRequest.request('projects.setSettings', {
        projectId: target.id,
        ...(typeof change === 'function' ? change(target) : change)
      })))
    const failures = results.flatMap((result, index) => result.status === 'rejected'
      ? [`${projects[index]!.name} · ${computerName(projects[index]!.node)}: ${ipcErrorLine(result.reason) || errorText(result.reason)}`] : [])
    if (failures.length) throw new Error(failures.join('\n'))
  })
  const applySettings = (change: ProjectSettingsChange) => void updateSettings(change).catch(() => undefined)

  const rename = () => {
    if (!project || !nameChanged) return
    setNameChanged(false)
    const name = nameDraft.trim()
    if (!name || name === project.name) return
    void save(() => window.mousse.projects.rename(project.id, name)).catch(() => setNameChanged(true))
  }

  const iconActions = project && projectIconMenuActions(project, () => {})
  const iconMode = project?.iconOff ? 'folder' : project?.iconPath ? 'custom' : 'auto'
  const pickIcon = (mode: 'auto' | 'folder' | 'custom' | 'choose') => {
    if (!project) return
    if (mode === 'choose') iconActions?.onChangeIcon?.()
    else if (mode !== 'custom') {
      void save(() => window.mousse.projects.setIcon(project.id, { mode: mode === 'folder' ? 'off' : 'auto' }))
        .catch(() => undefined)
    }
  }
  const availableComputers = [
    { node: '', name: localName, online: true },
    ...devices.filter(isOtherComputer).map((device) => ({ node: device.node, name: device.name, online: device.state === 'open' }))
  ]
  const folderNode = folder?.kind === 'change' ? folder.project.node : folder?.node
  const folderComputer = computerName(folderNode)

  return (
    <>
      {project && <SettingsGroup title="Project details">
        <SettingsRow title="Name" htmlFor={nameId} control={
          <input id={nameId} className="settings-input" value={nameChanged ? nameDraft : project.name} maxLength={512} disabled={!canEditProject || saving}
            onChange={(event) => { setNameDraft(event.target.value); setNameChanged(true) }}
            onBlur={rename}
            onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }} />
        } />
        <SettingsRow title="Icon" control={
          <Select size="small" ariaLabel="Icon" value={iconMode} onChange={pickIcon} disabled={!canEditProject || saving}
            options={[
              { value: 'auto', label: 'Automatic' },
              { value: 'folder', label: 'Folder' },
              ...(project.iconPath ? [{ value: 'custom' as const, label: 'Custom' }] : []),
              ...(iconActions?.onChangeIcon ? [{ value: 'choose' as const, label: 'Choose image…' }] : [])
            ]}
            renderValue={(option) => <span className="project-settings-icon"><ProjectIcon project={project} size={14} fallback={<Folder size={14} />} />{option?.label}</span>}
          />
        } />
      </SettingsGroup>}

      <SettingsGroup title="New threads">
        {targets.length === 0 ? <SettingsRow description="No available checkouts" /> : <>
        {unavailable > 0 && <SettingsRow description="Offline checkouts will be skipped." />}
        <SettingsRow title="Default model"
          description={modelOptions.error ? 'Could not read models for the selected scope.' :
            !modelOptions.loading && !modelOptions.providers.length && targets.length > 1 ? 'No model is available for every selected checkout.' : undefined}
          control={
          <SettingsModelPicker
            providers={modelOptions.providers}
            providerId={defaultModel?.llmProvider ?? ''}
            instanceId={defaultModel?.instanceId}
            modelId={defaultModel?.model ?? ''}
            effort={defaultModel?.effort}
            offeredBy={modelNode ? computerName(modelNode) : undefined}
            placeholder={modelMixed ? 'Mixed' : modelValues[0] === 'last-used' ? 'Last used' : 'Inherit'}
            ariaLabel="Default model"
            disabled={saving}
            clear={{ label: 'Inherit', active: !modelMixed && modelValues[0] === null, onClear: () => applySettings({ model: null }) }}
            onSelect={(providerId, pick, instanceId) => {
              void updateSettings((target) => ({ model: modelOptions.selectionFor(target.id, providerId, pick, instanceId) }))
                .catch(() => undefined)
            }}
          />
        } />
        <SettingsRow title="Default permission mode" anchor="projects-permission-mode" control={
          <Select size="small" ariaLabel="Default permission mode" disabled={saving}
            value={permission} placeholder={permission === 'unset' ? 'Inherit' : 'Mixed'}
            options={[
              { value: 'inherit', label: 'Inherit' },
              ...(permission === 'last-used' ? [{ value: 'last-used', label: 'Last used', disabled: true }] : []),
              ...PERMISSION_MODES.map((mode) => ({
                value: mode,
                label: <PermissionModeLabel mode={mode}>{describePermissionMode(mode)}</PermissionModeLabel>,
                textValue: describePermissionMode(mode),
                disabled: remoteNodes !== '[]' && (permissionLimits?.nodes !== remoteNodes ||
                  permissionLimits.limits.some((limit) => isStricter(limit, mode)))
              }))
            ]}
            onChange={(mode) => {
              if (mode === 'inherit' || isPermissionMode(mode)) applySettings({ permissionMode: mode === 'inherit' ? null : mode })
            }}
          />
        } />
        <SettingsRow title="Workspace" control={
          <Select size="small" ariaLabel="Workspace" disabled={saving} value={workspace} placeholder={workspace === 'unset' ? 'Inherit' : 'Mixed'}
            options={workspace === 'last-used' ? [{ value: 'last-used', label: 'Last used', disabled: true }, ...WORKSPACES] : WORKSPACES}
            onChange={(value) => {
              if (value !== 'last-used') applySettings({ worktreeEnabled: value === 'inherit' ? null : value === 'worktree' })
            }}
          />
        } />
        </>}
      </SettingsGroup>

      {project && <SettingsGroup title="Repositories" action={
        <button type="button" className="settings-icon-btn" aria-label="Add repository" title="Add repository"
          disabled={saving || !canEditProject} onClick={() => setEditingRepository({})}><Plus size={14} /></button>
      }>
        {repositories.length === 0 && <SettingsRow description="No repositories added" />}
        {repositories.map((repository) => <SettingsRow key={repository} title={repository} leading={<GitHub size={15} />} control={
          <button type="button" className="settings-icon-btn" aria-label={`Edit ${repository}`} title="Edit repository"
            disabled={saving || !canEditProject} onClick={() => setEditingRepository({ name: repository })}><Pencil size={14} /></button>
        } />)}
      </SettingsGroup>}

      {project && <SettingsGroup title="Checkouts" action={
        <button type="button" className="settings-btn" onClick={() => {
          if (availableComputers.length > 1) setAddingCheckout(true)
          else setFolder({ kind: 'add', node: '' })
        }}><Plus size={14} /> Add checkout</button>
      }>
        {members.map((member) => <SettingsRow key={member.id} title={computerName(member.node)}
          leading={<Monitor size={15} />} description={<code title={member.path}>{shortenPathMiddle(member.path, 54)}</code>}
          control={
            <button type="button" className="settings-btn" disabled={member.offline || member.notShared}
              aria-label={`Change folder for ${member.path}`}
              onClick={() => {
                if (member.node) setFolder({ kind: 'change', project: member })
                else void runWithToast('change the folder', () => window.mousse.projects.changeFolder(member.id, member.path))
              }}>Change folder</button>
          } />)}
      </SettingsGroup>}

      <SettingsGroup title="Quick actions" anchor="projects-quick-actions" action={
        <button type="button" className="settings-icon-btn" aria-label="Add quick action" title="Add quick action"
          disabled={Boolean(group) && !canEditProject} onClick={() => setEditingAction({ action: null })}><Plus size={14} /></button>
      }>
        {projectActions.length === 0 && <SettingsRow description="No quick actions" />}
        {projectActions.map((action) => <SettingsRow key={JSON.stringify([action.projectId, action.id])} title={action.label} leading={<QuickActionKindIcon kind={action.kind} />}
          description={!group && action.projectId ? allProjects.find((entry) => entry.id === action.projectId)?.name : <code title={action.payload}>{action.payload}</code>} control={
            <button type="button" className="settings-icon-btn" aria-label={`Edit ${action.label}`} title="Edit action"
              disabled={allProjects.some((entry) => entry.id === action.projectId && (entry.offline || entry.notShared))}
              onClick={() => setEditingAction({ action })}><Pencil size={14} /></button>
          } />)}
      </SettingsGroup>
      {failure && <p className="remote-project-error project-settings-error" role="alert">{failure}</p>}

      {editingAction && <QuickActionEditor
        action={editingAction.action}
        onSave={(input) => {
          const store = useQuickActionsStore.getState()
          const action = editingAction.action
          return action ? store.update(action.id, input, profileId, action.projectId) : store.add({ ...input, projectId: project?.id }, profileId)
        }}
        onDelete={editingAction.action ? () => useQuickActionsStore.getState().remove(editingAction.action!.id, profileId, editingAction.action!.projectId) : undefined}
        onClose={() => setEditingAction(undefined)}
      />}
      <FloatingPortal>
        {project && editingRepository && <RepositoryDialog
          name={editingRepository.name}
          onSave={(name) => updateSettings({ repositories: [...new Set([...repositories.filter((entry) => entry !== editingRepository.name), name])] }, [project])}
          onDelete={editingRepository.name ? () => updateSettings({ repositories: repositories.filter((entry) => entry !== editingRepository.name) }, [project]) : undefined}
          onClose={() => setEditingRepository(undefined)}
        />}
        {project && addingCheckout && <Modal open title="Add checkout" onClose={() => setAddingCheckout(false)} className="settings-scope">
          <SettingsGroup>
            {availableComputers.map((computer) => <SettingsRow key={computer.node} title={computer.name} leading={<Monitor size={15} />}
              control={<button type="button" className="settings-btn" disabled={!computer.online} onClick={() => {
                setAddingCheckout(false)
                setFolder({ kind: 'add', node: computer.node })
              }}>Choose folder</button>} />)}
          </SettingsGroup>
        </Modal>}
        {folder && <RemoteProjectDialog
          deviceName={folderComputer}
          title={folder.kind === 'change' ? 'Change checkout folder' : 'Add checkout'}
          submitLabel={folder.kind === 'change' ? 'Choose' : 'Add'}
          recents={[]}
          browse={(path) => sourceControlClient.browse(folderNode ?? '', path).catch((error: unknown) => {
            throw new Error(remoteReason(error, folderComputer))
          })}
          onSubmit={async (path) => {
            try {
              if (folder.kind === 'change') await window.mousse.projects.setFolder(folder.project.id, path)
              else if (project) await attachCheckout(project, folder.node, path)
            } catch (error) {
              return ipcErrorLine(error) || remoteReason(error, folderComputer)
            }
            return undefined
          }}
          onClose={() => setFolder(undefined)}
        />}
      </FloatingPortal>
    </>
  )
}

function RepositoryDialog({ name, onSave, onDelete, onClose }: {
  name?: string
  onSave: (name: string) => Promise<void>
  onDelete?: () => Promise<void>
  onClose: () => void
}) {
  const [text, setText] = useState(name ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inputId = useId()
  const repository = text.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/$/, '')

  const finish = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await action()
      onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!busy && repository) void finish(() => onSave(repository))
  }
  return (
    <Modal open title={name ? 'Edit repository' : 'Add repository'} onClose={() => { if (!busy) onClose() }} closeDisabled={busy} className="settings-scope"
      footer={<>
        {onDelete && <button type="button" className="settings-icon-btn" aria-label="Remove repository" title="Remove repository"
          disabled={busy} onClick={() => void finish(onDelete)}><Trash2 size={14} /></button>}
        <button type="submit" className="settings-btn primary" form={inputId} disabled={!repository || busy}>Save</button>
      </>}>
      <form id={inputId} onSubmit={submit}>
        <SettingsGroup>
          <SettingsRow title="GitHub repository" leading={<Folder size={15} />} htmlFor={`${inputId}-name`} control={
            <input id={`${inputId}-name`} autoFocus spellCheck={false} className="settings-input" placeholder="owner/repository"
              value={text} onChange={(event) => setText(event.target.value)} />
          } />
        </SettingsGroup>
        {error && <p className="remote-project-error" role="alert">{error}</p>}
      </form>
    </Modal>
  )
}
