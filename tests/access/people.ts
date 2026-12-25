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
