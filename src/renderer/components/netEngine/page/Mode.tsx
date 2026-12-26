import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { LEVELS, type AccessRow, type AccessView, type GivenAccess, type Level, type ProjectScope } from '../../../../shared/access'
import { accessCall, LEVEL_MEANS, LEVEL_WORDS, levelWords, NO_PROJECT, rowOf, useEnds } from '../../../lib/access'
import { errorText } from '../../devices/useDaemonCall'
import { Segmented } from '../../settings/SettingsRow'
import { Checkbox } from '../../ui/Tick'
import { showToast } from '../../ui/Toast'
import { usePage } from './pageApi'
import './access.css'

/** The mode that was picked so far. Nothing is picked beforehand. */
type Draft = Partial<GivenAccess>
type Tickable = AccessView['tickable']

/** The mode once it is whole: Read-only is all projects until some are ticked, and then needs one. */
const whole = ({ level, projects = null }: Draft): GivenAccess | undefined => {
  if (level !== 'read') return level && { level }
  return projects?.length === 0 ? undefined : { level, projects }
}
const sameMode = (a: Draft, b: Draft): boolean => {
  if (a.level !== b.level || a.level !== 'read') return a.level === b.level
  const [one, two] = [a.projects ?? null, b.projects ?? null]
  return one === two || (!!one && !!two && one.length === two.length && one.every((id) => two.includes(id)))
}

/** From here a field finds a project faster than looking does. */
const FIND_FROM = 12

/** The projects a device may read. "All projects" takes the place of the list. */
function ProjectTicks({ value, tickable, disabled, onChange }: { value: ProjectScope; tickable: Tickable; disabled?: boolean; onChange: (projects: ProjectScope) => void }) {
  const [find, setFind] = useState('')
  const wanted = find.trim().toLowerCase()
  const ticked = value ?? []
  // Of many, the ones that were ticked when it opened come first. A tick moves nothing.
  const [first] = useState(() => new Set(tickable.length > FIND_FROM ? ticked : []))
  const lines = useMemo<Array<{ id: string | null; name: string }>>(
    () => [...tickable, { id: null, name: NO_PROJECT }].sort((a, b) => Number(first.has(b.id)) - Number(first.has(a.id))),
    [tickable, first]
  )
  const shown = wanted ? lines.filter(({ name }) => name.toLowerCase().includes(wanted)) : lines
  return (
    <div className="mode-projects" role="group" aria-label="Projects">
      <div className="mode-projects-head">
        <label className="mode-tick">
          <Checkbox checked={value === null} disabled={disabled} onChange={(event) => onChange(event.target.checked ? null : [])} />
          <span>All projects</span>
        </label>
        {value !== null && lines.length > FIND_FROM && (
          <input className="settings-input mode-find" type="search" placeholder="Find" aria-label="Find a project" value={find} onChange={(event) => setFind(event.target.value)} />
        )}
      </div>
      {value !== null && (
        <div className="mode-ticks">
          {shown.map(({ id, name }) => (
            <label key={id ?? ''} className="mode-tick" title={id === null ? 'Threads in no project' : name}>
              <Checkbox
                checked={ticked.includes(id)}
                disabled={disabled}
                onChange={(event) => onChange(event.target.checked ? [...ticked, id] : ticked.filter((other) => other !== id))}
              />
              <span>{name}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

const OPTIONS = LEVELS.map((value) => ({ value, label: LEVEL_WORDS[value], title: LEVEL_MEANS[value] }))

/** Off, Read-only with its projects, or Full. */
function ModeChoice({ label, value, tickable, disabled, onChange }: { label: string; value: Draft; tickable: Tickable; disabled?: boolean; onChange: (value: Draft) => void }) {
  return (
    <>
      <div className="mode-line">
        <span title={label}>{label}</span>
        <Segmented<Level | ''> ariaLabel={label} value={value.level ?? ''} options={OPTIONS} disabled={disabled} onChange={(level) => level && onChange({ ...value, level })} />
      </div>
      {value.level === 'read' && (
        <ProjectTicks value={value.projects ?? null} tickable={tickable} disabled={disabled} onChange={(projects) => onChange({ ...value, projects })} />
      )}
    </>
  )
}

/** The one question wherever a device is let in: what it shows, the mode once one is picked, and whether that lets the device use this computer. */
export function useMode(tickable: Tickable = [], disabled?: boolean): { question: ReactNode; access?: GivenAccess; letsIn: boolean } {
  const [draft, setDraft] = useState<Draft>({})
  const access = whole(draft)
  return {
    question: (
      <div className="mode">
        <ModeChoice label="What may it do here?" value={draft} tickable={tickable} disabled={disabled} onChange={setDraft} />
        {draft.level && draft.level !== 'read' && <p className="mode-means">{LEVEL_MEANS[draft.level]}</p>}
      </div>
    ),
    ...(access ? { access } : {}),
    letsIn: !!access && access.level !== 'off'
  }
}

/** What a paired device may do on the computer whose page this is, shown and changed on that computer's card. */
export function DeviceMode({ row, now, fixed }: { row: AccessRow; /** What it may do now; nothing while nobody has picked. */ now: Draft; /** It can't be changed. */ fixed: boolean }) {
  const { access, place: { node }, reload, sure } = usePage()
  const [draft, setDraft] = useState<Draft>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const answer = draft && !sameMode(draft, now) ? whole(draft) : undefined
  const ends = useEnds(answer && { device: row.device, ...answer }, node)
  // Off, with nothing it would end: there is nothing to say first.
  const plain = answer?.level === 'off' && ends === ''
  const at = { ...(node ? { node } : {}), device: row.device }

  const undo = async (back: GivenAccess) => {
    const found = rowOf(await accessCall('deviceAccess.list', node ? { node } : {}), [row.device])
    // It takes back its own change only.
    if (found && sameMode(found, answer!)) await accessCall('deviceAccess.set', { ...at, ...back })
    else showToast({ key: 'devices-change', message: `${row.name} was changed since.` })
  }
  const save = async () => {
    if (!answer) return
    const asked = sure ? await sure({ device: row.device, ...answer }) : {}
    if (!asked) return setDraft(undefined)
    setBusy(true)
    setError('')
    try {
      await accessCall('deviceAccess.set', { ...at, ...answer, ...asked })
      showToast({
        key: 'devices-change',
        message: `${row.name}: ${levelWords({ projects: null, ...answer }, access?.tickable ?? [])}`,
        // What had to be confirmed can't be taken back from here.
        ...(asked.confirmed ? {} : { action: { label: 'Undo', run: () => void undo(whole(now) ?? { level: 'off' }).catch(() => undefined).then(reload) } })
      })
      setDraft(undefined)
    } catch (cause) {
      setError(errorText(cause))
      if (plain) setDraft(undefined)
    } finally {
      setBusy(false)
      reload()
    }
  }
  const saveNow = useRef(save)
  saveNow.current = save
  useEffect(() => {
    if (plain) void saveNow.current()
  }, [plain])

  return (
    <div className="mode">
      <ModeChoice label={`${row.name}’s access`} value={draft ?? now} tickable={access?.tickable ?? []} disabled={fixed || busy} onChange={setDraft} />
      {!now.level && !draft && <p className="mode-means">Off until you pick one.</p>}
      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
      {draft && !plain && !sameMode(draft, now) && (
        <span className="mode-actions">
          {ends && <span className="mode-ends">{ends}</span>}
          <button type="button" className="settings-btn" disabled={busy} onClick={() => setDraft(undefined)}>
            Cancel
          </button>
          <button type="button" className="settings-btn ui-btn-primary" disabled={busy || !answer || ends === undefined} onClick={() => void save()}>
            Save
          </button>
        </span>
      )}
    </div>
  )
}
