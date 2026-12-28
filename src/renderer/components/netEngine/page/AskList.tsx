import type { AccessView } from '../../../../shared/access'
import type { DeviceAsk } from '../../../../shared/netEngine/asks'
import type { NetEngineStatus } from '../../../../shared/netEngine/local'
import { AskBox } from './Ask'
import { answerCall } from './asks'
import { usePage } from './pageApi'

/** What waits for a yes on the computer whose page it is, above its devices: each with its question, or that it is being let in. */
export function AskList({
  asks,
  access,
  status,
  refuse,
  onDone
}: {
  asks: readonly DeviceAsk[]
  access: AccessView | undefined
  status?: NetEngineStatus
  /** What a no to this one is instead of an answer. */
  refuse?: (ask: DeviceAsk) => { noWords: string; onNo: () => void } | undefined
  onDone: (yes: boolean) => void
}) {
  const { act, fail, busy, place } = usePage()
  return asks.map((ask) => {
    if (!ask.letting)
      return (
        <section key={ask.request} className="dp-ask" aria-label={ask.name}>
          {/* An answer that came too late takes its box away: the page says why. */}
          <AskBox ask={ask} access={access} status={status} {...refuse?.(ask)} onError={fail} onDone={onDone} />
        </section>
      )
    const cancel = answerCall(ask, undefined, { there: place.node })
    return (
      <p key={ask.request} className="dp-note">
        <span>You let {ask.name} in. It shows up as soon as it’s connected.</span>
        {cancel && (
          <button type="button" className="dp-text" disabled={busy} onClick={() => void act(cancel.method, cancel.params)}>
            Cancel
          </button>
        )}
      </p>
    )
  })
}
