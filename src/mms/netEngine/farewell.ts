import { engineLimits } from './limits'
import { EngineClient, type EngineClientPort } from './session/client'
import { ACCESS_FEATURE, type EngineConnection } from './session/transport'

/**
 * Tells the computer `connection` goes to that this one removed the pairing (`access.state`, neither side of it left),
 * and waits until it heard: true only then. The connection serves nothing else, and is closed after. `still` is asked
 * right before it is said: a pairing made again meanwhile is not told off. `hurry`: a new pairing with it waits. What was
 * not said yet is not said any more, and what was said has `accessHeardMs` left to be heard.
 */
export async function sayRemoved(
  connection: EngineConnection,
  port: EngineClientPort,
  name: string,
  still: () => boolean,
  hurry: AbortSignal
): Promise<boolean> {
  const client = new EngineClient(connection, port)
  const drop = (): void => client.close('cancelled')
  hurry.addEventListener('abort', drop)
  try {
    const said = await client.hello(name)
    if (hurry.aborted || !said.features.includes(ACCESS_FEATURE) || !still()) return false
    hurry.removeEventListener('abort', drop)
    const channel = client.openAccess()
    return await new Promise<boolean>((resolve) => {
      let timer = setTimeout(() => resolve(false), engineLimits().helloDeadlineMs)
      hurry.addEventListener('abort', () => {
        clearTimeout(timer)
        timer = setTimeout(() => resolve(false), engineLimits().accessHeardMs)
      })
      const settle = (heard: boolean): void => {
        clearTimeout(timer)
        resolve(heard)
      }
      channel.onMessage((message) => {
        if (message.header.t === 'access.heard') settle(true)
      })
      channel.onEnd(() => settle(false))
      channel.send({ t: 'access.state', granted: false, uses: false })
    })
  } finally {
    client.close('peer_forgotten')
  }
}
