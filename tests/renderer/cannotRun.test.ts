/**
 * Run on names every other computer this one knows. One that nothing can be started on says why, and what can be done
 * about it is one press away: none is missing without a word, and none is offered that would refuse the thread.
 */
import { describe, expect, it } from 'vitest'
import type { DraftProjectPlaces, ProjectOnComputer } from '../../src/renderer/lib/addToMachine'
import { addTargets } from '../../src/renderer/lib/addToMachine'
import type { Device } from '../../src/renderer/lib/netDevices'
import { editorConnectionHelp } from '../../src/renderer/lib/editorConnection'
import { buildRunOnOptions, canMoveTo, canPickComputer, runOnWithProject } from '../../src/renderer/components/sideCard/deviceMenu'
import type { NodeId } from '../../src/shared/net'
import { deviceStateOf, type ComputerStatus, type ComputerStatusKind } from '../../src/shared/netEngine/computerStatus'
import type { AccessThere } from '../../src/shared/netEngine/deviceAccess'

const MINI = 'n-mini' as NodeId
const status = (kind: ComputerStatusKind, side: 'there' | 'here' = 'there') =>
  ({ kind, ...(kind === 'update' ? { side } : {}), since: 1, revision: 1, links: { out: 'down', in: false }, facts: { calls: true, accepted: true } }) as ComputerStatus
const mini = (kind: ComputerStatusKind, there?: AccessThere, side?: 'there' | 'here'): Device => {
  const computerStatus = status(kind, side)
  return { node: MINI, name: 'Mac mini', caps: [], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, source: 'engine', state: deviceStateOf(computerStatus), computerStatus, ...(there ? { there } : {}) }
}
const none = { state: 'none' } as const
const waiting = { state: 'waiting', level: 'work' } as const
const level = (now: 'none' | 'view' | 'work' | 'full' | 'custom', more: object = {}): AccessThere => ({ kind: 'level', level: now, lower: [], raise: [], ask: none, ...more })
const row = (device: Device, node?: NodeId) => buildRunOnOptions({ localName: 'Studio', devices: [device], node }).find((option) => option.id === MINI)

describe('Run on, for a computer this one knows', () => {
  it.each<[string, Device, string | undefined, boolean]>([
    ['it lets this one work', mini('online', level('work')), undefined, false],
    ['it lets this one do everything', mini('online', level('full')), undefined, false],
    ['its own settings, with threads', mini('online', level('custom')), undefined, false],
    ['its own settings, without threads', mini('online', level('custom', { noWork: true })), 'View and chat', true],
    ['it lets this one only look', mini('online', level('view')), 'View and chat', true],
    ['it gives this one nothing', mini('online', level('none')), 'No access', true],
    ['it never let this one in', mini('not_used', level('none')), 'No access', true],
    ['it refused this one', mini('denied', level('none')), 'No access', true],
    ['it was asked', mini('online', level('none', { ask: waiting })), 'Asked', true],
    ['it was asked for more', mini('online', level('view', { ask: waiting })), 'Asked', true],
    ['it was asked for more than work', mini('online', level('work', { ask: { state: 'waiting', level: 'full' } })), undefined, false],
    ['it said no', mini('online', level('none', { ask: { state: 'declined', level: 'work' } })), 'No access', true],
    ['no computer works there', mini('online', { kind: 'off', ask: none }), 'Turned off', true],
    ['it added this one over SSH', mini('not_used', { kind: 'unavailable', why: 'one_way', ask: none }), 'One way', true],
    ['the pairing ended', mini('denied', { kind: 'unavailable', why: 'link', ask: none }), 'Needs pairing', true],
    ['it runs an older Mousse', mini('update', { kind: 'unavailable', why: 'link', ask: none }), 'Needs an update', true],
    ['this one runs an older Mousse', mini('update', undefined, 'here'), 'Needs an update', true],
    ['it is off, with access', mini('offline', { kind: 'offline', last: 'work', ask: none }), 'Offline', false],
    ['it is off, never let this one in', mini('not_used', { kind: 'offline', last: 'none', ask: none }), 'Offline', false],
    ['it is connecting', mini('connecting', { kind: 'offline', last: 'work', ask: none }), 'Connecting…', false],
    ['it has not said yet', mini('online', { kind: 'reading', ask: none }), undefined, false],
    ['it has none, and is asked again', mini('online', { kind: 'reading', last: 'none', ask: none }), 'No access', true]
  ])('%s', (_, device, note, fix) => {
    const option = row(device)!
    expect({ note: option.note, fix: !!option.fix, disabled: option.disabled }).toEqual({ note, fix, disabled: note !== undefined })
    expect(canMoveTo([device], undefined, MINI)).toBe(note === undefined)
    if (note) expect(option.reason).toContain('Mac mini')
    if (fix) expect(option.reason).toContain('Settings, Devices')
    // Picked before, it stays and says the same.
    expect(row(device, MINI)).toMatchObject({ active: true, ...(note ? { note } : {}) })
  })

  it('never leaves one out, and never offers one it has no access to', () => {
    const theres: Array<AccessThere | undefined> = [
      undefined,
      ...(['none', 'view', 'work', 'full', 'custom'] as const).flatMap((now) => [level(now), level(now, { ask: waiting }), ...(['offline', 'reading'] as const).map((kind): AccessThere => ({ kind, last: now, ask: none }))]),
      { kind: 'offline', ask: none }, { kind: 'reading', ask: none }, { kind: 'off', ask: none },
      { kind: 'unavailable', why: 'link', ask: none }, { kind: 'unavailable', why: 'one_way', ask: none }
    ]
    for (const kind of ['offline', 'connecting', 'online', 'update', 'denied', 'not_used'] as const)
      for (const there of theres) {
        const device = mini(kind, there)
        const option = row(device)
        expect(option, `${kind} ${JSON.stringify(there)}`).toBeDefined()
        expect(canPickComputer([device], undefined)).toBe(true)
        if (option!.disabled) expect([option!.note, option!.reason]).toEqual([expect.any(String), expect.any(String)])
        else {
          expect(kind).toBe('online')
          const now = there?.kind === 'level' ? there.level : there?.kind === 'reading' || there?.kind === 'offline' ? there.last : undefined
          expect(['work', 'full', 'custom', undefined]).toContain(now)
        }
      }
  })

  it('says to ask for access, and names the switch there only when that is what is off', () => {
    const refusing = buildRunOnOptions({ localName: 'Studio', devices: [mini('online', { kind: 'reading', ask: none })], notSharing: new Set([MINI]) })
    const reasons = [
      refusing.find(({ id }) => id === MINI)?.reason,
      row(mini('online', level('none')))?.reason,
      editorConnectionHelp({ failure: 'blocked', computer: 'Mac mini' }).tip
    ]
    for (const reason of reasons) {
      expect(reason).toContain('Settings, Devices')
      expect(reason).not.toMatch(/let my other devices|block/iu)
    }
    expect(row(mini('online', { kind: 'off', ask: none }))?.reason).toContain('Let my other devices work here')
  })

  it('lists the ones to run on first, then those that need something, then those to wait for', () => {
    const named = (name: string, device: Device): Device => ({ ...device, name, node: name as NodeId })
    const devices = [named('off', mini('offline')), named('asks', mini('online', level('none'))), named('works', mini('online', level('work')))]
    expect(buildRunOnOptions({ localName: 'Studio', devices }).map(({ name }) => name)).toEqual(['Studio', 'works', 'asks', 'off'])
  })

  it.each<[ProjectOnComputer, boolean]>([['yes', true], ['failed', true], ['loading', true], ['no', false]])(
    'with a project whose place there is "%s", keeps the row: %s',
    (place, kept) => {
      const places: DraftProjectPlaces = { source: { id: 'p1', name: 'app', path: '/p1' }, here: true, computers: new Map([[MINI as string, place]]), unlisted: 'no' }
      const options = runOnWithProject(buildRunOnOptions({ localName: 'Studio', devices: [mini('online', level('none'))] }), places)
      expect(options.find(({ id }) => id === MINI)?.note).toBe(kept ? 'No access' : undefined)
    }
  )

  it('says the same in Add to machine, not that its projects could not be read', () => {
    const places: DraftProjectPlaces = { source: { id: 'p1', name: 'app', path: '/p1' }, here: true, computers: new Map([[MINI as string, 'failed']]), unlisted: 'no' }
    expect(addTargets([mini('online', level('none'))], places)).toMatchObject([{ node: MINI, reason: 'Mac mini hasn’t given this computer access' }])
    expect(addTargets([mini('online', level('work'))], places)[0]).not.toHaveProperty('reason')
  })
})
