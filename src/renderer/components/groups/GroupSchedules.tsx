import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { isGroupMessageText } from '../../../shared/groups'
import type { ChannelSchedule, ChannelScheduleChange } from '../../../shared/groupSchedules'
import { Bot, Clock, Eye, Monitor, Pause, Pencil, Play, Plus, Trash2 } from '../../lib/icons'
import type { GroupView } from '../../stores/groupsStore'
import { viewerTimeZone, whenText } from '../automations/automationTime'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import { GroupFact, GroupPane } from './GroupPane'
import { newScheduleTime, ScheduleTimeFields, scheduleTimeText, wholeTime } from './ScheduleTimeFields'
import { useChannelSchedules, type ChannelSchedulesState } from './useChannelSchedules'
import '../../styles/group-responders.css'

/** Bots this person can have asked on a schedule: their own, in this channel. */
const ownBots = ({ group, channel }: GroupView) =>
  group.bots.filter((bot) => bot.ownerMemberId === group.myMemberId && !bot.inactive && channel.botIds.includes(bot.botId))

/** What this person has a bot asked here at set times. Nobody else sees the list, only the messages. */
export function GroupSchedules({ view }: { view: GroupView }) {
  const state = useChannelSchedules(view)
  const [open, setOpen] = useState<{ schedule?: ChannelSchedule } | null>(null)
  const { listed, busy, online, alert } = state
  const { groupId } = view.group
  const { channelId } = view.channel
  const account = listed?.account
  // A dialog about one channel, or one person's words, never stays for another.
  useEffect(() => {
    setOpen(null)
  }, [groupId, channelId, account])
  const bots = ownBots(view)
  if (!listed || (!bots.length && !listed.schedules.length)) return null
  return (
    <>
      <SettingsGroup
        title={'Schedules · ' + listed.schedules.length}
        className="group-responders"
        titleAction={
          bots.length > 0 && (
            <button
              type="button"
              className="settings-icon-btn"
              title="Add schedule"
              aria-label="Add schedule"
              disabled={!online || busy}
              onClick={() => setOpen({})}
            >
              <Plus size={14} />
            </button>
          )
        }
      >
        {listed.schedules.map((one) => {
          const bot = view.group.bots.find((b) => b.botId === one.botId)
          const title = one.text.trim().split(/\r?\n/)[0]
          return (
            <ScheduleRow
              key={one.id}
              one={one}
              title={title}
              tooltip={one.text}
              about={bot?.name}
              state={state}
              canEdit={bots.length > 0}
              onEdit={() => setOpen({ schedule: one })}
            />
          )
        })}
        {alert && <p role="alert">{alert}</p>}
      </SettingsGroup>
      {open && <GroupScheduleDialog view={view} state={state} account={listed.account} schedule={open.schedule} onClose={() => setOpen(null)} />}
    </>
  )
}

/** One schedule: when it runs, what became of it, and what its owner can do with it. */
export function ScheduleRow({
  one,
  title,
  tooltip = title,
  about,
  blocked,
  state: { busy, online, pause, remove },
  canEdit,
  onEdit
}: {
  one: Omit<ChannelSchedule, 'botId' | 'text'>
  title: string
  tooltip?: string
  about?: string
  /** Why it posts nothing now, whatever its time. */
  blocked?: string
  state: Pick<ChannelSchedulesState, 'busy' | 'online' | 'pause' | 'remove'>
  canEdit: boolean
  onEdit: () => void
}) {
  const [removing, setRemoving] = useState(false)
  const now = new Date()
  const zone = viewerTimeZone()
  const problem = one.pausedReason ?? (one.paused ? undefined : blocked ?? (one.skipped ? `Didn’t post ${whenText(one.skipped.at, now, zone)}: ${one.skipped.reason}`
    : one.lastUnsure && one.lastAt && `Posted ${whenText(one.lastAt, now, zone)}, but the bot may not have answered: it wasn’t listening yet.`))
  return (
    <SettingsRow
      title={<span className="group-schedule-title" title={tooltip}>{title}</span>}
      description={
        <>
          {scheduleTimeText(one.when)}
          {about && ` · ${about}`}
          {one.paused ? ' · Paused' : !blocked && one.nextAt && ` · Next: ${whenText(one.nextAt, now, zone)}`}
          {problem && <span className="group-schedule-problem settings-status-warn">{problem}</span>}
        </>
      }
      control={
        <span className="group-responder-actions">
          {removing ? (
            <>
              <button type="button" className="settings-btn" disabled={busy} onClick={() => setRemoving(false)}>
                Keep
              </button>
              <button
                type="button"
                className="settings-btn danger"
                disabled={busy}
                onClick={() => {
                  setRemoving(false)
                  void remove(one.id)
                }}
              >
                Delete
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="settings-icon-btn"
                title="Edit"
                aria-label={'Edit schedule: ' + title}
                disabled={!online || busy || !canEdit}
                onClick={onEdit}
              >
                <Pencil size={14} />
              </button>
              <button
                type="button"
                className="settings-icon-btn"
                title={one.paused ? 'Resume' : 'Pause'}
                aria-label={(one.paused ? 'Resume schedule: ' : 'Pause schedule: ') + title}
                // Pausing is on this computer alone, so it works offline too.
                disabled={busy || (one.paused && !online)}
                onClick={() => void pause(one.id, !one.paused)}
              >
                {one.paused ? <Play size={14} /> : <Pause size={14} />}
              </button>
              <button
                type="button"
                className="settings-icon-btn"
                title="Delete"
                aria-label={'Delete schedule: ' + title}
                disabled={busy}
                onClick={() => setRemoving(true)}
              >
                <Trash2 size={14} />
              </button>
            </>
          )}
        </span>
      }
    />
  )
}

function GroupScheduleDialog({
  view,
  state,
  account,
  schedule,
  onClose
}: {
  view: GroupView
  state: ChannelSchedulesState
  account: string
  schedule?: ChannelSchedule
  onClose: () => void
}) {
  const { group, channel } = view
  const bots = ownBots(view)
  const [botId, setBotId] = useState(bots.find((bot) => bot.botId === schedule?.botId)?.botId ?? (schedule || bots.length > 1 ? '' : bots[0]?.botId ?? ''))
  const [text, setText] = useState(schedule?.text ?? '')
  const [when, setWhen] = useState(() => schedule?.when ?? newScheduleTime())
  /** Sent and never answered. It is finished exactly as it was sent, so it is never made twice. */
  const [sent, setSent] = useState<ChannelScheduleChange>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const problem = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (error) problem.current?.scrollIntoView?.({ block: 'nearest' })
  }, [error])
  const locked = saving || !!sent
  const bot = bots.find((one) => one.botId === botId)
  const ready = !saving && state.online && (!!sent || (!!bot && isGroupMessageText(text) && wholeTime(when)))
  async function submit() {
    if (!ready) return
    const change: ChannelScheduleChange = sent ?? {
      groupId: group.groupId,
      channelId: channel.channelId,
      memberId: group.myMemberId,
      account,
      opId: crypto.randomUUID().replaceAll('-', ''),
      ...(schedule ? { change: { id: schedule.id, revision: schedule.revision } } : {}),
      botId,
      text: text.trim(),
      when
    }
    setSaving(true)
    setError('')
    const done = await state.save(change)
    setSaving(false)
    if (done === 'saved') return onClose()
    setError(done.error)
    setSent(done.unanswered ? change : undefined)
  }
  return createPortal(
    <Modal
      open
      title={schedule ? 'Edit schedule' : 'Add a schedule to #' + channel.name}
      className="group-dialog group-entry group-responder settings-scope"
      closeDisabled={saving}
      onClose={() => {
        if (!saving) onClose()
      }}
    >
      <GroupPane
        about={
          <>
            <GroupFact icon={Clock}>
              At each time Mousse posts this in #{channel.name} as <strong>your message</strong>, marked “Scheduled message”.
            </GroupFact>
            <GroupFact icon={Eye}>Everyone who can read the channel sees it and the answer.</GroupFact>
            <GroupFact icon={Bot}>
              {bot ? <strong>{bot.name}</strong> : 'The bot'} answers only if you may still ask it then. If you or the bot lose access,
              the schedule pauses.
            </GroupFact>
            <GroupFact icon={Monitor}>It runs while Mousse is open on this computer.</GroupFact>
          </>
        }
        footer={
          <button type="button" className="settings-btn ui-btn-primary" disabled={!ready} onClick={() => void submit()}>
            {sent ? 'Try again' : schedule ? 'Save changes' : 'Add schedule'}
          </button>
        }
      >
        <div className="group-responder-field">
          <span>Bot</span>
          <Select
            ariaLabel="Bot"
            disabled={locked}
            placeholder="Choose a bot"
            value={botId}
            onChange={setBotId}
            options={bots.map((one) => ({ value: one.botId, label: one.name }))}
          />
        </div>
        <label>
          Message
          <textarea
            aria-label="Message"
            rows={3}
            placeholder="e.g. What is on for today?"
            value={text}
            disabled={locked}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        {!!text.trim() && !isGroupMessageText(text) && <p role="alert">This message is too long.</p>}
        <ScheduleTimeFields value={when} onChange={setWhen} disabled={locked} />
        {error && <p ref={problem} role="alert">{error}</p>}
        <div role="status" className="group-create-status">
          {saving ? 'Saving…' : !state.online ? 'Reconnect to save.' : ''}
        </div>
      </GroupPane>
    </Modal>,
    document.body
  )
}
