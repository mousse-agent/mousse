/**
 * What two computers may do on each other is one state for each way, made in one place (`deviceAccess`). Every mix of
 * facts there can be is tried here: each has to come out as one named state that says what can be done about it.
 */
import { describe, expect, it } from 'vitest'
import { ACCESS_PRESETS, accessPreset, type AccessPresetFields } from '../../src/shared/net/accessPresets'
import type { LinkKind } from '../../src/shared/netEngine/deviceState'
import { covers, deviceAccess, heardCovers, narrower, type AccessFacts, type AccessHeard, type AccessLevelNow, type DeviceAccess } from '../../src/shared/netEngine/deviceAccess'

const fields = (id: 'view' | 'work' | 'full'): AccessPresetFields => ({ ...accessPreset(id).fields })
/** Work on threads and terminals, but no editor: none of the three. */
const custom: AccessPresetFields = { ...fields('work'), terminal: true }
/** As `accessMine` answers: no thread there passes while it is blocked, or while no device may work there. */
const known = (access: AccessPresetFields, { blocked = false, off = false } = {}, fresh = true): AccessHeard =>
  ({ answer: { state: 'known', access: { ...access, blocked, off, threads: !blocked && !off } }, fresh }) as AccessHeard
const refused = (fresh: boolean): AccessHeard => ({ answer: { state: 'refused' }, fresh })

/** Two computers paired both ways, each connected to the other with Work on threads. */
const usual: AccessFacts = {
  link: 'connected', ssh: false, uses: true, online: true, open: true, heard: known(fields('work')),
  granted: true, policy: { ...fields('work'), blocked: false }, phone: false
}
const there = (facts: Partial<AccessFacts>) => deviceAccess({ ...usual, ...facts }).there
const here = (facts: Partial<AccessFacts>) => deviceAccess({ ...usual, ...facts }).here

describe('what this computer may do on the other one', () => {
  it('is the level the other one says, with what this one can give up and ask for', () => {
    expect(there({})).toEqual({ kind: 'level', level: 'work', lower: ['none', 'view'], raise: ['full'], ask: { state: 'none' } })
    expect(there({ heard: known(fields('view')) })).toMatchObject({ level: 'view', lower: ['none'], raise: ['work', 'full'] })
    expect(there({ heard: known(fields('full')) })).toMatchObject({ level: 'full', lower: ['none', 'view', 'work'], raise: [] })
    expect(there({ heard: known(custom) })).toEqual({ kind: 'level', level: 'custom', lower: ['none', 'view', 'work'], raise: ['full'], ask: { state: 'none' } })
    // Threads can't be started with everything that is a level of its own.
    expect(there({ heard: known({ ...fields('view'), terminal: true }) })).toMatchObject({ level: 'custom', noWork: true })
  })

  it('is none until its owner gives some: a new computer of the Mousse ID, or one that was turned off there', () => {
    for (const heard of [refused(true), known(fields('work'), { blocked: true })])
      expect(there({ heard })).toMatchObject({ kind: 'level', level: 'none', lower: [], raise: ['view', 'work', 'full'] })
    // Never let in at all: it can be asked while something is open to ask over.
    expect(there({ uses: false, online: false, heard: undefined })).toMatchObject({ kind: 'level', level: 'none', raise: ['view', 'work', 'full'] })
    expect(there({ uses: false, online: false, open: false, heard: undefined })).toMatchObject({ kind: 'offline', last: 'none' })
  })

  it('says when it is not known now, with what it was', () => {
    expect(there({ online: false })).toMatchObject({ kind: 'offline', last: 'work' })
    expect(there({ online: false, heard: undefined })).toEqual({ kind: 'offline', ask: { state: 'none' } })
    expect(there({ heard: undefined })).toEqual({ kind: 'reading', ask: { state: 'none' } })
    expect(there({ heard: known(fields('view'), {}, false) })).toMatchObject({ kind: 'reading', last: 'view' })
  })

  it('is off when that computer lets no other one work there, whatever this one’s level is', () => {
    expect(there({ heard: known(fields('full'), { off: true }) })).toEqual({ kind: 'off', ask: { state: 'none' } })
    // Also with no access of its own: a yes there would change nothing.
    expect(there({ heard: known(fields('full'), { off: true, blocked: true }) })).toEqual({ kind: 'off', ask: { state: 'none' } })
    // That is not a level it had, so it is not shown as one later.
    expect(there({ online: false, heard: known(fields('full'), { off: true }) })).toEqual({ kind: 'offline', ask: { state: 'none' } })
  })

  it('keeps showing a request through every one of them', () => {
    const ask = { state: 'waiting', level: 'full' } as const
    for (const facts of [{}, { online: false }, { heard: undefined }, { heard: known(fields('work'), { off: true }) }, { link: 'pair_again' as const }])
      expect(there({ ...facts, ask })?.ask).toEqual(ask)
  })
})

describe('what the other device may do here', () => {
  it('is its settings here, and none while they are switched off, with what it gets back', () => {
    expect(here({})).toEqual({ level: 'work', change: 'now' })
    expect(here({ policy: { ...custom, blocked: false } })).toEqual({ level: 'custom', change: 'now' })
    expect(here({ policy: { ...fields('full'), blocked: true } })).toEqual({ level: 'none', kept: 'full', change: 'now' })
    // This owner decides it whether or not the other one is there.
    expect(here({ link: 'offline', online: false, open: false })).toEqual({ level: 'work', change: 'now' })
  })

  it('says when what it may do does nothing, as the other one does not use this computer', () => {
    expect(here({ unused: true })).toEqual({ level: 'work', change: 'now', unused: true })
    // Nothing it has is left undone while it has nothing, or while the link itself needs something first.
    expect(here({ unused: true, policy: { ...fields('work'), blocked: true } })).toEqual({ level: 'none', kept: 'work', change: 'now' })
    expect(here({ unused: true, link: 'pair_again' })).toEqual({ level: 'work', change: 'link' })
  })

  it('is none for one this computer only uses, and says whether it can be let in now', () => {
    expect(here({ granted: false })).toEqual({ level: 'none', change: 'now' })
    expect(here({ granted: false, online: false })).toEqual({ level: 'none', change: 'offline' })
    expect(here({ granted: false, open: false })).toEqual({ level: 'none', change: 'offline' })
    expect(here({ granted: false, ssh: true })).toEqual({ level: 'none', change: 'one_way' })
  })

  it('is all there is for a phone: nothing runs on it', () => {
    expect(deviceAccess({ ...usual, phone: true })).toEqual({ here: { level: 'work', change: 'now' } })
  })
})

describe('every mix of facts', () => {
  const LINKS: Record<LinkKind, 'first' | 'after'> = {
    removing: 'first', pair_again: 'first', pairing: 'first', update: 'first',
    connected: 'after', half: 'after', connecting: 'after', offline: 'after', no_way: 'after', clock: 'after', ssh: 'after'
  }
  const bools = [false, true]
  const settings = [...ACCESS_PRESETS.map((preset) => preset.fields), custom]
  const heards: Array<AccessHeard | undefined> = [
    undefined,
    ...bools.flatMap((fresh) => [
      refused(fresh),
      ...settings.flatMap((access) => bools.flatMap((blocked) => bools.map((off) => known(access, { blocked, off }, fresh))))
    ])
  ]
  const asks: Array<AccessFacts['ask']> = [undefined, ...(['waiting', 'declined', 'expired'] as const).map((state) => ({ state, level: 'work' as const }))]
  const policies = settings.flatMap((policy) => bools.map((blocked) => ({ ...policy, blocked })))

  /** What is wrong with `access` for `facts`; nothing when it is sound. */
  function wrong(facts: AccessFacts, { there, here }: DeviceAccess): string | undefined {
    const first = LINKS[facts.link] === 'first'
    // Here.
    if (first !== (here.change === 'link')) return 'the link comes first here'
    if (!first && facts.granted && here.change !== 'now') return 'its settings here can always be changed'
    if (!first && !facts.granted && (here.change === 'now') !== (!facts.ssh && facts.online && facts.open)) return 'letting it in takes a connection'
    if (!facts.granted && here.level !== 'none') return 'a level here without being let in'
    if (facts.granted && (here.level === 'none') !== facts.policy.blocked) return 'none here is what switched off means'
    if ((here.kept !== undefined) !== (facts.granted && facts.policy.blocked)) return 'what it gets back is shown with none, and only then'
    if (!!here.unused !== (!!facts.unused && !first && here.level !== 'none')) return 'access that does nothing is said to, and only that'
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
      case 'off':
        return answer?.state === 'known' && answer.access.off ? undefined : 'off without being told so'
      case 'level': {
        const has = answer?.state === 'known' && !answer.access.blocked && facts.uses ? answer.access : undefined
        if (facts.uses && !(facts.online && fresh)) return 'a level now that nobody said now'
        if (facts.uses && answer?.state === 'known' && answer.access.off) return 'a level where no device may work'
        if ((there.level === 'none') !== !has) return 'none is what no access means'
        if (there.lower.some((level) => level !== 'none' && !(has && narrower(has, accessPreset(level).fields)))) return 'giving up something it does not have'
        if (there.raise.some((level) => has && covers(has, accessPreset(level).fields))) return 'asking for what it has'
        if (!has && there.lower.length) return 'nothing to give up'
        if (has && !there.lower.includes('none')) return 'access can always be given up'
        if (!facts.open) return there.raise.length ? 'asking with nothing to ask over' : undefined
        // No dead end: whatever it does not have in full can be asked for.
        return !has || !covers(has, accessPreset('full').fields) ? (there.raise.includes('full') ? undefined : 'a dead end') : undefined
      }
    }
  }

  it('comes out as one state that says what can be done about it', () => {
    const seen = new Set<string>(), problems = new Map<string, AccessFacts>()
    let tried = 0
    for (const link of Object.keys(LINKS) as LinkKind[])
      for (const ssh of bools) for (const uses of bools) for (const online of bools) for (const open of bools)
        for (const heard of heards) for (const ask of asks) for (const granted of bools) for (const unused of bools)
          for (const policy of policies) for (const phone of bools) {
            const facts: AccessFacts = { link, ssh, uses, online, open, ...(heard ? { heard } : {}), ...(ask ? { ask } : {}), granted, unused, policy, phone }
            const access = deviceAccess(facts)
            tried++
            seen.add(`${access.there?.kind ?? 'phone'} ${access.here.change}`)
            const why = wrong(facts, access)
            if (why && !problems.has(why)) problems.set(why, facts)
          }
    expect([...problems]).toEqual([])
    expect(tried).toBeGreaterThan(500_000)
    // Each state there is can be reached.
    const kinds = new Set([...seen].map((state) => state.split(' ')[0]))
    expect([...kinds].sort()).toEqual(['level', 'off', 'offline', 'phone', 'reading', 'unavailable'])
  })
})

describe('comparing two levels', () => {
  it('goes setting by setting, so neither of two that each allow something else is less', () => {
    const shell: AccessPresetFields = { ...fields('view'), terminal: true }
    expect(covers(fields('work'), shell) || covers(shell, fields('work'))).toBe(false)
    expect(narrower(fields('work'), shell)).toBe(false)
    expect(narrower(fields('full'), fields('work'))).toBe(true)
    expect(narrower(fields('work'), fields('work'))).toBe(false)
  })

  it('a request is met by any access that allows all of it, and by none that is off', () => {
    const has = (heard: AccessHeard) => (['view', 'work', 'full'] as const).filter((level) => heardCovers(heard, level)) as AccessLevelNow[]
    expect(has(known(custom))).toEqual(['view', 'work'])
    expect(has(known(fields('full'), { blocked: true }))).toEqual([])
    expect(has(known(fields('full'), { off: true }))).toEqual([])
    expect(has(refused(true))).toEqual([])
  })
})
