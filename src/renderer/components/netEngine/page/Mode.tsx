import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { LEVELS, type AccessRow, type AccessView, type GivenAccess, type Level, type ProjectScope } from '../../../../shared/access'
import { accessCall, LEVEL_MEANS, LEVEL_WORDS, levelWords, NO_PROJECT, rowOf, useEnds } from '../../../lib/access'
import { errorText } from '../../devices/useDaemonCall'
import { Segmented } from '../../settings/SettingsRow'
import { Checkbox } from '../../ui/Tick'
import { showToast } from '../../ui/Toast'
import { usePage, usePlace } from './pageApi'
import './access.css'

/** The mode that was picked so far. Nothing is picked beforehand. */
type Draft = Partial<GivenAccess>
type Tickable = AccessView['tickable']

/** The mode as it is given. */
const given = ({ level, projects = null }: Draft): GivenAccess | undefined => level && (level === 'read' ? { level, projects } : { level })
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
  const { at } = usePlace()
  // A device is let in to read something: with no project ticked there is no answer yet.
  const access = draft.level === 'read' && draft.projects?.length === 0 ? undefined : given(draft)
  return {
    question: (
      <div className="mode">
        <ModeChoice label={`What may it do ${at}?`} value={draft} tickable={tickable} disabled={disabled} onChange={setDraft} />
      </div>
    ),
    ...(access ? { access } : {}),
    letsIn: !!access && access.level !== 'off'
  }
}

/**
 * What a paired device may do on the computer whose page this is, shown and changed on that computer's card. A pick is
 * saved at once. Only what can't be taken back is asked about first: work it would stop, or this computer's own access there.
 */
export function DeviceMode({ row, now, fixed }: { row: AccessRow; /** What it may do now; nothing while nobody has picked. */ now: Draft; /** It can't be changed. */ fixed: boolean }) {
  const { access, place: { node }, reload, sure } = usePage()
  // The newest pick, until it is saved; and what was saved, until the page has read it again.
  const [draft, setDraft] = useState<Draft>()
  const [saved, setSaved] = useState<Draft>()
  useEffect(() => setSaved(undefined), [access])
  const held = saved ?? now
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const answer = draft && !sameMode(draft, held) ? given(draft) : undefined
  // Asked only once the save before it is through: until then, what it would stop can still change.
  const ends = useEnds(!busy && answer ? { device: row.device, ...answer } : undefined, node)
  // The page's own question covers what ends too.
  const ready = !busy && !!answer && (ends === '' || (ends !== undefined && !!row.caller))
  const at = { ...(node ? { node } : {}), device: row.device }

  const undo = async (mine: GivenAccess, back: GivenAccess) => {
    const found = rowOf(await accessCall('deviceAccess.list', node ? { node } : {}), [row.device])
    // It takes back its own change only.
    if (found && sameMode(found, mine)) {
      await accessCall('deviceAccess.set', { ...at, ...back })
      setSaved(back)
    } else showToast({ key: 'devices-change', message: `${row.name} was changed since.` })
  }
  const save = async () => {
    if (!answer) return
    setBusy(true)
    setError('')
    try {
      const asked = sure ? await sure({ device: row.device, ...answer }, ends) : {}
      if (!asked) return
      await accessCall('deviceAccess.set', { ...at, ...answer, ...asked })
      showToast({
        key: 'devices-change',
        message: `${row.name}: ${levelWords({ projects: null, ...answer }, access?.tickable ?? [])}`,
        // What had to be confirmed can't be taken back from here.
        ...(asked.confirmed ? {} : { action: { label: 'Undo', run: () => void undo(answer, given(held) ?? { level: 'off' }).catch(() => undefined).then(reload) } })
      })
      setSaved(draft)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      // What was picked meanwhile is saved next.
      setDraft((newest) => (newest === draft ? undefined : newest))
      setBusy(false)
      reload()
    }
  }
  const saveNow = useRef(save)
  saveNow.current = save
  useEffect(() => {
    if (ready) void saveNow.current()
  }, [ready])
  // Picked back to what it is: nothing is left to save, now or when another window changes it.
  const back = !busy && !!draft && !answer
  useEffect(() => {
    if (back) setDraft(undefined)
  }, [back])

  // Back to Read-only: what was ticked before is ticked again.
  const pick = (next: Draft) => setDraft(next.level === 'read' && (draft ?? held).level !== 'read' ? { ...next, projects: next.projects ?? row.ticked ?? null } : next)

  return (
    <div className="mode">
      <ModeChoice label={`${row.name}’s access`} value={draft ?? held} tickable={access?.tickable ?? []} disabled={fixed} onChange={pick} />
      {!held.level && !draft && <p className="mode-means">Off until you pick one.</p>}
      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
      {!!ends && !ready && !busy && (
        <span className="mode-actions">
          <span className="mode-ends">{ends}</span>
          <button type="button" className="settings-btn" onClick={() => setDraft(undefined)}>
            Cancel
          </button>
          <button type="button" className="settings-btn ui-btn-primary" onClick={() => void save()}>
            Save
          </button>
        </span>
      )}
    </div>
  )
}
