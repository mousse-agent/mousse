import { useEffect, useRef, useState } from 'react'
import type { ResponderCalls, ResponderModel } from '../../../shared/groupResponders'
import { ROLLUP_CREATE, type Rollup, type RollupRequest } from '../../../shared/groupRollups'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { CopyButton } from '../../chat/components/agent-elements/copy-button'
import { SettingsGroup } from '../settings/SettingsRow'
import { Select } from '../ui/Select'

type Listed = ResponderCalls['groups.responders.list'][1]
const keyOf = ({ instanceId, model }: ResponderModel) => JSON.stringify([instanceId, model])
/** The model used last, until this window closes. Nothing is read by a model that nobody chose. */
let last = ''

function why(code?: string) {
  if (code === 'access_denied') return 'You can’t read this channel any more.'
  if (code === 'model_unavailable') return 'That model can’t be used here now. Choose another one.'
  return 'Couldn’t summarize this channel. Try again.'
}

/** A summary of the open channel, for the person who asks. It is gone when Channel info closes. */
export function GroupRollup({ view, listed }: { view: GroupView; listed: Listed | undefined }) {
  if (!listed?.models.length) return null
  const { group, channel } = view
  // Another channel, member or account starts empty, and what was asked before shows nothing there.
  const place = JSON.stringify([listed.account, group.groupId, channel.channelId, group.myMemberId])
  return <Rollups key={place} view={view} listed={listed} />
}

function Rollups({ view: { group, channel }, listed }: { view: GroupView; listed: Listed }) {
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
  const model = listed.models.length === 1 ? listed.models[0] : listed.models.find((m) => keyOf(m) === picked)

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
    <SettingsGroup title="Rollup" className="group-rollup">
      <div className="group-rollup-ask">
        <Select
          ariaLabel="Rollup model"
          placeholder="Choose a model"
          disabled={busy}
          value={model ? keyOf(model) : ''}
          onChange={(value) => setPicked((last = value))}
          options={listed.models.map((m) => ({ value: keyOf(m), label: m.label }))}
        />
        <button className="settings-btn" disabled={busy || !online || !model} onClick={() => model && void summarize(model)}>
          {busy ? 'Summarizing…' : 'Summarize'}
        </button>
      </div>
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
    </SettingsGroup>
  )
}
