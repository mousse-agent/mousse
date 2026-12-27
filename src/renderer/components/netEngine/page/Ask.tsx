import { useState } from 'react'
import { ME } from '../../../../shared/accessByPerson'
import type { NetEngineStatus } from '../../../../shared/netEngine/local'
import type { PeopleView } from '../../../../shared/people'
import { isMe, LEVEL_WORDS, levelWords, personOf } from '../../../lib/people'
import { errorText } from '../../devices/useDaemonCall'
import { Checkbox } from '../../ui/Tick'
import { showToast } from '../../ui/Toast'
import { accountQuestion } from '../accountPhones'
import { useShownInvitation } from '../inviteAsks'
import { answerCall, type AskAnswer, type DeviceAsk } from './asks'
import { DeviceIcon } from './marks'
import { levelAnswer, LevelQuestion, useWhose, type LevelDraft } from './Whose'

/** What a device asks, in one sentence. */
export const askTitle = (ask: DeviceAsk, people: PeopleView | undefined): string => {
  if (ask.kind === 'account') return accountQuestion({ name: ask.name, platform: ask.platform ?? '' })
  if (!ask.wants) return `Let ${ask.name} use this computer?`
  const person = personOf(people, [ask.node])
  return `${person && !isMe(person.id) ? person.name : ask.name} asks for ${LEVEL_WORDS[ask.wants]}`
}

/**
 * A device that waits for a yes, with the question whose it is and the two answers: in Settings, Devices and in the
 * window over the app. One on the Mousse ID is the owner's, which nobody has to say. Somebody who is here already and asks
 * for more is only asked about the level.
 */
export function AskBox({
  ask,
  people,
  status,
  titled = true,
  noWords = 'Don’t allow',
  onNo,
  onDone
}: {
  ask: DeviceAsk
  people: PeopleView | undefined
  status: NetEngineStatus | undefined
  /** False in a window that says it already. */
  titled?: boolean
  noWords?: string
  /** What a no does instead of an answer. */
  onNo?: () => void
  onDone: (yes: boolean) => void
}) {
  // It is asked right here: no notification for it.
  useShownInvitation(ask.invitation)
  const [level, setLevel] = useState<LevelDraft>({})
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const asked = useWhose(people, busy)
  const known = ask.kind === 'access' ? personOf(people, [ask.node]) : undefined
  const more = known && !isMe(known.id) ? known : undefined
  const computers = ask.kind === 'account' ? (status?.account?.computers ?? []) : []
  const change = more && levelAnswer(level)
  const whose = ask.kind === 'account' ? ME : asked.whose
  const given = more ? change : whose ? { whose } : undefined
  const answer = async (yes: AskAnswer) => {
    setBusy(true)
    setError('')
    try {
      const call = answerCall(ask, yes, computers.map(({ endpoint }) => endpoint).filter((endpoint) => !left.has(endpoint)))
      if (call) await window.mousse.platformRequest.request(call.method, call.params)
      const { identity } = ask
      showToast({
        key: 'devices-change',
        message: yes ? (change ? `${more.name} has ${LEVEL_WORDS[change.level]} now` : `${ask.name} can use this computer`) : `${ask.name} was not let in`,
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
    more ? ask.name : ask.profile && `Profile ${ask.profile}`,
    more && `has ${levelWords(more, people!.tickable)}`,
    ask.shortId && `ID ${ask.shortId}`,
    ask.kind === 'account' && 'On your Mousse ID'
  ].filter(Boolean)
  return (
    <div className="who-box" data-mousse-decision="" data-device-node={ask.node}>
      {(titled || about.length > 0) && (
        <p className="ask-title">
          {titled && (
            <>
              <DeviceIcon phone={ask.phone} />
              <b>{askTitle(ask, people)}</b>
            </>
          )}
          <span className="who-muted" title={ask.shortId && 'It shows the same ID'}>
            {about.join(' · ')}
          </span>
        </p>
      )}
      {more ? (
        <div className="who">
          <LevelQuestion value={level} tickable={people!.tickable} disabled={busy} onChange={setLevel} />
        </div>
      ) : (
        ask.kind !== 'account' && asked.question
      )}
      {computers.length > 0 && (
        <fieldset className="ask-also">
          <legend>Also allow on</legend>
          {computers.map(({ endpoint, name }) => (
            <label key={endpoint} className="who-tick">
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
      <span className="who-actions">
        <button type="button" className="settings-btn" disabled={busy} onClick={onNo ?? (() => void answer(false))}>
          {noWords}
        </button>
        <button
          type="button"
          className="settings-btn ui-btn-primary"
          disabled={busy || !given}
          onClick={() => void answer(given!)}
        >
          Allow
        </button>
      </span>
    </div>
  )
}
