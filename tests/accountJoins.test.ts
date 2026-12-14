import { describe, expect, it } from 'vitest'
import { accountJoinText, createAccountJoinNotices, joinsOf } from '../src/main/accountJoins'

// A phone joined this computer's Mousse Plus account and can use this computer with no pairing: main tells it once per
// join across every window, never as a prompt, so a phone someone else added is seen.

describe('the "a phone joined your Plus account" notice', () => {
  it('reads the joins of a net-engine notify event, and nothing else', () => {
    expect(joinsOf({ kind: 'net-engine', joins: [{ id: 'j1', platform: 'android' }, { id: 2 }, null] })).toEqual([
      { id: 'j1', platform: 'android' }
    ])
    expect(joinsOf({ kind: 'net-engine' })).toBeUndefined()
    expect(joinsOf(null)).toBeUndefined()
  })

  it('tells each join once per profile, whichever windows hear it', () => {
    const told: Array<[string, string]> = []
    const notices = createAccountJoinNotices((profileId, join) => told.push([profileId, join.id]))
    notices.note('p1', [{ id: 'j1', platform: 'android' }])
    notices.note('p1', [{ id: 'j1', platform: 'android' }])
    notices.note('p1', [
      { id: 'j1', platform: 'android' },
      { id: 'j2', platform: 'ios' }
    ])
    notices.note('p2', [{ id: 'j1', platform: 'android' }])
    expect(told).toEqual([
      ['p1', 'j1'],
      ['p1', 'j2'],
      ['p2', 'j1']
    ])
  })

  it('names the platform when it knows it', () => {
    expect(accountJoinText('android')).toBe('A phone (Android) joined your Mousse Plus account and can use this computer.')
    expect(accountJoinText('ios')).toBe('A phone (iPhone) joined your Mousse Plus account and can use this computer.')
    expect(accountJoinText('')).toBe('A phone joined your Mousse Plus account and can use this computer.')
  })
})
