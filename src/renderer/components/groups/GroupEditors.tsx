import { useState } from 'react'
import type { BotLook } from '../../../shared/bots/personal/look'
import { Search, X } from '../../lib/icons'
import {
  canRemove,
  removableBots,
  type Removal,
  normalizeName,
  offers,
  useGroupsStore,
  validName,
  type GroupView
} from '../../stores/groupsStore'
import { BotFace } from '../bots/face/BotFace'
import { SettingsRow, Switch } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { parseWireBotLook } from './groupBotLooks'
import { useGroupBotStatus } from './groupBotPresence'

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

type Choice = { id: string; name: string; detail?: string; look?: BotLook; inactive?: boolean }

function Picker({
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
        <div className="group-search">
          <Search size={14} />
          <input
            aria-label={'Search ' + title}
            placeholder={'Search ' + title.toLowerCase()}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              className="settings-icon-btn"
              title="Clear"
              aria-label={'Clear ' + title + ' search'}
              onClick={() => setQuery('')}
            >
              <X size={14} />
            </button>
          )}
        </div>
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

export function ChannelEditor({
  view,
  creating,
  botLooks
}: {
  view: GroupView
  creating: boolean
  botLooks?: ReadonlyMap<string, BotLook>
}) {
  const { group, channel } = view
  const { save, show, busy, online, error, edits, botOps, memberBots } = useGroupsStore()
  // A connection that cannot add bots to the Group only takes them out of a channel.
  const addsBots = !edits || botOps || !!memberBots?.canRegisterFor
  const groupBotStatus = useGroupBotStatus()
  const [name, setName] = useState(creating ? '' : channel.name)
  const [people, setPeople] = useState(creating ? [group.myMemberId] : channel.memberIds)
  const [bots, setBots] = useState(creating ? [] : channel.botIds)
  const [confirm, setConfirm] = useState(false)
  const members = group.members.map((m) => ({ id: m.memberId, name: m.name, detail: m.role }))
  const agents = group.bots
    .filter((b) => (addsBots && !b.inactive) || (!creating && channel.botIds.includes(b.botId)))
    .map((b) => ({
      id: b.botId,
      name: b.name,
      detail: groupBotStatus(b),
      look: botLooks?.get(b.botId) ?? parseWireBotLook(b.look),
      inactive: !!b.inactive
    }))
  const removed = creating
    ? []
    : [
        ...members.filter((m) => channel.memberIds.includes(m.id) && !people.includes(m.id)),
        ...agents.filter((b) => channel.botIds.includes(b.id) && !bots.includes(b.id))
      ]
  const showBots = addsBots || !!agents.length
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
            Only selected people{showBots && ' and bots'} can see this channel. New members can read earlier
            messages in this channel.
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
          {!!agents.length && (
            <p>
              Each selected bot’s runner can process channel messages. Its owner does not get
              access.
            </p>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  )
}

export function ManageGroup({
  view,
  botLooks
}: {
  view: GroupView
  botLooks?: ReadonlyMap<string, BotLook>
}) {
  const { group } = view
  const state = useGroupsStore()
  const { busy, online, show, save, error } = state
  const groupBotStatus = useGroupBotStatus()
  // Each section only where the connection offers its write (Rule 7).
  const canRename = offers(state, 'groups.rename', group.groupId)
  const canRetain = offers(state, 'groups.policy.set', group.groupId)
  const canModerate = offers(state, 'groups.moderate', group.groupId)
  const bots = offers(state, 'groups.bots', group.groupId) ? removableBots(group, state.botOps) : []
  const [name, setName] = useState(group.name)
  const [days, setDays] = useState(String(group.retentionDays))
  const [confirm, setConfirm] = useState(false)
  const [removal, setRemoval] = useState<Removal | null>(null)
  const person =
    removal?.kind === 'member.remove'
      ? group.members.find((m) => m.memberId === removal.memberId)
      : undefined
  const bot =
    removal?.kind === 'bot.remove' ? group.bots.find((b) => b.botId === removal.botId) : undefined
  const affected = group.bots.filter((b) => b.ownerMemberId === person?.memberId)
  const rename = normalizeName(name) !== group.name
  const trimmedDays = days.trim()
  const parsedDays = /^\d+$/.test(trimmedDays) ? Number(trimmedDays) : NaN
  const retentionValid = Number.isSafeInteger(parsedDays) && parsedDays >= 0 && parsedDays <= 36500
  const policy = !retentionValid || parsedDays !== group.retentionDays
  const disabled = busy || !online
  const admin = group.role !== 'member'
  const changesPending = rename || policy || disabled
  if (removal)
    return (
      <Modal
        open
        title="Remove from Group"
        className="group-dialog"
        closeDisabled={busy}
        onClose={() => {
          if (!busy) setRemoval(null)
        }}
        footer={
          <button
            className="settings-btn"
            disabled={disabled}
            onClick={() => void save(view, removal)}
          >
            Remove from Group
          </button>
        }
      >
        <p role="alert">
          Remove {person?.name ?? bot?.name} from {group.name} and all its channels?
        </p>
        {!!affected.length && <p>This also disables {affected.map((b) => b.name).join(', ')}.</p>}
        {error && <p role="alert">{error}</p>}
      </Modal>
    )
  const submit = () => {
    if (rename) void save(view, { kind: 'rename', name })
    else if (!confirm) setConfirm(true)
    else void save(view, { kind: 'retention', retentionDays: parsedDays })
  }
  return (
    <Modal
      open
      title={admin ? 'Manage Group' : 'Manage your bots'}
      className="group-dialog"
      onClose={() => {
        if (!busy) show('group')
      }}
      closeDisabled={busy}
      footer={
        (rename || policy) && (
          <button
            className="settings-btn"
            disabled={disabled || (!rename && !policy) || !validName(name, false) || (policy && !retentionValid)}
            onClick={submit}
          >
            {rename ? 'Rename Group' : confirm ? 'Confirm retention' : 'Change retention'}
          </button>
        )
      }
    >
      {admin && canRename && (
        <label>
          Group name
          <input
            aria-label="Group name"
            disabled={disabled || policy}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      )}
      {admin && canRetain && (
        <>
          <label>
            Keep messages for (days)
            <input
              aria-label="Retention days"
              type="number"
              min="0"
              max="36500"
              disabled={disabled || rename}
              value={days}
              onChange={(e) => {
                setDays(e.target.value)
                setConfirm(false)
              }}
            />
          </label>
          <p>0 keeps messages forever.</p>
        </>
      )}
      {!rename && !policy && (
        <>
          {admin && canModerate && (
            <section className="group-picker">
              <h4>People · {group.members.length}</h4>
              {group.members.map((m) => (
                <SettingsRow
                  key={m.memberId}
                  title={m.name + (m.memberId === group.myMemberId ? ' (you)' : '')}
                  leading={<RosterAvatar name={m.name} />}
                  description={m.role}
                  control={
                    <Switch
                      label={m.name}
                      checked
                      disabled={changesPending || !canRemove(group, m)}
                      onChange={() => setRemoval({ kind: 'member.remove', memberId: m.memberId })}
                    />
                  }
                />
              ))}
            </section>
          )}
          {!!bots.length && (
            <section className="group-picker">
              <h4>Bots · {bots.length}</h4>
              {bots.map((b) => (
                <SettingsRow
                  key={b.botId}
                  className={b.inactive ? 'is-inactive' : undefined}
                  title={b.name}
                  leading={<RosterAvatar name={b.name} bot look={botLooks?.get(b.botId) ?? parseWireBotLook(b.look)} />}
                  description={groupBotStatus(b)}
                  control={
                    <Switch
                      label={b.name}
                      checked
                      disabled={changesPending}
                      onChange={() => setRemoval({ kind: 'bot.remove', botId: b.botId })}
                    />
                  }
                />
              ))}
            </section>
          )}
        </>
      )}
      {confirm && (
        <p role="alert">
          {parsedDays === 0
            ? `This changes every channel in ${group.name}. Messages will be kept forever.`
            : `This changes every channel in ${group.name}. Messages older than ${parsedDays} ${parsedDays === 1 ? 'day' : 'days'} may be deleted.`}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  )
}
