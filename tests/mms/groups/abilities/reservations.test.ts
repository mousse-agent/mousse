import { expect, it } from 'vitest'
import { reservations, type ActionJournal, type ActionRecord } from '../../../../src/mms/groups/abilities/reservations'

const key = { group: 'group', requestId: 'request', digest: 'approved' }

function stream() {
  const rows = new Map<string, ActionRecord>()
  const journal: ActionJournal = {
    async read(id) { return structuredClone(rows.get(id)) },
    async append(id, expected, next) {
      if (JSON.stringify(rows.get(id)) !== JSON.stringify(expected)) return false
      rows.set(id, structuredClone(next))
      return true
    }
  }
  return journal
}

it('only one device can act, and a restart can recover the exact result without acting again', async () => {
  const journal = stream()
  const first = reservations(journal)
  const second = reservations(journal)
  expect(await Promise.all([first.reserve(key), second.reserve(key)])).toEqual(['new', 'unknown'])
  await expect(second.finish(key, 'another')).rejects.toThrow()
  expect(await reservations(journal).reserve(key)).toBe('unknown')
  await first.finish(key, 'created')
  expect(await reservations(journal).reserve(key)).toEqual({ eventId: 'created' })
  expect(await reservations(journal).reserve({ ...key, digest: 'changed' })).toBe('conflict')
  expect(await reservations(journal).reserve({ ...key, group: 'other' })).toBe('new')
})

it('a lost conditional write receipt never frees an uncertain effect for redispatch', async () => {
  const journal = stream()
  const worker = reservations({
    ...journal,
    async append(...args) {
      await journal.append(...args)
      throw new Error('lost receipt')
    }
  })
  await expect(worker.reserve(key)).rejects.toThrow()
  expect(await reservations(journal).reserve(key)).toBe('unknown')
})
