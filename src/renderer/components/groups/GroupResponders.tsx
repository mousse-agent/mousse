import { Fragment, type KeyboardEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GroupInfo } from '../../../shared/groups'
import type { Responder, ResponderModel } from '../../../shared/groupResponders'
import { Bot, Eye, Lock, Monitor, Pause, Pencil, Play, Plus, RefreshCw, Trash2, UserPlus, Users } from '../../lib/icons'
import { normalizeName, useGroupsStore, validName, type GroupView } from '../../stores/groupsStore'
import { useGroupPermissions, useOffered, type PendingRightsStatus } from '../../stores/groupPermissions'
import { MenuButton, type MenuItem } from '../changes/MenuButton'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import { parseWireBotLook } from './groupBotLooks'
import { openBotSheet } from './GroupBotSheet'
import { useChannelAudience } from './GroupAudience'
import { readerWords } from './readerWords'
import { RosterAvatar } from './GroupEditors'
import { GroupFact, GroupPane } from './GroupPane'
import { sameNames } from './sameNames'
import { canAddBot, INSTRUCTIONS_MAX, useGroupResponders, type GroupResponders } from './useGroupResponders'
import '../../styles/group-responders.css'

const modelKey = ({ instanceId, model }: ResponderModel) => JSON.stringify([instanceId, model])

const STATES: Record<Responder['state'], { text: string; tone?: string }> = {
  ready: { text: 'Ready', tone: 'settings-status-ok' },
  connecting: { text: 'Connecting…' },
  paused: { text: 'Paused' },
  unavailable: { text: 'Can’t answer now', tone: 'settings-status-warn' },
  not_set_up: { text: 'Not set up on this computer', tone: 'settings-status-warn' }
}

const RIGHTS_STATUS: Record<PendingRightsStatus, { text: string; tone?: string }> = {
  saving: { text: 'Saving…' },
  failed: { text: 'Not saved yet', tone: 'settings-status-warn' },
  conflict: { text: 'Needs review', tone: 'settings-status-warn' },
  unknown: { text: 'Not confirmed yet', tone: 'settings-status-warn' },
  refused: { text: 'Couldn’t save', tone: 'settings-status-warn' }
}

/** The bots here. Those this computer runs for this person say how they are, and can be changed or paused. */
export function GroupBots({
  view,
  bots,
  whole,
  responders,
  onEdit,
  action,
  titleAction,
  canRemove,
  onRemove,
  removeDisabled
}: {
  view: GroupView
  bots: GroupInfo['bots']
  whole: boolean
  responders: GroupResponders
  onEdit: (bot: Responder) => void
  action?: ReactNode
  /** Right after the heading and its count, also with no bots. */
  titleAction?: ReactNode
  /** Group settings takes bots out of the Group; a channel's list does not. */
  canRemove?: (bot: GroupInfo['bots'][number]) => boolean
  onRemove?: (bot: GroupInfo['bots'][number]) => void
  removeDisabled?: boolean
}) {
  const { group } = view
  const { listed, failed, busy, alert, online } = responders
  const offers = useOffered(group.groupId)
  const pendingRights = useGroupPermissions((s) => s.pendingRights)
  // Everyone can see what a bot can do for them. The sheet itself says whether anything can be changed.
  const canOpen = (b: GroupInfo['bots'][number]) => offers('groups.rights.read') && !b.inactive
  const marks = sameNames(bots.map((b) => ({ id: b.botId, name: b.name })))
  return (
    <SettingsGroup title={'Bots · ' + bots.length} className="group-responders" action={action} titleAction={titleAction}>
      {bots.map((b) => {
        const mine =
          b.ownerMemberId === group.myMemberId && !b.inactive
            ? listed?.bots.find((r) => r.botId === b.botId)
            : undefined
        const unrun = mine?.state === 'not_set_up'
        const state = mine && STATES[mine.state]
        const rightsState = !b.inactive ? pendingRights.get(JSON.stringify([group.groupId, b.botId])) : undefined
        const rightsNote = rightsState && RIGHTS_STATUS[rightsState.status]
        const model = mine && !unrun && listed?.models.find((m) => modelKey(m) === modelKey(mine))
        const mark = marks.get(b.botId)
        const called = mark ? `${b.name}, ID ${mark}` : b.name
        const about = [
          rightsNote && (
            <span role="status" className={rightsNote.tone}>
              {rightsNote.text}
            </span>
          ),
          state && (
            <span role="status" className={state.tone}>
              {state.text}
            </span>
          ),
          model && model.label,
          whole && !mine && group.members.find((m) => m.memberId === b.ownerMemberId)?.name,
          mark && 'ID ' + mark
        ].filter(Boolean)
        return (
          <SettingsRow
            key={b.botId}
            className={b.inactive ? 'is-inactive' : undefined}
            leading={<RosterAvatar name={b.name} bot look={parseWireBotLook(b.look)} />}
            title={b.name}
            description={
              about.length
                ? about.map((part, i) => (
                    <Fragment key={i}>
                      {i > 0 && ' · '}
                      {part}
                    </Fragment>
                  ))
                : undefined
            }
            control={
              b.inactive ? (
                'Inactive'
              ) : mine || canRemove?.(b) || canOpen(b) ? (
                <span className="group-responder-actions">
                  {canOpen(b) && (
                    <button
                      type="button"
                      className="settings-icon-btn"
                      title="What it can do"
                      aria-label={'What ' + called + ' can do'}
                      onClick={() => openBotSheet({ groupId: group.groupId, botId: b.botId })}
                    >
                      <Users size={14} />
                    </button>
                  )}
                  {mine && unrun && (
                    <button
                      type="button"
                      className="settings-btn"
                      aria-label={'Set up ' + called}
                      disabled={!online || !!busy}
                      onClick={() => onEdit(mine)}
                    >
                      Set up
                    </button>
                  )}
                  {mine && !unrun && (<>
                  <button
                    type="button"
                    className="settings-icon-btn"
                    title="Edit"
                    aria-label={'Edit ' + called}
                    disabled={!online || !!busy}
                    onClick={() => onEdit(mine)}
                  >
                    <Pencil size={14} />
                  </button>
                  <button
                    type="button"
                    className="settings-icon-btn"
                    title={mine.state === 'paused' ? 'Resume' : 'Pause'}
                    aria-label={(mine.state === 'paused' ? 'Resume ' : 'Pause ') + called}
                    // Pausing is on this computer alone, so it works offline too.
                    disabled={!!busy || (mine.state === 'paused' && !online)}
                    onClick={() => void (mine.state === 'paused' ? responders.resume(mine) : responders.pause(mine))}
                  >
                    {mine.state === 'paused' ? <Play size={14} /> : <Pause size={14} />}
                  </button>
                  </>)}
                  {canRemove?.(b) && (
                    <button
                      type="button"
                      className="settings-icon-btn"
                      title="Remove from Group"
                      aria-label={'Remove ' + called}
                      disabled={removeDisabled}
                      onClick={() => onRemove?.(b)}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </span>
              ) : undefined
            }
          />
        )
      })}
      {alert && <p role="alert">{alert}</p>}
      {failed === 'failed' && (
        <p role="alert" className="group-responders-failed">
          Couldn’t check your bots here.
          <button
            type="button"
            className="settings-icon-btn"
            title="Try again"
            aria-label="Check your bots again"
            onClick={() => void responders.reload()}
          >
            <RefreshCw size={14} />
          </button>
        </p>
      )}
    </SettingsGroup>
  )
}

/** Adds a bot to the channel shown, or changes one: its model and what it is told. Its name stays. Who can ask it is on its own sheet. */
export function GroupResponderDialog({
  view,
  bot,
  responders,
  onClose
}: {
  view: GroupView
  bot?: Responder
  responders: GroupResponders
  onClose: () => void
}) {
  const { group, channel } = view
  const me = group.myMemberId
  const audience = useChannelAudience(view)
  // What was sent and never answered is finished first, exactly as it was sent.
  const [sent, setSent] = useState(() => responders.waiting(bot?.botId))
  const start = sent ?? bot
  const [name, setName] = useState(start?.name ?? '')
  const [model, setModel] = useState(start ? modelKey(start) : '')
  const [instructions, setInstructions] = useState(start?.instructions ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(sent ? 'Can’t confirm yet. Try again to finish.' : '')
  const nameField = useRef<HTMLInputElement>(null)
  const models = responders.listed?.models ?? []
  const picked = models.find((m) => modelKey(m) === model)
  const named = validName(name, false)
  const locked = saving || !!sent
  const account = responders.listed?.account
  const opened = useRef(account)
  // Somebody else signed in: what is written here is not theirs to see.
  const other = opened.current !== account
  useEffect(() => {
    if (other) onClose()
  }, [other, onClose])
  // Under a long list of people it would be out of sight.
  const problem = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (error) problem.current?.scrollIntoView?.({ block: 'nearest' })
  }, [error])
  if (other) return null

  const unrun = bot?.state === 'not_set_up'
  const ready = !saving && responders.online && (!!sent || (named && !!picked))
  async function submit() {
    if (!ready) return named ? undefined : nameField.current?.focus()
    const settings = sent ?? {
      name: bot?.name ?? normalizeName(name),
      instanceId: picked!.instanceId,
      model: picked!.model,
      instructions: instructions.trim(),
      // Its record is kept as it was. Neither these people nor a follow-up is granted anything by it.
      allowed: bot?.allowed.filter((id) => channel.memberIds.includes(id)) ?? [me],
      ...(bot?.everyone ? { everyone: true as const } : {}),
      ...(bot?.followUp && responders.listed?.bots.some((b) => b.botId === bot.followUp) ? { followUp: bot.followUp } : {})
    }
    setSaving(true)
    setError('')
    const done = await responders.save(settings, bot?.botId)
    setSaving(false)
    if (typeof done === 'string') return onClose()
    setError(done.error)
    setSent(done.unanswered ? responders.waiting(bot?.botId) : undefined)
  }
  function onEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    void submit()
  }
  const left = INSTRUCTIONS_MAX - instructions.length
  return createPortal(
    <Modal
      open
      title={bot ? (unrun ? 'Set up ' + bot.name : 'Edit ' + bot.name) : 'Add a bot to #' + channel.name}
      className="group-dialog group-entry group-responder settings-scope"
      closeDisabled={saving}
      onClose={() => {
        if (!saving) onClose()
      }}
    >
      <GroupPane
        about={
          <>
            <GroupFact icon={Eye}>
              {!audience ? (
                'Can’t check who can read its answers right now.'
              ) : (
                <>
                  <strong>{audience.everyone ? 'Everyone in the Group' : readerWords(audience, me).replace(/^you/, 'You')}</strong> can read its answers in #
                  {channel.name}, and so can people {channel.isGeneral ? 'who join' : 'added'} later.
                </>
              )}
            </GroupFact>
            <GroupFact icon={Bot}>
              Questions and your instructions go to {picked ? <strong>{picked.label}</strong> : 'the model you choose'}, on
              your account.
            </GroupFact>
            <GroupFact icon={Lock}>
              It gets only the message that asks it. It can’t see your chats or files, and has no tools.
            </GroupFact>
            <GroupFact icon={Monitor}>It answers while Mousse runs on this computer.</GroupFact>
          </>
        }
        footer={
          <button
            type="button"
            className="settings-btn ui-btn-primary"
            disabled={!ready}
            onClick={() => void submit()}
          >
            {sent ? 'Try again' : !bot ? 'Add bot' : unrun ? 'Set up bot' : bot.state === 'paused' ? 'Save and resume' : 'Save changes'}
          </button>
        }
      >
        {!bot && (
          <label>
            Name
            <input
              ref={nameField}
              aria-label="Bot name"
              aria-invalid={!!name && !named}
              placeholder="e.g. Release helper"
              value={name}
              disabled={locked}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={onEnter}
            />
          </label>
        )}
        {!!name && !named && <p role="alert">Choose a name of up to 120 characters.</p>}
        <div className="group-responder-field">
          <span>Model</span>
          <Select
            ariaLabel="Model"
            disabled={locked || !models.length}
            placeholder={models.length ? 'Choose a model' : 'No model available'}
            value={picked ? model : ''}
            onChange={setModel}
            options={models.map((m) => ({ value: modelKey(m), label: m.label }))}
          />
        </div>
        {!models.length ? (
          <p>None of the models on this computer can answer in a Group.</p>
        ) : (
          bot && !unrun && !picked && <p>The model it used can’t answer here now. Choose another one.</p>
        )}
        <label>
          Instructions (optional)
          <textarea
            aria-label="Instructions"
            rows={3}
            maxLength={INSTRUCTIONS_MAX}
            placeholder="e.g. Answer questions about our release steps."
            value={instructions}
            disabled={locked}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </label>
        <p>
          Its answers can give these away, so leave out anything private.
          {left <= 200 && ` ${left} characters left.`}
        </p>
        <p>
          {bot ? 'Who can ask it is' : 'Nobody can ask it at first. Who can is'} chosen by the Group owner or an admin, under “What it can do” in the
          list of bots.
        </p>
        {error && <p ref={problem} role="alert">{error}</p>}
        <div role="status" className="group-create-status">
          {saving ? 'Saving…' : !responders.online ? 'Reconnect to save.' : ''}
        </div>
      </GroupPane>
    </Modal>,
    document.body
  )
}

/** What a place with a list of bots needs to add one to the channel shown and change those there. */
export function useBotSetup(view: GroupView, label = 'Add bot') {
  const responders = useGroupResponders(view)
  const { online, busy } = useGroupsStore()
  const own = useOffered(view.group.groupId)('groups.personal.add')
  const [setup, setSetup] = useState<{ bot?: Responder } | null>(null)
  const end = useCallback(() => setSetup(null), [])
  const { groupId } = view.group
  const { channelId } = view.channel
  // For the channel shown, so another one never gets the bot that was meant for this one.
  useEffect(end, [groupId, channelId, end])
  const locked = busy || !online
  const items: MenuItem[] = []
  if (canAddBot(view)) {
    if (responders.failed !== 'absent')
      items.push({ label: 'Create group bot', icon: Bot, locked: locked || !responders.listed, onSelect: () => setSetup({}) })
    if (own) items.push({ label: 'Add my bot', icon: UserPlus, locked, onSelect: () => openBotSheet({ groupId, add: true }) })
  }
  return {
    responders,
    edit: (bot: Responder) => setSetup({ bot }),
    /** The same choices as `add`, behind a plus beside the Bots heading. */
    menu: items.length > 0 && (
      <MenuButton label="Add a bot" className="settings-icon-btn" placement="below-start" compact returnFocus items={items}>
        <Plus size={14} />
      </MenuButton>
    ),
    add: canAddBot(view) && (
      <>
        {responders.failed !== 'absent' && (
          <button className="settings-btn" disabled={busy || !online || !responders.listed} onClick={() => setSetup({})}>
            {label}
          </button>
        )}
        {own && (
          <button className="settings-btn" disabled={busy || !online} onClick={() => openBotSheet({ groupId, add: true })}>
            Add my own bot
          </button>
        )}
      </>
    ),
    dialog: setup && (
      <GroupResponderDialog view={view} bot={setup.bot} responders={responders} onClose={end} />
    )
  }
}
