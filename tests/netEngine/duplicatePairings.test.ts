import { afterAll, describe, expect, it } from 'vitest'
import { personHere } from '../access/people'
import { Fabric, type Computer } from './checks/harness'

let made = 0

describe('two pairings with one computer', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 120_000)

  function computer(name: string, devices = fabric): Promise<Computer> {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    devices.network.routes.set(identity, [`tcp://192.168.77.${++made}:47100`])
    devices.network.ports.set(identity, 47100)
    return devices.computer(name)
  }

  it('turning a device off, on or down counts for every pairing with it', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    const endpoint = '7'.repeat(64)
    const owner = await computer('both-owner', fabric)
    const pair = (grant: string) => owner.mms.netEngine.pair({ endpoint, fingerprint: endpoint.slice(0, 8), grant, name: 'agibook', state: 'connected' }).localId
    const [shown, other] = [pair('9001'), pair('9002')]
    const levels = () => [shown, other].map((node) => personHere(owner, node).level)
    expect(levels()).toEqual(['off', 'off'])
    for (const level of ['full', 'off', 'read'] as const) {
      const { id, name } = personHere(owner, shown)
      if (name) await owner.dispatch('people.change', { person: id, level }, true)
      else await owner.dispatch('people.place', { device: shown, whose: { name: 'Kim', level } }, true)
      expect(levels()).toEqual([level, level])
    }
  }, 120_000)
})
