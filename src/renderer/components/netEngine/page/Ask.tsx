import { useState } from 'react'
import type { AccessView, GivenAccess } from '../../../../shared/access'
import type { DeviceAsk } from '../../../../shared/netEngine/asks'
import type { NetEngineStatus } from '../../../../shared/netEngine/local'
import { LEVEL_WORDS, levelWords, rowOf } from '../../../lib/access'
import { errorText } from '../../devices/useDaemonCall'
import { Checkbox } from '../../ui/Tick'
import { showToast } from '../../ui/Toast'
import { accountQuestion } from '../accountPhones'
import { useShownInvitation } from '../inviteAsks'
import { answerCall } from './asks'
import { DeviceIcon } from './marks'
import { useMode } from './Mode'
import { usePlace } from './pageApi'
import { HERE, type Place } from './place'

/** What a device asks of the computer at `place`, in one sentence. */
export const askTitle = (ask: DeviceAsk, { name }: Place = HERE): string => {
  if (ask.kind === 'account') return accountQuestion({ name: ask.name, platform: ask.platform ?? '' }, name)
  return ask.wants ? `${ask.name} asks for ${LEVEL_WORDS[ask.wants]}` : `Let ${ask.name} use ${name}?`
}

/**
 * A device that waits for a yes, or asks for more, with the question what it may do here and the two answers: in
 * Settings, Devices and in the window over the app.
 */
export function AskBox({
  ask,
  access: view,
  status,
  titled = true,
  noWords = 'Don’t allow',
  onNo,
  onError,
  onDone
}: {
  ask: DeviceAsk
  access: AccessView | undefined
  status: NetEngineStatus | undefined
  /** False in a window that says it already. */
  titled?: boolean
  noWords?: string
  /** What a no does instead of an answer. */
  onNo?: () => void
  /** Shows why an answer failed, `''` once another starts. The box says it itself without this. */
  onError?: (words: string) => void
  onDone: (yes: boolean) => void
}) {
  // It is asked right here: no notification for it.
  useShownInvitation(ask.invitation)
  const place = usePlace()
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setOwnError] = useState('')
  const setError = onError ?? setOwnError
  const { question, access } = useMode(view?.tickable, busy)
  const now = ask.kind === 'access' ? rowOf(view, [ask.node]) : undefined
  const computers = ask.kind === 'account' ? (status?.account?.computers ?? []) : []
  const answer = async (yes?: GivenAccess) => {
    setBusy(true)
    setError('')
    try {
      const call = answerCall(ask, yes, { computers: computers.map(({ endpoint }) => endpoint).filter((endpoint) => !left.has(endpoint)), there: place.node })
      if (call) await window.mousse.platformRequest.request(call.method, call.params)
      const identity = ask.kind === 'account' ? ask.identity : undefined
      showToast({
        key: 'devices-change',
        message: yes ? `${ask.name}: ${LEVEL_WORDS[yes.level]}` : ask.kind === 'access' ? `${ask.name} keeps what it has` : `${ask.name} was not let in`,
        ...(!yes && identity
          ? { action: { label: 'Undo', run: () => void window.mousse.platformRequest.request('netEngine.account.unblock', { id: identity }).then(() => onDone(false), () => undefined) } }
          : {})
      })
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
      onDone(!!yes)
    }
  }
  const about = [
    ask.profile && `Profile ${ask.profile}`,
    now && `It has ${levelWords(now, view!.tickable)}`,
    ask.shortId && `ID ${ask.shortId}`,
    ask.kind === 'account' && (place.node ? 'On the Mousse ID' : 'On your Mousse ID')
  ].filter(Boolean)
  return (
    <div className="ask-box" data-mousse-decision="" data-device-node={ask.node}>
      {(titled || about.length > 0) && (
        <p className="ask-title">
          {titled && (
            <>
              <DeviceIcon phone={ask.phone} />
              <b>{askTitle(ask, place)}</b>
            </>
          )}
          <span className="ask-muted" title={ask.shortId && 'It shows the same ID'}>
            {about.join(' · ')}
          </span>
        </p>
      )}
      {question}
      {computers.length > 0 && (
        <fieldset className="ask-also">
          <legend title="It is Off there until its mode is picked on that computer.">Also pair it with</legend>
          {computers.map(({ endpoint, name }) => (
            <label key={endpoint} className="mode-tick">
              <Checkbox
                checked={!left.has(endpoint)}
                disabled={busy}
                onChange={(event) => {
                  const next = new Set(left)
                  if (event.target.checked) next.delete(endpoint)
                  else next.add(endpoint)
                  setLeft(next)
                }}
              />
              <span>{name}</span>
            </label>
          ))}
        </fieldset>
      )}
      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
      <span className="mode-actions">
        <button type="button" className="settings-btn" disabled={busy} onClick={onNo ?? (() => void answer())}>
          {noWords}
        </button>
        <button
          type="button"
          className="settings-btn ui-btn-primary"
          disabled={busy || !access}
          onClick={() => void answer(access)}
        >
          Allow
        </button>
      </span>
    </div>
  )
}
