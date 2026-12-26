import { useEffect, useState } from 'react'
import type { BridgeAccessThere } from '../../../../shared/net/local'

/** A computer of the old networking says nothing when what it allows changed, so it is asked now and then. */
const REFRESH_MS = 30_000
/** While it lets this computer do nothing, whoever looks at the page waits for exactly that to change. */
const REFRESH_OFF_MS = 5_000

/** Whether the device's owner switched this computer off there: the pairing stays, and nothing works until it is on again. */
export const offThere = (there: BridgeAccessThere | undefined): boolean =>
  there?.state === 'refused' || there?.state === 'not_connected' || (there?.state === 'known' && there.access.level === 'off')

/** What this computer may do on `node`, a device of the old networking, as that computer says it now; undefined until it answered. */
export function useAccessThere(node: string | undefined): BridgeAccessThere | undefined {
  const [answer, setAnswer] = useState<{ node: string; there: BridgeAccessThere }>()
  const there = answer && answer.node === node ? answer.there : undefined
  const every = offThere(there) ? REFRESH_OFF_MS : REFRESH_MS
  useEffect(() => {
    if (!node) return
    let live = true
    const ask = () =>
      void window.mousse.platformRequest
        .request<BridgeAccessThere>('bridge.access.there', { node })
        .then((there) => live && setAnswer({ node, there }))
        .catch(() => undefined)
    ask()
    const timer = setInterval(ask, every)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [node, every])
  return there
}
