import { deviceModeLimitText } from '../../shared/bridge/deviceLimit'
import { parseQualifiedId } from '../../shared/threadRef'
import type { ThreadRunsOn } from '../../shared/types'
import { useComputer } from '../lib/computers'
import { openThread } from '../lib/openThread'
import './subagentComposerBanner.css'

/**
 * Top of the composer of a remote subagent's thread (issue #469). Its turns run on another computer than the one that
 * lists it, so this thread only shows what it was asked and what it answered; the line says where it runs, by the name
 * its badge has, and opens its thread there, where a person writes to it and answers its questions. When that computer's
 * limit made it run in a stricter mode than was asked, it says so and where that is changed.
 */
export function RemoteSubagentNotice({ threadId, runsOn }: { threadId?: string; runsOn: ThreadRunsOn | undefined }) {
  const known = useComputer(runsOn?.local ? undefined : runsOn?.node)
  // The limit is the one for the computer that started it, which is another one when the thread is of its list.
  const startedOn = threadId ? parseQualifiedId(threadId)?.node : undefined
  const starter = useComputer(startedOn)
  if (!runsOn) return null
  const name = runsOn.local ? 'this computer' : known?.name ?? runsOn.computerName
  const there = runsOn.local ? '' : ' there'
  return (
    <div className="composer-banner" role="status">
      {runsOn.ref ? (
        <button
          type="button"
          className="composer-banner-row"
          aria-label={`This subagent runs on ${name}. Open its thread${there}`}
          onClick={() => void openThread(runsOn.ref!)}
        >
          <span className="composer-banner-text">This subagent runs on {name}. Open its thread{there} to follow it or write to it.</span>
        </button>
      ) : (
        <div className="composer-banner-row">
          <span className="composer-banner-text">
            {runsOn.unpaired
              ? `This subagent runs on ${name}. This computer isn't connected to it, so its thread can't be opened here.`
              : `This subagent is starting on ${name}.`}
          </span>
        </div>
      )}
      {runsOn.modeLimit && (
        <div className="composer-banner-row">
          <span className="composer-banner-text wraps">
            {deviceModeLimitText(runsOn.modeLimit, name, startedOn ? starter?.name ?? 'the computer that started it' : undefined)}{' '}
            {runsOn.local ? 'You can change that in Settings → Devices.' : `You can change that on ${name}, in Settings → Devices.`}
          </span>
        </div>
      )}
    </div>
  )
}
