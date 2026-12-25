/**
 * What two computers may do on each other is one state for each way, made in one place (`deviceAccess`). Every mix of
 * facts there can be is tried here: each has to come out as one named state that says what can be done about it.
 */
import { describe, expect, it } from 'vitest'
import { ME } from '../../src/shared/accessByPerson'
import type { LinkKind } from '../../src/shared/netEngine/deviceState'
import { covers, deviceAccess, heardCovers, type AccessFacts, type AccessHeard, type DeviceAccess } from '../../src/shared/netEngine/deviceAccess'
import { LEVELS, type Level } from '../../src/shared/people'

/** As `accessMine` answers. */
const known = (level: Level, fresh = true, isMe = false): AccessHeard => ({ answer: { state: 'known', access: { level, isMe } }, fresh }) as AccessHeard
const refused = (fresh: boolean): AccessHeard => ({ answer: { state: 'refused' }, fresh })

/** Two computers paired both ways, each connected to the other, whose person may read there. */
const usual: AccessFacts = {
  link: 'connected', ssh: false, uses: true, online: true, open: true, heard: known('read'),
  granted: true, person: 'person_1', level: 'read', phone: false
}
const there = (facts: Partial<AccessFacts>) => deviceAccess({ ...usual, ...facts }).there
const here = (facts: Partial<AccessFacts>) => deviceAccess({ ...usual, ...facts }).here

describe('what this computer may do on the other one', () => {
  it('is the level the other one says, with what this one can ask for', () => {
    expect(there({})).toEqual({ kind: 'level', level: 'read', isMe: false, raise: ['full'], ask: { state: 'none' } })
    expect(there({ heard: known('full') })).toMatchObject({ level: 'full', isMe: false, raise: [] })
    expect(there({ heard: known('full', true, true) })).toMatchObject({ level: 'full', isMe: true, raise: [] })
  })

  it('is off until its owner gives some', () => {
    for (const heard of [refused(true), known('off')]) expect(there({ heard })).toMatchObject({ kind: 'level', level: 'off', raise: ['read', 'full'] })
    // Never let in at all: it can be asked while something is open to ask over.
    expect(there({ uses: false, online: false, heard: undefined })).toMatchObject({ kind: 'level', level: 'off', raise: ['read', 'full'] })
    expect(there({ uses: false, online: false, open: false, heard: undefined })).toMatchObject({ kind: 'offline', last: 'off' })
  })

  it('says when it is not known now, with what it was', () => {
    expect(there({ online: false })).toMatchObject({ kind: 'offline', last: 'read' })
    expect(there({ online: false, heard: undefined })).toEqual({ kind: 'offline', ask: { state: 'none' } })
    expect(there({ heard: undefined })).toEqual({ kind: 'reading', ask: { state: 'none' } })
    expect(there({ heard: known('full', false) })).toMatchObject({ kind: 'reading', last: 'full' })
  })

  it('keeps showing a request through every one of them', () => {
    const ask = { state: 'waiting', level: 'full' } as const
    for (const facts of [{}, { online: false }, { heard: undefined }, { heard: known('off') }, { link: 'pair_again' as const }])
      expect(there({ ...facts, ask })?.ask).toEqual(ask)
  })
})

describe('what the other device may do here', () => {
  it('is what its person may do, whether or not it is there', () => {
    expect(here({})).toEqual({ person: 'person_1', level: 'read', change: 'now' })
    expect(here({ person: ME, level: 'full' })).toEqual({ person: ME, level: 'full', change: 'now' })
    expect(here({ link: 'offline', online: false, open: false })).toEqual({ person: 'person_1', level: 'read', change: 'now' })
    // Nobody has said whose it is.
    expect(here({ person: undefined, level: 'off' })).toEqual({ level: 'off', change: 'now' })
  })

  it('says when what it may do does nothing, as the other one does not use this computer', () => {
    expect(here({ unused: true })).toMatchObject({ level: 'read', change: 'now', unused: true })
    // Nothing it has is left undone while it has nothing, or while the link itself needs something first.
    expect(here({ unused: true, level: 'off' })).not.toHaveProperty('unused')
    expect(here({ unused: true, link: 'pair_again' })).toEqual({ person: 'person_1', level: 'read', change: 'link' })
  })

  it('is off for one this computer only uses, and says whether it can be let in now', () => {
    const only = { granted: false, person: undefined, level: 'off' } as const
    expect(here(only)).toEqual({ level: 'off', change: 'now' })
    expect(here({ ...only, online: false })).toEqual({ level: 'off', change: 'offline' })
    expect(here({ ...only, open: false })).toEqual({ level: 'off', change: 'offline' })
    expect(here({ ...only, ssh: true })).toEqual({ level: 'off', change: 'one_way' })
  })

  it('is all there is for a phone: nothing runs on it', () => {
    expect(deviceAccess({ ...usual, phone: true })).toEqual({ here: { person: 'person_1', level: 'read', change: 'now' } })
  })
})

describe('every mix of facts', () => {
  const LINKS: Record<LinkKind, 'first' | 'after'> = {
    removing: 'first', pair_again: 'first', pairing: 'first', update: 'first',
    connected: 'after', half: 'after', connecting: 'after', offline: 'after', no_way: 'after', clock: 'after', ssh: 'after'
  }
  const bools = [false, true]
  const heards: Array<AccessHeard | undefined> = [undefined, ...bools.flatMap((fresh) => [refused(fresh), known('full', fresh, true), ...LEVELS.map((level) => known(level, fresh))])]
  const asks: Array<AccessFacts['ask']> = [undefined, ...(['waiting', 'declined', 'expired'] as const).map((state) => ({ state, level: 'full' as const }))]
  const whose: Array<Pick<AccessFacts, 'person' | 'level'>> = [{ level: 'off' }, { person: ME, level: 'full' }, ...LEVELS.map((level) => ({ person: 'person_1', level }))]

  /** What is wrong with `access` for `facts`; nothing when it is sound. */
  function wrong(facts: AccessFacts, { there, here }: DeviceAccess): string | undefined {
    const first = LINKS[facts.link] === 'first'
    // Here.
    if (first !== (here.change === 'link')) return 'the link comes first here'
    if (!first && facts.granted && here.change !== 'now') return 'whose it is can always be changed'
    if (!first && !facts.granted && (here.change === 'now') !== (!facts.ssh && facts.online && facts.open)) return 'letting it in takes a connection'
    if (here.level !== (facts.granted ? facts.level : 'off')) return 'its level here is its person’s, and nothing without being let in'
    if (here.person !== facts.person) return 'whose it is is lost'
    if (!!here.unused !== (!!facts.unused && !first && here.level !== 'off')) return 'access that does nothing is said to, and only that'
    // There.
    if (facts.phone) return there ? 'nothing runs on a phone' : undefined
    if (!there) return 'no state'
    if (JSON.stringify(there.ask) !== JSON.stringify(facts.ask ?? { state: 'none' })) return 'the request is lost'
    if (first) return there.kind === 'unavailable' && there.why === 'link' ? undefined : 'the link comes first there'
    const { answer, fresh } = facts.heard ?? {}
    switch (there.kind) {
      case 'unavailable':
        return there.why === 'one_way' && facts.ssh && !facts.uses ? undefined : 'unavailable with nothing in the way'
      case 'offline':
        return (facts.uses ? !facts.online : !facts.open) ? undefined : 'offline though it can be asked'
      case 'reading':
        return facts.uses && facts.online && !fresh ? undefined : 'reading with nothing to read'
      case 'level': {
        const has = answer?.state === 'known' && facts.uses ? answer.access : { level: 'off', isMe: false }
        if (facts.uses && !(facts.online && fresh)) return 'a level now that nobody said now'
        if (there.level !== has.level || there.isMe !== has.isMe) return 'another level than was said'
        if (there.raise.some((level) => covers(there.level, level))) return 'asking for what it has'
        if (!facts.open) return there.raise.length ? 'asking with nothing to ask over' : undefined
        // No dead end: whatever it does not have in full can be asked for.
        return there.level === 'full' || there.raise.includes('full') ? undefined : 'a dead end'
      }
    }
  }

  it('comes out as one state that says what can be done about it', () => {
    const seen = new Set<string>(), problems = new Map<string, AccessFacts>()
    let tried = 0
    for (const link of Object.keys(LINKS) as LinkKind[])
      for (const ssh of bools) for (const uses of bools) for (const online of bools) for (const open of bools)
        for (const heard of heards) for (const ask of asks) for (const granted of bools) for (const unused of bools)
          for (const person of whose) for (const phone of bools) {
            const facts: AccessFacts = { link, ssh, uses, online, open, ...(heard ? { heard } : {}), ...(ask ? { ask } : {}), granted, unused, ...person, phone }
            const access = deviceAccess(facts)
            tried++
            seen.add(access.there?.kind ?? 'phone')
            const why = wrong(facts, access)
            if (why && !problems.has(why)) problems.set(why, facts)
          }
    expect([...problems]).toEqual([])
    expect(tried).toBeGreaterThan(200_000)
    // Each state there is can be reached.
    expect([...seen].sort()).toEqual(['level', 'offline', 'phone', 'reading', 'unavailable'])
  })
})

it('a request is met by the level it asks for or more, and by none that is off', () => {
  const has = (heard: AccessHeard) => (['read', 'full'] as const).filter((level) => heardCovers(heard, level))
  expect([known('full'), known('read'), known('off'), refused(true)].map(has)).toEqual([['read', 'full'], ['read'], [], []])
})
