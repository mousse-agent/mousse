import { describe, expect, it } from 'vitest'
import { deviceLinks, linkState, outSide, type LinkFacts } from '../../src/shared/netEngine/deviceState'

const PROBLEMS: Partial<LinkFacts> = {
  certificateWindow: true,
  sshParked: 'auth_denied',
  unreachable: 'in',
  notAccepted: true
}
const facts = (over: Partial<LinkFacts>): LinkFacts => ({ state: 'offline', online: false, ...over })

describe('the one state of a link', () => {
  // Left: what the service says at once. Right: the only state a person sees.
  it.each<[string, Partial<LinkFacts>, string]>([
    ['removing beats everything', { state: 'removing', keyReplaced: true, needsUpdate: { who: 'there', since: 1 } }, 'removing'],
    ['an old key beats a version gap', { keyReplaced: true, needsUpdate: { who: 'there', since: 1 } }, 'pair_again'],
    ['a version gap beats what it caused', { needsUpdate: { who: 'here', since: 1 }, ...PROBLEMS }, 'update'],
    ['a device that works is never called broken', { state: 'connected', online: true, ...PROBLEMS }, 'connected'],
    ['removed there beats a half link', { state: 'connecting', online: true, ...PROBLEMS }, 'pair_again'],
    ['one direction down for long is not "connecting"', { state: 'connecting', unreachable: 'out' }, 'half'],
    ['one direction just down is', { state: 'connecting' }, 'connecting'],
    ['a pairing that is not finished is not offline', { state: 'finishing', stuck: true }, 'pairing'],
    ['a wrong clock', { certificateWindow: true, sshParked: 'auth_denied' }, 'clock'],
    ['an SSH sign-in only the owner can fix', { sshParked: 'host_key_changed' }, 'ssh'],
    ['nothing known', {}, 'offline']
  ])('%s', (_name, over, kind) => {
    expect(linkState(facts(over)).kind).toBe(kind)
  })

  it('says every way is off only while nothing connects it', () => {
    expect(linkState(facts({}), true).kind).toBe('no_way')
    expect(linkState(facts({ state: 'connected', online: true }), true).kind).toBe('connected')
  })

  it('tells apart who ended this computer’s use of a device', () => {
    expect(outSide({ direction: 'in', outEnded: 'here' })).toBe('stopped')
    expect(outSide({ direction: 'in', outEnded: 'there' })).toBe('refused')
    expect(outSide({ direction: 'in' })).toBe('never')
    // An open question wins over how it ended before.
    expect(outSide({ direction: 'in', outEnded: 'here', other: { offer: 'ask', asked: 'waiting' } })).toBe('asking')
  })
})

describe('one entry per device', () => {
  const row = (node: string, deviceId: string | undefined, over: Partial<LinkFacts> = {}) => ({ node, deviceId, ...facts(over) })

  it('shows two pairings with one device once, as the one that works, and keeps the other for Remove', () => {
    const old = row('old', 'a', { keyReplaced: true })
    const works = row('works', 'a', { state: 'connected', online: true })
    const other = row('other', 'b')
    expect(deviceLinks([old, other, works])).toEqual([
      { device: works, others: [old] },
      { device: other, others: [] }
    ])
  })

  it('never joins devices the service gave no id', () => {
    expect(deviceLinks([row('x', undefined), row('y', undefined)])).toHaveLength(2)
  })
})
