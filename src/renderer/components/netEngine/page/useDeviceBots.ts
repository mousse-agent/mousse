import { useCallback, useEffect, useState } from 'react'
import type { BotsForDeviceView } from '../../../../shared/bots/personal/deviceAccess'
import { personalBotsEvents } from '../../../services/personalBotsClient'

/** One bot of this computer, and whether the device can use it. */
export type DeviceBot = BotsForDeviceView['bots'][number]

const GET = 'bots.forDevice.get'
export const SET_DEVICE_BOTS = 'bots.forDevice.set'

/**
 * This computer's bots as `node` gets them, read again whenever `again` changes or a bot here does (another computer may
 * have set them). Undefined until they are read.
 */
export function useDeviceBots(node: string | undefined, again: unknown) {
  const [read, setRead] = useState<{ node: string; bots: DeviceBot[] | null }>()
  const load = useCallback(async () => {
    if (!node) return
    const bots = await window.mousse.platformRequest
      .request<BotsForDeviceView>(GET, { node })
      .then((answer) => answer.bots)
      .catch(() => null)
    setRead((held) => (bots === null && held?.node === node ? held : { node, bots }))
  }, [node])
  useEffect(() => void load(), [load, again])
  useEffect(() => {
    if (!node) return
    return personalBotsEvents().onChanged?.(({ remote, marks, grant, reach }) => {
      if (!remote && !marks && !grant && !reach) void load()
    })
  }, [node, load])
  const here = read?.node === node
  // The same bots for every device: the last one had some, so this one's are on their way.
  return { bots: here ? read?.bots : undefined, coming: !here && !!read?.bots?.length, load }
}
