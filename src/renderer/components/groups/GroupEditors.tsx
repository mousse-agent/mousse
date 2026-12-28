import { useRef, useState, type ComponentProps } from 'react'
import type { BotLook } from '../../../shared/bots/personal/look'
import { Search, X } from '../../lib/icons'
import { useGroupsStore, validName, type GroupView } from '../../stores/groupsStore'
import { useGroupRead, useOffered } from '../../stores/groupPermissions'
import { BotFace } from '../bots/face/BotFace'
import { SettingsRow, Switch } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { readerWords } from './readerWords'
import { parseWireBotLook } from './groupBotLooks'

export function RosterAvatar({ name, bot = false, look }: { name: string; bot?: boolean; look?: BotLook }) {
  if (bot && look) {
    return <BotFace look={look} state="idle" size={28} view="head" still />
  }
  const hue = [...name].reduce((value, letter) => (value * 31 + letter.codePointAt(0)!) % 360, 0)
  return (
    <span
      className="group-initial"
      style={{
        backgroundColor: 'color-mix(in srgb, hsl(' + hue + ' 72% 60%) 35%, var(--surface-base))'
      }}
    >
      {[...name][0]}
    </span>
  )
}

export function SearchField({
  title,
  query,
  onQuery,
  input
}: {
  title: 'People' | 'Bots'
  query: string
  onQuery: (query: string) => void
  /** What a list that is worked from this field adds to it. */
  input?: Omit<ComponentProps<'input'>, 'ref' | 'value' | 'onChange'>
}) {
  const field = useRef<HTMLInputElement>(null)
  return (
    <div className="group-search">
      <Search size={14} />
      <input
        {...input}
        ref={field}
        aria-label={'Search ' + title}
        placeholder={'Search ' + title.toLowerCase()}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
      />
      {query && (
        <button
          className="settings-icon-btn"
          title="Clear"
          aria-label={'Clear ' + title + ' search'}
          onClick={() => {
            onQuery('')
            field.current?.focus()
          }}
        >
          <X size={14} />
        </button>
      )}
    </div>
  )
}

type Choice = { id: string; name: string; detail?: string; look?: BotLook; inactive?: boolean }

export function Picker({
  title,
  items,
  chosen,
  onChange,
  locked,
  disabled
}: {
  title: 'People' | 'Bots'
  items: Choice[]
  chosen: string[]
  onChange: (ids: string[]) => void
  locked?: string
  disabled: boolean
}) {
  const [query, setQuery] = useState('')
  const filtered = items.filter((item) =>
    item.name.toLowerCase().includes(query.trim().toLowerCase())
  )
  return (
    <section className="group-picker">
      <h4>
        {title}
        <small>
          {chosen.length} of {items.length}
        </small>
      </h4>
      {items.length > 1 && (
        <SearchField title={title} query={query} onQuery={setQuery} />
      )}
      {filtered.map(({ id, name, detail, look, inactive }) => (
        <SettingsRow
          key={id}
          className={inactive ? 'is-inactive' : undefined}
          title={name + (id === locked ? ' (you)' : '')}
          leading={<RosterAvatar name={name} bot={title === 'Bots'} look={look} />}
          description={detail}
          control={
            <Switch
              label={name}
              disabled={disabled || id === locked}
              checked={chosen.includes(id)}
              onChange={(include) =>
                onChange(include ? [...chosen, id] : chosen.filter((current) => current !== id))
              }
            />
          }
        />
      ))}
      {!filtered.length && <p>{items.length ? 'No matches' : 'None'}</p>}
    </section>
  )
}

export function ChannelEditor({ view, creating }: { view: GroupView; creating: boolean }) {
  const { group, channel } = view
  const { save, show, busy, online, error } = useGroupsStore()
  const [name, setName] = useState(creating ? '' : channel.name)
  const [people, setPeople] = useState(creating ? [group.myMemberId] : channel.memberIds)
  const [bots, setBots] = useState(creating ? [] : channel.botIds)
  const [confirm, setConfirm] = useState(false)
  const members = group.members.map((m) => ({ id: m.memberId, name: m.name, detail: m.role }))
  // Bots are only taken out of a channel: one that is in it stays until it is.
  const agents = group.bots
    .filter((b) => !creating && channel.botIds.includes(b.botId))
    .map((b) => ({
      id: b.botId,
      name: b.name,
      detail: b.inactive ? 'Inactive' : undefined,
      look: parseWireBotLook(b.look),
      inactive: !!b.inactive
    }))
  const removed = creating
    ? []
    : [
        ...members.filter((m) => channel.memberIds.includes(m.id) && !people.includes(m.id)),
        ...agents.filter((b) => channel.botIds.includes(b.id) && !bots.includes(b.id))
      ]
  const showBots = !!agents.length
  // A bot brings its owner, and a private channel its Group owner: said before anything is saved.
  const says = useOffered(group.groupId)('groups.audience')
  const { value: audience } = useGroupRead('groups.audience', says && !confirm ? {
    groupId: group.groupId,
    channelId: channel.channelId,
    proposed: { memberIds: [...people].sort(), botIds: [...bots].sort(), ...(creating ? { new: true as const } : {}) }
  } : undefined)
  const valid = validName(name, true)
  const disabled = busy || !online
  const submit = () => {
    if (removed.length && !confirm) {
      setConfirm(true)
      return
    }
    setConfirm(false)
    void save(view, { kind: creating ? 'create' : 'access', name, memberIds: people, botIds: bots })
  }
  const close = () => {
    if (!busy) show(creating ? null : 'channel')
  }
  return (
    <Modal
      open
      title={creating ? 'Create channel' : 'Manage access'}
      className="group-dialog"
      onClose={close}
      closeDisabled={busy}
      footer={
        <>
          <span role="status">
            {people.length} {people.length === 1 ? 'person' : 'people'}
            {showBots && ` · ${bots.length} ${bots.length === 1 ? 'bot' : 'bots'}`}
          </span>
          {confirm && (
            <button className="settings-btn" onClick={() => setConfirm(false)}>
              Back
            </button>
          )}
          <button className="settings-btn" disabled={disabled || !valid} onClick={submit}>
            {creating ? 'Create channel' : confirm ? 'Confirm removal' : 'Save changes'}
          </button>
        </>
      }
    >
      {confirm ? (
        <p role="alert">
          Remove {removed.map((m) => m.name).join(', ')} from #{channel.name} in {group.name}? They
          stay in the Group.
        </p>
      ) : (
        <>
          <p>
            {group.name}
            {!creating && ' / #' + channel.name}
          </p>
          <label>
            Channel name
            <input
              aria-label="Channel name"
              value={name}
              disabled={disabled}
              onChange={(e) => setName(e.target.value)}
              aria-invalid={!!name && !valid}
            />
          </label>
          {!!name && !valid && (
            <p role="alert">Choose a name other than general, up to 120 characters.</p>
          )}
          <p>
            {audience
              ? `${readerWords(audience, group.myMemberId).replace(/^you/, 'You')} will read this channel`
              : `Only selected people${showBots ? ' and bots' : ''} can see this channel`}
            . New members can read earlier messages in this channel.
          </p>
          <Picker
            title="People"
            items={members}
            chosen={people}
            onChange={setPeople}
            locked={group.myMemberId}
            disabled={disabled}
          />
          {showBots && (
            <Picker
              title="Bots"
              items={agents}
              chosen={bots}
              onChange={setBots}
              disabled={disabled}
            />
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  )
}
