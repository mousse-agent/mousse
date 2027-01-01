import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ResponderCalls, ResponderModel } from '../../../shared/groupResponders'
import { ROLLUP_CREATE, ROLLUP_SOURCES, type Rollup, type RollupRequest, type RollupSchedule, type RollupScheduleChange } from '../../../shared/groupRollups'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { CopyButton } from '../../chat/components/agent-elements/copy-button'
import { Clock, Eye, Monitor, Plus, Send } from '../../lib/icons'
import { SettingsGroup } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import { ChipPicker } from './ChipPicker'
import { GroupFact, GroupPane } from './GroupPane'
import { ScheduleRow } from './GroupSchedules'
import { newScheduleTime, ScheduleTimeFields, wholeTime } from './ScheduleTimeFields'
import { useRollupSchedules, type RollupSchedulesState } from './useChannelSchedules'
import '../../styles/group-responders.css'

type Listed = ResponderCalls['groups.responders.list'][1]
const keyOf = ({ instanceId, model }: ResponderModel) => JSON.stringify([instanceId, model])
/** The model used last, until this window closes. Nothing is read by a model that nobody chose. */
let last = ''

function why(code?: string) {
  if (code === 'access_denied') return 'You can’t read this channel any more.'
  if (code === 'model_unavailable') return 'That model can’t be used here now. Choose another one.'
  return 'Couldn’t summarize this channel. Try again.'
}

/** A summary of the open channel, for the person who asks or posted there at set times. */
export function GroupRollup({ view, listed }: { view: GroupView; listed: Listed | undefined }) {
  const state = useRollupSchedules(view)
  const scheduled = state.listed?.schedules ?? []
  if (!listed || (!listed.models.length && !scheduled.length)) return null
  const { group, channel } = view
  // Another channel, member or account starts empty, and what was asked before shows nothing there.
  const place = JSON.stringify([listed.account, group.groupId, channel.channelId, group.myMemberId])
  return <Rollups key={place} view={view} listed={listed} state={state} scheduled={scheduled} />
}

function Rollups({ view, listed, state, scheduled }: { view: GroupView; listed: Listed; state: RollupSchedulesState; scheduled: RollupSchedule[] }) {
  const { group, channel } = view
  const { models } = listed
  const [open, setOpen] = useState<{ schedule?: RollupSchedule } | null>(null)
  const canPost = !channel.adminsOnly || group.role !== 'member'
  const online = useGroupsStore((s) => s.online)
  const [picked, setPicked] = useState(last)
  const [busy, setBusy] = useState(false)
  const [rollup, setRollup] = useState<Rollup>()
  const [error, setError] = useState<string>()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const model = models.length === 1 ? models[0] : models.find((m) => keyOf(m) === picked)

  async function summarize({ instanceId, model: name }: ResponderModel) {
    setBusy(true)
    setError(undefined)
    setRollup(undefined)
    const request: RollupRequest = {
      groupId: group.groupId, channelId: channel.channelId, memberId: group.myMemberId, account: listed.account,
      instanceId, model: name
    }
    try {
      const made = (await window.mousse.platformRequest.request(ROLLUP_CREATE, request)) as Rollup
      if (mounted.current) setRollup(made)
    } catch (failure) {
      if (mounted.current) setError(why((failure as { code?: string } | null)?.code))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  return (
    <>
    <SettingsGroup
      title="Rollup"
      className="group-responders group-rollup"
      titleAction={
        !!state.listed && models.length > 0 && canPost && (
          <button
            type="button"
            className="settings-icon-btn"
            title="Post on a schedule"
            aria-label="Post rollups on a schedule"
            disabled={!online || state.busy}
            onClick={() => setOpen({})}
          >
            <Plus size={14} />
          </button>
        )
      }
    >
      {models.length > 0 && <div className="group-rollup-ask">
        <Select
          ariaLabel="Rollup model"
          placeholder="Choose a model"
          disabled={busy}
          value={model ? keyOf(model) : ''}
          onChange={(value) => setPicked((last = value))}
          options={models.map((m) => ({ value: keyOf(m), label: m.label }))}
        />
        <button className="settings-btn" disabled={busy || !online || !model} onClick={() => model && void summarize(model)}>
          {busy ? 'Summarizing…' : 'Summarize'}
        </button>
      </div>}
      {error && <p role="alert">{error}</p>}
      {rollup && 'nothing' in rollup && <p role="status">No messages to summarize.</p>}
      {rollup && 'text' in rollup && (
        <div className="group-rollup-result" role="status">
          <div className="group-rollup-text" dir="auto">{rollup.text}</div>
          <footer>
            <span>
              {rollup.partial ? 'Newest ' : ''}{rollup.messages} {rollup.messages === 1 ? 'message' : 'messages'} · Only you see this
            </span>
            <CopyButton text={rollup.text} />
          </footer>
        </div>
      )}
      {scheduled.map((one) => (
        <ScheduleRow
          key={one.id}
          one={one}
          title={one.from ? 'Summary of ' + channelsOf(view, one.from) : 'Scheduled summary'}
          about={models.find((m) => keyOf(m) === keyOf(one))?.label}
          blocked={one.from && !state.listed?.others ? 'Doesn’t post now: summaries of other channels don’t work with this version of Mousse or this Group’s server yet.' : undefined}
          state={state}
          canEdit={models.length > 0 && canPost}
          onEdit={() => setOpen({ schedule: one })}
        />
      ))}
      {state.alert && <p role="alert">{state.alert}</p>}
    </SettingsGroup>
    {open && state.listed && (
      <RollupScheduleDialog view={view} state={state} account={state.listed.account} models={models} schedule={open.schedule} onClose={() => setOpen(null)} />
    )}
    </>
  )
}

/** The names of the channels a schedule sums up. One this person can't see any more has none. */
function channelText({ group }: GroupView, channelId: string) {
  const channel = group.channels.find((one) => one.channelId === channelId)
  return channel ? '#' + channel.name : 'a channel you can’t see'
}
const channelsOf = (view: GroupView, from: readonly string[]) => from.map((id) => channelText(view, id)).join(', ')

function RollupScheduleDialog({
  view,
  state,
  account,
  models,
  schedule,
  onClose
}: {
  view: GroupView
  state: RollupSchedulesState
  account: string
  models: Listed['models']
  schedule?: RollupSchedule
  onClose: () => void
}) {
  const { group, channel } = view
  const [picked, setPicked] = useState(schedule ? keyOf(schedule) : models.length === 1 ? keyOf(models[0]) : last)
  const [when, setWhen] = useState(() => schedule?.when ?? newScheduleTime())
  /** Other channels it sums up. None: this one. */
  const [from, setFrom] = useState<string[]>(schedule?.from ?? [])
  // One that was chosen and can't be seen any more stays listed, so that it can be taken out.
  // While summaries of other channels don't work here, none can be added.
  const others = [...new Set([...(state.listed?.others ? group.channels.map((one) => one.channelId) : []), ...(schedule?.from ?? [])])].filter((id) => id !== channel.channelId)
  /** Sent and never answered. It is finished exactly as it was sent, so it is never made twice. */
  const [sent, setSent] = useState<RollupScheduleChange>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  /** It sums up others, and that can't be posted now: it can only be made one of this channel, paused or deleted. */
  const blocked = from.length > 0 && !state.listed?.others
  const locked = saving || !!sent
  const model = models.find((m) => keyOf(m) === picked)
  const ready = !saving && state.online && !blocked && (!!sent || (!!model && wholeTime(when)))
  async function submit() {
    if (!ready) return
    const change: RollupScheduleChange | undefined = sent ?? (model && {
      groupId: group.groupId,
      channelId: channel.channelId,
      memberId: group.myMemberId,
      account,
      opId: crypto.randomUUID().replaceAll('-', ''),
      ...(schedule ? { change: { id: schedule.id, revision: schedule.revision } } : {}),
      instanceId: model.instanceId,
      model: model.model,
      ...(from.length ? { from } : {}),
      when
    })
    if (!change) return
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
      title={schedule ? 'Edit scheduled summary' : 'Post summaries to #' + channel.name}
      className="group-dialog group-entry group-responder settings-scope"
      closeDisabled={saving}
      onClose={() => {
        if (!saving) onClose()
      }}
    >
      <GroupPane
        about={
          <>
            {blocked ? (
              <GroupFact icon={Clock}>
                This summary of {channelsOf(view, from)} posts nothing now: summaries of other channels don’t work with this version of
                Mousse or this Group’s server yet. Take the other channels out to sum up #{channel.name} instead, or close this and
                keep it as it is.
              </GroupFact>
            ) : (
              <GroupFact icon={Clock}>
                At each time Mousse posts a summary of the new messages in {from.length ? channelsOf(view, from) : '#' + channel.name}
                {from.length > 0 && ` here in #${channel.name}`} as <strong>your message</strong>, marked “Scheduled summary”. It posts
                nothing when nothing is new.
              </GroupFact>
            )}
            {!blocked && <GroupFact icon={Eye}>
              Everyone who can read #{channel.name} sees it. Private conversations are never part of it.
              {from.length > 0 && ' It pauses when somebody here can’t read one of the channels it sums up.'}
            </GroupFact>}
            {!blocked && <GroupFact icon={Send}>The messages go to {model ? <strong>{model.label}</strong> : 'the model'}, on your account.</GroupFact>}
            {!blocked && <GroupFact icon={Monitor}>It runs while Mousse is open on this computer.</GroupFact>}
          </>
        }
        footer={
          <button type="button" className="settings-btn ui-btn-primary" disabled={!ready} onClick={() => void submit()}>
            {sent ? 'Try again' : schedule ? 'Save changes' : 'Add schedule'}
          </button>
        }
      >
        <div className="group-responder-field">
          <span>Model</span>
          <Select
            ariaLabel="Model"
            disabled={locked}
            placeholder="Choose a model"
            value={model ? picked : ''}
            onChange={setPicked}
            options={models.map((m) => ({ value: keyOf(m), label: m.label }))}
          />
        </div>
        {others.length > 0 && (
          <div className="group-responder-field">
            <span>{from.length ? 'Channels to sum up' : 'Channels to sum up (this one, unless you add others)'}</span>
            <ChipPicker
              label="Add a channel to sum up"
              disabled={locked}
              items={others.map((id) => ({ id, name: channelText(view, id) }))}
              chosen={from}
              onToggle={(id) => setFrom((now) => (now.includes(id) ? now.filter((one) => one !== id) : now.length < ROLLUP_SOURCES ? [...now, id] : now))}
            />
          </div>
        )}
        <ScheduleTimeFields value={when} onChange={setWhen} disabled={locked} />
        {error && <p role="alert">{error}</p>}
        <div role="status" className="group-create-status">
          {saving ? 'Saving…' : !state.online ? 'Reconnect to save.' : ''}
        </div>
      </GroupPane>
    </Modal>,
    document.body
  )
}
