import { useState } from 'react'
import { trimFolderNames } from '../../../shared/projectThreadDefaults'
import { ipcErrorLine } from '../../lib/errorText'
import { EXTRA_TRIM_COPY } from '../../lib/storageCopy'
import { useAppStore } from '../../stores/appStore'
import { SettingsRow } from '../settings/SettingsRow'
import { Select } from '../ui/Select'

/**
 * Settings → Storage → Extra folders to trim: a project's own folder names (".venv", ".gradle") trimmed with
 * `node_modules` and build output, saved with the project. Only this computer's projects: cleanup runs where they are.
 */
export function ExtraTrimFoldersRow({ disabled }: { disabled?: boolean }) {
  const projects = useAppStore((state) => state.projects).filter((project) => !project.node && !project.offline)
  const [chosen, setChosen] = useState<string>()
  const [draft, setDraft] = useState<string>()
  const [problem, setProblem] = useState('')
  const [saving, setSaving] = useState(false)
  const project = projects.find((entry) => entry.id === chosen) ?? projects[0]
  if (!project) return null
  const saved = (project.trimFolders ?? []).join(', ')
  const pick = (id: string) => { setChosen(id); setDraft(undefined); setProblem('') }
  const save = async () => {
    if (draft === undefined) return
    const names = trimFolderNames(draft.split(','))
    if (!names) { setProblem(EXTRA_TRIM_COPY.invalid); return }
    setProblem('')
    if (names.join(', ') === saved) { setDraft(undefined); return }
    setSaving(true)
    try {
      await window.mousse.platformRequest.request('projects.setSettings', { projectId: project.id, trimFolders: names })
      setDraft(undefined)
    } catch (cause) {
      setProblem(ipcErrorLine(cause) || EXTRA_TRIM_COPY.invalid)
    } finally { setSaving(false) }
  }
  return <SettingsRow
    data-testid="storage-extra-trim"
    anchor="storage-extra-trim"
    title={EXTRA_TRIM_COPY.title}
    htmlFor="storage-extra-trim-input"
    description={problem ? <span className="storage-error" role="alert" data-testid="storage-extra-trim-problem">{problem}</span> : EXTRA_TRIM_COPY.line}
    control={<span className="storage-extra-trim">
      {projects.length > 1 && <Select size="small" ariaLabel="Project" data-testid="storage-extra-trim-project" value={project.id} disabled={disabled || saving} onChange={pick} options={projects.map((entry) => ({ value: entry.id, label: entry.name }))} />}
      <input
        id="storage-extra-trim-input"
        className="settings-input"
        data-testid="storage-extra-trim-input"
        placeholder={EXTRA_TRIM_COPY.placeholder}
        aria-invalid={problem ? true : undefined}
        value={draft ?? saved}
        disabled={disabled || saving}
        onChange={(event) => { setDraft(event.target.value); setProblem('') }}
        onBlur={() => void save()}
        onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); else if (event.key === 'Escape') { setDraft(undefined); setProblem('') } }}
      />
    </span>}
  />
}
