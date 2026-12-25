import { expect, it } from 'vitest'
import type { PeopleView } from '../../src/shared/people'
import { turnSendersFrom } from '../../src/renderer/hooks/useTurnSenders'

it('reads an unexpected answer about who sent a turn as no senders', () => {
  expect(turnSendersFrom(undefined)).toEqual({})
  expect(turnSendersFrom({ runs: { x: { node: 'nod_build', name: '' }, y: null as never } })).toEqual({})
})

it('names the person where a turn is somebody else’s, and only the device where it is mine', () => {
  const at = (device: string) => ({ device, name: device, kind: 'computer', direction: 'both', online: true }) as const
  const people: PeopleView = {
    people: [{ id: 'me', name: 'Me', level: 'full', projects: null, devices: [at('nod_mine')] }, { id: 'p1', name: 'Ravi', level: 'full', projects: null, devices: [at('nod_his')] }],
    unplaced: [],
    tickable: [],
    mayChange: true
  }
  const runs = { a: { node: 'nod_mine', name: 'Laptop' }, b: { node: 'nod_his', name: 'Tower' } } as never
  expect(turnSendersFrom({ runs }, people)).toEqual({ a: { device: 'Laptop' }, b: { device: 'Tower', person: 'Ravi' } })
})
