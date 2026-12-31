/** What another computer offers can change while the two stay connected: a remembered "no" is asked once more. */
import { expect, it, vi } from 'vitest'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import type { NodeId } from '../../../../src/shared/net/ids'

const node = 'nod_bbbbbbbbbbbbbbbbbbbbbbbbbb' as NodeId

function client() {
  const session = { state: () => 'open' } as never
  const routed = new RoutedClient({
    session: () => session,
    changed: () => new Promise(() => undefined),
    computer: () => ({ node, name: 'AGIbook' }),
    signal: new AbortController().signal
  } as never)
  const info = vi.spyOn(routed as unknown as { infoWithSignal: () => Promise<unknown> }, 'infoWithSignal')
  return { routed, info }
}

it('asks once more when the remembered answer does not offer the computer Group calls, and takes the new one', async () => {
  const { routed, info } = client()
  info.mockResolvedValueOnce({ routed: {} }).mockResolvedValueOnce({ routed: { 'groups.computer.personal.list': 1 } })
  expect(await routed.computerGroupVersion(node)).toBe(1)
  expect(info).toHaveBeenCalledTimes(2)
})

it('asks no more than once more, and answers not offered when it still is not', async () => {
  const { routed, info } = client()
  info.mockResolvedValue({ routed: {} })
  expect(await routed.computerGroupVersion(node)).toBeUndefined()
  expect(info).toHaveBeenCalledTimes(2)
})

it('does not ask again when the calls are offered', async () => {
  const { routed, info } = client()
  info.mockResolvedValue({ routed: { 'groups.computer.personal.list': 1 } })
  expect(await routed.computerGroupVersion(node)).toBe(1)
  expect(info).toHaveBeenCalledTimes(1)
})
