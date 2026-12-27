import { useId, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { Check, Plus, X } from '../../lib/icons'
import type { GroupView } from '../../stores/groupsStore'
import { Segmented } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { RosterAvatar, SearchField } from './GroupEditors'
import { sameNames } from './sameNames'
import { ALLOWED_MAX } from './useGroupResponders'

type Person = { id: string; name: string; mark?: string }
const called = ({ name, mark }: Person) => (mark ? `${name}, ID ${mark}` : name)

/** Who can ask a bot: its owner and the people they add, or everyone in its channel, now and later. */
export function GroupResponderPeople({
  view: { group, channel },
  allowed,
  onAllowed,
  everyone,
  onEveryone,
  disabled
}: {
  view: GroupView
  /** Member IDs, the owner's among them. Kept while everyone can ask, so going back shows the list again. */
  allowed: string[]
  onAllowed: (ids: string[]) => void
  everyone: boolean
  onEveryone: (everyone: boolean) => void
  disabled: boolean
}) {
  const [adding, setAdding] = useState(false)
  const label = useId()
  const add = useRef<HTMLButtonElement>(null)
  const members = group.members.filter((m) => channel.memberIds.includes(m.memberId))
  const marks = sameNames(members.map((m) => ({ id: m.memberId, name: m.name })))
  const others = members
    .filter((m) => m.memberId !== group.myMemberId)
    .map((m): Person => ({ id: m.memberId, name: m.name, mark: marks.get(m.memberId) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.id.localeCompare(b.id))
  const added = others.filter((person) => allowed.includes(person.id))

  function remove(event: MouseEvent<HTMLButtonElement>, id: string) {
    // The button goes with its row: the keyboard goes on from the next one.
    const row = event.currentTarget.closest('li')!
    const next = (row.nextElementSibling ?? row.previousElementSibling)?.querySelector('button')
    ;(next ?? add.current)?.focus()
    onAllowed(allowed.filter((one) => one !== id))
  }

  return (
    <section className="group-responder-field group-responder-people" aria-labelledby={label}>
      <span id={label}>Who can ask it</span>
      <Segmented
        ariaLabelledBy={label}
        disabled={disabled}
        value={everyone ? 'everyone' : 'added'}
        onChange={(value) => onEveryone(value === 'everyone')}
        options={[
          { value: 'added', label: 'People you add' },
          { value: 'everyone', label: 'Everyone', title: 'Everyone in #' + channel.name }
        ]}
      />
      {everyone ? (
        <p>
          <strong>Everyone in {channel.isGeneral ? group.name : '#' + channel.name}</strong> can use your model, and so
          can anyone who joins later.
        </p>
      ) : (
        <>
          <div className="group-responder-add">
            <p>{others.length ? 'You always have access.' : 'You always have access. Nobody else is in this channel yet.'}</p>
            <button
              ref={add}
              type="button"
              className="settings-btn"
              disabled={disabled || !others.length}
              onClick={() => setAdding(true)}
            >
              <Plus size={14} aria-hidden="true" />
              Add people
            </button>
          </div>
          {!!added.length && (
            <ul aria-label="People you added">
              {added.map((person) => (
                <li key={person.id}>
                  <RosterAvatar name={person.name} />
                  <span className="group-responder-name">{person.name}</span>
                  {person.mark && <small>ID {person.mark}</small>}
                  <button
                    type="button"
                    className="settings-icon-btn"
                    title="Remove"
                    aria-label={'Remove ' + called(person)}
                    disabled={disabled}
                    onClick={(event) => remove(event, person.id)}
                  >
                    <X size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {adding && !everyone && !disabled && (
        <AddPeople people={others} allowed={allowed} onAllowed={onAllowed} onClose={() => setAdding(false)} />
      )}
    </section>
  )
}

/** Search and tick, over the form. Each tick counts at once, so closing it any way keeps them. */
function AddPeople({
  people,
  allowed,
  onAllowed,
  onClose
}: {
  people: Person[]
  allowed: string[]
  onAllowed: (ids: string[]) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState<string>()
  const list = useId()
  const optionId = (id: string) => list + id
  const wanted = query.trim().toLowerCase()
  const shown = people.filter((person) => person.name.toLowerCase().includes(wanted))
  const at = Math.max(0, shown.findIndex((person) => person.id === active))
  const current = shown[at]
  const count = people.filter((person) => allowed.includes(person.id)).length
  // The owner is one of them.
  const full = count + 1 >= ALLOWED_MAX

  function toggle(id: string) {
    setActive(id)
    if (allowed.includes(id)) onAllowed(allowed.filter((one) => one !== id))
    else if (!full) onAllowed([...allowed, id])
  }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !current) return
    if (event.key === 'Enter') toggle(current.id)
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const next = shown[(at + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length]
      setActive(next.id)
      document.getElementById(optionId(next.id))?.scrollIntoView?.({ block: 'nearest' })
    } else return
    event.preventDefault()
  }

  return createPortal(
    <Modal
      open
      title="Add people"
      className="group-dialog group-add-people settings-scope"
      onClose={onClose}
      footer={
        <>
          <span role="status">{full ? `That’s the limit: ${ALLOWED_MAX} people with you.` : count ? count + ' added' : ''}</span>
          <button type="button" className="settings-btn ui-btn-primary" onClick={onClose}>
            Done
          </button>
        </>
      }
    >
      <SearchField
        title="People"
        query={query}
        onQuery={(next) => {
          setQuery(next)
          setActive(undefined)
        }}
        input={{
          role: 'combobox',
          'aria-expanded': true,
          'aria-autocomplete': 'list',
          'aria-controls': list,
          'aria-activedescendant': current && optionId(current.id),
          onKeyDown
        }}
      />
      <div
        id={list}
        role="listbox"
        aria-label="People in this channel"
        aria-multiselectable="true"
        className="group-add-people-list"
        // As tall as with everyone in it, so searching does not move the popup.
        style={{ '--people': people.length } as CSSProperties}
        // Typing goes on after a click.
        onMouseDown={(event) => event.preventDefault()}
      >
        {shown.map((person) => {
          const selected = allowed.includes(person.id)
          const disabled = full && !selected
          return (
            <div
              key={person.id}
              id={optionId(person.id)}
              role="option"
              aria-label={called(person)}
              aria-selected={selected}
              aria-disabled={disabled || undefined}
              className={`ui-select-option${person === current ? ' active' : ''}${selected ? ' selected' : ''}${disabled ? ' disabled' : ''}`}
              onMouseMove={() => setActive(person.id)}
              onClick={() => toggle(person.id)}
            >
              <RosterAvatar name={person.name} />
              <span className="group-responder-name">{person.name}</span>
              {person.mark && <small>ID {person.mark}</small>}
              <span className="ui-select-check">{selected && <Check size={14} />}</span>
            </div>
          )
        })}
        {!shown.length && <p>No matches</p>}
      </div>
    </Modal>,
    document.body
  )
}
