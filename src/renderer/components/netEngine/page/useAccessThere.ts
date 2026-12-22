import { useEffect, useState } from 'react'
import type { BridgeAccessThere } from '../../../../shared/net/local'

/**
 * The other computer says when what it allows changed, and `noticed` moves: it is asked at once. It is asked now and then
 * too, for a notice that was lost with its connection.
 */
const REFRESH_MS = 30_000
/** While it lets this computer do nothing, whoever looks at the page waits for exactly that to change. */
const REFRESH_OFF_MS = 5_000

/** Whether the device's owner switched this computer off there: the pairing stays, and nothing works until it is on again. */
export const offThere = (there: BridgeAccessThere | undefined): boolean =>
  there?.state === 'refused' || there?.state === 'not_connected' || (there?.state === 'known' && there.access.blocked)

/** What this computer may do on `node`, as that computer says it now; undefined until it answered. */
export function useAccessThere(node: string | undefined, online: boolean, noticed: string): BridgeAccessThere | undefined {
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
    const timer = online ? setInterval(ask, every) : undefined
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [node, online, noticed, every])
  return there
}
