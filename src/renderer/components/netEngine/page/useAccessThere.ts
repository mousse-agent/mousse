import { useEffect, useState } from 'react'
import type { BridgeAccessThere } from '../../../../shared/net/local'

/** The other computer may change what it allows at any time, and tells nobody; what this computer noticed (`noticed`) asks at once. */
const REFRESH_MS = 30_000

/** What this computer may do on `node`, as that computer says it now; undefined until it answered. */
export function useAccessThere(node: string | undefined, online: boolean, noticed?: string): BridgeAccessThere | undefined {
  const [answer, setAnswer] = useState<{ node: string; there: BridgeAccessThere }>()
  useEffect(() => {
    if (!node) return
    let live = true
    const ask = () =>
      void window.mousse.platformRequest
        .request<BridgeAccessThere>('bridge.access.there', { node })
        .then((there) => live && setAnswer({ node, there }))
        .catch(() => undefined)
    ask()
    const timer = online ? setInterval(ask, REFRESH_MS) : undefined
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [node, online, noticed])
  return answer && answer.node === node ? answer.there : undefined
}
