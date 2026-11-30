/**
 * Main's notifications for devices asking in on an open invitation: once per profile and request whichever windows
 * hear the daemon, none while a dialog in any window shows the invitation, and one when the last dialog showing it
 * closes (or its window goes) with the request still waiting. The daemon's event carries names and ids only.
 */
import { describe, expect, it } from 'vitest'
import { asksOf, createInviteAskNotices, type InviteAskTarget } from '../src/main/inviteAsks'

const LAPTOP = { invitation: 'inv1', request: 'r1', name: 'Laptop' }
const TABLET = { invitation: 'inv1', request: 'r2', name: 'Tablet' }

function notices() {
  const told: Array<InviteAskTarget & { name: string }> = []
  const it = createInviteAskNotices((target, name) => told.push({ ...target, name }))
  return { it, told }
}

describe('invite ask notifications in main', () => {
  it('tells each request once, however many windows hear the same list', () => {
    const { it: asks, told } = notices()
    asks.note('p1', [LAPTOP])
    // A second window's stream says the same thing.
    asks.note('p1', [LAPTOP])
    asks.note('p1', [LAPTOP, TABLET])
    expect(told).toEqual([
      { profileId: 'p1', invitation: 'inv1', request: 'r1', name: 'Laptop' },
      { profileId: 'p1', invitation: 'inv1', request: 'r2', name: 'Tablet' }
    ])
  })

  it('keeps profiles apart: the same request id in another profile is its own', () => {
    const { it: asks, told } = notices()
    asks.note('p1', [LAPTOP])
    asks.note('p2', [LAPTOP])
    expect(told.map((item) => item.profileId)).toEqual(['p1', 'p2'])
  })

  it('tells nothing while a dialog in any window shows the invitation, and tells it when the last one closes', () => {
    const { it: asks, told } = notices()
    asks.shown(1, 'p1', 'inv1', true)
    asks.shown(2, 'p1', 'inv1', true)
    asks.note('p1', [LAPTOP])
    expect(told).toEqual([])
    asks.shown(1, 'p1', 'inv1', false)
    expect(told).toEqual([])
    asks.shown(2, 'p1', 'inv1', false)
    expect(told.map((item) => item.request)).toEqual(['r1'])
  })

  it('tells a waiting request when the window whose dialog showed it goes', () => {
    const { it: asks, told } = notices()
    asks.shown(7, 'p1', 'inv1', true)
    asks.note('p1', [LAPTOP])
    asks.windowGone(7)
    expect(told.map((item) => item.request)).toEqual(['r1'])
  })

  it('tells nothing for a request answered before its dialog closed', () => {
    const { it: asks, told } = notices()
    asks.shown(1, 'p1', 'inv1', true)
    asks.note('p1', [LAPTOP])
    asks.note('p1', [])
    asks.shown(1, 'p1', 'inv1', false)
    expect(told).toEqual([])
  })

  it('reads only well-formed asks from the daemon event', () => {
    expect(asksOf({ kind: 'net-engine', profileId: 'p1' })).toBeUndefined()
    expect(asksOf({ asks: [LAPTOP, { invitation: 'x' }, null] })).toEqual([LAPTOP])
  })
})
