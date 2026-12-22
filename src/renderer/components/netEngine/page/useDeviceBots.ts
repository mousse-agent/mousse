import { useCallback, useEffect, useState } from 'react'
import type { BotLook } from '../../../../shared/bots/personal/look'
import type { PlatformRequestMethod } from '../../../../shared/platform'

/** One bot of this computer, and whether the device can use it. */
export interface DeviceBot {
  botId: string
  name: string
  look: BotLook
  on: boolean
  /** The bot is on every device of this owner, also ones added later. */
  every?: true
}

const GET = 'bots.forDevice.get' as PlatformRequestMethod
export const SET_DEVICE_BOTS = 'bots.forDevice.set' as PlatformRequestMethod

/** This computer's bots as `node` gets them, read again whenever `again` changes. Undefined until they are read. */
export function useDeviceBots(node: string | undefined, again: unknown) {
  const [read, setRead] = useState<{ node: string; bots: DeviceBot[] | null }>()
  const load = useCallback(async () => {
    if (!node) return
    const bots = await window.mousse.platformRequest
      .request<{ bots: DeviceBot[] }>(GET, { node })
      .then((answer) => answer.bots)
      .catch(() => null)
    setRead((held) => (bots === null && held?.node === node ? held : { node, bots }))
  }, [node])
  useEffect(() => void load(), [load, again])
  return { bots: read && read.node === node ? read.bots : undefined, load }
}

/** How many of them it can use, as the card says it. */
export function botsWord(bots: readonly DeviceBot[]): string {
  const on = bots.filter((bot) => bot.on).length
  return on === 0 ? 'None' : on === bots.length ? 'All' : `${on} of ${bots.length}`
}
