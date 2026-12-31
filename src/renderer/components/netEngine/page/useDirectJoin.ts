import { useEffect, useState } from 'react'
import { directAddress, directCode, groupedId, isDirectName, splitDirectAddress, type NetEngineDirectJoin, type NetEngineStatus } from '../../../../shared/netEngine/local'
import type { GivenAccess } from '../../../../shared/access'
import { useDaemonCall } from '../../devices/useDaemonCall'
import { directJoinText } from '../directJoinText'

/** The port Mousse listens on unless its owner changed it: used when the address names none. */
const USUAL_PORT = '47100'

function stepLine(join: NetEngineDirectJoin): string {
  switch (join.step) {
    case 'checking_code':
      return 'Checking the code…'
    case 'awaiting_approval':
      return 'Waiting for a yes there'
    default:
      return 'Connecting…'
  }
}

/** Pairing with an address and the code the other computer shows: one join, followed until it is done or failed. */
export function useDirectJoin(status: NetEngineStatus) {
  const { busy, error, setError, call } = useDaemonCall()
  const [started, setStarted] = useState<string>()
  const [cleared, setCleared] = useState<string>()
  // One still running from before (this page was closed, or Mousse restarted) is followed, not started again.
  const join =
    status.directJoins?.find((item) => item.join === started) ?? status.directJoins?.find((item) => !item.done && !item.error)
  const id = join?.join
  useEffect(() => {
    if (id) setStarted(id)
  }, [id])
  const done = !!join?.done
  useEffect(() => {
    if (done && id) void window.mousse.platformRequest.request('netEngine.join.direct.dismiss', { join: id }).catch(() => undefined)
  }, [done, id])
  const running = join && !join.done && !join.error ? join : undefined
  const triedHost = join?.address ? splitDirectAddress(join.address).host : ''
  const failure =
    join?.error && join.join !== cleared
      ? directJoinText(join.error, join.attemptsLeft, isDirectName(triedHost) ? triedHost : undefined)
      : error
  const clear = () => {
    setError('')
    if (join?.error) setCleared(join.join)
  }
  const connect = async (address: string, code: string, access: GivenAccess) => {
    clear()
    if (join?.error)
      void window.mousse.platformRequest.request('netEngine.join.direct.dismiss', { join: join.join }).catch(() => undefined)
    const typed = code && directCode(code)
    if (!typed) return setError('Type the 12-character code it shows.')
    const named = directAddress(address, '')
    const read = 'error' in named ? directAddress(address, USUAL_PORT) : named
    if ('error' in read) return setError(read.error)
    const answer = await call<{ join: string }>('netEngine.join.direct', { address: read.address, code: typed, access })
    if (answer) setStarted(answer.value.join)
  }
  return {
    busy,
    error: failure,
    clear,
    connect,
    running: running && {
      line: stepLine(running),
      /** The id this computer shows, for the other one to compare before its yes. */
      shortId: running.step === 'awaiting_approval' && running.shortId ? groupedId(running.shortId) : undefined,
      cancel: () => void call('netEngine.join.direct.cancel', { join: running.join })
    }
  }
}
