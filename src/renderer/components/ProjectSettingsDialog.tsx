import { useEffect, useId, useState, type FormEvent } from 'react'
import type { NodeId } from '../../shared/net'
import type { ProjectSettingsChange } from '../../shared/projectThreadDefaults'
import type { Project } from '../../shared/types'
import { runWithToast } from '../lib/actionToast'
import { useComputerComposerOptions } from '../lib/computerModels'
import { isOtherComputer, UNKNOWN_COMPUTER_NAME, useComputers } from '../lib/computers'
import { errorText, ipcErrorLine } from '../lib/errorText'
import { FloatingPortal } from '../lib/floatingLayer'
import { Folder, GitHub, Monitor, Pencil, Plus, Trash2 } from '../lib/icons'
import { pickerProviders, projectScope, useProviderSnapshots } from '../lib/providerSnapshots'
import type { ProjectGroup } from '../lib/projectGroups'
import { shortenPathMiddle } from '../lib/projectTooltip'
import { projectIconMenuActions } from '../lib/projectIconActions'
import type { QuickAction } from '../lib/quickActions'
import { remoteReason } from '../lib/remoteComputers'
import { sourceControlClient } from '../lib/sourceControl'
import { useAppStore } from '../stores/appStore'
import { useQuickActions, useQuickActionsStore } from '../stores/quickActionsStore'
import { ProjectIcon } from './ProjectIcon'
import { QuickActionEditor } from './QuickActionEditor'
import { RemoteProjectDialog } from './RemoteProjectDialog'
import { SettingsModelPicker } from './settings/SettingsModelPicker'
import { SettingsGroup, SettingsRow } from './settings/SettingsRow'
import { QuickActionKindIcon } from './sideCard/ActionsSection'
import { Modal } from './ui/Modal'
import { Select } from './ui/Select'
import '../styles/settings.css'
import './projectSettingsDialog.css'

const WORKSPACES = [
  { value: 'inherit', label: 'Inherit' },
  { value: 'checkout', label: 'Current checkout' },
  { value: 'worktree', label: 'New worktree' }
] as const

type CheckoutPicker =
  | { kind: 'change'; project: Project }
  | { kind: 'add'; node: string }

export function ProjectSettingsDialog({ group, onAddCheckout, onClose }: {
  group: ProjectGroup
  onAddCheckout: (source: Project, node: string, path: string) => Promise<void>
  onClose: () => void
}) {
  const { project, members } = group
  const { byNode, devices } = useComputers()
  const localName = useAppStore((state) => state.appInfo?.deviceName) ?? 'This computer'
  const computerName = (node?: string) => node ? byNode[node]?.name ?? UNKNOWN_COMPUTER_NAME : localName
  const { profileId, actions } = useQuickActions()
  const [editingAction, setEditingAction] = useState<{ action: QuickAction | null }>()
  const [folder, setFolder] = useState<CheckoutPicker>()
  const [addingCheckout, setAddingCheckout] = useState(false)
  const [editingRepository, setEditingRepository] = useState<{ name?: string }>()
  const [detected, setDetected] = useState<{ id: string; names: string[] }>()
  const [nameDraft, setNameDraft] = useState(project.name)
  const [nameChanged, setNameChanged] = useState(false)
  const [failure, setFailure] = useState('')
  const [saving, setSaving] = useState(false)
  const defaultModel = project.threadDefaults?.model
  const workspace = project.threadDefaults?.worktreeEnabled
  const { snapshots } = useProviderSnapshots(projectScope(project.node ? undefined : project.id))
  const remote = useComputerComposerOptions(project.node as NodeId | undefined)
  const providers = project.node ? pickerProviders(undefined, remote.providers) : pickerProviders(snapshots, [])
  const nameId = useId()

  useEffect(() => {
    if (project.repositories !== undefined) return
    let live = true
    void sourceControlClient.projectSource(project.id).then((source) => {
      if (live) setDetected({ id: project.id, names: source?.repository ? [source.repository] : [] })
    }, () => undefined)
    return () => { live = false }
  }, [project.id, project.path, project.repositories])

  const repositories = project.repositories ?? (detected?.id === project.id ? detected.names : [])
  const projectActions = actions.filter((action) => action.projectId && members.some((member) => member.id === action.projectId))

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
  const updateSettings = (change: ProjectSettingsChange) => save(() =>
    window.mousse.platformRequest.request('projects.setSettings', { projectId: project.id, ...change }))
  const applySettings = (change: ProjectSettingsChange) => void updateSettings(change).catch(() => undefined)

  const rename = () => {
    if (!nameChanged) return
    setNameChanged(false)
    const name = nameDraft.trim()
    if (!name || name === project.name) return
    void save(() => window.mousse.projects.rename(project.id, name)).catch(() => setNameChanged(true))
  }

  const iconActions = projectIconMenuActions(project, () => {})
  const iconMode = project.iconOff ? 'folder' : project.iconPath ? 'custom' : 'auto'
  const pickIcon = (mode: 'auto' | 'folder' | 'custom' | 'choose') => {
    if (mode === 'choose') iconActions.onChangeIcon?.()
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
    <Modal className="settings-scope project-settings" title="Project settings" open onClose={onClose}>
      <SettingsGroup>
        <SettingsRow title="Name" htmlFor={nameId} control={
          <input id={nameId} className="settings-input" value={nameChanged ? nameDraft : project.name} maxLength={512}
            onChange={(event) => { setNameDraft(event.target.value); setNameChanged(true) }}
            onBlur={rename}
            onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }} />
        } />
        <SettingsRow title="Icon" control={
          <Select size="small" ariaLabel="Icon" value={iconMode} onChange={pickIcon} disabled={saving}
            options={[
              { value: 'auto', label: 'Automatic' },
              { value: 'folder', label: 'Folder' },
              ...(project.iconPath ? [{ value: 'custom' as const, label: 'Custom' }] : []),
              ...(iconActions.onChangeIcon ? [{ value: 'choose' as const, label: 'Choose image…' }] : [])
            ]}
            renderValue={(option) => <span className="project-settings-icon"><ProjectIcon project={project} size={14} fallback={<Folder size={14} />} />{option?.label}</span>}
          />
        } />
      </SettingsGroup>

      <SettingsGroup title="New threads">
        <SettingsRow title="Default model" control={
          <SettingsModelPicker
            providers={providers}
            providerId={defaultModel?.llmProvider ?? ''}
            instanceId={defaultModel?.instanceId}
            modelId={defaultModel?.model ?? ''}
            effort={defaultModel?.effort}
            offeredBy={project.node ? computerName(project.node) : undefined}
            placeholder={defaultModel === undefined && project.newThread?.model ? 'Last used' : 'Inherit'}
            ariaLabel="Default model"
            disabled={saving}
            clear={{ label: 'Inherit', active: defaultModel === null, onClear: () => applySettings({ model: null }) }}
            onSelect={(llmProvider, pick, instanceId) => applySettings({ model: { llmProvider, ...pick, ...(instanceId ? { instanceId } : {}) } })}
          />
        } />
        <SettingsRow title="Workspace" control={
          <Select size="small" ariaLabel="Workspace" disabled={saving}
            value={workspace === undefined && project.newThread?.worktreeEnabled !== undefined
              ? 'last-used' : workspace == null ? 'inherit' : workspace ? 'worktree' : 'checkout'}
            options={workspace === undefined && project.newThread?.worktreeEnabled !== undefined
              ? [{ value: 'last-used', label: 'Last used', disabled: true }, ...WORKSPACES]
              : WORKSPACES}
            onChange={(value) => {
              if (value !== 'last-used') applySettings({ worktreeEnabled: value === 'inherit' ? null : value === 'worktree' })
            }}
          />
        } />
      </SettingsGroup>

      <SettingsGroup title="Repositories" action={
        <button type="button" className="settings-icon-btn" aria-label="Add repository" title="Add repository"
          disabled={saving} onClick={() => setEditingRepository({})}><Plus size={14} /></button>
      }>
        {repositories.length === 0 && <SettingsRow description="No repositories added" />}
        {repositories.map((repository) => <SettingsRow key={repository} title={repository} leading={<GitHub size={15} />} control={
          <button type="button" className="settings-icon-btn" aria-label={`Edit ${repository}`} title="Edit repository"
            disabled={saving} onClick={() => setEditingRepository({ name: repository })}><Pencil size={14} /></button>
        } />)}
      </SettingsGroup>

      <SettingsGroup title="Checkouts" action={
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
      </SettingsGroup>

      <SettingsGroup title="Quick actions" action={
        <button type="button" className="settings-icon-btn" aria-label="Add quick action" title="Add quick action"
          onClick={() => setEditingAction({ action: null })}><Plus size={14} /></button>
      }>
        {projectActions.length === 0 && <SettingsRow description="No project actions" />}
        {projectActions.map((action) => <SettingsRow key={action.id} title={action.label} leading={<QuickActionKindIcon kind={action.kind} />}
          description={<code title={action.payload}>{action.payload}</code>} control={
            <button type="button" className="settings-icon-btn" aria-label={`Edit ${action.label}`} title="Edit action"
              onClick={() => setEditingAction({ action })}><Pencil size={14} /></button>
          } />)}
      </SettingsGroup>
      {failure && <p className="remote-project-error" role="alert">{failure}</p>}

      {editingAction && <QuickActionEditor
        action={editingAction.action}
        onSave={(input) => {
          const store = useQuickActionsStore.getState()
          if (editingAction.action) store.update(editingAction.action.id, input, profileId)
          else store.add({ ...input, projectId: project.id }, profileId)
        }}
        onDelete={editingAction.action ? () => useQuickActionsStore.getState().remove(editingAction.action!.id, profileId) : undefined}
        onClose={() => setEditingAction(undefined)}
      />}
      <FloatingPortal>
        {editingRepository && <RepositoryDialog
          name={editingRepository.name}
          onSave={(name) => updateSettings({ repositories: [...new Set([...repositories.filter((entry) => entry !== editingRepository.name), name])] })}
          onDelete={editingRepository.name ? () => updateSettings({ repositories: repositories.filter((entry) => entry !== editingRepository.name) }) : undefined}
          onClose={() => setEditingRepository(undefined)}
        />}
        {addingCheckout && <Modal open title="Add checkout" onClose={() => setAddingCheckout(false)} className="settings-scope">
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
              else await onAddCheckout(project, folder.node, path)
            } catch (error) {
              return ipcErrorLine(error) || remoteReason(error, folderComputer)
            }
            return undefined
          }}
          onClose={() => setFolder(undefined)}
        />}
      </FloatingPortal>
    </Modal>
  )
}

export function CheckoutPickerDialog({ checkouts, onPick, onClose }: {
  checkouts: readonly Project[]
  onPick: (id: string) => void
  onClose: () => void
}) {
  const { byNode } = useComputers()
  const localName = useAppStore((state) => state.appInfo?.deviceName) ?? 'This computer'
  return (
    <Modal open className="settings-scope project-settings" title="Choose checkout" onClose={onClose}>
      <SettingsGroup>
        {checkouts.map((checkout) => <SettingsRow key={checkout.id}
          title={checkout.node ? byNode[checkout.node]?.name ?? UNKNOWN_COMPUTER_NAME : localName}
          description={<code title={checkout.path}>{shortenPathMiddle(checkout.path, 54)}</code>}
          leading={<Monitor size={15} />}
          control={<button type="button" className="settings-btn" disabled={checkout.offline || checkout.notShared}
            aria-label={`Start thread in ${checkout.path}`} onClick={() => onPick(checkout.id)}>Start thread</button>} />)}
      </SettingsGroup>
    </Modal>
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
    <Modal open title={name ? 'Edit repository' : 'Add repository'} onClose={onClose} closeDisabled={busy} className="settings-scope"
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
