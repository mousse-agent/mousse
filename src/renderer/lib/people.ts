import { useCallback, useEffect, useRef, useState } from 'react'
import { ME, type PersonId, type ProjectScope } from '../../shared/accessByPerson'
import type { Level, PeopleChange, PeopleMethod, PeopleView, PersonDevice, PersonEnds, PersonRow } from '../../shared/people'
import { useAppStore } from '../stores/appStore'

/** The people a computer knows, as its Devices page and every question about a device use them (`src/shared/people.ts`). */

export const LEVEL_WORDS: Readonly<Record<Level, string>> = { off: 'Off', read: 'Read-only', full: 'Full' }
/** What Full on `computer` means for the one who gives it: said wherever somebody else gets it. */
export const fullWords = (computer: string): string => `They can run anything on ${computer} as you, and reach your other computers from it.`
/** The line for threads in no project, as the composer calls it. */
export const NO_PROJECT = 'No project'

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** The projects somebody may read: how many of the ones there are now. */
export function scopeWords(projects: ProjectScope, tickable: PeopleView['tickable']): string {
  if (!projects) return 'all projects'
  const found = tickable.filter((project) => projects.includes(project.id)).length
  const loose = projects.includes(null)
  return found || !loose ? count(found, 'project') + (loose ? ` and ${NO_PROJECT}` : '') : NO_PROJECT
}

export const levelWords = ({ level, projects }: Pick<PersonRow, 'level' | 'projects'>, tickable: PeopleView['tickable']): string =>
  level === 'read' ? `${LEVEL_WORDS.read} · ${scopeWords(projects, tickable)}` : LEVEL_WORDS[level]

/** Said of a device that went to somebody else while what the person before left there is still being ended. */
export const WAITS = 'Can only read until what the last person left running has ended.'

/** "Stops 2 turns and 1 schedule.", or nothing when nothing would end. */
export function endsWords(ends: PersonEnds): string | undefined {
  const kinds = [
    ends.turns && count(ends.turns, 'turn'),
    ends.messages && count(ends.messages, 'waiting message'),
    ends.goals && count(ends.goals, 'goal'),
    ends.schedules && count(ends.schedules, 'schedule'),
    ends.terminals && count(ends.terminals, 'terminal'),
    ends.editors && count(ends.editors, 'editor connection')
  ].filter((words): words is string => !!words)
  if (!kinds.length) return undefined
  return `Stops ${kinds.length === 1 ? kinds[0] : `${kinds.slice(0, -1).join(', ')} and ${kinds.at(-1)}`}.`
}

/** Whose a device is, by any id of its pairings; undefined for one nobody has placed. */
export const personOf = (view: PeopleView | undefined, ids: readonly string[]): PersonRow | undefined =>
  view?.people.find((person) => person.devices.some(({ device }) => ids.includes(device)))
export const deviceOf = (view: PeopleView | undefined, ids: readonly string[]): PersonDevice | undefined =>
  view && [...view.people.flatMap((person) => person.devices), ...view.unplaced].find(({ device }) => ids.includes(device))

export const isMe = (id: PersonId): boolean => id === ME

export const askPeople = <T = PeopleView>(method: PeopleMethod, params: Record<string, unknown>): Promise<T> =>
  window.mousse.platformRequest.request<T>(method, params)

/** What `ask` answers about `what`, read again whenever networking says that something changed. Undefined: nothing is asked. */
export function useAnswer<T>(what: string | undefined, ask: () => Promise<T>): { answer?: T; /** It answered, or failed to. */ asked: boolean; read: () => void } {
  const profile = useAppStore((state) => state.profileId)
  const [held, setHeld] = useState<{ of: string; answer?: T }>()
  const of = what === undefined ? undefined : `${profile} ${what}`
  const last = useRef(0)
  const latest = useRef(ask)
  latest.current = ask
  const read = useCallback(() => {
    if (of === undefined) return
    const turn = ++last.current
    latest.current().then(
      (answer) => turn === last.current && setHeld({ of, answer }),
      // What was read last stays; without anything, the page goes on without it.
      () => turn === last.current && setHeld((now) => (now?.of === of ? now : { of }))
    )
  }, [of])
  useEffect(() => {
    read()
    window.addEventListener('focus', read)
    const off = window.mousse?.netEngine?.onChanged?.((change) => {
      if (!change.profileId || change.profileId === useAppStore.getState().profileId) read()
    })
    return () => {
      last.current++
      window.removeEventListener('focus', read)
      off?.()
    }
  }, [read])
  const now = held?.of === of ? held : undefined
  return { answer: now?.answer, asked: !!now, read }
}

/** The people of this computer. */
export function usePeople(wanted = true): { people?: PeopleView; asked: boolean; read: () => void } {
  const { answer, ...rest } = useAnswer(wanted ? 'people' : undefined, () => askPeople('people.list', {}))
  return { people: answer, ...rest }
}

/** What `change` would end, in words: undefined until it is known, `''` when nothing would. */
export function useEnds(change: PeopleChange | undefined, node?: string): string | undefined {
  const [held, setHeld] = useState<{ of: string; words: string }>()
  const of = change ? JSON.stringify([node, change]) : ''
  useEffect(() => {
    if (!of) return
    let live = true
    askPeople<PersonEnds>('people.ends', { change: JSON.parse(of)[1], ...(node ? { node } : {}) }).then(
      (ends) => live && setHeld({ of, words: endsWords(ends) ?? '' }),
      // It can't be said: the change itself says why it doesn't work, if it doesn't.
      () => live && setHeld({ of, words: '' })
    )
    return () => {
      live = false
    }
  }, [of, node])
  return held?.of === of ? held.words : undefined
}
