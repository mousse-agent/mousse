import { useCallback, useEffect, useState } from 'react'
import type { NetEngineStatus, NetEngineWay, NetEngineWayReadiness } from '../../../../shared/netEngine/local'
import { useDaemonCall } from '../../devices/useDaemonCall'
import { WAY_ORDER } from '../ways'

export interface WaysIn {
  /** Every way a new device can come in by, nearest first; undefined until the helper said. */
  list?: NetEngineWayReadiness[]
  busy: boolean
  error: string
  /** Turns the same network or Tailscale on for this computer, then reads the ways again. */
  turnOn: (way: NetEngineWay) => Promise<void>
}

/** The ways this computer has and whether each is ready, read again when what it listens on changes. */
export function useWaysIn(ready: boolean, status: NetEngineStatus | undefined): WaysIn {
  const { busy, error, call } = useDaemonCall()
  const [list, setList] = useState<NetEngineWayReadiness[]>()
  const [round, setRound] = useState(0)
  const reach = JSON.stringify([status?.reach ?? null, status?.cloudflare?.state ?? null])
  const load = useCallback(async () => {
    const answer = await call<{ ways: NetEngineWayReadiness[] }>('netEngine.routes.available', {})
    if (answer) setList([...answer.value.ways].sort((a, b) => WAY_ORDER.indexOf(a.way) - WAY_ORDER.indexOf(b.way)))
  }, [call])
  useEffect(() => {
    if (ready) void load()
  }, [ready, load, round, reach])
  const turnOn = async (way: NetEngineWay) => {
    if (await call('netEngine.routes.config', way === 'lan' ? { lan: true } : { tailnet: true })) setRound((value) => value + 1)
  }
  return { list, busy, error, turnOn }
}
