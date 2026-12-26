import { ME, type ProjectScope } from '../../src/shared/accessByPerson'
import type { NodeId } from '../../src/shared/net'
import type { Level } from '../../src/shared/people'
import { isUnplaced, type SqlitePeople } from '../../src/mms/net/store/people'

type People = Pick<SqlitePeople, 'personOf' | 'place' | 'change'>
/** The people of a daemon. */
export const peopleOf = (mms: { net: { runtime(): { people: SqlitePeople } } }): SqlitePeople => mms.net.runtime().people

/** `node` belongs to somebody else, one and the same person from the first call on, who has `level` from now on. */
export function letThem(people: People, node: NodeId, level: Level, projects: ProjectScope = null): void {
  const person = people.personOf(node)
  const read = level === 'read' ? { projects } : {}
  if (person.id === ME || isUnplaced(person, node)) people.place([node], { name: 'Kim', level, ...read })
  else people.change(person.id, { level, projects })
}
/** `node` is one of the owner's own. */
export const mine = (people: People, node: NodeId): void => void people.place([node], ME)

/** A computer of the tests. */
type On = Parameters<typeof peopleOf> extends [infer Mms] ? { mms: Mms } : never
/** On `on`, `node` is somebody else's, who has `level`. */
export const give = (on: On, node: NodeId, level: Level, projects?: ProjectScope): void => letThem(peopleOf(on.mms), node, level, projects)
/** On `on`, `node` is its owner's own. */
export const own = (on: On, node: NodeId): void => mine(peopleOf(on.mms), node)
/** Resolves once `node` may do all its person may: until what the person before left has ended, it may only read. */
export const letGo = (on: On, node: NodeId): Promise<void> => letGoOf(peopleOf(on.mms), node)
export async function letGoOf(people: Pick<SqlitePeople, 'cutShort'>, node: NodeId): Promise<void> {
  for (const until = Date.now() + 10_000; people.cutShort(node); await new Promise((resolve) => setTimeout(resolve, 5)))
    if (Date.now() > until) throw new Error('The handover of the device is not over.')
}
export const personHere = (on: On, node: NodeId) => peopleOf(on.mms).personOf(node)
